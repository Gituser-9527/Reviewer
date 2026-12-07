import { describe, expect, it, vi } from 'vitest';
import {
  ExtensionSessionManager,
  isLoopbackOrigin,
  isTrustedAuthenticationSender,
} from './auth-session.js';
import type { SessionStorage } from './auth-session.js';

const now = Date.parse('2026-12-07T00:00:00.000Z');
const identity = { userId: 'test-user', tenantId: 'server-tenant', role: 'AUDIT_OPERATOR' };
const tokens = (expired = false) => ({
  accessToken: 'jca_ext_test-access',
  refreshToken: 'jca_ref_test-refresh',
  expiresAt: new Date(now + (expired ? -1000 : 900_000)).toISOString(),
  refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
  context: identity,
  connection: {
    apiBaseUrl: 'https://api.example.test',
    webBaseUrl: 'https://review.example.test',
    clientId: 'test-extension',
    devEnabled: false,
  },
});
const capture = {
  schemaVersion: 1 as const,
  captureId: 'test-capture',
  capturedAt: new Date(now).toISOString(),
  sourceUrl: 'https://fixture.test/job',
  sourcePlatform: 'fixture.test',
  pageTitle: 'fixture',
  extractionMethod: 'json-ld' as const,
  extractionWarnings: [],
  userCorrected: false,
  job: { title: '测试岗位', description: '测试岗位描述', requirements: [] },
};
const audit = {
  auditId: 'test-audit',
  decision: 'MANUAL_REVIEW',
  riskLevel: 'HIGH',
  summary: '建议人工复核',
  findings: [],
  createdAt: new Date(now).toISOString(),
};
function storage(): SessionStorage & { values: Record<string, unknown> } {
  const values: Record<string, unknown> = {};
  return {
    values,
    async get(key) {
      return { [key]: values[key] };
    },
    async set(update) {
      Object.assign(values, update);
    },
  };
}
async function setup() {
  const local = storage(),
    session = storage();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify(tokens()), { status: 200 }));
  const launch = vi.fn(async (url: string) => {
    const request = new URL(url),
      callback = new URL('https://test-extension.chromiumapp.org/auth');
    callback.search = new URLSearchParams({
      code: 'synthetic-code',
      state: request.searchParams.get('state')!,
    }).toString();
    return callback.toString();
  });
  const manager = new ExtensionSessionManager({
    local,
    session,
    clientId: 'test-extension',
    redirectUri: 'https://test-extension.chromiumapp.org/auth',
    launchWebAuthFlow: launch,
    fetch: fetcher,
    now: () => now,
  });
  await manager.configure({
    apiBaseUrl: 'https://api.example.test',
    webBaseUrl: 'https://review.example.test',
    devEnabled: false,
  });
  return { manager, local, session, fetcher, launch };
}

