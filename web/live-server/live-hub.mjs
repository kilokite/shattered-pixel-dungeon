import crypto from 'node:crypto';
import { upgradeWebSocket } from './ws-core.mjs';

const ROOM_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_RECENT_EVENTS = 24;
const ROOM_IDLE_TTL_MS = 30 * 60 * 1000;
const BROADCASTER_RECONNECT_GRACE_MS = 30 * 1000;

function generateRoomId() {
  const bytes = crypto.randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i++) chars += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

function normalizeRoomId(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toUpperCase().replace(/[\s\-_]+/g, '');
  if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/.test(clean)) return null;
  return `${clean.slice(0, 4)}-${clean.slice(4, 8)}`;
}

/**
 * Attaches the Dual-Channel Real-Time Live Spectate WebSocket hub to an existing Node http.Server.
 *
 * Protocol v2:
 *   Text frames (JSON):
 *     Broadcaster -> Server:
 *       { t: "create" }                         -> Server replies { t: "created", room, token }
 *       { t: "resume", room, token }            -> Reclaim room after brief WS drop
 *       { t: "ev", seq, depth, branch, ... }    -> Instant micro-event (~150B), broadcast in <1ms!
 *       { t: "kf_meta", seq, depth, branch, summary } -> Metadata for the binary keyframe
 *       { t: "close" }                          -> End stream immediately
 *     Spectator -> Server:
 *       { t: "join", room }                     -> Server replies { t: "joined", ... } + cached Binary KF + tail events
 *     Ping/Pong (application RTT):
 *       { t: "ping", ts }                       -> Server replies { t: "pong", ts, now }
 *
 *   Binary frames (Opcode 0x2):
 *     Broadcaster -> Server -> Spectators (zero-copy raw Buffer relay!):
 *       Byte 0: 0x01 = gzipped keyframe JSON, 0x00 = plain UTF-8 keyframe JSON
 *       Bytes 1..N: payload bytes
 */
