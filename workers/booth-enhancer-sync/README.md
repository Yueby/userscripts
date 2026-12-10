# Booth Enhancer 同步服务

同步服务使用 Cloudflare Worker 和 SQLite Durable Objects，可以部署在 Workers Free 计划上。

1. 在本目录安装依赖并登录 Cloudflare。

   ```sh
   npm install
   npx wrangler login
   ```

2. 一键部署，完成后打开命令输出中的 Worker 地址。

   ```sh
   npx wrangler deploy
   ```

3. 建议设置管理员密钥，限制谁能创建房间。

   ```sh
   npx wrangler secret put ADMIN_SECRET
   ```

   如需从中国大陆直接访问，建议在 Cloudflare 控制台的 Worker 设置中绑定自定义域名，并使用该域名打开部署页面。

4. 在部署页面创建房间，将页面生成的房主连接码粘贴到 Booth Enhancer 的同步设置中。邀请协作者时，请在插件中创建编辑成员，并将生成的协作者邀请码发给对方。请妥善保管房主连接码。
