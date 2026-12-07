import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPkceChallenge, hashSensitiveValue } from '@job-compliance/core';
import {
  PostgresAuthRepository,
  type AuthCodeRecord,
  type AuthSessionRecord,
} from './auth-repository.js';

const url = process.env.TEST_DATABASE_URL;
if (!url)
  throw new Error('TEST_DATABASE_URL is required for authentication PostgreSQL integration tests');
const repo = new PostgresAuthRepository(url),
  other = new PostgresAuthRepository(url),
  pool = new pg.Pool({ connectionString: url });
const users: string[] = [];
let userId: string, tenantId: string;
const hash = (value: string) => hashSensitiveValue(value);
const future = () => new Date(Date.now() + 60 * 60_000).toISOString();
function record(kind: 'WEB' | 'EXTENSION' = 'WEB'): AuthSessionRecord {
  return {
    id: randomUUID(),
    userId,
    tenantId,
    authVersion: 1,
    kind,
    accessHash: hash(randomUUID()),
    accessExpiresAt: future(),
    scopes: kind === 'EXTENSION' ? ['audit:create'] : [],
    ...(kind === 'EXTENSION'
      ? { clientId: 'test-client', refreshHash: hash(randomUUID()), refreshExpiresAt: future() }
      : {}),
  };
}
async function authorization(source: AuthSessionRecord): Promise<AuthCodeRecord> {
  const c: AuthCodeRecord = {
    issuedFromSessionId: source.id,
    authVersion: source.authVersion,
    codeHash: hash(randomUUID()),
    userId,
    tenantId,
    clientId: 'test-client',
    redirectUri: 'https://test.chromiumapp.org/auth',
    codeChallenge: createPkceChallenge('test-verifier-with-more-than-forty-three-characters'),
    scopes: ['audit:create'],
    expiresAt: future(),
  };
  await repo.createCode(c);
  return c;
}

beforeEach(async () => {
  userId = randomUUID();
  tenantId = 'auth-test-' + randomUUID();
  users.push(userId);
  await repo.provision({
    userId,
    tenantId,
    displayName: 'Synthetic reviewer',
    role: 'AUDIT_OPERATOR',
    loginHash: hash(userId),
    passwordHash: 'synthetic-test-verifier',
  });
});
afterAll(async () => {
  try {
    if (users.length) {
      await pool.query('DELETE FROM auth_events WHERE user_id=ANY($1)', [users]);
      await pool.query('DELETE FROM auth_extension_codes WHERE user_id=ANY($1)', [users]);
      await pool.query(
        'DELETE FROM auth_used_refresh_tokens WHERE session_id IN(SELECT id FROM auth_sessions WHERE user_id=ANY($1))',
        [users],
      );
      await pool.query('DELETE FROM auth_sessions WHERE user_id=ANY($1)', [users]);
      await pool.query('DELETE FROM auth_credentials WHERE user_id=ANY($1)', [users]);
      await pool.query('DELETE FROM tenant_members WHERE user_id=ANY($1)', [users]);
      await pool.query('DELETE FROM users WHERE id=ANY($1)', [users]);
      await pool.query('DELETE FROM auth_login_attempts WHERE login_hash=ANY($1)', [
        users.map(hash),
      ]);
    }
  } finally {
    await Promise.all([repo.close(), other.close(), pool.end()]);
  }
});

