const invitePrefix = 'be-sync://v1/';
const memberColors = [
  '#2563eb', '#c2410c', '#15803d', '#7e22ce', '#be185d',
  '#0f766e', '#a16207', '#4338ca', '#b91c1c', '#0369a1',
];

interface InviteData {
  v: 1;
  serverUrl: string;
  roomId: string;
  roomName: string;
  token: string;
  memberName: string;
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function randomToken(byteLength = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export function randomRoomId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(16);
  let id = '';
  while (id.length < 16) {
    for (const byte of crypto.getRandomValues(bytes)) {
      if (byte < 252) id += alphabet[byte % alphabet.length];
      if (id.length === 16) return id;
    }
  }
  return id;
}

export function randomMemberId(): string {
  return randomToken(12);
}

export function pickMemberColor(index: number): string {
  return memberColors[index % memberColors.length];
}

export function isValidRecordKey(key: string): boolean {
  return key === 'tagTree' || key === 'itemTree' || key === 'globalTemplates'
    || /^item:[A-Za-z0-9_-]{1,64}$/.test(key);
}

export function isValidRoomId(id: string): boolean {
  return /^[A-Za-z0-9_-]{8,64}$/.test(id);
}

export function encodeInviteCode(data: InviteData): string {
  return invitePrefix + base64Url(new TextEncoder().encode(JSON.stringify(data)));
}

export function decodeInviteCode(code: string): InviteData | null {
  if (!code.startsWith(invitePrefix)) return null;
  const encoded = code.slice(invitePrefix.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;

  try {
    const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const data: Partial<InviteData> | null = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes),
    );
    if (!data || data.v !== 1 || typeof data.serverUrl !== 'string'
      || typeof data.roomId !== 'string' || !isValidRoomId(data.roomId)
      || typeof data.roomName !== 'string' || !data.roomName.trim()
      || typeof data.token !== 'string' || !data.token
      || typeof data.memberName !== 'string' || !data.memberName.trim()) return null;
    const url = new URL(data.serverUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return {
      v: 1,
      serverUrl: data.serverUrl,
      roomId: data.roomId,
      roomName: data.roomName,
      token: data.token,
      memberName: data.memberName,
    };
  } catch {
    return null;
  }
}

export function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Admin-Secret',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  };
}

export function jsonResponse(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { ...corsHeaders(), 'Cache-Control': 'no-store' },
  });
}

export function errorResponse(message: string, status: number, extra?: Record<string, unknown>): Response {
  return jsonResponse({ error: message, ...extra }, status);
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    return null;
  }
  return null;
}

export function parseName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name.length > 0 && name.length <= 100 && !/[\u0000-\u001f\u007f]/.test(name) ? name : null;
}
