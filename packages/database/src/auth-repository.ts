import { randomUUID } from 'node:crypto';
import pg from 'pg';

export type AuthEventType =
  | 'ACCOUNT_PROVISIONED'
  | 'PASSWORD_RESET'
  | 'ACCOUNT_DISABLED'
  | 'SESSIONS_REVOKED'
  | 'SESSION_REVOKED'
  | 'WEB_SESSION_CREATED'
  | 'EXTENSION_SESSION_CREATED'
  | 'AUTHORIZATION_CODE_ISSUED'
  | 'AUTHORIZATION_CODE_EXCHANGED'
  | 'REFRESH_ROTATED'
  | 'REFRESH_REPLAY_DETECTED';
export type AuthActorType = 'USER' | 'MAINTENANCE';
export interface AuthEvent {
  id: string;
  eventType: AuthEventType;
  userId: string;
  tenantId?: string;
  sessionId?: string;
  actorType: AuthActorType;
  occurredAt: string;
  metadata: Record<string, never>;
}
function authEvent(
  eventType: AuthEventType,
  userId: string,
  tenantId: string | undefined,
  sessionId: string | undefined,
  actorType: AuthActorType,
  occurredAt = new Date().toISOString(),
): AuthEvent {
  return {
    id: randomUUID(),
    eventType,
    userId,
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    actorType,
    occurredAt,
    metadata: {},
  };
}

export interface AuthPrincipal {
  authVersion?: number;
  userId: string;
  displayName: string;
  tenantId: string;
  role: string;
}
export interface AuthCredential {
  authVersion: number;
  userId: string;
  passwordHash: string;
  enabled: boolean;
}
export interface AuthSessionRecord {
  authVersion: number;
  id: string;
  userId: string;
  tenantId: string;
  kind: 'WEB' | 'EXTENSION';
  accessHash: string;
  accessExpiresAt: string;
  clientId?: string;
  scopes: string[];
  refreshHash?: string;
  refreshExpiresAt?: string;
  revokedAt?: string;
}
export interface AuthCodeRecord {
  authVersion: number;
  issuedFromSessionId: string;
  codeHash: string;
  userId: string;
  tenantId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  expiresAt: string;
  consumedAt?: string;
}
export type RefreshRotation =
  | { status: 'ROTATED'; session: AuthSessionRecord }
  | { status: 'INVALID' | 'REUSED' };
export interface AuthRepository {
  admitLogin(
    loginHash: string,
    now: string,
    maxAttempts: number,
    windowMs: number,
  ): Promise<boolean>;
  clearLoginAttempts(loginHash: string): Promise<void>;
  findCredential(loginHash: string): Promise<AuthCredential | undefined>;
  findPrincipal(userId: string, tenantId: string): Promise<AuthPrincipal | undefined>;
  listPrincipals(userId: string): Promise<AuthPrincipal[]>;
  createSession(session: AuthSessionRecord): Promise<void>;
  findSession(accessHash: string): Promise<AuthSessionRecord | undefined>;
  revokeSession(id: string, now: string): Promise<void>;
  revokeAll(userId: string, now: string, actorType?: AuthActorType): Promise<void>;
  replaceWebSession(oldId: string, replacement: AuthSessionRecord, now: string): Promise<boolean>;
  createCode(code: AuthCodeRecord): Promise<void>;
  consumeCode(input: {
    codeHash: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    now: string;
    session: AuthSessionRecord;
  }): Promise<AuthSessionRecord | undefined>;
  rotateRefresh(input: {
    refreshHash: string;
    clientId: string;
    now: string;
    accessHash: string;
    refreshHashNext: string;
    accessExpiresAt: string;
  }): Promise<RefreshRotation>;
  provision(input: {
    userId: string;
    displayName: string;
    loginHash: string;
    passwordHash: string;
    tenantId: string;
    role: string;
  }): Promise<void>;
  resetPassword(userId: string, passwordHash: string, now: string): Promise<boolean>;
  disableUser(userId: string, now: string): Promise<boolean>;
  close(): Promise<void>;
}

