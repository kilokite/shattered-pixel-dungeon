<?php
declare(strict_types=1);

/**
 * Shattered Pixel Dungeon Web - Sync-Code Cloud Save Backend (PHP 7.4+ / 8.x)
 *
 * 零外部依赖（无需 MySQL / Redis / Composer），基于原子文件写入 + flock 文件锁 + gzip 压缩存储。
 *
 * 接口列表（同步码统一通过请求头 X-Sync-Code 传递，避免泄漏到服务器访问日志）：
 *   GET  ?action=health            健康检查
 *   POST ?action=create            生成高熵同步码（XXXX-XXXX-XXXX-XXXX），可选直接写入初始快照
 *   GET  ?action=meta              查询云端存档元信息（rev / updatedAt / size / summary）
 *   GET  ?action=pull              拉取完整云端存档快照
 *   POST ?action=push              上传存档快照（带 baseRev 乐观锁冲突检测，冲突返回 409）
 *   POST ?action=delete            删除该同步码对应的云端存档
 */

$config = require __DIR__ . '/config.php';

// ==================== CORS & Common Headers ====================

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store, no-cache, must-revalidate');
header('X-Content-Type-Options: nosniff');

$corsOrigin = (string)($config['cors_origin'] ?? '');
if ($corsOrigin !== '') {
    header('Access-Control-Allow-Origin: ' . $corsOrigin);
    header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
    header('Access-Control-Allow-Headers: Content-Type, Content-Encoding, X-Sync-Code');
    header('Access-Control-Max-Age: 86400');
}

if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

// ==================== Helpers ====================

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

function initStorageProtection(string $storageDir): void
{
    ensureDir($storageDir);
    ensureDir($storageDir . '/saves');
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
    $maxReq = max(1, (int)($config['rate_limit_max'] ?? 60));
    $ipHash = hash('sha256', getClientIp());
    $rlFile = rtrim((string)$config['storage_dir'], '/\\') . '/ratelimit/' . substr($ipHash, 0, 24) . '.json';

    $fp = @fopen($rlFile, 'c+');
    if ($fp === false) {
        return; // 不因限流文件锁失败而阻断正常业务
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
            respond(429, ['ok' => false, 'error' => 'rate_limited', 'message' => 'Too many requests, please retry shortly']);
        }
    } else {
        fclose($fp);
    }
}

/**
 * 同步码字符集（32 字符，去除易混淆的 0/O/1/I），16 位 = 80 bit 熵。
 */
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function generateSyncCode(): string
{
    $alphabet = CODE_ALPHABET;
    $len = strlen($alphabet);
    $bytes = random_bytes(16);
    $chars = '';
    for ($i = 0; $i < 16; $i++) {
        $chars .= $alphabet[ord($bytes[$i]) % $len];
    }
    return substr($chars, 0, 4) . '-' . substr($chars, 4, 4) . '-' . substr($chars, 8, 4) . '-' . substr($chars, 12, 4);
}

function normalizeSyncCode(?string $raw): ?string
{
    if ($raw === null) {
        return null;
    }
    $clean = strtoupper(preg_replace('/[\s\-_]+/', '', trim($raw)) ?? '');
    if (strlen($clean) !== 16) {
        return null;
    }
    if (!preg_match('/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{16}$/', $clean)) {
        return null;
    }
    return substr($clean, 0, 4) . '-' . substr($clean, 4, 4) . '-' . substr($clean, 8, 4) . '-' . substr($clean, 12, 4);
}

function getRequestSyncCode(): ?string
{
    $headerCode = $_SERVER['HTTP_X_SYNC_CODE'] ?? null;
    if ((!is_string($headerCode) || $headerCode === '') && function_exists('getallheaders')) {
        foreach ((getallheaders() ?: []) as $k => $v) {
            if (strcasecmp((string)$k, 'X-Sync-Code') === 0 && is_string($v)) {
                $headerCode = $v;
                break;
            }
        }
    }
    if (is_string($headerCode) && $headerCode !== '') {
        return normalizeSyncCode($headerCode);
    }
    if (isset($_GET['code']) && is_string($_GET['code'])) {
        return normalizeSyncCode($_GET['code']);
    }
    return null;
}

