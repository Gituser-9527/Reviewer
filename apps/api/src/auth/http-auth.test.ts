import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPkceChallenge, hashPassword, hashSensitiveValue } from '@job-compliance/core';
import { InMemoryAuthRepository } from '@job-compliance/database';
import { buildApp } from '../app.js';
import { AuthSessionService } from './session-service.js';
import { InMemoryAuditRunStore } from '../audit/store.js';
import { InMemoryHumanReviewStore } from '../reviews/store.js';
import { ProductService } from '../product/service.js';
import { createTenantSchema, createApiKeySchema } from '../product/schemas.js';
import type { AuditResult } from '@job-compliance/shared';

const webOrigin = 'https://workbench.example.test';
const clientId = 'a'.repeat(32);
const redirectUri = `https://${clientId}.chromiumapp.org/auth`;
const password = 'synthetic-password-for-auth-regression';
let passwordHash: string;
const apps: ReturnType<typeof buildApp>[] = [];
beforeAll(async () => {
  passwordHash = await hashPassword(password);
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllEnvs();
});

async function setup(secureCookies = true) {
  let instant = new Date('2026-12-07T00:00:00Z');
  const repository = new InMemoryAuthRepository();
  await repository.provision({
    userId: 'operator-fixture',
    displayName: 'Operator fixture',
    loginHash: hashSensitiveValue('operator-fixture'),
    passwordHash,
    tenantId: 'tenant-a',
    role: 'AUDIT_OPERATOR',
  });
  await repository.provision({
    userId: 'viewer-fixture',
    displayName: 'Viewer fixture',
    loginHash: hashSensitiveValue('viewer-fixture'),
    passwordHash,
    tenantId: 'tenant-a',
    role: 'VIEWER',
  });
  const sessions = new AuthSessionService(repository, { now: () => instant });
  for (const [userId, role] of [
    ['reviewer-fixture', 'REVIEWER'],
    ['admin-fixture', 'SUPER_ADMIN'],
    ['tenant-admin-fixture', 'TENANT_ADMIN'],
  ])
    await repository.provision({
      userId: userId!,
      displayName: 'Synthetic fixture',
      loginHash: hashSensitiveValue(userId!),
      passwordHash,
      tenantId: 'tenant-a',
      role: role!,
    });
  const auditStore = new InMemoryAuditRunStore();
  const reviewStore = new InMemoryHumanReviewStore();
  const product = new ProductService();
  const app = buildApp({
    auditRunStore: auditStore,
    reviewStore,
    productService: product,
    authSessionService: sessions,
    authConfiguration: {
      webOrigin,
      extensionClients: { [clientId]: redirectUri },
      secureCookies,
      allowTestIdentity: false,
    },
  });
  apps.push(app);
  const login = async (loginName = 'operator-fixture') => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: webOrigin },
      payload: { loginName, password },
    });
    expect(response.statusCode).toBe(200);
    const rawCookie = String(response.headers['set-cookie']);
    return {
      response,
      cookie: rawCookie.split(';')[0]!,
      csrf: response.json<{ csrfToken: string }>().csrfToken,
    };
  };
  return {
    app,
    repository,
    sessions,
    auditStore,
    reviewStore,
    product,
    login,
    advance: (milliseconds: number) => {
      instant = new Date(instant.getTime() + milliseconds);
    },
  };
}

