<?php
declare(strict_types=1);

/**
 * Shattered Pixel Dungeon Web - Turn-Snapshot + Event-Stream Live Spectating API (PHP 7.4+ / 8.x)
 *
 * 接口说明：
 *   GET  ?action=health                                   健康检查
 *   POST ?action=create                                   创建直播间，返回 roomId（XXXX-XXXX）与主播秘钥 token
 *   POST ?action=push&room=XXXX-XXXX   [X-Live-Token]     主播推送回合快照 + 视觉/日志事件
 *   GET  ?action=poll&room=XXXX-XXXX&since=0&vid=...&wait=4 观众长轮询拉取增量事件与最新权威快照
 *   POST ?action=close&room=XXXX-XXXX  [X-Live-Token]     主播主动结束直播间
 */

$config = require __DIR__ . '/config.php';

// ==================== CORS & Common Headers ====================

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store, no-cache, must-revalidate');
header('X-Content-Type-Options: nosniff');
header('X-Accel-Buffering: no');

$corsOrigin = (string)($config['cors_origin'] ?? '');
if ($corsOrigin !== '') {
    header('Access-Control-Allow-Origin: ' . $corsOrigin);
    header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
    header('Access-Control-Allow-Headers: Content-Type, Content-Encoding, X-Live-Token');
    header('Access-Control-Max-Age: 86400');
}

if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

// ==================== Helpers ====================