/** Explicit test adapter; production boot must select PostgreSQL. */
export class InMemoryAuthRepository implements AuthRepository {
  readonly events: AuthEvent[] = [];
  readonly principals = new Map<string, AuthPrincipal>();
  readonly credentials = new Map<string, AuthCredential>();
  readonly sessions = new Map<string, AuthSessionRecord>();
  readonly codes = new Map<string, AuthCodeRecord>();
  private readonly attempts = new Map<string, { count: number; start: number }>();
  async admitLogin(hash: string, now: string, max: number, windowMs: number) {
    const time = Date.parse(now);
    const old = this.attempts.get(hash);
    if (!old || old.start + windowMs <= time) {
      this.attempts.set(hash, { count: 1, start: time });
      return true;
    }
    if (old.count >= max) return false;
    old.count++;
    return true;
  }
  async clearLoginAttempts(hash: string) {
    this.attempts.delete(hash);
  }
  private readonly usedRefresh = new Map<string, string>();
  async findCredential(hash: string) {
    const c = this.credentials.get(hash);
    return c && structuredClone(c);
  }
  async findPrincipal(userId: string, tenantId: string) {
    const credential = [...this.credentials.values()].find((c) => c.userId === userId);
    const p = this.principals.get(`${tenantId}:${userId}`);
    return credential?.enabled && p
      ? { ...structuredClone(p), authVersion: credential.authVersion }
      : undefined;
  }
  async listPrincipals(userId: string) {
    const result: AuthPrincipal[] = [];
    for (const p of this.principals.values()) {
      if (p.userId === userId) {
        const current = await this.findPrincipal(userId, p.tenantId);
        if (current) result.push(current);
      }
    }
    return result.sort((a, b) => a.tenantId.localeCompare(b.tenantId));
  }
  async createSession(s: AuthSessionRecord) {
    this.sessions.set(s.id, structuredClone(s));
    this.events.push(
      authEvent(
        s.kind === 'WEB' ? 'WEB_SESSION_CREATED' : 'EXTENSION_SESSION_CREATED',
        s.userId,
        s.tenantId,
        s.id,
        'USER',
      ),
    );
  }
  async findSession(hash: string) {
    const s = [...this.sessions.values()].find((s) => s.accessHash === hash);
    return s && structuredClone(s);
  }
  async revokeSession(id: string, now: string) {
    const s = this.sessions.get(id);
    if (s && !s.revokedAt) {
      s.revokedAt = now;
      this.events.push(authEvent('SESSION_REVOKED', s.userId, s.tenantId, s.id, 'USER', now));
    }
  }
  async revokeAll(userId: string, now: string, actorType: AuthActorType = 'USER') {
    const credential = [...this.credentials.values()].find((c) => c.userId === userId);
    if (credential) credential.authVersion++;
    for (const s of this.sessions.values()) if (s.userId === userId) s.revokedAt = now;
    for (const c of this.codes.values()) if (c.userId === userId) c.consumedAt = now;
    if (credential)
      this.events.push(authEvent('SESSIONS_REVOKED', userId, undefined, undefined, actorType, now));
  }
  async replaceWebSession(oldId: string, s: AuthSessionRecord, now: string) {
    const old = this.sessions.get(oldId);
    if (
      !old ||
      old.kind !== 'WEB' ||
      old.revokedAt ||
      old.accessExpiresAt <= now ||
      old.userId !== s.userId
    )
      return false;
    old.revokedAt = now;
    this.sessions.set(s.id, structuredClone(s));
    this.events.push(
      authEvent('SESSION_REVOKED', old.userId, old.tenantId, old.id, 'USER', now),
      authEvent('WEB_SESSION_CREATED', s.userId, s.tenantId, s.id, 'USER', now),
    );
    return true;
  }
  async createCode(c: AuthCodeRecord) {
    this.codes.set(c.codeHash, structuredClone(c));
    this.events.push(
      authEvent('AUTHORIZATION_CODE_ISSUED', c.userId, c.tenantId, c.issuedFromSessionId, 'USER'),
    );
  }
  async consumeCode(i: {
    codeHash: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    now: string;
    session: AuthSessionRecord;
  }) {
    const c = this.codes.get(i.codeHash);
    const source = c ? this.sessions.get(c.issuedFromSessionId) : undefined;
    if (
      !source ||
      source.kind !== 'WEB' ||
      source.revokedAt ||
      source.accessExpiresAt <= i.now ||
      source.userId !== c?.userId ||
      source.tenantId !== c?.tenantId ||
      !c ||
      c.consumedAt ||
      c.expiresAt <= i.now ||
      c.clientId !== i.clientId ||
      c.redirectUri !== i.redirectUri ||
      c.codeChallenge !== i.codeChallenge
    )
      return undefined;
    c.consumedAt = i.now;
    const s = {
      ...i.session,
      authVersion: c.authVersion,
      userId: c.userId,
      tenantId: c.tenantId,
      scopes: structuredClone(c.scopes),
      clientId: c.clientId,
    };
    this.sessions.set(s.id, structuredClone(s));
    this.events.push(
      authEvent('EXTENSION_SESSION_CREATED', s.userId, s.tenantId, s.id, 'USER', i.now),
      authEvent('AUTHORIZATION_CODE_EXCHANGED', s.userId, s.tenantId, s.id, 'USER', i.now),
    );
    return structuredClone(s);
  }
  async rotateRefresh(i: {
    refreshHash: string;
    clientId: string;
    now: string;
    accessHash: string;
    refreshHashNext: string;
    accessExpiresAt: string;
  }): Promise<RefreshRotation> {
    const used = this.usedRefresh.get(i.refreshHash);
    if (used) {
      const s = this.sessions.get(used);
      if (s?.clientId === i.clientId) {
        s.revokedAt = i.now;
        this.events.push(
          authEvent('REFRESH_REPLAY_DETECTED', s.userId, s.tenantId, s.id, 'USER', i.now),
        );
        return { status: 'REUSED' };
      }
      return { status: 'INVALID' };
    }
    const s = [...this.sessions.values()].find((s) => s.refreshHash === i.refreshHash);
    if (
      !s ||
      s.kind !== 'EXTENSION' ||
      s.clientId !== i.clientId ||
      s.revokedAt ||
      !s.refreshExpiresAt ||
      s.refreshExpiresAt <= i.now
    )
      return { status: 'INVALID' };
    this.usedRefresh.set(i.refreshHash, s.id);
    s.accessHash = i.accessHash;
    s.refreshHash = i.refreshHashNext;
    s.accessExpiresAt =
      i.accessExpiresAt < s.refreshExpiresAt ? i.accessExpiresAt : s.refreshExpiresAt;
    this.events.push(authEvent('REFRESH_ROTATED', s.userId, s.tenantId, s.id, 'USER', i.now));
    return { status: 'ROTATED', session: structuredClone(s) };
  }
  async provision(i: {
    userId: string;
    displayName: string;
    loginHash: string;
    passwordHash: string;
    tenantId: string;
    role: string;
  }) {
    const existing = this.credentials.get(i.loginHash);
    if (existing && existing.userId !== i.userId) throw new Error('AUTH_ACCOUNT_EXISTS');
    this.credentials.set(i.loginHash, {
      userId: i.userId,
      passwordHash: i.passwordHash,
      enabled: true,
      authVersion: existing?.authVersion ?? 1,
    });
    this.principals.set(`${i.tenantId}:${i.userId}`, {
      userId: i.userId,
      displayName: i.displayName,
      tenantId: i.tenantId,
      role: i.role,
    });
    this.events.push(
      authEvent('ACCOUNT_PROVISIONED', i.userId, i.tenantId, undefined, 'MAINTENANCE'),
    );
  }
  async resetPassword(userId: string, passwordHash: string, now: string) {
    const c = [...this.credentials.values()].find((c) => c.userId === userId);
    if (!c) return false;
    c.passwordHash = passwordHash;
    await this.revokeAll(userId, now, 'MAINTENANCE');
    this.events.push(authEvent('PASSWORD_RESET', userId, undefined, undefined, 'MAINTENANCE', now));
    return true;
  }
  async disableUser(userId: string, now: string) {
    const c = [...this.credentials.values()].find((c) => c.userId === userId);
    if (!c) return false;
    c.enabled = false;
    await this.revokeAll(userId, now, 'MAINTENANCE');
    this.events.push(
      authEvent('ACCOUNT_DISABLED', userId, undefined, undefined, 'MAINTENANCE', now),
    );
    return true;
  }
  async close() {}
}

