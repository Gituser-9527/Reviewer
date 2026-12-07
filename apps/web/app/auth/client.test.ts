import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  authenticatedFetch,
  loadWebSession,
  loginWebSession,
  parseWebSession,
  safeReturnTo,
  setWebSession,
  subscribeWebSession,
  type WebSession,
} from './client';

const identity = (): WebSession => ({
  userId: 'synthetic-user',
  tenantId: 'tenant-a',
  role: 'AUDIT_OPERATOR',
  permissions: ['audit:read', 'audit:write'],
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  csrfToken: 'synthetic-csrf',
});
afterEach(() => {
  setWebSession(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Web session transport', () => {
  it('uses only server permissions and rejects unknown roles or malformed session data', () => {
    expect(parseWebSession({ ...identity(), role: 'UNKNOWN' })).toBeNull();
    expect(parseWebSession({ ...identity(), csrfToken: undefined })).toBeNull();
    expect(
      parseWebSession({ ...identity(), permissions: ['audit:read', 'client:admin'] })?.permissions,
    ).toEqual(['audit:read']);
    expect(
      parseWebSession({ ...identity(), role: 'SUPER_ADMIN', permissions: [] })?.permissions,
    ).toEqual([]);
  });

  it('adds session CSRF to writes and removes client identity or credential overrides', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    setWebSession(identity());
    await authenticatedFetch('/api/audit/job', {
      method: 'POST',
      headers: {
        'x-user-id': 'attacker',
        'x-user-role': 'SUPER_ADMIN',
        'x-tenant-id': 'tenant-b',
        authorization: 'Bearer injected',
        'x-csrf-token': 'injected',
      },
      body: '{}',
    });
    const init = fetch.mock.calls[0]?.[1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get('x-csrf-token')).toBe('synthetic-csrf');
    expect(headers.get('x-tenant-id')).toBe('tenant-a');
    expect(headers.has('x-user-id')).toBe(false);
    expect(headers.has('x-user-role')).toBe(false);
    expect(headers.has('authorization')).toBe(false);
    expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store' });
  });

  it('does not send a write when its session cannot be established', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetch);
    const response = await authenticatedFetch('/api/reviews/fixture/decision', { method: 'POST' });
    expect(response.status).toBe(401);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/auth/me');
  });

  it('invalidates cached identity after a server 401', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeWebSession(listener);
    setWebSession(identity());
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    await authenticatedFetch('/api/audit/runs');
    expect(listener).toHaveBeenLastCalledWith(null);
    unsubscribe();
  });

  it('deduplicates session reads and does not resurrect identity after logout', async () => {
    let resolve: (response: Response) => void = () => undefined;
    const fetch = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const first = loadWebSession();
    const second = loadWebSession();
    setWebSession(null);
    resolve(Response.json(identity()));
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not erase a newly established session when an older request returns 401', async () => {
    let resolve: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        () =>
          new Promise<Response>((done) => {
            resolve = done;
          }),
      ),
    );
    const listener = vi.fn();
    const unsubscribe = subscribeWebSession(listener);
    setWebSession(identity());
    const oldRequest = authenticatedFetch('/api/audit/runs');
    const next = { ...identity(), tenantId: 'tenant-next' };
    setWebSession(next);
    resolve(new Response(null, { status: 401 }));
    await oldRequest;
    expect(listener).toHaveBeenLastCalledWith(next);
    unsubscribe();
  });

  it('never sends session headers or credentials to another origin', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    setWebSession(identity());
    await expect(
      authenticatedFetch('https://example.test/api/collect', { method: 'POST' }),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not surface raw failed login responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('private-error-marker', { status: 401 })),
    );
    await expect(
      loginWebSession({ loginName: 'synthetic-account', password: 'synthetic-password' }),
    ).rejects.toThrow('登录未成功');
  });
});

describe('login return destination', () => {
  it.each([
    'https://example.test',
    '//example.test',
    '/\\example.test',
    '/\nexample.test',
    '/login?returnTo=outside',
    '/%2f%2fexample.test',
    '/%5cexample.test',
  ])('rejects unsafe destinations: %j', (input) => {
    expect(safeReturnTo(input)).toBe('/');
  });
  it('keeps an internal extension consent destination intact', () => {
    expect(
      safeReturnTo('/extension/authorize?state=fixture&redirect_uri=https%3A%2F%2Fexample.test'),
    ).toContain('/extension/authorize?');
  });
});