const ROOM_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function respond(int $status, array $payload): void
{
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function ensureDir(string $dir): void
{
    if (!is_dir($dir) && !@mkdir($dir, 0750, true) && !is_dir($dir)) {
        respond(500, ['ok' => false, 'error' => 'storage_unavailable', 'message' => 'Cannot create storage directory']);
    }
}

function initStorage(string $storageDir): void
{
    ensureDir($storageDir);
    ensureDir($storageDir . '/rooms');
    ensureDir($storageDir . '/ratelimit');

    $htaccess = $storageDir . '/.htaccess';
    if (!file_exists($htaccess)) {
        @file_put_contents($htaccess, "Require all denied\nDeny from all\n");
    }
    $indexPhp = $storageDir . '/index.php';
    if (!file_exists($indexPhp)) {
        @file_put_contents($indexPhp, "<?php http_response_code(403); exit;\n");
    }
}

function getClientIp(): string
{
    if (!empty($_SERVER['HTTP_CF_CONNECTING_IP'])) {
        return (string)$_SERVER['HTTP_CF_CONNECTING_IP'];
    }
    return (string)($_SERVER['REMOTE_ADDR'] ?? '0.0.0.0');
}

function enforceRateLimit(array $config): void
{
    if (empty($config['rate_limit_enabled'])) {
        return;
    }
    $window = max(1, (int)($config['rate_limit_window'] ?? 60));
    $maxReq = max(1, (int)($config['rate_limit_max'] ?? 300));
    $ipHash = hash('sha256', getClientIp());
    $rlFile = rtrim((string)$config['storage_dir'], '/\\') . '/ratelimit/' . substr($ipHash, 0, 24) . '.json';

    $fp = @fopen($rlFile, 'c+');
    if ($fp === false) {
        return;
    }
    if (@flock($fp, LOCK_EX)) {
        $now = time();
        $raw = stream_get_contents($fp);
        $data = is_string($raw) && $raw !== '' ? json_decode($raw, true) : null;
        if (!is_array($data) || !isset($data['start']) || ($now - (int)$data['start']) >= $window) {
            $data = ['start' => $now, 'count' => 1];
        } else {
            $data['count'] = (int)($data['count'] ?? 0) + 1;
        }
        ftruncate($fp, 0);
        rewind($fp);
        fwrite($fp, (string)json_encode($data));
        fflush($fp);
        flock($fp, LOCK_UN);
        fclose($fp);

        if ($data['count'] > $maxReq) {
            respond(429, ['ok' => false, 'error' => 'rate_limited', 'message' => 'Too many requests']);
        }
    } else {
        fclose($fp);
    }
}

function generateRoomId(): string
{
    $alphabet = ROOM_ALPHABET;
    $len = strlen($alphabet);
    $bytes = random_bytes(8);
    $chars = '';
    for ($i = 0; $i < 8; $i++) {
        $chars .= $alphabet[ord($bytes[$i]) % $len];
    }
    return substr($chars, 0, 4) . '-' . substr($chars, 4, 4);
}

function normalizeRoomId(?string $raw): ?string
{
    if ($raw === null) {
        return null;
    }
    $clean = strtoupper(preg_replace('/[\s\-_]+/', '', trim($raw)) ?? '');
    if (strlen($clean) !== 8 || !preg_match('/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/', $clean)) {
        return null;
    }
    return substr($clean, 0, 4) . '-' . substr($clean, 4, 4);
}

function getRequestToken(): string
{
    $tok = $_SERVER['HTTP_X_LIVE_TOKEN'] ?? '';
    if ((!is_string($tok) || $tok === '') && function_exists('getallheaders')) {
        foreach ((getallheaders() ?: []) as $k => $v) {
            if (strcasecmp((string)$k, 'X-Live-Token') === 0 && is_string($v)) {
                $tok = $v;
                break;
            }
        }
    }
    return is_string($tok) ? trim($tok) : '';
}

function hashToken(array $config, string $roomId, string $token): string
{
    $pepper = (string)($config['pepper'] ?? '');
    return hash('sha256', $pepper . '|' . $roomId . '|' . $token);
}

function getRoomPaths(array $config, string $roomId): array
{
    $safe = str_replace('-', '', $roomId);
    $dir = rtrim((string)$config['storage_dir'], '/\\') . '/rooms/' . $safe;
    return [
        'dir' => $dir,
        'lock' => $dir . '/room.lock',
        'meta' => $dir . '/meta.json',
        'snapshot' => $dir . '/snapshot.json.gz',
        'viewers' => $dir . '/viewers.json',
    ];
}

function atomicWrite(string $path, string $bytes): void
{
    $tmp = $path . '.tmp.' . bin2hex(random_bytes(4));
    $written = @file_put_contents($tmp, $bytes, LOCK_EX);
    if ($written === false || $written !== strlen($bytes)) {
        @unlink($tmp);
        respond(500, ['ok' => false, 'error' => 'write_failed']);
    }
    if (!@rename($tmp, $path)) {
        @unlink($path);
        if (!@rename($tmp, $path)) {
            @unlink($tmp);
            respond(500, ['ok' => false, 'error' => 'rename_failed']);
        }
    }
}

function compressData(string $raw): string
{
    if (function_exists('gzencode')) {
        $gz = gzencode($raw, 6);
        if ($gz !== false) {
            return $gz;
        }
    }
    return $raw;
}

function decompressData(string $bytes)
{
    if (strlen($bytes) >= 2 && ord($bytes[0]) === 0x1F && ord($bytes[1]) === 0x8B) {
        if (!function_exists('gzdecode')) {
            return false;
        }
        return @gzdecode($bytes);
    }
    return $bytes;
}

function readJsonBody(int $maxBytes): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false) {
        respond(400, ['ok' => false, 'error' => 'invalid_body']);
    }
    if (strlen($raw) > $maxBytes) {
        respond(413, ['ok' => false, 'error' => 'payload_too_large']);
    }
    $encoding = strtolower((string)($_SERVER['HTTP_CONTENT_ENCODING'] ?? ''));
    if ($encoding === 'gzip' && $raw !== '') {
        if (!function_exists('gzdecode')) {
            respond(415, ['ok' => false, 'error' => 'gzip_unsupported']);
        }
        $decoded = @gzdecode($raw);
        if ($decoded === false) {
            respond(400, ['ok' => false, 'error' => 'invalid_gzip']);
        }
        if (strlen($decoded) > $maxBytes) {
            respond(413, ['ok' => false, 'error' => 'payload_too_large']);
        }
        $raw = $decoded;
    }
    if (trim($raw) === '') {
        return [];
    }
    $json = json_decode($raw, true);
    if (!is_array($json)) {
        respond(400, ['ok' => false, 'error' => 'invalid_json']);
    }
    return $json;
}

function safeTrimStr(string $s, int $maxLen): string
{
    $trimmed = trim($s);
    if (function_exists('mb_substr')) {
        return mb_substr($trimmed, 0, $maxLen, 'UTF-8');
    }
    return substr($trimmed, 0, $maxLen);
}

function readJsonFile(string $path): ?array
{
    clearstatcache(true, $path);
    if (!is_file($path)) {
        return null;
    }
    $raw = @file_get_contents($path);
    if (!is_string($raw) || $raw === '') {
        return null;
    }
    $parsed = json_decode($raw, true);
    return is_array($parsed) ? $parsed : null;
}

