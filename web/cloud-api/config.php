<?php
declare(strict_types=1);

/**
 * Shattered Pixel Dungeon Web - Cloud Save API Configuration
 *
 * 生产环境部署建议：
 * 1. 修改 pepper 为随机长字符串（或通过环境变量 SHPD_CLOUD_PEPPER 注入）；
 * 2. 若与前端同域部署，保持 cors_origin 为 '' 或设为你的前端域名（如 https://game.example.com）；
 * 3. 确保 storage_dir 目录对 PHP 进程可写，且禁止通过 HTTP 直接访问该目录。
 */
return [
    // 存档存储目录（默认位于当前目录下的 storage/，也可移至网站根目录之外更安全）
    'storage_dir' => getenv('SHPD_CLOUD_STORAGE') ?: (__DIR__ . '/storage'),

    // 同步码服务端哈希盐（仅用于 SHA-256 映射存储文件名，修改后已有同步码将无法匹配旧文件）
    'pepper' => getenv('SHPD_CLOUD_PEPPER') ?: 'change-this-to-a-random-secret-pepper-in-production',

    // 单份存档上传最大体积（字节，默认 4 MB，足够 6 个满进度存档槽）
    'max_payload_bytes' => 4 * 1024 * 1024,

    // 允许跨域的 Origin：同域部署填 ''，跨站测试可填 '*'，生产跨站建议填精确域名
    'cors_origin' => getenv('SHPD_CLOUD_CORS') !== false ? getenv('SHPD_CLOUD_CORS') : '*',

    // 简易单 IP 频率限制（防恶意刷库/穷举）
    'rate_limit_enabled' => true,
    'rate_limit_window' => 60,   // 秒
    'rate_limit_max' => 60,      // 每个窗口最多请求数
];