function session(row: Record<string, unknown>): AuthSessionRecord {
  return {
    authVersion: Number(row.auth_version),
    id: String(row.id),
    userId: String(row.user_id),
    tenantId: String(row.tenant_id),
    kind: row.kind as AuthSessionRecord['kind'],
    accessHash: String(row.access_hash),
    accessExpiresAt: new Date(row.access_expires_at as string).toISOString(),
    scopes: row.scopes as string[],
    ...(row.client_id === null ? {} : { clientId: String(row.client_id) }),
    ...(row.refresh_hash === null ? {} : { refreshHash: String(row.refresh_hash) }),
    ...(row.refresh_expires_at === null
      ? {}
      : { refreshExpiresAt: new Date(row.refresh_expires_at as string).toISOString() }),
    ...(row.revoked_at === null
      ? {}
      : { revokedAt: new Date(row.revoked_at as string).toISOString() }),
  };
}
async function appendEvent(db: Pick<pg.Pool, 'query'> | pg.PoolClient, event: AuthEvent) {
  await db.query(
    "INSERT INTO auth_events(id,event_type,user_id,tenant_id,session_id,actor_type,occurred_at,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,'{}')",
    [
      event.id,
      event.eventType,
      event.userId,
      event.tenantId ?? null,
      event.sessionId ?? null,
      event.actorType,
      event.occurredAt,
    ],
  );
}
const insertSession = async (db: Pick<pg.Pool, 'query'> | pg.PoolClient, s: AuthSessionRecord) => {
  await db.query(
    'INSERT INTO auth_sessions(id,user_id,tenant_id,kind,client_id,scopes,access_hash,access_expires_at,refresh_hash,refresh_expires_at,auth_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [
      s.id,
      s.userId,
      s.tenantId,
      s.kind,
      s.clientId ?? null,
      JSON.stringify(s.scopes),
      s.accessHash,
      s.accessExpiresAt,
      s.refreshHash ?? null,
      s.refreshExpiresAt ?? null,
      s.authVersion,
    ],
  );
  await appendEvent(
    db,
    authEvent(
      s.kind === 'WEB' ? 'WEB_SESSION_CREATED' : 'EXTENSION_SESSION_CREATED',
      s.userId,
      s.tenantId,
      s.id,
      'USER',
    ),
  );
};