function withRoomLock(array $paths, callable $fn)
{
    ensureDir($paths['dir']);
    $fp = @fopen($paths['lock'], 'c+');
    if ($fp === false) {
        respond(500, ['ok' => false, 'error' => 'lock_failed']);
    }
    if (!@flock($fp, LOCK_EX)) {
        fclose($fp);
        respond(503, ['ok' => false, 'error' => 'lock_busy']);
    }
    try {
        return $fn();
    } finally {
        flock($fp, LOCK_UN);
        fclose($fp);
    }
}

function touchAndCountViewers(array $paths, string $viewerId, int $viewerTtl): int
{
    $now = time();
    $fp = @fopen($paths['viewers'], 'c+');
    if ($fp === false) {
        return 0;
    }
    $count = 0;
    if (@flock($fp, LOCK_EX)) {
        $raw = stream_get_contents($fp);
        $map = is_string($raw) && $raw !== '' ? json_decode($raw, true) : [];
        if (!is_array($map)) {
            $map = [];
        }
        $dirty = false;
        foreach ($map as $k => $ts) {
            if (!is_numeric($ts) || ($now - (int)$ts) > $viewerTtl) {
                unset($map[$k]);
                $dirty = true;
            }
        }
        if ($viewerId !== '') {
            $prev = isset($map[$viewerId]) ? (int)$map[$viewerId] : 0;
            if ($now - $prev >= 5) {
                $map[$viewerId] = $now;
                $dirty = true;
            }
        }
        // Cap viewer table size defensively
        if (count($map) > 2000) {
            arsort($map);
            $map = array_slice($map, 0, 2000, true);
            $dirty = true;
        }
        $count = count($map);
        if ($dirty) {
            ftruncate($fp, 0);
            rewind($fp);
            fwrite($fp, (string)json_encode($map));
            fflush($fp);
        }
        flock($fp, LOCK_UN);
    }
    fclose($fp);
    return $count;
}

function sanitizeSummary($summary): array
{
    if (!is_array($summary)) {
        return [];
    }
    return [
        'heroClass' => safeTrimStr((string)($summary['heroClass'] ?? ''), 24),
        'heroLvl' => max(1, min(99, (int)($summary['heroLvl'] ?? 1))),
        'hp' => max(0, min(99999, (int)($summary['hp'] ?? 0))),
        'ht' => max(1, min(99999, (int)($summary['ht'] ?? 20))),
        'depth' => max(0, min(99, (int)($summary['depth'] ?? 1))),
        'branch' => max(0, min(20, (int)($summary['branch'] ?? 0))),
        'turn' => max(0, (int)($summary['turn'] ?? 0)),
        'alive' => !isset($summary['alive']) || (bool)$summary['alive'],
        'label' => safeTrimStr((string)($summary['label'] ?? ''), 120),
    ];
}

function sanitizeEvents($events): array
{
    if (!is_array($events)) {
        return [];
    }
    $out = [];
    $limit = min(count($events), 64);
    for ($i = 0; $i < $limit; $i++) {
        $ev = $events[$i];
        if (!is_array($ev)) {
            continue;
        }
        $type = safeTrimStr((string)($ev['t'] ?? ''), 16);
        if ($type === '') {
            continue;
        }
        $clean = [
            't' => $type,
            'id' => (int)($ev['id'] ?? 0),
        ];
        if (isset($ev['from'])) $clean['from'] = (int)$ev['from'];
        if (isset($ev['to'])) $clean['to'] = (int)$ev['to'];
        if (isset($ev['c'])) $clean['c'] = (int)$ev['c'];
        if (isset($ev['ic'])) $clean['ic'] = (int)$ev['ic'];
        if (isset($ev['txt'])) $clean['txt'] = safeTrimStr((string)$ev['txt'], 96);
        $out[] = $clean;
    }
    return $out;
}

function sanitizeLogs($logs): array
{
    if (!is_array($logs)) {
        return [];
    }
    $out = [];
    $limit = min(count($logs), 32);
    for ($i = 0; $i < $limit; $i++) {
        if (is_string($logs[$i])) {
            $s = safeTrimStr($logs[$i], 240);
            if ($s !== '') {
                $out[] = $s;
            }
        }
    }
    return $out;
}

function deleteDirRecursive(string $dir): void
{
    if (!is_dir($dir)) {
        return;
    }
    $items = @scandir($dir);
    if (!is_array($items)) {
        return;
    }
    foreach ($items as $item) {
        if ($item === '.' || $item === '..') {
            continue;
        }
        $full = $dir . '/' . $item;
        if (is_dir($full)) {
            deleteDirRecursive($full);
        } else {
            @unlink($full);
        }
    }
    @rmdir($dir);
}