export function attachLiveWsServer(httpServer, options = {}) {
  const wsPath = options.path || '/ws/live';
  const rooms = new Map(); // roomId -> Room

  function broadcastJson(room, obj, excludeConn = null) {
    const text = JSON.stringify(obj);
    for (const viewer of room.viewers) {
      if (viewer !== excludeConn && !viewer.closed) {
        viewer.sendText(text);
      }
    }
  }

  function broadcastBinary(room, buf) {
    for (const viewer of room.viewers) {
      if (!viewer.closed) {
        viewer.sendBinary(buf);
      }
    }
  }

  function notifyViewerCount(room) {
    const count = room.viewers.size;
    const msg = JSON.stringify({ t: 'viewers', count });
    if (room.broadcaster && !room.broadcaster.closed) {
      room.broadcaster.sendText(msg);
    }
    for (const v of room.viewers) {
      if (!v.closed) v.sendText(msg);
    }
  }

  function endRoom(room, reason = 'ended') {
    if (room.ended) return;
    room.ended = true;
    room.updatedAt = Date.now();
    if (room.disconnectTimer) {
      clearTimeout(room.disconnectTimer);
      room.disconnectTimer = null;
    }
    broadcastJson(room, { t: 'ended', room: room.roomId, reason });
  }

  // Heartbeat + stale room GC every 20s
  const gcInterval = setInterval(() => {
    const now = Date.now();
    for (const [rid, room] of rooms.entries()) {
      // Ping active connections
      if (room.broadcaster && !room.broadcaster.closed) {
        if (!room.broadcaster.alive) {
          room.broadcaster.close(1001, 'Ping timeout');
        } else {
          room.broadcaster.alive = false;
          room.broadcaster.ping();
        }
      }
      for (const v of [...room.viewers]) {
        if (v.closed || !v.alive) {
          room.viewers.delete(v);
          if (!v.closed) v.close(1001, 'Ping timeout');
        } else {
          v.alive = false;
          v.ping();
        }
      }
      // Reap dead/expired rooms
      if (now - room.updatedAt > ROOM_IDLE_TTL_MS && room.viewers.size === 0 && (!room.broadcaster || room.broadcaster.closed)) {
        rooms.delete(rid);
      }
    }
  }, 20000);
  if (gcInterval.unref) gcInterval.unref();

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {}
    if (pathname !== wsPath && pathname !== `${wsPath}/`) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const conn = upgradeWebSocket(req, socket, head, MAX_PAYLOAD_BYTES);
    if (!conn) return;

    let role = null; // 'broadcaster' | 'spectator'
    let boundRoom = null;

    conn.on('message', (data, isBinary) => {
      if (isBinary) {
        // Binary frame from broadcaster = Gzipped or raw Keyframe snapshot!
        if (role !== 'broadcaster' || !boundRoom || boundRoom.ended) return;
        if (data.length < 2) return;
        boundRoom.kfSeq += 1;
        boundRoom.seq = Math.max(boundRoom.seq + 1, boundRoom.kfSeq);
        boundRoom.updatedAt = Date.now();
        boundRoom.latestKfBuffer = data;
        boundRoom.latestKfSeq = boundRoom.seq;
        // Trim events strictly older than this authoritative keyframe
        boundRoom.recentEvents = [];
        // Zero-copy fan-out to all spectators!
        broadcastBinary(boundRoom, data);
        conn.sendJson({ t: 'ack', kind: 'kf', seq: boundRoom.seq, viewers: boundRoom.viewers.size, size: data.length });
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        conn.sendJson({ t: 'error', code: 'invalid_json' });
        return;
      }
      if (!msg || typeof msg.t !== 'string') return;

      if (msg.t === 'ping') {
        conn.sendJson({ t: 'pong', ts: Number(msg.ts || 0), now: Date.now() });
        return;
      }

      if (msg.t === 'create') {
        // Clean up any previous binding on this socket
        if (role === 'spectator' && boundRoom) {
          boundRoom.viewers.delete(conn);
          notifyViewerCount(boundRoom);
        }
        let roomId = null;
        for (let i = 0; i < 8; i++) {
          const cand = generateRoomId();
          if (!rooms.has(cand)) {
            roomId = cand;
            break;
          }
        }
        if (!roomId) {
          conn.sendJson({ t: 'error', code: 'room_gen_failed' });
          return;
        }
        const token = crypto.randomBytes(16).toString('hex');
        const isPublic = msg.public !== false;
        const title = typeof msg.title === 'string' ? msg.title.trim().slice(0, 24) : '';
        const room = {
          roomId,
          token,
          isPublic,
          title,
          broadcaster: conn,
          viewers: new Set(),
          createdAt: Date.now(),
          updatedAt: Date.now(),
          seq: 0,
          kfSeq: 0,
          latestKfSeq: 0,
          latestKfBuffer: null,
          summary: {},
          depth: 0,
          branch: 0,
          recentEvents: [],
          ended: false,
          disconnectTimer: null,
        };
        rooms.set(roomId, room);
        role = 'broadcaster';
        boundRoom = room;
        conn.sendJson({ t: 'created', room: roomId, token, public: isPublic, title, createdAt: room.createdAt });
        return;
      }

      if (msg.t === 'list') {
        conn.sendJson({ t: 'rooms', rooms: getPublicRooms() });
        return;
      }

      if (msg.t === 'resume') {
        const rid = normalizeRoomId(msg.room);
        const room = rid ? rooms.get(rid) : null;
        if (!room || room.ended || !msg.token || msg.token !== room.token) {
          conn.sendJson({ t: 'error', code: 'resume_failed' });
          return;
        }
        if (room.disconnectTimer) {
          clearTimeout(room.disconnectTimer);
          room.disconnectTimer = null;
        }
        if (room.broadcaster && room.broadcaster !== conn && !room.broadcaster.closed) {
          room.broadcaster.close(1000, 'Replaced');
        }
        room.broadcaster = conn;
        room.updatedAt = Date.now();
        role = 'broadcaster';
        boundRoom = room;
        conn.sendJson({ t: 'resumed', room: rid, seq: room.seq, viewers: room.viewers.size });
        return;
      }

      if (msg.t === 'kf_meta') {
        if (role !== 'broadcaster' || !boundRoom || boundRoom.ended) return;
        if (msg.summary && typeof msg.summary === 'object') {
          boundRoom.summary = msg.summary;
          if (typeof msg.summary.depth === 'number') boundRoom.depth = msg.summary.depth;
          if (typeof msg.summary.branch === 'number') boundRoom.branch = msg.summary.branch;
        }
        boundRoom.updatedAt = Date.now();
        return;
      }

      if (msg.t === 'ev') {
        if (role !== 'broadcaster' || !boundRoom || boundRoom.ended) return;
        boundRoom.seq += 1;
        boundRoom.updatedAt = Date.now();
        msg.seq = boundRoom.seq;
        if (msg.hero && typeof msg.hero === 'object') {
          boundRoom.summary = {
            ...boundRoom.summary,
            hp: msg.hero.hp,
            ht: msg.hero.ht,
            heroLvl: msg.hero.lvl,
            depth: typeof msg.depth === 'number' ? msg.depth : boundRoom.depth,
            branch: typeof msg.branch === 'number' ? msg.branch : boundRoom.branch,
            alive: msg.hero.alive,
          };
        }
        const rawOut = JSON.stringify(msg);
        boundRoom.recentEvents.push(rawOut);
        if (boundRoom.recentEvents.length > MAX_RECENT_EVENTS) {
          boundRoom.recentEvents.shift();
        }
        // Immediate fan-out (<1ms in-memory!)
        for (const v of boundRoom.viewers) {
          if (!v.closed) v.sendText(rawOut);
        }
        return;
      }

      if (msg.t === 'close') {
        if (role !== 'broadcaster' || !boundRoom) return;
        endRoom(boundRoom, 'broadcaster_closed');
        conn.sendJson({ t: 'closed', room: boundRoom.roomId });
        role = null;
        boundRoom = null;
        return;
      }

      if (msg.t === 'join') {
        const rid = normalizeRoomId(msg.room);
        if (!rid) {
          conn.sendJson({ t: 'error', code: 'invalid_room' });
          return;
        }
        const room = rooms.get(rid);
        if (!room) {
          conn.sendJson({ t: 'error', code: 'room_not_found' });
          return;
        }
        if (role === 'spectator' && boundRoom && boundRoom !== room) {
          boundRoom.viewers.delete(conn);
          notifyViewerCount(boundRoom);
        }
        role = 'spectator';
        boundRoom = room;
        room.viewers.add(conn);

        conn.sendJson({
          t: 'joined',
          room: rid,
          title: room.title || '',
          seq: room.seq,
          viewers: room.viewers.size,
          ended: room.ended,
          summary: room.summary,
        });

        // Instant Late-Join catch-up: cached binary keyframe + any subsequent micro-events!
        if (room.latestKfBuffer) {
          conn.sendBinary(room.latestKfBuffer);
        }
        for (const evRaw of room.recentEvents) {
          conn.sendText(evRaw);
        }
        if (room.ended) {
          conn.sendJson({ t: 'ended', room: rid, reason: 'ended' });
        }
        notifyViewerCount(room);
        return;
      }
    });

    conn.on('close', () => {
      if (!boundRoom) return;
      if (role === 'spectator') {
        boundRoom.viewers.delete(conn);
        notifyViewerCount(boundRoom);
      } else if (role === 'broadcaster' && boundRoom.broadcaster === conn && !boundRoom.ended) {
        // Give broadcaster 30s grace window to reconnect on network blip
        const roomRef = boundRoom;
        roomRef.disconnectTimer = setTimeout(() => {
          if (roomRef.broadcaster === conn && !roomRef.ended) {
            endRoom(roomRef, 'broadcaster_disconnected');
          }
        }, BROADCASTER_RECONNECT_GRACE_MS);
      }
      boundRoom = null;
      role = null;
    });
  });

  function getPublicRooms() {
    const now = Date.now();
    const list = [];
    for (const room of rooms.values()) {
      if (!room.isPublic || room.ended) continue;
      // Show rooms with active broadcaster (or brief grace window) and initial snapshot ready (or just created)
      const hasBroadcaster = (room.broadcaster && !room.broadcaster.closed) || room.disconnectTimer != null;
      if (!hasBroadcaster) continue;
      if (!room.latestKfBuffer && (now - room.createdAt) > 5000) continue;
      list.push({
        room: room.roomId,
        title: room.title || '',
        viewers: room.viewers.size,
        createdAt: room.createdAt,
        updatedAt: room.updatedAt,
        summary: room.summary || {},
      });
    }
    list.sort((a, b) => (b.viewers - a.viewers) || (b.updatedAt - a.updatedAt));
    return list.slice(0, 50);
  }

  return {
    getPublicRooms,
    getStats: () => ({
      rooms: rooms.size,
      publicRooms: getPublicRooms().length,
      viewers: [...rooms.values()].reduce((acc, r) => acc + r.viewers.size, 0),
    }),
    closeAll: () => {
      clearInterval(gcInterval);
      for (const room of rooms.values()) {
        if (room.broadcaster) room.broadcaster.close(1001, 'Server shutdown');
        for (const v of room.viewers) v.close(1001, 'Server shutdown');
      }
      rooms.clear();
    },
  };
}