export class PostgresAuthRepository implements AuthRepository {
  private readonly pool: pg.Pool;
  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString });
  }
  async admitLogin(hash: string, now: string, max: number, windowMs: number) {
    const r = await this.pool.query(
      `INSERT INTO auth_login_attempts(login_hash,attempt_count,window_started_at) VALUES($1,1,$2) ON CONFLICT(login_hash) DO UPDATE SET attempt_count=CASE WHEN auth_login_attempts.window_started_at+($4 * interval '1 millisecond') <= $2::timestamptz THEN 1 ELSE auth_login_attempts.attempt_count+1 END,window_started_at=CASE WHEN auth_login_attempts.window_started_at+($4 * interval '1 millisecond') <= $2::timestamptz THEN $2::timestamptz ELSE auth_login_attempts.window_started_at END WHERE auth_login_attempts.window_started_at+($4 * interval '1 millisecond') <= $2::timestamptz OR auth_login_attempts.attempt_count<$3 RETURNING attempt_count`,
      [hash, now, max, windowMs],
    );
    return Boolean(r.rowCount);
  }
  async clearLoginAttempts(hash: string) {
    await this.pool.query('DELETE FROM auth_login_attempts WHERE login_hash=$1', [hash]);
  }
  async findCredential(hash: string): Promise<AuthCredential | undefined> {
    const r = await this.pool.query(
      'SELECT c.user_id,c.password_hash,c.auth_version,u.status FROM auth_credentials c JOIN users u ON u.id=c.user_id WHERE c.login_hash=$1',
      [hash],
    );
    const row = r.rows[0];
    return row
      ? {
          userId: row.user_id,
          passwordHash: row.password_hash,
          enabled: row.status === 'ACTIVE',
          authVersion: Number(row.auth_version),
        }
      : undefined;
  }
  async findPrincipal(userId: string, tenantId: string): Promise<AuthPrincipal | undefined> {
    return (await this.listPrincipals(userId)).find((p) => p.tenantId === tenantId);
  }
  async listPrincipals(userId: string): Promise<AuthPrincipal[]> {
    const r = await this.pool.query(
      "SELECT u.id,u.display_name,m.tenant_id,m.role,c.auth_version FROM users u JOIN tenant_members m ON m.user_id=u.id JOIN auth_credentials c ON c.user_id=u.id WHERE u.id=$1 AND u.status='ACTIVE' ORDER BY m.tenant_id",
      [userId],
    );
    return r.rows.map((row) => ({
      userId: row.id,
      displayName: row.display_name,
      tenantId: row.tenant_id,
      role: row.role,
      authVersion: Number(row.auth_version),
    }));
  }
  async createSession(s: AuthSessionRecord) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await insertSession(c, s);
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async findSession(hash: string) {
    const r = await this.pool.query('SELECT * FROM auth_sessions WHERE access_hash=$1', [hash]);
    return r.rows[0] ? session(r.rows[0]) : undefined;
  }
  async revokeSession(id: string, now: string) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await c.query(
        'UPDATE auth_sessions SET revoked_at=$2 WHERE id=$1 AND revoked_at IS NULL RETURNING user_id,tenant_id',
        [id, now],
      );
      if (r.rowCount)
        await appendEvent(
          c,
          authEvent('SESSION_REVOKED', r.rows[0].user_id, r.rows[0].tenant_id, id, 'USER', now),
        );
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async revokeAll(userId: string, now: string, actorType: AuthActorType = 'USER') {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const changed = await c.query(
        'UPDATE auth_credentials SET auth_version=auth_version+1 WHERE user_id=$1',
        [userId],
      );
      await this.revokeUserInTransaction(c, userId, now);
      if (changed.rowCount)
        await appendEvent(
          c,
          authEvent('SESSIONS_REVOKED', userId, undefined, undefined, actorType, now),
        );
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  private async revokeUserInTransaction(c: pg.PoolClient, userId: string, now: string) {
    await c.query('UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,$2) WHERE user_id=$1', [
      userId,
      now,
    ]);
    await c.query(
      'UPDATE auth_extension_codes SET consumed_at=COALESCE(consumed_at,$2) WHERE user_id=$1',
      [userId, now],
    );
  }
  async replaceWebSession(oldId: string, s: AuthSessionRecord, now: string) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await c.query(
        "UPDATE auth_sessions SET revoked_at=$2 WHERE id=$1 AND kind='WEB' AND user_id=$3 AND revoked_at IS NULL AND access_expires_at>$2 RETURNING id,tenant_id",
        [oldId, now, s.userId],
      );
      if (!r.rowCount) {
        await c.query('ROLLBACK');
        return false;
      }
      await appendEvent(
        c,
        authEvent('SESSION_REVOKED', s.userId, r.rows[0].tenant_id, oldId, 'USER', now),
      );
      await insertSession(c, s);
      await c.query('COMMIT');
      return true;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async createCode(code: AuthCodeRecord) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        'INSERT INTO auth_extension_codes(code_hash,user_id,tenant_id,client_id,redirect_uri,code_challenge,scopes,expires_at,issued_from_session_id,auth_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [
          code.codeHash,
          code.userId,
          code.tenantId,
          code.clientId,
          code.redirectUri,
          code.codeChallenge,
          JSON.stringify(code.scopes),
          code.expiresAt,
          code.issuedFromSessionId,
          code.authVersion,
        ],
      );
      await appendEvent(
        c,
        authEvent(
          'AUTHORIZATION_CODE_ISSUED',
          code.userId,
          code.tenantId,
          code.issuedFromSessionId,
          'USER',
        ),
      );
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async consumeCode(i: {
    codeHash: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    now: string;
    session: AuthSessionRecord;
  }) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await c.query(
        `UPDATE auth_extension_codes SET consumed_at=$5 WHERE code_hash=$1 AND client_id=$2 AND redirect_uri=$3 AND code_challenge=$4 AND consumed_at IS NULL AND expires_at>$5 AND EXISTS(SELECT 1 FROM auth_sessions s WHERE s.id=issued_from_session_id AND s.kind='WEB' AND s.revoked_at IS NULL AND s.access_expires_at>$5 AND s.auth_version=auth_extension_codes.auth_version AND EXISTS(SELECT 1 FROM auth_credentials a WHERE a.user_id=auth_extension_codes.user_id AND a.auth_version=auth_extension_codes.auth_version)) RETURNING *`,
        [i.codeHash, i.clientId, i.redirectUri, i.codeChallenge, i.now],
      );
      if (!r.rowCount) {
        await c.query('ROLLBACK');
        return undefined;
      }
      const row = r.rows[0];
      const s = {
        ...i.session,
        authVersion: Number(row.auth_version),
        userId: row.user_id as string,
        tenantId: row.tenant_id as string,
        clientId: row.client_id as string,
        scopes: row.scopes as string[],
      };
      await insertSession(c, s);
      await appendEvent(
        c,
        authEvent('AUTHORIZATION_CODE_EXCHANGED', s.userId, s.tenantId, s.id, 'USER', i.now),
      );
      await c.query('COMMIT');
      return s;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async rotateRefresh(i: {
    refreshHash: string;
    clientId: string;
    now: string;
    accessHash: string;
    refreshHashNext: string;
    accessExpiresAt: string;
  }): Promise<RefreshRotation> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const match = await c.query(
        'SELECT id FROM auth_sessions WHERE refresh_hash=$1 UNION SELECT session_id AS id FROM auth_used_refresh_tokens WHERE token_hash=$1 LIMIT 1',
        [i.refreshHash],
      );
      const r = await c.query('SELECT * FROM auth_sessions WHERE id=$1 FOR UPDATE', [
        match.rows[0]?.id ?? null,
      ]);
      if (!r.rowCount) {
        await c.query('ROLLBACK');
        return { status: 'INVALID' };
      }
      const row = r.rows[0];
      if (row.client_id !== i.clientId || row.kind !== 'EXTENSION') {
        await c.query('ROLLBACK');
        return { status: 'INVALID' };
      }
      if (row.refresh_hash !== i.refreshHash) {
        await c.query('UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,$2) WHERE id=$1', [
          row.id,
          i.now,
        ]);
        await appendEvent(
          c,
          authEvent('REFRESH_REPLAY_DETECTED', row.user_id, row.tenant_id, row.id, 'USER', i.now),
        );
        await c.query('COMMIT');
        return { status: 'REUSED' };
      }
      if (row.revoked_at || new Date(row.refresh_expires_at).getTime() <= Date.parse(i.now)) {
        await c.query('ROLLBACK');
        return { status: 'INVALID' };
      }
      await c.query(
        'INSERT INTO auth_used_refresh_tokens(token_hash,session_id,used_at) VALUES($1,$2,$3)',
        [i.refreshHash, row.id, i.now],
      );
      const next = await c.query(
        'UPDATE auth_sessions SET access_hash=$2,refresh_hash=$3,access_expires_at=LEAST($4::timestamptz,refresh_expires_at) WHERE id=$1 RETURNING *',
        [row.id, i.accessHash, i.refreshHashNext, i.accessExpiresAt],
      );
      await appendEvent(
        c,
        authEvent('REFRESH_ROTATED', row.user_id, row.tenant_id, row.id, 'USER', i.now),
      );
      await c.query('COMMIT');
      return { status: 'ROTATED', session: session(next.rows[0]) };
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async provision(i: {
    userId: string;
    displayName: string;
    loginHash: string;
    passwordHash: string;
    tenantId: string;
    role: string;
  }) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        "INSERT INTO users(id,display_name,status,payload) VALUES($1,$2,'ACTIVE','{}') ON CONFLICT(id) DO NOTHING",
        [i.userId, i.displayName],
      );
      await c.query(
        'INSERT INTO auth_credentials(user_id,login_hash,password_hash) VALUES($1,$2,$3) ON CONFLICT(user_id) DO NOTHING',
        [i.userId, i.loginHash, i.passwordHash],
      );
      await c.query(
        "INSERT INTO tenant_members(id,tenant_id,user_id,role,payload) VALUES($1,$2,$3,$4,'{}') ON CONFLICT(tenant_id,user_id) DO UPDATE SET role=EXCLUDED.role",
        [`${i.tenantId}:${i.userId}`, i.tenantId, i.userId, i.role],
      );
      await appendEvent(
        c,
        authEvent('ACCOUNT_PROVISIONED', i.userId, i.tenantId, undefined, 'MAINTENANCE'),
      );
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async resetPassword(userId: string, passwordHash: string, now: string) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await c.query(
        'UPDATE auth_credentials SET password_hash=$2,auth_version=auth_version+1,updated_at=$3 WHERE user_id=$1',
        [userId, passwordHash, now],
      );
      await this.revokeUserInTransaction(c, userId, now);
      if (r.rowCount)
        await appendEvent(
          c,
          authEvent('PASSWORD_RESET', userId, undefined, undefined, 'MAINTENANCE', now),
        );
      await c.query('COMMIT');
      return r.rowCount === 1;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async disableUser(userId: string, now: string) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await c.query("UPDATE users SET status='DISABLED',updated_at=$2 WHERE id=$1", [
        userId,
        now,
      ]);
      await this.revokeUserInTransaction(c, userId, now);
      if (r.rowCount)
        await appendEvent(
          c,
          authEvent('ACCOUNT_DISABLED', userId, undefined, undefined, 'MAINTENANCE', now),
        );
      await c.query('COMMIT');
      return r.rowCount === 1;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async close() {
    await this.pool.end();
  }
}