function gcExpiredRooms(string $storageDir, int $ttlSeconds): void
{
    $roomsRoot = $storageDir . '/rooms';
    $entries = @scandir($roomsRoot);
    if (!is_array($entries)) {
        return;
    }
    $now = time();
    $checked = 0;
    foreach ($entries as $entry) {
        if ($entry === '.' || $entry === '..') {
            continue;
        }
        if (++$checked > 64) {
            break;
        }
        $dir = $roomsRoot . '/' . $entry;
        if (!is_dir($dir)) {
            continue;
        }
        $meta = readJsonFile($dir . '/meta.json');
        $updatedSec = is_array($meta) && isset($meta['updatedAt'])
            ? (int)floor(((int)$meta['updatedAt']) / 1000)
            : (int)@filemtime($dir);
        if (($now - $updatedSec) > $ttlSeconds) {
            deleteDirRecursive($dir);
        }
    }
}

function isRoomExpired(array $meta, int $ttlSeconds): bool
{
    $updatedSec = (int)floor(((int)($meta['updatedAt'] ?? 0)) / 1000);
    return $updatedSec > 0 && (time() - $updatedSec) > $ttlSeconds;
}

// ==================== Main Router ====================

$storageDir = rtrim((string)$config['storage_dir'], '/\\');
initStorage($storageDir);
enforceRateLimit($config);

$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));
$action = strtolower(trim((string)($_GET['action'] ?? '')));
if ($action === '' && !empty($_SERVER['PATH_INFO'])) {
    $action = strtolower(trim((string)$_SERVER['PATH_INFO'], '/'));
}

$maxBytes = (int)($config['max_payload_bytes'] ?? (2 * 1024 * 1024));
$roomTtl = max(60, (int)($config['room_ttl_seconds'] ?? 1800));
$viewerTtl = max(10, (int)($config['viewer_ttl_seconds'] ?? 25));
$maxHistory = max(1, min(30, (int)($config['max_history_frames'] ?? 12)));
$pollMaxSec = max(0, min(15, (int)($config['long_poll_max_seconds'] ?? 4)));

