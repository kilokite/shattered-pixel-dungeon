import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { attachLiveWsServer } from './live-server/live-hub.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootArg = process.argv[2];
const port = Number(process.env.PORT || process.argv[3] || 8080);

const defaultDirs = [
  path.join(__dirname, 'build', 'dist', 'unified'),
  path.join(__dirname, 'build', 'dist', 'wasm', 'webapp'),
  path.join(__dirname, 'build', 'dist', 'js', 'webapp'),
];

const distDir = rootArg
  ? path.resolve(rootArg)
  : defaultDirs.find((d) => fs.existsSync(path.join(d, 'index.html'))) || defaultDirs[0];

// Local dev storage for protocol-compatible /api/cloud/index.php testing when PHP isn't installed locally
const devCloudStorageDir = path.join(__dirname, 'build', 'dev-cloud-storage');
const DEV_CLOUD_PEPPER = 'local-dev-pepper';
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_CLOUD_BYTES = 4 * 1024 * 1024;

function normalizeSyncCode(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toUpperCase().replace(/[\s\-_]+/g, '');
  if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{16}$/.test(clean)) return null;
  return `${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}`;
}

function generateSyncCode() {
  const bytes = crypto.randomBytes(16);
  let chars = '';
  for (let i = 0; i < 16; i++) {
    chars += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}

function getSlotPaths(code) {
  const hash = crypto.createHash('sha256').update(`${DEV_CLOUD_PEPPER}|${code}`).digest('hex');
  const subDir = path.join(devCloudStorageDir, 'saves', hash.slice(0, 2));
  fs.mkdirSync(subDir, { recursive: true });
  const base = path.join(subDir, hash);
  return { meta: `${base}.meta.json`, data: `${base}.data.gz` };
}

function respondJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Content-Encoding, X-Sync-Code',
  });
  res.end(body);
}

function readReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_CLOUD_BYTES) {
        reject(Object.assign(new Error('payload_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleDevCloudApi(req, res, parsedUrl) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Content-Encoding, X-Sync-Code',
    });
    res.end();
    return;
  }

  // Optional: proxy to a real `php -S` backend if CLOUD_PHP_URL is configured
  if (process.env.CLOUD_PHP_URL) {
    try {
      const target = new URL(parsedUrl.search, process.env.CLOUD_PHP_URL);
      const rawBody = req.method === 'POST' ? await readReqBody(req) : undefined;
      const proxyRes = await fetch(target, {
        method: req.method,
        headers: {
          ...(req.headers['content-type'] ? { 'Content-Type': req.headers['content-type'] } : {}),
          ...(req.headers['x-sync-code'] ? { 'X-Sync-Code': req.headers['x-sync-code'] } : {}),
        },
        body: rawBody,
      });
      const text = await proxyRes.text();
      res.writeHead(proxyRes.status, {
        'Content-Type': proxyRes.headers.get('content-type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(text);
    } catch (e) {
      respondJson(res, 502, { ok: false, error: 'proxy_failed', message: String(e.message || e) });
    }
    return;
  }

  const action = (parsedUrl.searchParams.get('action') || '').toLowerCase();
  const code = normalizeSyncCode(String(req.headers['x-sync-code'] || parsedUrl.searchParams.get('code') || ''));

  if (action === '' || action === 'health') {
    respondJson(res, 200, { ok: true, service: 'shpd-cloud-save-dev', mode: 'node-dev', time: Date.now() });
    return;
  }

  if (action === 'create') {
    if (req.method !== 'POST') return respondJson(res, 405, { ok: false, error: 'method_not_allowed' });
    let body = {};
    try {
      const buf = await readReqBody(req);
      body = buf.length ? JSON.parse(buf.toString('utf8')) : {};
    } catch (e) {
      return respondJson(res, e.status || 400, { ok: false, error: 'invalid_json' });
    }
    const newCode = generateSyncCode();
    const paths = getSlotPaths(newCode);
    const snapshot = body.snapshot || { version: 1, files: {}, prefs: {} };
    const encoded = JSON.stringify(snapshot);
    const gz = zlib.gzipSync(encoded, { level: 6 });
    const nowMs = Date.now();
    const meta = {
      rev: 1,
      createdAt: nowMs,
      updatedAt: nowMs,
      size: gz.length,
      rawSize: Buffer.byteLength(encoded),
      hash: crypto.createHash('sha256').update(encoded).digest('hex'),
      summary: body.summary || {},
    };
    fs.writeFileSync(paths.data, gz);
    fs.writeFileSync(paths.meta, JSON.stringify(meta));
    return respondJson(res, 200, {
      ok: true,
      code: newCode,
      rev: meta.rev,
      updatedAt: meta.updatedAt,
      size: meta.size,
      hash: meta.hash,
      summary: meta.summary,
    });
  }

  if (!code) {
    return respondJson(res, 400, { ok: false, error: 'invalid_code', message: 'Sync code format must be XXXX-XXXX-XXXX-XXXX' });
  }
  const paths = getSlotPaths(code);
  const readMeta = () => (fs.existsSync(paths.meta) ? JSON.parse(fs.readFileSync(paths.meta, 'utf8')) : null);

  if (action === 'meta') {
    if (req.method !== 'GET') return respondJson(res, 405, { ok: false, error: 'method_not_allowed' });
    const meta = readMeta();
    if (!meta) return respondJson(res, 404, { ok: false, error: 'not_found', exists: false });
    return respondJson(res, 200, {
      ok: true,
      exists: true,
      rev: meta.rev,
      updatedAt: meta.updatedAt,
      size: meta.size,
      hash: meta.hash,
      summary: meta.summary || {},
    });
  }

  if (action === 'pull') {
    if (req.method !== 'GET') return respondJson(res, 405, { ok: false, error: 'method_not_allowed' });
    const meta = readMeta();
    if (!meta || !fs.existsSync(paths.data)) {
      return respondJson(res, 404, { ok: false, error: 'not_found', exists: false });
    }
    const snapshot = JSON.parse(zlib.gunzipSync(fs.readFileSync(paths.data)).toString('utf8'));
    return respondJson(res, 200, {
      ok: true,
      rev: meta.rev,
      updatedAt: meta.updatedAt,
      size: meta.size,
      hash: meta.hash,
      summary: meta.summary || {},
      snapshot,
    });
  }

  if (action === 'push') {
    if (req.method !== 'POST') return respondJson(res, 405, { ok: false, error: 'method_not_allowed' });
    let body = {};
    try {
      const buf = await readReqBody(req);
      body = buf.length ? JSON.parse(buf.toString('utf8')) : {};
    } catch (e) {
      return respondJson(res, e.status || 400, { ok: false, error: 'invalid_json' });
    }
    if (!body.snapshot || typeof body.snapshot.files !== 'object') {
      return respondJson(res, 400, { ok: false, error: 'invalid_snapshot' });
    }
    const baseRev = Number(body.baseRev || 0);
    const force = Boolean(body.force);
    const encoded = JSON.stringify(body.snapshot);
    const newHash = crypto.createHash('sha256').update(encoded).digest('hex');
    const existing = readMeta();
    const nowMs = Date.now();

    if (existing) {
      if (existing.hash === newHash) {
        return respondJson(res, 200, {
          ok: true,
          unchanged: true,
          rev: existing.rev,
          updatedAt: existing.updatedAt,
          size: existing.size,
          hash: existing.hash,
          summary: existing.summary || body.summary || {},
        });
      }
      if (!force && existing.rev > baseRev) {
        return respondJson(res, 409, {
          ok: false,
          error: 'conflict',
          rev: existing.rev,
          updatedAt: existing.updatedAt,
          size: existing.size,
          hash: existing.hash,
          summary: existing.summary || {},
        });
      }
    }

    const gz = zlib.gzipSync(encoded, { level: 6 });
    const nextRev = existing ? existing.rev + 1 : 1;
    const meta = {
      rev: nextRev,
      createdAt: existing ? existing.createdAt : nowMs,
      updatedAt: nowMs,
      size: gz.length,
      rawSize: Buffer.byteLength(encoded),
      hash: newHash,
      summary: body.summary || {},
    };
    fs.writeFileSync(paths.data, gz);
    fs.writeFileSync(paths.meta, JSON.stringify(meta));
    return respondJson(res, 200, {
      ok: true,
      rev: meta.rev,
      updatedAt: meta.updatedAt,
      size: meta.size,
      hash: meta.hash,
      summary: meta.summary,
    });
  }

  if (action === 'delete') {
    if (req.method !== 'POST') return respondJson(res, 405, { ok: false, error: 'method_not_allowed' });
    if (fs.existsSync(paths.meta)) fs.unlinkSync(paths.meta);
    if (fs.existsSync(paths.data)) fs.unlinkSync(paths.data);
    return respondJson(res, 200, { ok: true, deleted: true });
  }

  respondJson(res, 404, { ok: false, error: 'unknown_action' });
}

// ==================== Local Dev Live Spectate Relay (/api/live/index.php) ====================

const liveRooms = new Map(); // roomId -> { roomId, tokenHash, seq, ended, updatedAt, summary, recentFrames, snapshot, viewers: Map<vid, ts>, waiters: Set<fn> }
const LIVE_PEPPER = 'local-dev-live-pepper';
const LIVE_VIEWER_TTL_MS = 25000;
const LIVE_MAX_HISTORY = 12;

function normalizeRoomId(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toUpperCase().replace(/[\s\-_]+/g, '');
  if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/.test(clean)) return null;
  return `${clean.slice(0, 4)}-${clean.slice(4, 8)}`;
}

function generateRoomId() {
  const bytes = crypto.randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i++) chars += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

function hashLiveToken(roomId, token) {
  return crypto.createHash('sha256').update(`${LIVE_PEPPER}|${roomId}|${token}`).digest('hex');
}

function countLiveViewers(room, vid) {
  const now = Date.now();
  for (const [k, ts] of room.viewers.entries()) {
    if (now - ts > LIVE_VIEWER_TTL_MS) room.viewers.delete(k);
  }
  if (vid) room.viewers.set(vid, now);
  return room.viewers.size;
}

function wakeLiveWaiters(room) {
  for (const fn of room.waiters) {
    try { fn(); } catch {}
  }
  room.waiters.clear();
}

function respondLiveJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Content-Encoding, X-Live-Token',
  });
  res.end(body);
}

