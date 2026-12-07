import { permissions, roles, type Permission, type Role } from './permissions';

export interface WebSession {
  userId: string;
  displayName?: string;
  tenantId: string;
  role: Role;
  permissions: Permission[];
  expiresAt: string;
  csrfToken: string;
}
let session: WebSession | null = null;
let revision = 0;
let pending: Promise<WebSession | null> | undefined;
const listeners = new Set<(value: WebSession | null) => void>();

export function parseWebSession(value: unknown): WebSession | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.userId !== 'string' ||
    !row.userId ||
    typeof row.tenantId !== 'string' ||
    !row.tenantId ||
    !roles.includes(row.role as Role) ||
    !Array.isArray(row.permissions) ||
    typeof row.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(row.expiresAt)) ||
    typeof row.csrfToken !== 'string' ||
    !row.csrfToken
  )
    return null;
  return {
    userId: row.userId,
    ...(typeof row.displayName === 'string' ? { displayName: row.displayName } : {}),
    tenantId: row.tenantId,
    role: row.role as Role,
    permissions: row.permissions.filter((permission): permission is Permission =>
      permissions.includes(permission as Permission),
    ),
    expiresAt: row.expiresAt,
    csrfToken: row.csrfToken,
  };
}
export function setWebSession(value: WebSession | null): void {
  revision += 1;
  session = value;
  pending = undefined;
  for (const listener of listeners) listener(value);
}
export function subscribeWebSession(listener: (value: WebSession | null) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function safeReturnTo(value: string | null | undefined): string {
  if (
    !value ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    [...value].some((character) => character.charCodeAt(0) <= 32 || character === '\\')
  )
    return '/';
  try {
    const path = decodeURIComponent(value.split(/[?#]/u)[0] ?? '');
    if (
      path.startsWith('//') ||
      path.startsWith('/login') ||
      [...path].some((character) => character.charCodeAt(0) <= 32 || character === '\\')
    )
      return '/';
  } catch {
    return '/';
  }
  return value;
}
export async function loadWebSession(force = false): Promise<WebSession | null> {
  if (!force && session !== null && Date.parse(session.expiresAt) > Date.now()) return session;
  if (pending !== undefined) return pending;
  const started = revision;
  const request = (async () => {
    const response = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' });
    const next = response.ok ? parseWebSession(await response.json()) : null;
    if (started === revision) {
      setWebSession(next);
      return next;
    }
    return session;
  })();
  pending = request;
  try {
    return await request;
  } finally {
    if (pending === request) pending = undefined;
  }
}
/** Session transport never asserts a browser-selected user, role or tenant identity. */
export async function authenticatedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const origin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
  const target = new URL(input instanceof Request ? input.url : String(input), origin);
  if (target.origin !== origin || !target.pathname.startsWith('/api/'))
    throw new Error('Authenticated requests must target this application API.');
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  for (const name of ['x-user-id', 'x-user-role', 'x-tenant-id', 'authorization', 'x-csrf-token'])
    headers.delete(name);
  const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const current = await loadWebSession();
    if (current === null) return new Response(null, { status: 401 });
    headers.set('x-csrf-token', current.csrfToken);
  }
  if (session !== null) headers.set('x-tenant-id', session.tenantId);
  const started = revision;
  const response = await fetch(input, {
    ...init,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (response.status === 401 && started === revision) setWebSession(null);
  return response;
}
export async function loginWebSession(input: {
  loginName: string;
  password: string;
  tenantId?: string;
}): Promise<WebSession> {
  const response = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    setWebSession(null);
    throw new Error(
      response.status === 429
        ? '登录尝试过于频繁，请稍后重试。'
        : '登录未成功，请检查账号信息或联系管理员。',
    );
  }
  const next = parseWebSession(await response.json());
  if (next === null) {
    setWebSession(null);
    throw new Error('登录响应无效，请联系管理员。');
  }
  setWebSession(next);
  return next;
}
export async function logoutWebSession(all = false): Promise<void> {
  const response = await authenticatedFetch(all ? '/api/auth/logout-all' : '/api/auth/logout', {
    method: 'POST',
  });
  if (!response.ok && response.status !== 401) throw new Error('退出未完成，请重试。');
  setWebSession(null);
}
