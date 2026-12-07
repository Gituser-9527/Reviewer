import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { GET, POST } from './[...path]/route';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('session API proxy', () => {
  it('forwards real session and CSRF while stripping caller asserted user/role headers', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ userId: 'synthetic-user' }));
    vi.stubGlobal('fetch', fetch);
    const request = {
      method: 'POST',
      nextUrl: new URL('http://localhost/api/auth/logout'),
      headers: new Headers({
        cookie: 'jca_session=synthetic-session',
        origin: 'http://localhost',
        'x-csrf-token': 'synthetic-csrf',
        'x-user-id': 'injected-user',
        'x-user-role': 'SUPER_ADMIN',
        'x-authenticated-role': 'SUPER_ADMIN',
      }),
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as NextRequest;
    const response = await POST(request, { params: Promise.resolve({ path: ['auth', 'logout'] }) });
    const options = fetch.mock.calls[0]?.[1] as RequestInit;
    const headers = new Headers(options.headers);
    expect(headers.get('cookie')).toBe('jca_session=synthetic-session');
    expect(headers.get('x-csrf-token')).toBe('synthetic-csrf');
    expect(headers.get('origin')).toBe('http://localhost');
    expect(headers.has('x-user-id')).toBe(false);
    expect(headers.has('x-user-role')).toBe(false);
    expect(headers.has('x-authenticated-role')).toBe(false);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps multiple Set-Cookie headers intact rather than comma folding them', async () => {
    const headers = new Headers();
    headers.append('set-cookie', 'jca_session=synthetic-session; HttpOnly; Path=/');
    headers.append('set-cookie', 'retired_session=; Max-Age=0; Path=/');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { headers })));
    const request = {
      method: 'GET',
      nextUrl: new URL('http://localhost/api/auth/me'),
      headers: new Headers(),
    } as unknown as NextRequest;
    const response = await GET(request, { params: Promise.resolve({ path: ['auth', 'me'] }) });
    expect(response.headers.getSetCookie()).toEqual([
      'jca_session=synthetic-session; HttpOnly; Path=/',
      'retired_session=; Max-Age=0; Path=/',
    ]);
  });
});
