import type { DeviceIdentity, Env } from './types';

const deviceIdPattern = /^[A-Za-z0-9_-]{4,64}$/;
const deviceColors = [
  '#2563eb', '#c2410c', '#15803d', '#7e22ce', '#be185d',
  '#0f766e', '#a16207', '#4338ca', '#b91c1c', '#0369a1',
];

export function getServerPassword(env: Env): string | null {
  return (env.SYNC_PASSWORD || env.ADMIN_SECRET || '').trim() || null;
}

export async function verifyPassword(candidate: unknown, password: string): Promise<boolean> {
  if (typeof candidate !== 'string') return false;
  const encoder = new TextEncoder();
  const [actual, expected] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(candidate)),
    crypto.subtle.digest('SHA-256', encoder.encode(password)),
  ]);
  const actualBytes = new Uint8Array(actual);
  const expectedBytes = new Uint8Array(expected);
  let difference = 0;
  for (let i = 0; i < expectedBytes.length; i++) {
    difference |= actualBytes[i] ^ expectedBytes[i];
  }
  return difference === 0;
}

export function maskIp(rawIp: string): string {
  const ip = rawIp.trim();
  if (ip === '127.0.0.1' || ip === '::1') return '本地';
  if (ip.includes(':')) return `${ip.split(':').filter(Boolean).slice(0, 2).join(':')}::*`;
  const octets = ip.split('.');
  if (octets.length === 4 && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)) {
    return `${octets[0]}.${octets[1]}.*.*`;
  }
  return '未知 IP';
}

export function colorForDevice(deviceId: string): string {
  let hash = 0;
  for (const char of deviceId) hash = (Math.imul(31, hash) + char.charCodeAt(0)) >>> 0;
  return deviceColors[hash % deviceColors.length];
}

function decodeHeader(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function displayName(value: string, ipMasked: string): string {
  return Array.from(value.trim()).slice(0, 40).join('') || ipMasked;
}

export function getDeviceIdentity(request: Request, query?: URLSearchParams): { me: DeviceIdentity; tabId: string | null } {
  const { headers } = request;
  const requestedId = headers.get('X-Device-Id') ?? query?.get('deviceId');
  const deviceId = requestedId && deviceIdPattern.test(requestedId) ? requestedId : crypto.randomUUID();
  const ipMasked = decodeHeader(headers.get('X-Client-Ip-Masked') || '未知 IP');
  const nameHeader = headers.get('X-Device-Name');
  const nickname = nameHeader === null ? query?.get('name') ?? '' : decodeHeader(nameHeader);
  const tabId = headers.get('X-Tab-Id') ?? query?.get('tabId');
  return {
    me: { deviceId, name: displayName(nickname, ipMasked), ipMasked, color: colorForDevice(deviceId) },
    tabId: tabId && tabId.length <= 128 ? tabId : null,
  };
}

export function isValidRecordKey(key: string): boolean {
  return key === 'tagTree' || key === 'itemTree' || key === 'globalTemplates'
    || /^item:[A-Za-z0-9_-]{1,64}$/.test(key);
}

export function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Device-Id, X-Device-Name, X-Tab-Id',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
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