async function handleDevLiveApi(req, res, parsedUrl) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Content-Encoding, X-Live-Token',
    });
    res.end();
    return;
  }

  if (process.env.LIVE_PHP_URL) {
    try {
      const target = new URL(parsedUrl.search, process.env.LIVE_PHP_URL);
      const rawBody = req.method === 'POST' ? await readReqBody(req) : undefined;
      const proxyRes = await fetch(target, {
        method: req.method,
        headers: {
          ...(req.headers['content-type'] ? { 'Content-Type': req.headers['content-type'] } : {}),
          ...(req.headers['x-live-token'] ? { 'X-Live-Token': req.headers['x-live-token'] } : {}),
        },
        body: rawBody,
      });
      const text = await proxyRes.text();
      res.writeHead(proxyRes.status, {
        'Content-Type': proxyRes.headers.get('content-type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(text);
    } catch (e) {
      respondLiveJson(res, 502, { ok: false, error: 'proxy_failed', message: String(e.message || e) });
    }
    return;
  }

  const action = (parsedUrl.searchParams.get('action') || '').toLowerCase();

  if (action === '' || action === 'health') {
    return respondLiveJson(res, 200, { ok: true, service: 'shpd-live-spectate-dev', mode: 'node-dev', time: Date.now() });
  }

  if (action === 'create') {
    if (req.method !== 'POST') return respondLiveJson(res, 405, { ok: false, error: 'method_not_allowed' });
    let body = {};
    try {
      const buf = await readReqBody(req);
      body = buf.length ? JSON.parse(buf.toString('utf8')) : {};
    } catch (e) {
      return respondLiveJson(res, e.status || 400, { ok: false, error: 'invalid_json' });
    }
    const roomId = generateRoomId();
    const token = crypto.randomBytes(16).toString('hex');
    const nowMs = Date.now();
    const hasSnap = !!(body.snapshot && body.snapshot.game && body.snapshot.level);
    const room = {
      roomId,
      tokenHash: hashLiveToken(roomId, token),
      createdAt: nowMs,
      updatedAt: nowMs,
      seq: hasSnap ? 1 : 0,
      ended: false,
      summary: body.summary || {},
      recentFrames: hasSnap ? [{ seq: 1, events: body.events || [], logs: body.logs || [] }] : [],
      snapshot: hasSnap ? { game: String(body.snapshot.game), level: String(body.snapshot.level) } : null,
      viewers: new Map(),
      waiters: new Set(),
    };
    liveRooms.set(roomId, room);
    return respondLiveJson(res, 200, { ok: true, roomId, token, seq: room.seq, createdAt: nowMs });
  }

  const roomId = normalizeRoomId(parsedUrl.searchParams.get('room') || '');
  if (!roomId) return respondLiveJson(res, 400, { ok: false, error: 'invalid_room' });
  const room = liveRooms.get(roomId);

  if (action === 'push') {
    if (req.method !== 'POST') return respondLiveJson(res, 405, { ok: false, error: 'method_not_allowed' });
    if (!room) return respondLiveJson(res, 404, { ok: false, error: 'room_not_found' });
    const tok = String(req.headers['x-live-token'] || '').trim();
    if (!tok) return respondLiveJson(res, 401, { ok: false, error: 'missing_token' });
    if (hashLiveToken(roomId, tok) !== room.tokenHash) return respondLiveJson(res, 403, { ok: false, error: 'forbidden' });

    let body = {};
    try {
      const buf = await readReqBody(req);
      body = buf.length ? JSON.parse(buf.toString('utf8')) : {};
    } catch (e) {
      return respondLiveJson(res, e.status || 400, { ok: false, error: 'invalid_json' });
    }
    if (!body.snapshot || !body.snapshot.game || !body.snapshot.level) {
      return respondLiveJson(res, 400, { ok: false, error: 'invalid_snapshot' });
    }

    room.seq += 1;
    room.updatedAt = Date.now();
    room.ended = Boolean(body.ended);
    room.summary = body.summary || {};
    room.snapshot = { game: String(body.snapshot.game), level: String(body.snapshot.level) };
    room.recentFrames.push({
      seq: room.seq,
      depth: Number(room.summary.depth || 1),
      branch: Number(room.summary.branch || 0),
      events: Array.isArray(body.events) ? body.events.slice(0, 64) : [],
      logs: Array.isArray(body.logs) ? body.logs.slice(0, 32) : [],
    });
    if (room.recentFrames.length > LIVE_MAX_HISTORY) {
      room.recentFrames = room.recentFrames.slice(-LIVE_MAX_HISTORY);
    }

    const viewers = countLiveViewers(room, '');
    wakeLiveWaiters(room);
    return respondLiveJson(res, 200, { ok: true, seq: room.seq, viewers, updatedAt: room.updatedAt });
  }

  if (action === 'poll') {
    if (req.method !== 'GET') return respondLiveJson(res, 405, { ok: false, error: 'method_not_allowed' });
    if (!room) return respondLiveJson(res, 404, { ok: false, error: 'room_not_found' });

    const since = Math.max(0, Number(parsedUrl.searchParams.get('since') || 0));
    const vid = String(parsedUrl.searchParams.get('vid') || '').replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 32);
    const waitSec = Math.min(8, Math.max(0, Number(parsedUrl.searchParams.get('wait') || 4)));

    const sendPollResponse = () => {
      const viewers = countLiveViewers(room, vid);
      if (room.seq <= since) {
        return respondLiveJson(res, 200, {
          ok: true,
          changed: false,
          roomId,
          seq: room.seq,
          ended: room.ended,
          updatedAt: room.updatedAt,
          viewers,
          summary: room.summary,
        });
      }
      const frames = room.recentFrames.filter((fr) => fr.seq > since);
      return respondLiveJson(res, 200, {
        ok: true,
        changed: true,
        roomId,
        seq: room.seq,
        ended: room.ended,
        updatedAt: room.updatedAt,
        viewers,
        summary: room.summary,
        frames,
        snapshot: room.snapshot,
      });
    };

    countLiveViewers(room, vid);
    if (room.seq > since || room.ended || waitSec <= 0) {
      return sendPollResponse();
    }

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      room.waiters.delete(finish);
      if (!res.writableEnded) sendPollResponse();
    };
    const timer = setTimeout(finish, waitSec * 1000);
    room.waiters.add(finish);
    req.on('close', () => {
      done = true;
      clearTimeout(timer);
      room.waiters.delete(finish);
    });
    return;
  }

  if (action === 'close') {
    if (req.method !== 'POST') return respondLiveJson(res, 405, { ok: false, error: 'method_not_allowed' });
    if (!room) return respondLiveJson(res, 200, { ok: true, closed: true });
    const tok = String(req.headers['x-live-token'] || '').trim();
    if (!tok) return respondLiveJson(res, 401, { ok: false, error: 'missing_token' });
    if (hashLiveToken(roomId, tok) !== room.tokenHash) return respondLiveJson(res, 403, { ok: false, error: 'forbidden' });

    room.ended = true;
    room.seq += 1;
    room.updatedAt = Date.now();
    wakeLiveWaiters(room);
    return respondLiveJson(res, 200, { ok: true, closed: true, seq: room.seq });
  }

  respondLiveJson(res, 404, { ok: false, error: 'unknown_action' });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.bin': 'application/octet-stream',
};

