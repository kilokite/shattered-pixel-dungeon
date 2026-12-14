<?php
declare(strict_types=1);

/**
 * Shattered Pixel Dungeon Web - Live Spectating Relay API Configuration
 *
 * 零数据库/零常驻进程依赖，基于文件锁 + 短长轮询（Long-Poll）中继回合快照与视觉事件流。
 *
 * 生产环境建议：
 * 1. 修改 pepper 为随机长字符串（或通过环境变量 SHPD_LIVE_PEPPER 注入）；
 * 2. 同域部署时可将 cors_origin 设为 '' 或你的精确前端域名；
 * 3. 在 Nginx / Apache 中禁止直接通过 HTTP 访问 storage/ 目录。
 */
return [
    // 房间数据存储目录（建议放 SSD 或内存盘 /dev/shm 以获得最低延迟）
    'storage_dir' => getenv('SHPD_LIVE_STORAGE') ?: (__DIR__ . '/storage'),

    // 主播写入令牌哈希盐
    'pepper' => getenv('SHPD_LIVE_PEPPER') ?: 'change-this-live-pepper-in-production',

    // 单帧快照上传最大体积（字节，默认 2 MB）
    'max_payload_bytes' => 2 * 1024 * 1024,

    // 空闲房间自动过期时间（秒，默认 30 分钟）
    'room_ttl_seconds' => 1800,

    // 每个房间保留最近多少回合的动画/日志事件增量（防止观众轮询跨多回合漏动画）
    'max_history_frames' => 12,

    // 长轮询最长等待秒数（Nginx + PHP-FPM / Apache 下推荐 4~6 秒；若用单线程 php -S 可通过环境变量设为 0）
    'long_poll_max_seconds' => getenv('SHPD_LIVE_POLL_MAX') !== false ? (int)getenv('SHPD_LIVE_POLL_MAX') : 4,

    // 观众在线心跳超时时间（秒）
    'viewer_ttl_seconds' => 25,

    // 允许跨域的 Origin：同域填 ''，跨站测试可填 '*'，生产建议填精确域名
    'cors_origin' => getenv('SHPD_LIVE_CORS') !== false ? (string)getenv('SHPD_LIVE_CORS') : '*',

    // 单 IP 简易频率限制
    'rate_limit_enabled' => true,
    'rate_limit_window' => 60,
    'rate_limit_max' => 300,
];
