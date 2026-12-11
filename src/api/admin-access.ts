import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Who counts as admin. Kept free of Fastify so it can be tested on its own.
 *
 * Two ways in.
 * 1. Local. The connection and the Host header are both loopback and no proxy header is present,
 *    which is what a browser on the same machine looks like when it opens http://localhost:PORT.
 * 2. Token. ADMIN_TOKEN is set and the request proves it, either with `Authorization: Bearer <token>`,
 *    the legacy `x-admin-token` header, or the cookie that `/?admin=<token>` sets.
 *
 * Without ADMIN_TOKEN nothing remote is ever admin. ADMIN_LOCAL=0 also turns the local rule off, which is
 * the safe choice behind a reverse proxy that rewrites the Host header and drops proxy headers.
 */

export type HeaderBag = Record<string, string | string[] | undefined>;

export const ADMIN_COOKIE = 'yousaid_admin';
export const ADMIN_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 3600;
export const MIN_ADMIN_TOKEN_LENGTH = 16;

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const PROXY_HEADERS = new Set(['forwarded', 'x-real-ip', 'via', 'true-client-ip']);

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** ADMIN_TOKEN only counts when it is long enough to resist guessing */
export function usableAdminToken(raw: string | undefined): string | null {
  const token = raw?.trim();
  return token && token.length >= MIN_ADMIN_TOKEN_LENGTH ? token : null;
}

function hostName(hostHeader: string | undefined): string {
  const host = (hostHeader ?? '').trim().toLowerCase();
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1);
  return host.split(':')[0];
}

export function hasProxyHeaders(headers: HeaderBag): boolean {
  return Object.keys(headers).some((name) => {
    const key = name.toLowerCase();
    return PROXY_HEADERS.has(key) || key.startsWith('x-forwarded-') || key.startsWith('cf-');
  });
}

export function isDirectLoopback(ip: string, headers: HeaderBag): boolean {
  return LOOPBACK_IPS.has(ip) && LOOPBACK_HOSTS.has(hostName(first(headers.host))) && !hasProxyHeaders(headers);
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Constant time comparison that does not leak the length of the secret */
export function safeEqual(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== 'string') return false;
  return timingSafeEqual(digest(provided), digest(expected));
}

/** What goes in the cookie. A hash, so the token itself is never stored in the browser */
export function adminCookieValue(token: string): string {
  return createHash('sha256').update(`yousaid-admin:${token}`).digest('hex');
}

export function readCookie(headers: HeaderBag, name: string): string | undefined {
  const raw = first(headers.cookie);
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

function bearerToken(headers: HeaderBag): string | undefined {
  const match = /^Bearer\s+(.+)$/i.exec(first(headers.authorization) ?? '');
  return match?.[1].trim();
}

export function hasAdminToken(headers: HeaderBag, token: string): boolean {
  return (
    safeEqual(bearerToken(headers), token) ||
    safeEqual(first(headers['x-admin-token']), token) ||
    safeEqual(readCookie(headers, ADMIN_COOKIE), adminCookieValue(token))
  );
}

/** ADMIN_LOCAL=0 (or off, false) turns the local rule off, so only the token gives admin. Use it behind a reverse proxy */
export function localAdminAllowed(raw: string | undefined): boolean {
  return !['0', 'off', 'false', 'no'].includes((raw ?? '').trim().toLowerCase());
}

export function isAdminRequest(input: { ip: string; headers: HeaderBag; adminToken?: string; allowLocal?: boolean }): boolean {
  if (input.allowLocal !== false && isDirectLoopback(input.ip, input.headers)) return true;
  const token = usableAdminToken(input.adminToken);
  return token !== null && hasAdminToken(input.headers, token);
}

export function isHttps(headers: HeaderBag): boolean {
  return /https/i.test(first(headers['x-forwarded-proto']) ?? '') || /https/i.test(first(headers['cf-visitor']) ?? '');
}

export function adminCookieHeader(token: string, secure: boolean): string {
  return [
    `${ADMIN_COOKIE}=${adminCookieValue(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${ADMIN_COOKIE_MAX_AGE_SECONDS}`,
    ...(secure ? ['Secure'] : [])
  ].join('; ');
}

export function clearAdminCookieHeader(secure: boolean): string {
  return [`${ADMIN_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0', ...(secure ? ['Secure'] : [])].join('; ');
}

/**
 * Handles `?admin=<token>` and `?admin=logout` on any page. Returns where to redirect (the same URL
 * without the parameter) and which cookie to set, or null when the URL has no `admin` parameter.
 */
export function adminLogin(
  url: string,
  headers: HeaderBag,
  adminToken: string | undefined
): { location: string; setCookie?: string } | null {
  const parsed = new URL(url, 'http://localhost');
  if (!parsed.searchParams.has('admin')) return null;
  const value = parsed.searchParams.get('admin') ?? '';
  parsed.searchParams.delete('admin');
  const path = parsed.pathname.replace(/^\/{2,}/, '/');
  const location = `${path}${parsed.search}`;
  const secure = isHttps(headers);
  if (value === 'logout') return { location, setCookie: clearAdminCookieHeader(secure) };
  const token = usableAdminToken(adminToken);
  if (token && safeEqual(value, token)) return { location, setCookie: adminCookieHeader(token, secure) };
  return { location };
}