function getSlotPaths(array $config, string $normalizedCode): array
{
    $pepper = (string)($config['pepper'] ?? '');
    $hash = hash('sha256', $pepper . '|' . $normalizedCode);
    $subDir = rtrim((string)$config['storage_dir'], '/\\') . '/saves/' . substr($hash, 0, 2);
    ensureDir($subDir);
    $base = $subDir . '/' . $hash;
    return [
        'hash' => $hash,
        'lock' => $base . '.lock',
        'meta' => $base . '.meta.json',
        'data' => $base . '.data.gz',
    ];
}

function readJsonBody(int $maxBytes): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false) {
        respond(400, ['ok' => false, 'error' => 'invalid_body', 'message' => 'Failed to read request body']);
    }
    if (strlen($raw) > $maxBytes) {
        respond(413, ['ok' => false, 'error' => 'payload_too_large', 'message' => 'Save payload exceeds limit']);
    }

    $encoding = strtolower((string)($_SERVER['HTTP_CONTENT_ENCODING'] ?? ''));
    if ($encoding === 'gzip' && $raw !== '') {
        if (!function_exists('gzdecode')) {
            respond(415, ['ok' => false, 'error' => 'gzip_unsupported', 'message' => 'PHP zlib extension is not enabled']);
        }
        $decoded = @gzdecode($raw);
        if ($decoded === false) {
            respond(400, ['ok' => false, 'error' => 'invalid_gzip', 'message' => 'Invalid gzip body']);
        }
        if (strlen($decoded) > $maxBytes) {
            respond(413, ['ok' => false, 'error' => 'payload_too_large', 'message' => 'Decoded payload exceeds limit']);
        }
        $raw = $decoded;
    }

    if (trim($raw) === '') {
        return [];
    }

    $json = json_decode($raw, true);
    if (!is_array($json)) {
        respond(400, ['ok' => false, 'error' => 'invalid_json', 'message' => 'Request body must be valid JSON']);
    }
    return $json;
}

function atomicWrite(string $path, string $bytes): void
{
    $tmp = $path . '.tmp.' . bin2hex(random_bytes(4));
    $written = @file_put_contents($tmp, $bytes, LOCK_EX);
    if ($written === false || $written !== strlen($bytes)) {
        @unlink($tmp);
        respond(500, ['ok' => false, 'error' => 'write_failed', 'message' => 'Failed to write file']);
    }
    if (!@rename($tmp, $path)) {
        // Windows 兼容兜底（Linux 上 rename 原子覆盖，Windows 旧版 PHP 偶尔需先 unlink）
        @unlink($path);
        if (!@rename($tmp, $path)) {
            @unlink($tmp);
            respond(500, ['ok' => false, 'error' => 'rename_failed', 'message' => 'Failed to commit file']);
        }
    }
}

function validateSnapshot($snapshot): void
{
    if (!is_array($snapshot)) {
        respond(400, ['ok' => false, 'error' => 'invalid_snapshot', 'message' => 'Missing snapshot object']);
    }
    if (!isset($snapshot['files']) || !is_array($snapshot['files'])) {
        respond(400, ['ok' => false, 'error' => 'invalid_snapshot', 'message' => 'Snapshot must contain files map']);
    }
    if (count($snapshot['files']) > 500) {
        respond(400, ['ok' => false, 'error' => 'too_many_files', 'message' => 'Too many files in snapshot']);
    }
    if (isset($snapshot['prefs']) && !is_array($snapshot['prefs'])) {
        respond(400, ['ok' => false, 'error' => 'invalid_snapshot', 'message' => 'Snapshot prefs must be a map']);
    }
}

