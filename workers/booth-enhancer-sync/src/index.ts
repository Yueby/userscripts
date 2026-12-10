import { SyncRoom } from './SyncRoom';
import { setupPage } from './setupPage';
import type { Env } from './types';
import { corsHeaders, errorResponse, getServerPassword, jsonResponse, maskIp, verifyPassword } from './utils';

export { SyncRoom };

export default {
  async fetch(request, env): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });

    const url = new URL(request.url);
    const password = getServerPassword(env);
    if (request.method === 'GET' && url.pathname === '/') {
      return new Response(setupPage(Boolean(password)), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    if (request.method === 'GET' && url.pathname === '/api/health') {
      return jsonResponse({
        ok: true, service: 'booth-enhancer-sync', version: '2.0.0', passwordConfigured: Boolean(password),
      });
    }
    if (!url.pathname.startsWith('/api/')) return errorResponse('接口不存在', 404);
    if (!password) return errorResponse('服务端尚未配置访问密码，请先运行 wrangler secret put SYNC_PASSWORD', 503);

    const isWebSocket = request.method === 'GET' && url.pathname === '/api/ws';
    const bearer = /^Bearer[ \t]+(.+)$/i.exec(request.headers.get('Authorization') ?? '');
    const candidate = bearer?.[1] ?? (isWebSocket ? url.searchParams.get('password') : null);
    if (!await verifyPassword(candidate, password)) return errorResponse('访问密码错误', 401);

    const rawIp = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For')?.split(',')[0] || '';
    url.pathname = url.pathname.slice('/api'.length);
    url.searchParams.delete('password');
    const forwarded = new Request(url, request);
    forwarded.headers.set('X-Client-Ip-Masked', encodeURIComponent(maskIp(rawIp)));
    forwarded.headers.delete('Authorization');

    const stub = env.SYNC_ROOM.get(env.SYNC_ROOM.idFromName('default'));
    return stub.fetch(forwarded);
  },
} satisfies ExportedHandler<Env>;