describe('formal session HTTP boundary', () => {
  it('always enables Secure cookies in production and fails readiness when authentication is unconfigured', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { login } = await setup(false);
    const authenticated = await login();
    expect(
      String(authenticated.response.headers['set-cookie'])
        .split(';')
        .some((value) => value.trim() === 'Secure'),
    ).toBe(true);
    const unconfigured = buildApp({
      authConfiguration: { webOrigin: 'http://localhost:3000', allowTestIdentity: false },
    });
    apps.push(unconfigured);
    const readiness = await unconfigured.inject({ method: 'GET', url: '/health/ready' });
    expect(readiness.statusCode).toBe(503);
    expect(readiness.json()).toMatchObject({ checks: { authentication: 'degraded' } });
  });
  it('uses a secure HttpOnly cookie and returns only the current server identity', async () => {
    const { app, login } = await setup();
    const { response, cookie } = await login();
    expect(response.headers['set-cookie']).toContain('HttpOnly');
    expect(response.headers['set-cookie']).toContain('SameSite=Strict');
    expect(response.headers['set-cookie']).toContain('Secure');
    expect(response.headers['set-cookie']).not.toContain('Domain=');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).not.toContain('jca_web_');
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie, 'x-user-role': 'SUPER_ADMIN', 'x-user-id': 'forged' },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      userId: 'operator-fixture',
      role: 'AUDIT_OPERATOR',
      tenantId: 'tenant-a',
    });
    expect(me.json<{ permissions: string[] }>().permissions).not.toContain('global:manage');
  });

  it('rejects forged identities, invalid credentials and cross-tenant overrides', async () => {
    const { app, login } = await setup();
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { 'x-user-role': 'SUPER_ADMIN' },
        })
      ).statusCode,
    ).toBe(401);
    const invalid = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: 'jca_session=jca_web_invalid', 'x-user-role': 'SUPER_ADMIN' },
    });
    expect(invalid.statusCode).toBe(401);
    const { cookie } = await login();
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/audit/runs?tenantId=tenant-b',
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie, 'x-tenant-id': 'tenant-b' },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('requires both trusted Origin and session-bound CSRF before writes', async () => {
    const { app, login } = await setup();
    const { cookie, csrf } = await login();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: { cookie, origin: webOrigin },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: { cookie, origin: 'https://untrusted.example.test', 'x-csrf-token': csrf },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: { cookie, origin: webOrigin, 'x-csrf-token': csrf },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode,
    ).toBe(401);
  });

  it('returns the same public error for unknown users and wrong passwords and rate limits repeated failures', async () => {
    const { app } = await setup();
    const attempt = (loginName: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { origin: webOrigin },
        payload: { loginName, password: 'synthetic-wrong-password' },
      });
    const unknown = await attempt('unknown-fixture');
    const wrong = await attempt('operator-fixture');
    expect(unknown.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.json().error).toEqual(wrong.json().error);
    for (let index = 0; index < 4; index++) await attempt('operator-fixture');
    expect((await attempt('operator-fixture')).statusCode).toBe(429);
  });

  it('expires sessions and enforces immediate account disablement', async () => {
    const { app, repository, login, advance } = await setup();
    const first = await login();
    advance(8 * 60 * 60_000 + 1);
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: first.cookie } }))
        .statusCode,
    ).toBe(401);
    const second = await login();
    await repository.disableUser('operator-fixture', new Date().toISOString());
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: second.cookie } }))
        .statusCode,
    ).toBe(401);
  });

  it('switches only to an assigned tenant and revokes the previous cookie', async () => {
    const { app, repository, login } = await setup();
    await repository.provision({
      userId: 'operator-fixture',
      displayName: 'Operator fixture',
      loginHash: hashSensitiveValue('operator-fixture'),
      passwordHash,
      tenantId: 'tenant-b',
      role: 'VIEWER',
    });
    const { cookie, csrf } = await login();
    const headers = { cookie, origin: webOrigin, 'x-csrf-token': csrf };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/switch-tenant',
          headers,
          payload: { tenantId: 'unassigned' },
        })
      ).statusCode,
    ).toBe(403);
    const switched = await app.inject({
      method: 'POST',
      url: '/api/auth/switch-tenant',
      headers,
      payload: { tenantId: 'tenant-b' },
    });
    expect(switched.statusCode).toBe(200);
    expect(switched.json()).toMatchObject({ tenantId: 'tenant-b', role: 'VIEWER' });
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode,
    ).toBe(401);
  });

  it('protects formerly unguarded private routes and denies unpartitioned operations to tenant operators', async () => {
    const { app, login } = await setup();
    expect((await app.inject({ method: 'GET', url: '/api/beta-trial/runs' })).statusCode).toBe(401);
    const { cookie } = await login();
    expect(
      (await app.inject({ method: 'GET', url: '/api/pilots/projects', headers: { cookie } }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/extension-auth/authorize',
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('binds extension PKCE to the configured client and separates refresh from access tokens', async () => {
    const { app, login } = await setup();
    const { cookie, csrf } = await login();
    const verifier = 'v'.repeat(43);
    const headers = { cookie, origin: webOrigin, 'x-csrf-token': csrf };
    const payload = {
      clientId,
      redirectUri,
      codeChallenge: createPkceChallenge(verifier),
      codeChallengeMethod: 'S256',
      scopes: ['audit:create', 'audit:read'],
    };
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/auth/extension/authorize',
      headers,
      payload: { ...payload, redirectUri: 'https://untrusted.example.test/auth' },
    });
    expect(rejected.statusCode).toBe(400);
    const authorize = await app.inject({
      method: 'POST',
      url: '/api/auth/extension/authorize',
      headers,
      payload,
    });
    expect(authorize.statusCode).toBe(200);
    const authorizationCode = authorize.json<{ authorizationCode: string }>().authorizationCode;
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/auth/extension/token',
      payload: { clientId, redirectUri, codeVerifier: 'w'.repeat(43), authorizationCode },
    });
    expect(invalid.statusCode).toBe(401);
    const exchange = await app.inject({
      method: 'POST',
      url: '/api/auth/extension/token',
      payload: { clientId, redirectUri, codeVerifier: verifier, authorizationCode },
    });
    expect(exchange.statusCode).toBe(200);
    const tokens = exchange.json<{ accessToken: string; refreshToken: string }>();
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { authorization: `Bearer ${tokens.refreshToken}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { authorization: `Bearer ${tokens.accessToken}` },
        })
      ).statusCode,
    ).toBe(200);
    const rotated = await app.inject({
      method: 'POST',
      url: '/api/auth/extension/refresh',
      payload: { clientId, refreshToken: tokens.refreshToken },
    });
    expect(rotated.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/extension/refresh',
          payload: { clientId, refreshToken: tokens.refreshToken },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: {
            authorization: `Bearer ${rotated.json<{ accessToken: string }>().accessToken}`,
          },
        })
      ).statusCode,
    ).toBe(401);
  });
});

function manualResult(tenantId: string): AuditResult {
  const auditId = `review-fixture-${tenantId}`,
    createdAt = '2026-12-07T00:00:00Z';
  return {
    auditId,
    decision: 'MANUAL_REVIEW',
    riskLevel: 'NONE',
    summary: '等待人工核验。',
    findings: [],
    evidence: [],
    suggestions: [],
    compliantRewrite: null,
    checkerResults: [],
    createdAt,
    context: {
      auditId,
      tenantId,
      requestId: 'fixture',
      jurisdiction: 'CN_MAINLAND',
      locale: 'zh-CN',
      platform: 'DEFAULT',
      ruleVersion: 'fixture',
      lawKbVersion: 'fixture',
      evaluatedAt: createdAt,
    },
  };
}

describe('formal resource ownership and extension scope regressions', () => {
  it('does not create a ticket for another tenant when tenantId is omitted', async () => {
    const { app, login, auditStore, reviewStore } = await setup();
    const foreign = manualResult('tenant-b');
    await auditStore.save(foreign, { tenantId: 'tenant-b' });
    const { cookie, csrf } = await login('reviewer-fixture');
    const response = await app.inject({
      method: 'POST',
      url: '/api/reviews',
      headers: { cookie, origin: webOrigin, 'x-csrf-token': csrf },
      payload: { auditRunId: foreign.auditId },
    });
    expect(response.statusCode).toBe(404);
    expect(await reviewStore.findById(foreign.auditId)).toBeUndefined();
  });

  it('keeps a formally tenant-bound platform administrator review list within the selected tenant', async () => {
    const { app, login, reviewStore } = await setup();
    await reviewStore.createFromAuditResult(manualResult('tenant-a'));
    await reviewStore.createFromAuditResult(manualResult('tenant-b'));
    const { cookie } = await login('admin-fixture');
    const response = await app.inject({ method: 'GET', url: '/api/reviews', headers: { cookie } });
    expect(response.statusCode).toBe(200);
    const items = response.json<{ items: Array<{ tenantId: string }> }>().items;
    expect(items).toHaveLength(1);
    expect(items[0]?.tenantId).toBe('tenant-a');
  });

  it('checks key ownership before revocation and denies key management to viewers', async () => {
    const { app, login, product } = await setup();
    product.createTenant(
      createTenantSchema.parse({ tenantId: 'tenant-b', tenantName: 'Synthetic tenant' }),
    );
    const key = product.createApiKey(
      'tenant-b',
      createApiKeySchema.parse({ name: 'Synthetic key' }),
    );
    const administrator = await login('tenant-admin-fixture');
    const denied = await app.inject({
      method: 'DELETE',
      url: `/api/product/api-keys/${key.id}`,
      headers: {
        cookie: administrator.cookie,
        origin: webOrigin,
        'x-csrf-token': administrator.csrf,
      },
    });
    expect(denied.statusCode).toBe(403);
    expect(product.authenticateApiKey(key.apiKey).tenantId).toBe('tenant-b');
    const viewer = await login('viewer-fixture');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/product/tenants/tenant-a/api-keys',
          headers: { cookie: viewer.cookie, origin: webOrigin, 'x-csrf-token': viewer.csrf },
          payload: { name: 'Not permitted' },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('allows an expired extension access credential to revoke its family without granting access', async () => {
    const { app, login, advance } = await setup();
    const { cookie, csrf } = await login();
    const verifier = 'x'.repeat(43);
    const authorize = await app.inject({
      method: 'POST',
      url: '/api/auth/extension/authorize',
      headers: { cookie, origin: webOrigin, 'x-csrf-token': csrf },
      payload: {
        clientId,
        redirectUri,
        codeChallenge: createPkceChallenge(verifier),
        codeChallengeMethod: 'S256',
        scopes: ['audit:create'],
      },
    });
    const exchange = await app.inject({
      method: 'POST',
      url: '/api/auth/extension/token',
      payload: {
        clientId,
        redirectUri,
        codeVerifier: verifier,
        authorizationCode: authorize.json<{ authorizationCode: string }>().authorizationCode,
      },
    });
    expect(exchange.statusCode).toBe(200);
    const tokens = exchange.json<{ accessToken: string; refreshToken: string }>();
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/product/tenants/tenant-a',
          headers: { authorization: `Bearer ${tokens.accessToken}` },
        })
      ).statusCode,
    ).toBe(403);
    advance(16 * 60_000);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { authorization: `Bearer ${tokens.accessToken}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/extension/revoke',
          headers: { authorization: `Bearer ${tokens.accessToken}` },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/extension/refresh',
          payload: { clientId, refreshToken: tokens.refreshToken },
        })
      ).statusCode,
    ).toBe(401);
  });
});
