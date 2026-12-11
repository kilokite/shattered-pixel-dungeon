# Shattered Pixel Dungeon Web - PHP 云存档后端（同步码方案）

零外部依赖，兼容 **PHP 7.4+ / 8.x**，无需数据库（使用 `gzip` 压缩 + `flock` 文件锁 + 原子重命名落盘）。

## 目录结构

- `index.php`：全部接口入口（健康检查 / 生成同步码 / 查询元数据 / 拉取 / 上传 / 删除）
- `config.php`：存储目录、哈希盐 `pepper`、CORS 与频率限制配置
- `.htaccess`：Apache 安全防护（禁止直接访问 `config.php` 与 `storage/`）
- `storage/`：首次请求时自动创建，存放压缩后的加密哈希名存档文件

## 快速部署

### 1. 同域部署（最推荐）
将本目录放到与前端静态站同一域名下的 `/api/cloud/` 目录（例如 `/var/www/spd/api/cloud/`），前端默认就会自动请求 `./api/cloud/index.php`，无需额外配置跨域。

修改 `config.php` 中的 `pepper` 为任意随机长字符串，并确保 `storage/` 目录可写：

```bash
chmod 750 /var/www/spd/api/cloud/storage
```

### 2. Nginx 配置片段

```nginx
# 禁止直接访问云存档内部文件与配置
location ~ ^/api/cloud/(storage/|config\.php) {
    deny all;
    return 403;
}

# PHP-FPM 执行云存档 API
location ~ ^/api/cloud/.*\.php$ {
    include fastcgi_params;
    fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
    fastcgi_pass unix:/run/php/php8.2-fpm.sock; # 按实际 PHP 版本调整
}
```

### 3. 跨站部署（可选）
如果 PHP 接口部署在独立域名（如 `https://save.example.com/index.php`）：
1. 在 `config.php` 中将 `cors_origin` 设为前端域名（如 `'https://game.example.com'`）；
2. 在前端 `index.html` 中设置 `window.SHPD_CLOUD_API = 'https://save.example.com/index.php';`（或让玩家在云存档面板里自行修改地址）。

## 接口说明

同步码统一放在请求头 `X-Sync-Code: XXXX-XXXX-XXXX-XXXX`（避免进入服务器访问日志）：

- `GET  index.php?action=health`：健康检查
- `POST index.php?action=create`：生成 16 位高熵同步码（80 bit）并可选保存初始快照
- `GET  index.php?action=meta`：仅查询版本号 `rev`、更新时间与存档摘要
- `GET  index.php?action=pull`：拉取完整存档快照
- `POST index.php?action=push`：上传快照（携带 `baseRev` 做乐观锁冲突检测，冲突返回 `409`；传 `force: true` 强制覆盖）
- `POST index.php?action=delete`：删除云端存档
