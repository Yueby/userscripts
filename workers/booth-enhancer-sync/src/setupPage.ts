export function setupPage(passwordConfigured: boolean): string {
  return `<!doctype html>
<html lang="zh-Hans">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Booth Enhancer 同步服务</title>
  <style>
    body { max-width: 38rem; margin: 2rem auto; padding: 0 1rem; font: 1rem/1.6 system-ui, sans-serif; }
    code { overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <main>
    <h1>Booth Enhancer 同步服务</h1>
    <p>服务运行中。访问密码${passwordConfigured ? '已配置。' : '尚未配置。请运行 <code>npx wrangler secret put SYNC_PASSWORD</code>。'}</p>
    <h2>连接 Booth Enhancer</h2>
    <p>打开 Booth Enhancer 的同步设置，填写以下信息并连接。</p>
    <ul>
      <li>服务器 URL：本页面所在的站点地址。</li>
      <li>访问密码：部署时设置的共享密码。</li>
      <li>昵称：可选。留空时显示脱敏 IP。</li>
    </ul>
  </main>
</body>
</html>`;
}