switch ($action) {
    case '':
    case 'health':
        respond(200, [
            'ok' => true,
            'service' => 'shpd-live-spectate',
            'php' => PHP_VERSION,
            'time' => time() * 1000,
        ]);
        break;

    case 'create':
        if ($method !== 'POST') {
            respond(405, ['ok' => false, 'error' => 'method_not_allowed']);
        }
        // Occasional lazy GC of expired rooms
        if (random_int(1, 25) === 1) {
            gcExpiredRooms($storageDir, $roomTtl);
        }

        $body = readJsonBody($maxBytes);

        $roomId = null;
        $paths = null;
        for ($i = 0; $i < 6; $i++) {
            $cand = generateRoomId();
            $candPaths = getRoomPaths($config, $cand);
            if (!is_file($candPaths['meta'])) {
                $roomId = $cand;
                $paths = $candPaths;
                break;
            }
        }
        if ($roomId === null || $paths === null) {
            respond(500, ['ok' => false, 'error' => 'room_gen_failed']);
        }

        $token = bin2hex(random_bytes(16));
        $nowMs = (int)round(microtime(true) * 1000);
        $summary = sanitizeSummary($body['summary'] ?? []);
        $hasSnap = isset($body['snapshot']) && is_array($body['snapshot'])
            && isset($body['snapshot']['game']) && isset($body['snapshot']['level']);

        $seq = $hasSnap ? 1 : 0;
        $recentFrames = [];
        if ($hasSnap) {
            $recentFrames[] = [
                'seq' => 1,
                'depth' => (int)($summary['depth'] ?? 1),
                'branch' => (int)($summary['branch'] ?? 0),
                'events' => sanitizeEvents($body['events'] ?? []),
                'logs' => sanitizeLogs($body['logs'] ?? []),
            ];
        }

        $meta = [
            'roomId' => $roomId,
            'tokenHash' => hashToken($config, $roomId, $token),
            'createdAt' => $nowMs,
            'updatedAt' => $nowMs,
            'seq' => $seq,
            'ended' => false,
            'summary' => $summary,
            'recentFrames' => $recentFrames,
        ];

        withRoomLock($paths, function () use ($paths, $meta, $hasSnap, $body): void {
            if ($hasSnap) {
                $snapJson = (string)json_encode([
                    'game' => (string)$body['snapshot']['game'],
                    'level' => (string)$body['snapshot']['level'],
                ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
                atomicWrite($paths['snapshot'], compressData($snapJson));
            }
            atomicWrite($paths['meta'], (string)json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        });

        respond(200, [
            'ok' => true,
            'roomId' => $roomId,
            'token' => $token,
            'seq' => $seq,
            'createdAt' => $nowMs,
        ]);
        break;

    case 'push':
        if ($method !== 'POST') {
            respond(405, ['ok' => false, 'error' => 'method_not_allowed']);
        }
        $roomId = normalizeRoomId(isset($_GET['room']) ? (string)$_GET['room'] : null);
        if ($roomId === null) {
            respond(400, ['ok' => false, 'error' => 'invalid_room']);
        }
        $token = getRequestToken();
        if ($token === '') {
            respond(401, ['ok' => false, 'error' => 'missing_token']);
        }
        $body = readJsonBody($maxBytes);
        if (!isset($body['snapshot']) || !is_array($body['snapshot'])
            || !isset($body['snapshot']['game']) || !isset($body['snapshot']['level'])) {
            respond(400, ['ok' => false, 'error' => 'invalid_snapshot']);
        }

        $paths = getRoomPaths($config, $roomId);
        if (!is_file($paths['meta'])) {
            respond(404, ['ok' => false, 'error' => 'room_not_found']);
        }

        $expectedHash = hashToken($config, $roomId, $token);
        $summary = sanitizeSummary($body['summary'] ?? []);
        $events = sanitizeEvents($body['events'] ?? []);
        $logs = sanitizeLogs($body['logs'] ?? []);
        $ended = !empty($body['ended']);

        $snapJson = (string)json_encode([
            'game' => (string)$body['snapshot']['game'],
            'level' => (string)$body['snapshot']['level'],
        ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        $snapGz = compressData($snapJson);

        $result = withRoomLock($paths, function () use ($paths, $expectedHash, $summary, $events, $logs, $ended, $snapGz, $maxHistory) {
            $meta = readJsonFile($paths['meta']);
            if ($meta === null) {
                return ['status' => 404, 'payload' => ['ok' => false, 'error' => 'room_not_found']];
            }
            if (!hash_equals((string)($meta['tokenHash'] ?? ''), $expectedHash)) {
                return ['status' => 403, 'payload' => ['ok' => false, 'error' => 'forbidden']];
            }

            $nowMs = (int)round(microtime(true) * 1000);
            $nextSeq = (int)($meta['seq'] ?? 0) + 1;

            $recent = isset($meta['recentFrames']) && is_array($meta['recentFrames']) ? $meta['recentFrames'] : [];
            $recent[] = [
                'seq' => $nextSeq,
                'depth' => (int)($summary['depth'] ?? 1),
                'branch' => (int)($summary['branch'] ?? 0),
                'events' => $events,
                'logs' => $logs,
            ];
            if (count($recent) > $maxHistory) {
                $recent = array_slice($recent, -$maxHistory);
            }

            $meta['seq'] = $nextSeq;
            $meta['updatedAt'] = $nowMs;
            $meta['ended'] = $ended;
            $meta['summary'] = $summary;
            $meta['recentFrames'] = $recent;

            atomicWrite($paths['snapshot'], $snapGz);
            atomicWrite($paths['meta'], (string)json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));

            return [
                'status' => 200,
                'payload' => [
                    'ok' => true,
                    'seq' => $nextSeq,
                    'updatedAt' => $nowMs,
                    'size' => strlen($snapGz),
                ],
            ];
        });

        if ($result['status'] === 200) {
            $result['payload']['viewers'] = touchAndCountViewers($paths, '', $viewerTtl);
        }
        respond($result['status'], $result['payload']);
        break;

    case 'poll':
        if ($method !== 'GET') {
            respond(405, ['ok' => false, 'error' => 'method_not_allowed']);
        }
        $roomId = normalizeRoomId(isset($_GET['room']) ? (string)$_GET['room'] : null);
        if ($roomId === null) {
            respond(400, ['ok' => false, 'error' => 'invalid_room']);
        }
        $paths = getRoomPaths($config, $roomId);
        $meta = readJsonFile($paths['meta']);
        if ($meta === null || isRoomExpired($meta, $roomTtl)) {
            respond(404, ['ok' => false, 'error' => 'room_not_found']);
        }

        $since = max(0, (int)($_GET['since'] ?? 0));
        $vid = safeTrimStr((string)($_GET['vid'] ?? ''), 32);
        $vid = preg_replace('/[^a-zA-Z0-9_\-]/', '', $vid) ?? '';
        $waitSec = min($pollMaxSec, max(0, (int)($_GET['wait'] ?? $pollMaxSec)));

        $viewers = touchAndCountViewers($paths, $vid, $viewerTtl);

        // Long-poll wait loop (releases all locks while sleeping so broadcaster pushes immediately)
        $deadline = microtime(true) + $waitSec;
        while ((int)($meta['seq'] ?? 0) <= $since && empty($meta['ended']) && microtime(true) < $deadline) {
            usleep(250000); // 250ms
            $latest = readJsonFile($paths['meta']);
            if ($latest === null) {
                // Brief retry to avoid transient Windows unlink+rename race
                usleep(30000);
                $latest = readJsonFile($paths['meta']);
                if ($latest === null) {
                    respond(404, ['ok' => false, 'error' => 'room_not_found']);
                }
            }
            $meta = $latest;
        }

        $curSeq = (int)($meta['seq'] ?? 0);
        $ended = !empty($meta['ended']);
        $summaryOut = empty($meta['summary']) ? new stdClass() : $meta['summary'];

        if ($curSeq <= $since) {
            respond(200, [
                'ok' => true,
                'changed' => false,
                'roomId' => $roomId,
                'seq' => $curSeq,
                'ended' => $ended,
                'updatedAt' => (int)($meta['updatedAt'] ?? 0),
                'viewers' => $viewers,
                'summary' => $summaryOut,
            ]);
        }

        // Collect snapshot + intermediate frames atomically
        $snapPayload = null;
        if (is_file($paths['snapshot'])) {
            $gz = @file_get_contents($paths['snapshot']);
            if (is_string($gz) && $gz !== '') {
                $raw = decompressData($gz);
                if (is_string($raw)) {
                    $decoded = json_decode($raw, true);
                    if (is_array($decoded) && isset($decoded['game']) && isset($decoded['level'])) {
                        $snapPayload = [
                            'game' => (string)$decoded['game'],
                            'level' => (string)$decoded['level'],
                        ];
                    }
                }
            }
        }

        $frames = [];
        if (isset($meta['recentFrames']) && is_array($meta['recentFrames'])) {
            foreach ($meta['recentFrames'] as $fr) {
                if (is_array($fr) && (int)($fr['seq'] ?? 0) > $since) {
                    $frames[] = $fr;
                }
            }
        }

        respond(200, [
            'ok' => true,
            'changed' => true,
            'roomId' => $roomId,
            'seq' => $curSeq,
            'ended' => $ended,
            'updatedAt' => (int)($meta['updatedAt'] ?? 0),
            'viewers' => $viewers,
            'summary' => $summaryOut,
            'frames' => $frames,
            'snapshot' => $snapPayload,
        ]);
        break;

    case 'close':
        if ($method !== 'POST') {
            respond(405, ['ok' => false, 'error' => 'method_not_allowed']);
        }
        $roomId = normalizeRoomId(isset($_GET['room']) ? (string)$_GET['room'] : null);
        if ($roomId === null) {
            respond(400, ['ok' => false, 'error' => 'invalid_room']);
        }
        $token = getRequestToken();
        if ($token === '') {
            respond(401, ['ok' => false, 'error' => 'missing_token']);
        }
        $paths = getRoomPaths($config, $roomId);
        if (!is_file($paths['meta'])) {
            respond(200, ['ok' => true, 'closed' => true]);
        }

        $expectedHash = hashToken($config, $roomId, $token);
        $res = withRoomLock($paths, function () use ($paths, $expectedHash) {
            $meta = readJsonFile($paths['meta']);
            if ($meta === null) {
                return ['status' => 200, 'payload' => ['ok' => true, 'closed' => true]];
            }
            if (!hash_equals((string)($meta['tokenHash'] ?? ''), $expectedHash)) {
                return ['status' => 403, 'payload' => ['ok' => false, 'error' => 'forbidden']];
            }
            $meta['ended'] = true;
            $meta['seq'] = (int)($meta['seq'] ?? 0) + 1;
            $meta['updatedAt'] = (int)round(microtime(true) * 1000);
            atomicWrite($paths['meta'], (string)json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
            return ['status' => 200, 'payload' => ['ok' => true, 'closed' => true, 'seq' => $meta['seq']]];
        });
        respond($res['status'], $res['payload']);
        break;

    default:
        respond(404, ['ok' => false, 'error' => 'unknown_action']);
}
