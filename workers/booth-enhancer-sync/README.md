# Booth Enhancer 同步服务

同步服务使用 Cloudflare Worker 和 SQLite Durable Object，可部署在 Workers Free 计划上。每个部署提供一个同步空间，适合个人多设备或小团队使用。

## 自行部署

在 `workers/booth-enhancer-sync` 目录运行以下命令：

1. 登录 Cloudflare：`npx wrangler login`
2. 设置共享访问密码：`npx wrangler secret put SYNC_PASSWORD`
3. 部署：`npx wrangler deploy`

在 Booth Enhancer 的同步设置中填写部署输出的服务器 URL、共享访问密码和可选昵称。昵称留空时，设备以脱敏 IP 显示。已设置的 `ADMIN_SECRET` 可作为 `SYNC_PASSWORD` 的后备值。

## 客户端连接

- HTTP 请求使用 `Authorization: Bearer <password>`，并通过 `X-Device-Id` 发送持久保存的设备 ID。设备 ID 由 4 至 64 个字母、数字、下划线或连字符组成。同一浏览器的各标签页使用同一设备 ID，并用可选的 `X-Tab-Id` 区分标签页。
- 使用 `X-Device-Name: encodeURIComponent(nickname)` 发送昵称，以便 HTTP 请求头支持中文、日文等字符。HTTP 在线状态请求和 WebSocket 的 `presence` 消息也可在 JSON 的 `name` 字段传入昵称。
- WebSocket 连接使用 `/api/ws`，通过 URL 查询参数 `password`、`deviceId` 和可选的 `name`、`tabId` 传递相同的信息。使用 `URLSearchParams` 编码查询参数。
- `POST /api/reset` 在 Bearer 认证后还需要 JSON 正文 `{ "password": "<password>" }` 确认。该操作会清空同步空间的记录、历史版本和 HTTP 在线状态。

从旧版升级时，现有 Worker 绑定和迁移配置仍适用。新版使用 `default` Durable Object，旧版房间的数据不会自动迁入该同步空间。