function safeTrimStr(string $s, int $maxLen): string
{
    $trimmed = trim($s);
    if (function_exists('mb_substr')) {
        return mb_substr($trimmed, 0, $maxLen, 'UTF-8');
    }
    return substr($trimmed, 0, $maxLen);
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

function sanitizeSummary($summary): array
{
    if (!is_array($summary)) {
        return [];
    }
    return [
        'slotCount' => max(0, min(20, (int)($summary['slotCount'] ?? 0))),
        'fileCount' => max(0, min(500, (int)($summary['fileCount'] ?? 0))),
        'label' => safeTrimStr((string)($summary['label'] ?? ''), 120),
        'device' => safeTrimStr((string)($summary['device'] ?? ''), 64),
    ];
}

function normalizeSnapshotForJson(array $snapshot): array
{
    if (!isset($snapshot['files']) || !is_array($snapshot['files']) || count($snapshot['files']) === 0) {
        $snapshot['files'] = new stdClass();
    }
    if (!isset($snapshot['prefs']) || !is_array($snapshot['prefs']) || count($snapshot['prefs']) === 0) {
        $snapshot['prefs'] = new stdClass();
    }
    return $snapshot;
}

function formatSummaryForJson($summary)
{
    if (!is_array($summary) || count($summary) === 0) {
        return new stdClass();
    }
    return $summary;
}

function readMeta(array $paths): ?array
{
    if (!is_file($paths['meta'])) {
        return null;
    }
    $raw = @file_get_contents($paths['meta']);
    if (!is_string($raw) || $raw === '') {
        return null;
    }
    $meta = json_decode($raw, true);
    return is_array($meta) ? $meta : null;
}

function withSlotLock(array $paths, callable $fn)
{
    $fp = @fopen($paths['lock'], 'c+');
    if ($fp === false) {
        respond(500, ['ok' => false, 'error' => 'lock_failed', 'message' => 'Cannot acquire storage lock']);
    }
    if (!@flock($fp, LOCK_EX)) {
        fclose($fp);
        respond(503, ['ok' => false, 'error' => 'lock_busy', 'message' => 'Storage busy, retry shortly']);
    }
    try {
        return $fn();
    } finally {
        flock($fp, LOCK_UN);
        fclose($fp);
    }
}

// ==================== Main Router ====================

$storageDir = rtrim((string)$config['storage_dir'], '/\\');
initStorageProtection($storageDir);
enforceRateLimit($config);

$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));
$action = strtolower(trim((string)($_GET['action'] ?? '')));

// 也支持 PATH_INFO（如 /index.php/pull 或重写后的 /pull）
if ($action === '' && !empty($_SERVER['PATH_INFO'])) {
    $action = strtolower(trim((string)$_SERVER['PATH_INFO'], '/'));
}

$maxBytes = (int)($config['max_payload_bytes'] ?? (4 * 1024 * 1024));

