# Shattered Pixel Dungeon Web — Node.js WebSocket 实时观战服务端

**零第三方 npm 依赖**（纯 Node.js 18/20/22+ 内置 `node:http` + `node:crypto`，RFC 6455 标准实现），采用 **双通道增量协议（Protocol v2）**：

- **通道 1 — 实时动作微事件（`ev`，~150–300 字节）**：英雄连走时**每迈一步**、开门/踩草地形 diff、怪物位置/血量、挥刀/施法/飘字伤害、战斗日志即时通过 WS 内存零等待广播，端到端延迟 **~20–60ms**。
- **通道 2 — Gzip 二进制权威关键帧（`kf`，~4–7 KB）**：浏览器端压缩后以 WS Binary Frame 发送，服务端**零反序列化原样内存缓存与扇出**；用于秒级中途进房（Late Join）、跨层同步与回合静止点 0% 分叉校对。

## 启动方式

无需 `npm install`，直接运行：

```bash
node web/live-server/server.mjs 8091
```

可用环境变量：
- `HOST`：监听地址（默认 `0.0.0.0`）
- `PORT`：监听端口（默认 `8091`）
- `WS_PATH`：WebSocket 路径（默认 `/ws/live`）

健康检查：`GET http://127.0.0.1:8091/health`
公开直播列表：`GET http://127.0.0.1:8091/ws/live/rooms`（前端弹窗内直接通过 WebSocket `{ t: "list" }` 拉取，无需额外代理规则）

## Nginx 反向代理配置（同域 `wss://`）

在你的站点 `server { ... }` 中增加：

```nginx
location /ws/live {
    proxy_pass http://127.0.0.1:8091;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

前端默认自动连接当前域名的 `ws(s)://<host>/ws/live`；如需独立域名部署，可在 `index.html` 中设置 `window.SHPD_LIVE_WS = 'wss://ws.example.com/ws/live'`，或在游戏内「实况观战 → 接口地址」中填写。

## 后台常驻（PM2 / systemd）

```bash
pm2 start web/live-server/server.mjs --name shpd-live-ws -- 8091
```