const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.wasm', '.css', '.json', '.bin']);

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  const urlPath = parsedUrl.pathname;

  if (urlPath === '/api/cloud' || urlPath === '/api/cloud/' || urlPath === '/api/cloud/index.php') {
    handleDevCloudApi(req, res, parsedUrl);
    return;
  }
  if (urlPath === '/api/live' || urlPath === '/api/live/' || urlPath === '/api/live/index.php') {
    handleDevLiveApi(req, res, parsedUrl);
    return;
  }
  if (urlPath === '/ws/live/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, service: 'shpd-live-ws-dev', ...liveWsHub.getStats(), time: Date.now() }));
    return;
  }
  if (urlPath === '/ws/live/rooms') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, rooms: liveWsHub.getPublicRooms(), time: Date.now() }));
    return;
  }

  const relPath = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const fullPath = path.resolve(distDir, relPath);

  if (!fullPath.startsWith(path.resolve(distDir))) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    };

    if (req.method === 'HEAD') {
      headers['Content-Length'] = stat.size;
      res.writeHead(200, headers);
      res.end();
      return;
    }

    // Support HTTP Range requests for HTML5 <audio> music streaming!
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
        res.writeHead(206, {
          ...headers,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1,
        });
        fs.createReadStream(fullPath, { start, end }).pipe(res);
        return;
      }
    }

    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (COMPRESSIBLE.has(ext) && stat.size > 1024) {
      if (acceptEnc.includes('br')) {
        res.writeHead(200, { ...headers, 'Content-Encoding': 'br', 'Vary': 'Accept-Encoding' });
        fs.createReadStream(fullPath).pipe(zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })).pipe(res);
        return;
      }
      if (acceptEnc.includes('gzip')) {
        res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' });
        fs.createReadStream(fullPath).pipe(zlib.createGzip({ level: 6 })).pipe(res);
        return;
      }
    }

    headers['Content-Length'] = stat.size;
    headers['Accept-Ranges'] = 'bytes';
    res.writeHead(200, headers);
    fs.createReadStream(fullPath).pipe(res);
  });
});

const liveWsHub = attachLiveWsServer(server, { path: '/ws/live' });

server.listen(port, '127.0.0.1', () => {
  console.log(`Serving Shattered Pixel Dungeon Web from ${distDir}`);
  console.log(`Open: http://127.0.0.1:${port}/`);
  if (process.env.CLOUD_PHP_URL) {
    console.log(`Cloud Save API proxying to PHP backend: ${process.env.CLOUD_PHP_URL}`);
  } else {
    console.log(`Cloud Save API dev handler active at http://127.0.0.1:${port}/api/cloud/index.php`);
  }
  console.log(`Live Spectate WebSocket active at ws://127.0.0.1:${port}/ws/live`);
});
