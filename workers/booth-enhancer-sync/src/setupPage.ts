export function setupPage(adminSecretRequired: boolean): string {
  return `<!doctype html>
<html lang="zh-Hans">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Booth Enhancer 同步服务</title>
  <style>
    body { max-width: 38rem; margin: 2rem auto; padding: 0 1rem; font: 1rem/1.6 system-ui, sans-serif; }
    form, label, #result { display: grid; gap: .5rem; }
    form { gap: .9rem; }
    input, textarea, button { box-sizing: border-box; font: inherit; padding: .45rem .65rem; }
    button { justify-self: start; cursor: pointer; }
    textarea { width: 100%; resize: vertical; overflow-wrap: anywhere; }
    code { overflow-wrap: anywhere; }
    [hidden] { display: none !important; }
  </style>
</head>
<body>
  <main>
    <h1>Booth Enhancer 同步服务</h1>
    <p>服务运行中。创建房间${adminSecretRequired ? '需要管理员密钥' : '无需管理员密钥'}。</p>
    <h2>创建房间</h2>
    <form id="create">
      <label>房间名称 <input name="roomName" maxlength="100" required></label>
      <label>房主名称 <input name="ownerName" maxlength="100" autocomplete="nickname" required></label>
      ${adminSecretRequired ? '<label>管理员密钥 <input name="adminSecret" type="password" required></label>' : ''}
      <button type="submit">创建房间</button>
    </form>
    <p id="status" role="status"></p>
    <div id="result" hidden>
      <label>协作者邀请码（发给队友，对方自填昵称加入） <textarea id="invite" rows="3" readonly></textarea></label>
      <button id="copy-invite" type="button">复制协作者邀请码</button>
      <label>房主设备码（仅限本人导入到自己的浏览器） <textarea id="owner" rows="3" readonly></textarea></label>
      <button id="copy-owner" type="button">复制房主设备码</button>
    </div>
    <h2>自行部署</h2>
    <ol>
      <li>进入 <code>workers/booth-enhancer-sync</code>，运行 <code>npm install</code> 和 <code>npx wrangler login</code>。</li>
      <li>运行 <code>npx wrangler deploy</code>。建议用 <code>npx wrangler secret put ADMIN_SECRET</code> 限制房间创建，并绑定自定义域名。</li>
      <li>打开部署地址创建房间，在 Booth Enhancer 中粘贴房主设备码。</li>
    </ol>
  </main>
  <script>
    const form = document.querySelector('#create');
    const submit = form.querySelector('button');
    const status = document.querySelector('#status');
    const result = document.querySelector('#result');
    const invite = document.querySelector('#invite');
    const owner = document.querySelector('#owner');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      status.textContent = '正在创建房间…';
      result.hidden = true;
      invite.value = '';
      owner.value = '';
      try {
        const response = await fetch('/api/rooms', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.fromEntries(new FormData(form))),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '创建房间失败');
        invite.value = data.inviteCode;
        owner.value = data.ownerCode;
        result.hidden = false;
        form.reset();
        status.textContent = '房间已创建。';
      } catch (error) {
        status.textContent = error.message || '创建房间失败';
      } finally {
        submit.disabled = false;
      }
    });
    async function copyCode(field) {
      try {
        await navigator.clipboard.writeText(field.value);
        status.textContent = '连接码已复制。';
      } catch {
        field.focus();
        field.select();
        status.textContent = '请手动复制已选中的连接码。';
      }
    }
    document.querySelector('#copy-invite').addEventListener('click', () => copyCode(invite));
    document.querySelector('#copy-owner').addEventListener('click', () => copyCode(owner));
  </script>
</body>
</html>`;
}
