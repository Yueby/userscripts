import { SyncRoom } from './SyncRoom';
import { setupPage } from './setupPage';
import type { Env, SyncMember } from './types';
import {
  corsHeaders, encodeInviteCode, errorResponse, isValidRoomId, jsonResponse,
  parseName, randomRoomId, randomToken, readJsonObject,
} from './utils';

export { SyncRoom };

async function createRoom(request: Request, url: URL, env: Env): Promise<Response> {
  const body = await readJsonObject(request);
  const secret = env.ADMIN_SECRET;
  if (secret && request.headers.get('X-Admin-Secret') !== secret && body?.adminSecret !== secret) {
    return errorResponse('管理员密钥无效', 403);
  }
  const roomName = parseName(body?.roomName);
  const ownerName = parseName(body?.ownerName);
  if (!roomName || !ownerName) return errorResponse('请输入有效的房间名称和房主名称', 400);

  const roomId = randomRoomId();
  const ownerToken = randomToken();
  const initialInviteToken = randomToken();
  const stub = env.SYNC_ROOM.get(env.SYNC_ROOM.idFromName(roomId));
  const response = await stub.fetch(new URL('/internal/init', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId, roomName, ownerName, token: ownerToken, initialInviteToken }),
  });
  if (!response.ok) return response;

  const { member } = await response.json<{ member: SyncMember }>();
  const ownerCode = encodeInviteCode({
    v: 1, kind: 'member', serverUrl: url.origin, roomId, roomName, token: ownerToken, memberName: ownerName,
  });
  const inviteCode = encodeInviteCode({
    v: 1, kind: 'invite', serverUrl: url.origin, roomId, roomName, inviteToken: initialInviteToken,
  });
  return jsonResponse({ roomId, roomName, token: ownerToken, member, ownerCode, inviteCode, inviteToken: initialInviteToken }, 201);
}

export default {
  async fetch(request, env): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });

    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/') {
      return new Response(setupPage(Boolean(env.ADMIN_SECRET)), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    if (request.method === 'GET' && url.pathname === '/api/health') {
      return jsonResponse({
        ok: true, service: 'booth-enhancer-sync', version: '1.0.0', adminSecretRequired: Boolean(env.ADMIN_SECRET),
      });
    }
    if (request.method === 'POST' && url.pathname === '/api/rooms') return createRoom(request, url, env);

    const roomRoute = /^\/api\/rooms\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (!roomRoute) return errorResponse('接口不存在', 404);

    const [, roomId, path] = roomRoute;
    if (!isValidRoomId(roomId)) return errorResponse('房间 ID 无效', 400);
    url.pathname = path;
    // Initialization is reachable only through the room creation handler.
    if (url.pathname === '/internal' || url.pathname.startsWith('/internal/')) return errorResponse('接口不存在', 404);
    const stub = env.SYNC_ROOM.get(env.SYNC_ROOM.idFromName(roomId));
    const response = await stub.fetch(new Request(url, request));
    if (response.status === 101) return response;

    const forwarded = new Response(response.body, response);
    for (const [key, value] of Object.entries(corsHeaders())) forwarded.headers.set(key, value);
    return forwarded;
  },
} satisfies ExportedHandler<Env>;
