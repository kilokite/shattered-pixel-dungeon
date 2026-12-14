# Shattered Pixel Dungeon Web — PHP 实时观战中继后端

零数据库、零常驻进程（无需 Node / Redis / WebSocket 服务器），采用 **回合权威快照（Bundle）+ 轻量视觉/日志事件流 + 长轮询（Long-Poll）** 协议，支持：

- **秒级中途进房**：观众随时通过 `?watch=XXXX-XXXX` 链接进入，立即加载最新权威快照并原生渲染；
- **0% 不同步**：每回合先播放走位/攻击/施法/飘字/日志动画，再无缝原地同步最新权威状态；
- **互动只读观战**：观众可自由缩放拖动镜头、点击怪物/地形查看详情、查看主播的角色面板与背包 Build（完全只读，不触碰观众自身存档）；
- **在线观众计数 & 主播令牌鉴权**：房间码（8 位）公开分享，写入秘钥（`X-Live-Token`）哈希存储，防止伪造推流。

## 快速部署

与前端同域部署时，直接把 `web/build/dist/unified/` 上传到支持 PHP 7.4+ / 8.x 的 Web 根目录即可（该目录已内置 `api/live/`）。

1. 修改 `api/live/config.php` 中的 `pepper` 为随机长字符串；
2. 确认 PHP 进程对 `api/live/storage/` 有读写权限（推荐将该目录挂载到 `/dev/shm` 或 SSD 进一步降低延迟）；
3. **Nginx 禁止直访配置**：

```nginx
location ^~ /api/live/storage/ {
    deny all;
}
location = /api/live/config.php {
    deny all;
}
location ~ ^/api/live/.*\.php$ {
    include fastcgi_params;
    fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
    fastcgi_pass unix:/run/php/php-fpm.sock;
    fastcgi_buffering off;
}
```

## 性能优化建议

- 在 Nginx + PHP-FPM 环境下，`config.php` 默认 `long_poll_max_seconds = 4`（每 250ms 检测新回合），延迟约 **0.25~0.5 秒**。
- 若在本地用单线程 `php -S 127.0.0.1:9001 -t web/live-api` 测试，建议设置环境变量 `SHPD_LIVE_POLL_MAX=0` 避免单线程阻塞其他请求。