describe('PostgreSQL authentication transactions', () => {
  it('persists session state across repository instances and enforces source user/tenant binding', async () => {
    const web = record();
    await repo.createSession(web);
    expect((await other.findSession(web.accessHash))?.id).toBe(web.id);
    const c = await authorization(web);
    await expect(
      repo.createCode({ ...c, codeHash: hash(randomUUID()), tenantId: 'other-tenant' }),
    ).rejects.toMatchObject({ code: '23503' });
    await repo.revokeSession(web.id, new Date().toISOString());
    expect((await other.findSession(web.accessHash))?.revokedAt).toBeTruthy();
  });
  it('consumes an authorization code exactly once under concurrent exchange', async () => {
    const web = record();
    await repo.createSession(web);
    const c = await authorization(web);
    const base = {
      codeHash: c.codeHash,
      clientId: c.clientId,
      redirectUri: c.redirectUri,
      codeChallenge: c.codeChallenge,
      now: new Date().toISOString(),
    };
    const results = await Promise.all([
      repo.consumeCode({ ...base, session: record('EXTENSION') }),
      other.consumeCode({ ...base, session: record('EXTENSION') }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.find(Boolean)).toMatchObject({ userId, tenantId, authVersion: 1 });
  });
  it('rejects code redemption after the source web session is revoked', async () => {
    const web = record();
    await repo.createSession(web);
    const c = await authorization(web);
    await repo.revokeSession(web.id, new Date().toISOString());
    expect(
      await other.consumeCode({
        codeHash: c.codeHash,
        clientId: c.clientId,
        redirectUri: c.redirectUri,
        codeChallenge: c.codeChallenge,
        now: new Date().toISOString(),
        session: record('EXTENSION'),
      }),
    ).toBeUndefined();
  });
  it('commits family revocation when a refresh token is concurrently replayed', async () => {
    const ext = record('EXTENSION');
    await repo.createSession(ext);
    const now = new Date().toISOString();
    const args = {
      refreshHash: ext.refreshHash!,
      clientId: ext.clientId!,
      now,
      accessExpiresAt: future(),
    };
    const results = await Promise.all([
      repo.rotateRefresh({
        ...args,
        accessHash: hash(randomUUID()),
        refreshHashNext: hash(randomUUID()),
      }),
      other.rotateRefresh({
        ...args,
        accessHash: hash(randomUUID()),
        refreshHashNext: hash(randomUUID()),
      }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['REUSED', 'ROTATED']);
    const winner = results.find((r) => r.status === 'ROTATED');
    if (winner?.status !== 'ROTATED') throw new Error('expected a rotation winner');
    expect((await other.findSession(winner.session.accessHash))?.revokedAt).toBeTruthy();
    const evidence = await pool.query(
      'SELECT event_type,actor_type,metadata FROM auth_events WHERE user_id=$1 AND session_id=$2 ORDER BY occurred_at,id',
      [userId, ext.id],
    );
    expect(evidence.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event_type: 'REFRESH_ROTATED',
          actor_type: 'USER',
          metadata: {},
        }),
        expect.objectContaining({
          event_type: 'REFRESH_REPLAY_DETECTED',
          actor_type: 'USER',
          metadata: {},
        }),
      ]),
    );
    expect(JSON.stringify(evidence.rows)).not.toContain(ext.refreshHash);
  });
  it('atomically bounds login attempts across instances', async () => {
    const now = new Date().toISOString(),
      loginHash = hash(userId);
    const attempts = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        (i % 2 ? repo : other).admitLogin(loginHash, now, 5, 15 * 60_000),
      ),
    );
    expect(attempts.filter(Boolean)).toHaveLength(5);
    await repo.clearLoginAttempts(loginHash);
    expect(await other.admitLogin(loginHash, now, 5, 15 * 60_000)).toBe(true);
  });
  it('increments the security version and invalidates all outstanding sessions and codes on reset', async () => {
    const web = record();
    await repo.createSession(web);
    const c = await authorization(web);
    expect(
      await repo.resetPassword(userId, 'replacement-synthetic-verifier', new Date().toISOString()),
    ).toBe(true);
    expect((await other.findPrincipal(userId, tenantId))?.authVersion).toBe(2);
    expect((await other.findSession(web.accessHash))?.revokedAt).toBeTruthy();
    expect(
      await other.consumeCode({
        codeHash: c.codeHash,
        clientId: c.clientId,
        redirectUri: c.redirectUri,
        codeChallenge: c.codeChallenge,
        now: new Date().toISOString(),
        session: record('EXTENSION'),
      }),
    ).toBeUndefined();
    // A late insert from an already-running login retains version 1 and cannot authenticate.
    const late = record();
    await other.createSession(late);
    expect((await other.findSession(late.accessHash))?.authVersion).not.toBe(
      (await repo.findPrincipal(userId, tenantId))?.authVersion,
    );
  });
  it('removes principals immediately when an account is disabled', async () => {
    const web = record();
    await repo.createSession(web);
    await repo.disableUser(userId, new Date().toISOString());
    expect(await other.findPrincipal(userId, tenantId)).toBeUndefined();
    expect((await other.findSession(web.accessHash))?.revokedAt).toBeTruthy();
  });

  it('stores only whitelisted lifecycle evidence, including maintenance operations', async () => {
    const web = record();
    await repo.createSession(web);
    await repo.revokeSession(web.id, new Date().toISOString());
    await repo.resetPassword(userId, 'replacement-synthetic-verifier', new Date().toISOString());
    await repo.revokeAll(userId, new Date().toISOString(), 'MAINTENANCE');
    await repo.disableUser(userId, new Date().toISOString());
    const rows = await pool.query('SELECT * FROM auth_events WHERE user_id=$1', [userId]);
    expect(rows.rows.map((row) => row.event_type)).toEqual(
      expect.arrayContaining([
        'ACCOUNT_PROVISIONED',
        'WEB_SESSION_CREATED',
        'SESSION_REVOKED',
        'PASSWORD_RESET',
        'SESSIONS_REVOKED',
        'ACCOUNT_DISABLED',
      ]),
    );
    expect(
      rows.rows
        .filter((row) =>
          ['PASSWORD_RESET', 'ACCOUNT_PROVISIONED', 'ACCOUNT_DISABLED'].includes(row.event_type),
        )
        .every((row) => row.actor_type === 'MAINTENANCE'),
    ).toBe(true);
    const serialized = JSON.stringify(rows.rows);
    for (const secret of [
      web.accessHash,
      hash(userId),
      'synthetic-test-verifier',
      'replacement-synthetic-verifier',
    ])
      expect(serialized).not.toContain(secret);
    expect(rows.rows.every((row) => Object.keys(row.metadata).length === 0)).toBe(true);
    await expect(
      pool.query(
        "INSERT INTO auth_events(id,event_type,user_id,actor_type,metadata) VALUES($1,'PASSWORD_RESET',$2,'MAINTENANCE',$3)",
        [randomUUID(), userId, { password: 'not-allowed' }],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