switch ($action) {
    case 'health':
    case '':
        respond(200, [
            'ok' => true,
            'service' => 'shpd-cloud-save',
            'php' => PHP_VERSION,
            'time' => time() * 1000,
        ]);
        break;

    case 'create':
        if ($method !== 'POST') {
            respond(405, ['ok' => false, 'error' => 'method_not_allowed']);
        }
        $body = readJsonBody($maxBytes);

        // 生成唯一同步码（理论上 80 bit 不会碰撞，仍做存在检查）
        $code = null;
        $paths = null;
        for ($attempt = 0; $attempt < 5; $attempt++) {
            $candidate = generateSyncCode();
            $candPaths = getSlotPaths($config, $candidate);
            if (!file_exists($candPaths['meta'])) {
                $code = $candidate;
                $paths = $candPaths;
                break;
            }
        }
        if ($code === null || $paths === null) {
            respond(500, ['ok' => false, 'error' => 'code_gen_failed']);
        }

        $nowMs = (int)round(microtime(true) * 1000);
        $hasSnapshot = isset($body['snapshot']);
        $snapshot = $hasSnapshot ? $body['snapshot'] : ['version' => 1, 'files' => [], 'prefs' => []];
        if ($hasSnapshot) {
            validateSnapshot($snapshot);
        }
        $snapshot = normalizeSnapshotForJson($snapshot);
        $summary = sanitizeSummary($body['summary'] ?? []);
        $encoded = json_encode($snapshot, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        if (!is_string($encoded)) {
            respond(400, ['ok' => false, 'error' => 'encode_failed']);
        }
        $gz = compressData($encoded);

        $meta = [
            'rev' => 1,
            'createdAt' => $nowMs,
            'updatedAt' => $nowMs,
            'size' => strlen($gz),
            'rawSize' => strlen($encoded),
            'hash' => hash('sha256', $encoded),
            'summary' => $summary,
        ];

        withSlotLock($paths, function () use ($paths, $gz, $meta): void {
            atomicWrite($paths['data'], $gz);
            atomicWrite($paths['meta'], (string)json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        });

        respond(200, [
            'ok' => true,
            'code' => $code,
            'rev' => $meta['rev'],
            'updatedAt' => $meta['updatedAt'],
            'size' => $meta['size'],
            'hash' => $meta['hash'],
            'summary' => formatSummaryForJson($meta['summary']),
        ]);
        break;

    case 'meta':
        if ($method !== 'GET') {
            respond(405, ['ok' => false, 'error' => 'method_not_allowed']);
        }
        $code = getRequestSyncCode();
        if ($code === null) {
            respond(400, ['ok' => false, 'error' => 'invalid_code', 'message' => 'Sync code format must be XXXX-XXXX-XXXX-XXXX']);
        }
        $paths = getSlotPaths($config, $code);
        $meta = readMeta($paths);
        if ($meta === null) {
            respond(404, ['ok' => false, 'error' => 'not_found', 'exists' => false]);
        }
        respond(200, [
            'ok' => true,
            'exists' => true,
            'rev' => (int)($meta['rev'] ?? 1),
            'updatedAt' => (int)($meta['updatedAt'] ?? 0),
            'size' => (int)($meta['size'] ?? 0),
            'hash' => (string)($meta['hash'] ?? ''),
            'summary' => formatSummaryForJson($meta['summary'] ?? []),
        ]);
        break;

    case 'pull':
        if ($method !== 'GET') {
            respond(405, ['ok' => false, 'error' => 'method_not_allowed']);
        }
        $code = getRequestSyncCode();
        if ($code === null) {
            respond(400, ['ok' => false, 'error' => 'invalid_code', 'message' => 'Sync code format must be XXXX-XXXX-XXXX-XXXX']);
        }
        $paths = getSlotPaths($config, $code);
        $result = withSlotLock($paths, function () use ($paths) {
            $meta = readMeta($paths);
            if ($meta === null || !is_file($paths['data'])) {
                return null;
            }
            $gz = @file_get_contents($paths['data']);
            if (!is_string($gz)) {
                return false;
            }
            $raw = decompressData($gz);
            if ($raw === false) {
                return false;
            }
            $snapshot = json_decode($raw, true);
            if (!is_array($snapshot)) {
                return false;
            }
            $snapshot = normalizeSnapshotForJson($snapshot);
            return ['meta' => $meta, 'snapshot' => $snapshot];
        });

        if ($result === null) {
            respond(404, ['ok' => false, 'error' => 'not_found', 'exists' => false]);
        }
        if ($result === false) {
            respond(500, ['ok' => false, 'error' => 'corrupted_data']);
        }

        $meta = $result['meta'];
        respond(200, [
            'ok' => true,
            'rev' => (int)($meta['rev'] ?? 1),
            'updatedAt' => (int)($meta['updatedAt'] ?? 0),
            'size' => (int)($meta['size'] ?? 0),
            'hash' => (string)($meta['hash'] ?? ''),
            'summary' => formatSummaryForJson($meta['summary'] ?? []),
            'snapshot' => $result['snapshot'],
        ]);
        break;

    case 'push':
        if ($method !== 'POST') {
            respond(405, ['ok' => false, 'error' => 'method_not_allowed']);
        }
        $code = getRequestSyncCode();
        if ($code === null) {
            respond(400, ['ok' => false, 'error' => 'invalid_code', 'message' => 'Sync code format must be XXXX-XXXX-XXXX-XXXX']);
        }
        $body = readJsonBody($maxBytes);
        $snapshot = $body['snapshot'] ?? null;
        validateSnapshot($snapshot);
        $snapshot = normalizeSnapshotForJson($snapshot);

        $baseRev = isset($body['baseRev']) ? (int)$body['baseRev'] : 0;
        $force = !empty($body['force']);
        $summary = sanitizeSummary($body['summary'] ?? []);

        $encoded = json_encode($snapshot, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        if (!is_string($encoded)) {
            respond(400, ['ok' => false, 'error' => 'encode_failed']);
        }
        $newHash = hash('sha256', $encoded);
        $gz = compressData($encoded);

        $paths = getSlotPaths($config, $code);
        $outcome = withSlotLock($paths, function () use ($paths, $baseRev, $force, $summary, $gz, $encoded, $newHash) {
            $existing = readMeta($paths);
            $nowMs = (int)round(microtime(true) * 1000);

            if ($existing !== null) {
                $curRev = (int)($existing['rev'] ?? 1);
                $curHash = (string)($existing['hash'] ?? '');

                // 内容完全一致时直接返回成功，不递增版本号
                if ($curHash === $newHash) {
                    return [
                        'status' => 200,
                        'payload' => [
                            'ok' => true,
                            'unchanged' => true,
                            'rev' => $curRev,
                            'updatedAt' => (int)($existing['updatedAt'] ?? $nowMs),
                            'size' => (int)($existing['size'] ?? strlen($gz)),
                            'hash' => $curHash,
                            'summary' => formatSummaryForJson($existing['summary'] ?? $summary),
                        ],
                    ];
                }

                // 乐观锁冲突检测：云端已被其他设备更新且非强制覆盖
                if (!$force && $curRev > $baseRev) {
                    return [
                        'status' => 409,
                        'payload' => [
                            'ok' => false,
                            'error' => 'conflict',
                            'rev' => $curRev,
                            'updatedAt' => (int)($existing['updatedAt'] ?? 0),
                            'size' => (int)($existing['size'] ?? 0),
                            'hash' => $curHash,
                            'summary' => formatSummaryForJson($existing['summary'] ?? []),
                        ],
                    ];
                }

                $nextRev = $curRev + 1;
                $createdAt = (int)($existing['createdAt'] ?? $nowMs);
            } else {
                $nextRev = 1;
                $createdAt = $nowMs;
            }

            $meta = [
                'rev' => $nextRev,
                'createdAt' => $createdAt,
                'updatedAt' => $nowMs,
                'size' => strlen($gz),
                'rawSize' => strlen($encoded),
                'hash' => $newHash,
                'summary' => $summary,
            ];

            atomicWrite($paths['data'], $gz);
            atomicWrite($paths['meta'], (string)json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));

            return [
                'status' => 200,
                'payload' => [
                    'ok' => true,
                    'rev' => $nextRev,
                    'updatedAt' => $nowMs,
                    'size' => $meta['size'],
                    'hash' => $newHash,
                    'summary' => formatSummaryForJson($summary),
                ],
            ];
        });

        respond($outcome['status'], $outcome['payload']);
        break;

    case 'delete':
        if ($method !== 'POST') {
            respond(405, ['ok' => false, 'error' => 'method_not_allowed']);
        }
        $code = getRequestSyncCode();
        if ($code === null) {
            respond(400, ['ok' => false, 'error' => 'invalid_code']);
        }
        $paths = getSlotPaths($config, $code);
        withSlotLock($paths, function () use ($paths): void {
            if (is_file($paths['meta'])) @unlink($paths['meta']);
            if (is_file($paths['data'])) @unlink($paths['data']);
        });
        respond(200, ['ok' => true, 'deleted' => true]);
        break;

    default:
        respond(404, ['ok' => false, 'error' => 'unknown_action']);
}
