import http from 'node:http';
import { attachLiveWsServer } from './live-hub.mjs';

const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || process.argv[2] || 8091);
const wsPath = process.env.WS_PATH || '/ws/live';

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health' || url === '/ws/live/health') {
    const stats = hub.getStats();
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({ ok: true, service: 'shpd-live-ws', ...stats, time: Date.now() }));
    return;
  }
  if (url === '/rooms' || url === '/ws/live/rooms') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({ ok: true, rooms: hub.getPublicRooms(), time: Date.now() }));
    return;
  }
  res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Upgrade Required: connect via WebSocket at ' + wsPath + '\n');
});

const hub = attachLiveWsServer(server, { path: wsPath });

server.listen(port, host, () => {
  console.log(`Shattered Pixel Dungeon Live WebSocket server listening on ws://${host}:${port}${wsPath}`);
});