describe('background extension authentication', () => {
  it('waits for an in-flight rotation and revokes the newly issued token before logout completes', async () => {
    const { manager, session, fetcher } = await setup();
    session.values.jobComplianceAuthSession = tokens(true);
    let releaseRefresh: ((value: Response) => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    fetcher.mockImplementation(async (url) => {
      if (String(url).endsWith('/refresh')) {
        markStarted?.();
        return new Promise<Response>((resolve) => {
          releaseRefresh = resolve;
        });
      }
      return new Response(null, { status: 204 });
    });
    const submission = manager.submit(capture).catch((error: unknown) => error);
    await started;
    const logout = manager.logout();
    await vi.waitFor(() => expect(session.values.jobComplianceAuthSession).toBeNull());
    releaseRefresh?.(
      new Response(
        JSON.stringify({
          ...tokens(),
          accessToken: 'jca_ext_rotated-access',
          refreshToken: 'jca_ref_rotated-refresh',
        }),
        { status: 200 },
      ),
    );
    expect(await logout).toEqual({ revocationConfirmed: true });
    expect(await submission).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(session.values.jobComplianceAuthSession).toBeNull();
    expect(
      fetcher.mock.calls
        .filter(([url]) => String(url).endsWith('/revoke'))
        .map(([, init]) => new Headers(init?.headers).get('authorization')),
    ).toContain('Bearer jca_ext_rotated-access');
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/api/audit/job'))).toBe(false);
  });
  it('accepts authentication commands only from its own Popup, never a Content Script', () => {
    const popup = 'chrome-extension://test-extension/popup.html';
    expect(
      isTrustedAuthenticationSender({ id: 'test-extension', url: popup }, 'test-extension', popup),
    ).toBe(true);
    expect(
      isTrustedAuthenticationSender(
        { id: 'test-extension', url: 'https://fixture.test/job' },
        'test-extension',
        popup,
      ),
    ).toBe(false);
    expect(
      isTrustedAuthenticationSender({ id: 'other-extension', url: popup }, 'test-extension', popup),
    ).toBe(false);
    expect(isTrustedAuthenticationSender({ url: popup }, 'test-extension', popup)).toBe(false);
  });
  it('does not send an existing credential to a tampered public API origin', async () => {
    const { manager, session, local, fetcher } = await setup();
    session.values.jobComplianceAuthSession = tokens();
    local.values.jobComplianceConnection = {
      apiBaseUrl: 'https://attacker.example.test',
      webBaseUrl: 'https://review.example.test',
      devEnabled: false,
    };
    await expect(manager.submit(capture)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(session.values.jobComplianceAuthSession).toBeNull();
  });

  it('whitelists public identity fields even if the server sends extra properties', async () => {
    const { manager, session, fetcher } = await setup();
    session.values.jobComplianceAuthSession = tokens();
    fetcher.mockResolvedValue(
      new Response(
        JSON.stringify({
          ...identity,
          accessToken: 'unexpected-secret-marker',
          refreshToken: 'unexpected-secret-marker',
        }),
        { status: 200 },
      ),
    );
    expect((await manager.state()).context).toEqual(identity);
  });
  it('uses PKCE S256 and validates state before exchanging a code, returning no token to Popup', async () => {
    const { manager, fetcher, launch, local } = await setup();
    const state = await manager.login();
    expect(state).toMatchObject({ authenticated: true, context: identity });
    expect(JSON.stringify(state)).not.toContain('jca_ext_');
    expect(JSON.stringify(state)).not.toContain('jca_ref_');
    expect(JSON.stringify(local.values)).not.toContain('jca_ext_');
    const url = new URL(launch.mock.calls[0]![0]);
    expect(url.origin).toBe('https://review.example.test');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('scope')).toBe('audit:create audit:read');
    const init = fetcher.mock.calls[0]![1]!;
    const exchange = JSON.parse(String(init.body)) as {
      codeVerifier: string;
      authorizationCode: string;
    };
    expect(exchange.authorizationCode).toBe('synthetic-code');
    const challenge = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(exchange.codeVerifier)),
    ).toString('base64url');
    expect(challenge).toBe(url.searchParams.get('code_challenge'));
    expect(init.credentials).toBe('omit');
    expect(init.redirect).toBe('error');
  });

  it.each(['wrong-state', 'wrong-origin', 'wrong-path', 'duplicate-code'])(
    'rejects %s callbacks without exchanging any code',
    async (condition) => {
      const { manager, launch, fetcher } = await setup();
      launch.mockImplementation(async (url) => {
        const state = new URL(url).searchParams.get('state')!;
        const callback = new URL(
          condition === 'wrong-origin'
            ? 'https://attacker.test/auth'
            : `https://test-extension.chromiumapp.org/${condition === 'wrong-path' ? 'other' : 'auth'}`,
        );
        callback.search = new URLSearchParams({
          code: 'synthetic-code',
          state: condition === 'wrong-state' ? 'wrong' : state,
        }).toString();
        if (condition === 'duplicate-code') callback.searchParams.append('code', 'other');
        return callback.toString();
      });
      await expect(manager.login()).rejects.toMatchObject({ code: 'AUTH_CALLBACK_INVALID' });
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it('rotates an expired access token only once for concurrent requests', async () => {
    const { manager, session, fetcher } = await setup();
    session.values.jobComplianceAuthSession = tokens(true);
    fetcher.mockImplementation(async (url) => {
      await Promise.resolve();
      return new Response(JSON.stringify(String(url).endsWith('/refresh') ? tokens() : audit), {
        status: 200,
      });
    });
    const results = await Promise.all([
      manager.submit(capture),
      manager.submit(capture),
      manager.submit(capture),
    ]);
    expect(results).toHaveLength(3);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/refresh'))).toHaveLength(1);
    for (const [url, init] of fetcher.mock.calls) {
      if (String(url).endsWith('/api/audit/job'))
        expect(JSON.parse(String(init?.body)).tenantId).toBe('server-tenant');
    }
  });

  it('retries an unauthorized audit only once after refresh and clears a revoked session', async () => {
    const { manager, session, fetcher } = await setup();
    session.values.jobComplianceAuthSession = tokens();
    fetcher.mockImplementation(
      async (url) =>
        new Response(JSON.stringify(String(url).endsWith('/refresh') ? tokens() : {}), {
          status: String(url).endsWith('/refresh') ? 200 : 401,
        }),
    );
    await expect(manager.submit(capture)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).endsWith('/api/audit/job')),
    ).toHaveLength(2);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/refresh'))).toHaveLength(1);
    expect(session.values.jobComplianceAuthSession).toBeNull();
  });

  it('clears expired refresh credentials without making a request', async () => {
    const { manager, session, fetcher } = await setup();
    session.values.jobComplianceAuthSession = {
      ...tokens(),
      refreshExpiresAt: new Date(now - 1).toISOString(),
    };
    await expect(manager.submit(capture)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(session.values.jobComplianceAuthSession).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('logs out locally even when revocation is unavailable and never sends Cookie', async () => {
    const { manager, session, fetcher } = await setup();
    session.values.jobComplianceAuthSession = tokens();
    fetcher.mockRejectedValue(new Error('synthetic-network-failure'));
    await manager.logout();
    expect(session.values.jobComplianceAuthSession).toBeNull();
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      headers: { authorization: 'Bearer jca_ext_test-access' },
    });
  });

  it('checks the current server identity and removes a disabled session', async () => {
    const { manager, session, fetcher } = await setup();
    session.values.jobComplianceAuthSession = tokens();
    fetcher.mockResolvedValue(new Response('{}', { status: 401 }));
    expect(await manager.state()).toMatchObject({ authenticated: false });
    expect(session.values.jobComplianceAuthSession).toBeNull();
  });

  it('refuses remote manual credentials and permits only explicit loopback development', async () => {
    const { manager, session, fetcher } = await setup();
    await expect(
      manager.configure({
        apiBaseUrl: 'https://remote.example.test',
        devEnabled: true,
        accessToken: 'dev-token',
      }),
    ).rejects.toMatchObject({ code: 'DEV_LOOPBACK_REQUIRED' });
    await manager.configure({
      apiBaseUrl: 'http://127.0.0.1:3001',
      devEnabled: true,
      tenantId: 'dev-tenant',
      accessToken: 'synthetic-dev-token',
    });
    expect(session.values.jobComplianceDevConfig).toMatchObject({
      devEnabled: true,
      accessToken: 'synthetic-dev-token',
    });
    expect(JSON.stringify(await manager.state())).not.toContain('synthetic-dev-token');
    fetcher.mockResolvedValue(new Response(JSON.stringify(audit), { status: 201 }));
    await manager.submit(capture);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(isLoopbackOrigin('http://127.0.0.1.attacker.test')).toBe(false);
    expect(isLoopbackOrigin('http://localhost@attacker.test')).toBe(false);
    expect(isLoopbackOrigin('http://localhost/path')).toBe(false);
  });
});
