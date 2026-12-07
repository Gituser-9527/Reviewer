import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPkceChallenge, hashPassword, hashSensitiveValue } from '@job-compliance/core';
import { InMemoryAuthRepository } from '@job-compliance/database';
import { AuthSessionService } from './session-service.js';

const password = 'Synthetic-Password-Only-2026';
const verifier = 'test-verifier-with-at-least-forty-three-characters-2026';
const clientId = 'test-extension',
  redirectUri = 'https://test.chromiumapp.org/auth';
let repo: InMemoryAuthRepository, service: AuthSessionService, now: number;
beforeEach(async () => {
  now = Date.parse('2026-12-07T00:00:00Z');
  repo = new InMemoryAuthRepository();
  await repo.provision({
    userId: 'user-a',
    displayName: '测试审核员',
    loginHash: hashSensitiveValue('tester'),
    passwordHash: await hashPassword(password),
    tenantId: 'tenant-a',
    role: 'AUDIT_OPERATOR',
  });
  service = new AuthSessionService(repo, { now: () => new Date(now) });
});
const login = () => service.login({ loginName: 'tester', password });
async function code() {
  const web = await login();
  return service.authorizeExtension({
    userId: web.context.userId,
    tenantId: web.context.tenantId,
    sessionId: web.sessionId,
    clientId,
    redirectUri,
    codeChallenge: createPkceChallenge(verifier),
    scopes: ['audit:create', 'audit:read'],
  });
}
async function extension() {
  return service.exchangeCode({ ...(await code()), clientId, redirectUri, codeVerifier: verifier });
}

describe('persisted authentication lifecycle', () => {
  it('cannot authenticate a late session created by a login racing with password reset', async () => {
    const original = repo.createSession.bind(repo);
    vi.spyOn(repo, 'createSession').mockImplementationOnce(async (record) => {
      await repo.resetPassword(
        'user-a',
        await hashPassword(password + 'replacement'),
        new Date(now).toISOString(),
      );
      await original(record);
    });
    await expect(login()).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  });
  it('returns the same credentials error for unknown, wrong-password and disabled accounts', async () => {
    await expect(service.login({ loginName: 'unknown', password })).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    await expect(
      service.login({ loginName: 'tester', password: 'wrong-password' }),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    await repo.disableUser('user-a', new Date(now).toISOString());
    await expect(login()).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  });
  it('persists hashes only and reloads current roles on every authentication', async () => {
    const web = await service.login({ loginName: ' TESTER ', password });
    expect(web.context).toMatchObject({
      userId: 'user-a',
      tenantId: 'tenant-a',
      role: 'AUDIT_OPERATOR',
    });
    expect(web.csrfToken).toBe(hashSensitiveValue(`csrf:${web.accessToken}`));
    expect(JSON.stringify([...repo.sessions.values()])).not.toContain(web.accessToken);
    repo.principals.get('tenant-a:user-a')!.role = 'VIEWER';
    expect((await service.authenticate(web.accessToken)).context.role).toBe('VIEWER');
    repo.principals.delete('tenant-a:user-a');
    await expect(service.authenticate(web.accessToken)).rejects.toMatchObject({
      code: 'SESSION_INVALID',
    });
  });
  it('shares expiry and immediate revocation across service instances', async () => {
    const web = await login();
    const other = new AuthSessionService(repo, { now: () => new Date(now) });
    expect((await other.authenticate(web.accessToken)).kind).toBe('WEB');
    await service.logout(web.accessToken);
    await expect(other.authenticate(web.accessToken)).rejects.toMatchObject({
      code: 'SESSION_INVALID',
    });
    const next = await login();
    now += 8 * 60 * 60_000;
    await expect(other.authenticate(next.accessToken)).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
  });
  it('allows only real memberships and rotates the web session when switching tenant', async () => {
    repo.principals.set('tenant-b:user-a', {
      userId: 'user-a',
      displayName: '测试审核员',
      tenantId: 'tenant-b',
      role: 'VIEWER',
    });
    const web = await login();
    expect(await service.listTenants('user-a')).toHaveLength(2);
    await expect(service.switchTenant(web.accessToken, 'tenant-other')).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    const switched = await service.switchTenant(web.accessToken, 'tenant-b');
    expect(switched.context).toMatchObject({ tenantId: 'tenant-b', role: 'VIEWER' });
    await expect(service.authenticate(web.accessToken)).rejects.toMatchObject({
      code: 'SESSION_INVALID',
    });
  });
  it('binds an authorization code to PKCE, client, redirect and a single atomic exchange', async () => {
    const issued = await code();
    const args = {
      authorizationCode: issued.authorizationCode,
      clientId,
      redirectUri,
      codeVerifier: verifier,
    };
    await expect(service.exchangeCode({ ...args, clientId: 'other-client' })).rejects.toMatchObject(
      { code: 'PKCE_INVALID' },
    );
    await expect(
      service.exchangeCode({ ...args, redirectUri: redirectUri + 'other' }),
    ).rejects.toMatchObject({ code: 'PKCE_INVALID' });
    await expect(
      service.exchangeCode({
        ...args,
        codeVerifier: 'wrong-verifier-with-at-least-forty-three-characters',
      }),
    ).rejects.toMatchObject({ code: 'PKCE_INVALID' });
    const results = await Promise.allSettled([
      service.exchangeCode(args),
      service.exchangeCode(args),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = results.find((r) => r.status === 'fulfilled');
    expect(winner?.status).toBe('fulfilled');
    if (winner?.status === 'fulfilled')
      expect((await service.authenticate(winner.value.accessToken)).context.tenantId).toBe(
        'tenant-a',
      );
  });
  it('never accepts refresh as access, rotates access, and revokes a family on refresh replay', async () => {
    const first = await extension();
    await expect(service.authenticate(first.refreshToken)).rejects.toMatchObject({
      code: 'SESSION_INVALID',
    });
    const second = await service.refresh({ clientId, refreshToken: first.refreshToken });
    expect((await service.authenticate(second.accessToken)).kind).toBe('EXTENSION');
    await expect(service.authenticate(first.accessToken)).rejects.toMatchObject({
      code: 'SESSION_INVALID',
    });
    await expect(
      service.refresh({ clientId, refreshToken: first.refreshToken }),
    ).rejects.toMatchObject({ code: 'REFRESH_REUSED' });
    await expect(service.authenticate(second.accessToken)).rejects.toMatchObject({
      code: 'SESSION_INVALID',
    });
    expect(repo.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eventType: 'WEB_SESSION_CREATED', actorType: 'USER' }),
        expect.objectContaining({ eventType: 'AUTHORIZATION_CODE_EXCHANGED', actorType: 'USER' }),
        expect.objectContaining({ eventType: 'REFRESH_ROTATED', sessionId: first.sessionId }),
        expect.objectContaining({
          eventType: 'REFRESH_REPLAY_DETECTED',
          sessionId: first.sessionId,
        }),
      ]),
    );
    const events = JSON.stringify(repo.events);
    for (const secret of [
      first.accessToken,
      first.refreshToken,
      second.accessToken,
      second.refreshToken,
      password,
    ])
      expect(events).not.toContain(secret);
    expect(repo.events.every((event) => Object.keys(event.metadata).length === 0)).toBe(true);
  });
  it('expires access independently of the absolute refresh lifetime', async () => {
    const first = await extension();
    now += 15 * 60_000;
    await expect(service.authenticate(first.accessToken)).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
    const second = await service.refresh({ clientId, refreshToken: first.refreshToken });
    expect(second.refreshExpiresAt).toBe(first.refreshExpiresAt);
    now += 24 * 60 * 60_000;
    await expect(
      service.refresh({ clientId, refreshToken: second.refreshToken }),
    ).rejects.toMatchObject({ code: 'SESSION_INVALID' });
  });
  it('revokes pending codes and all sessions on password reset or account disable', async () => {
    const web = await login();
    const issued = await service.authorizeExtension({
      userId: 'user-a',
      tenantId: 'tenant-a',
      sessionId: web.sessionId,
      clientId,
      redirectUri,
      codeChallenge: createPkceChallenge(verifier),
      scopes: ['audit:create'],
    });
    const ext = await extension();
    await repo.resetPassword(
      'user-a',
      await hashPassword(password + 'new'),
      new Date(now).toISOString(),
    );
    await expect(service.authenticate(web.accessToken)).rejects.toMatchObject({
      code: 'SESSION_INVALID',
    });
    await expect(service.authenticate(ext.accessToken)).rejects.toMatchObject({
      code: 'SESSION_INVALID',
    });
    await expect(
      service.exchangeCode({ ...issued, clientId, redirectUri, codeVerifier: verifier }),
    ).rejects.toMatchObject({ code: 'PKCE_INVALID' });
  });
  it('cannot redeem an authorization code after its source web session logs out', async () => {
    const web = await login();
    const issued = await service.authorizeExtension({
      userId: 'user-a',
      tenantId: 'tenant-a',
      sessionId: web.sessionId,
      clientId,
      redirectUri,
      codeChallenge: createPkceChallenge(verifier),
      scopes: ['audit:create'],
    });
    await service.logout(web.accessToken);
    await expect(
      service.exchangeCode({ ...issued, clientId, redirectUri, codeVerifier: verifier }),
    ).rejects.toMatchObject({ code: 'PKCE_INVALID' });
  });
  it('throttles account attempts across service instances and resets the fixed window', async () => {
    const other = new AuthSessionService(repo, { now: () => new Date(now) });
    for (let i = 0; i < 5; i++)
      await expect(
        (i % 2 ? other : service).login({ loginName: 'tester', password: 'invalid' }),
      ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    await expect(login()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    now += 15 * 60_000;
    expect((await login()).context.userId).toBe('user-a');
  });
  it('does not grant extension scopes beyond the current role', async () => {
    const web = await login();
    await expect(
      service.authorizeExtension({
        userId: 'user-a',
        tenantId: 'tenant-a',
        sessionId: web.sessionId,
        clientId,
        redirectUri,
        codeChallenge: createPkceChallenge(verifier),
        scopes: ['feedback:create'],
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    const ext = await extension();
    repo.principals.get('tenant-a:user-a')!.role = 'VIEWER';
    expect((await service.authenticate(ext.accessToken)).scopes).toEqual(['audit:read']);
  });
});
