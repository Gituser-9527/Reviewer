import { randomBytes, randomUUID } from 'node:crypto';
import {
  createPkceChallenge,
  hashPassword,
  hashSensitiveValue,
  verifyPassword,
} from '@job-compliance/core';
import type { AuthPrincipal, AuthRepository, AuthSessionRecord } from '@job-compliance/database';
import type { Role } from './service.js';

export type AuthSessionErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'SESSION_INVALID'
  | 'SESSION_EXPIRED'
  | 'ACCESS_DENIED'
  | 'REFRESH_REUSED'
  | 'PKCE_INVALID'
  | 'RATE_LIMITED';
export class AuthSessionError extends Error {
  constructor(readonly code: AuthSessionErrorCode) {
    super(code);
    this.name = 'AuthSessionError';
  }
}
export interface SessionContext {
  userId: string;
  displayName: string;
  tenantId: string;
  role: Role;
}
export interface AuthenticatedSession {
  sessionId: string;
  kind: 'WEB' | 'EXTENSION';
  expiresAt: string;
  context: SessionContext;
  scopes: string[];
  csrfToken?: string;
}
export interface WebLoginResult {
  accessToken: string;
  expiresAt: string;
  context: SessionContext;
  sessionId: string;
  csrfToken: string;
}
export interface ExtensionTokenResult {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  refreshExpiresAt: string;
  context: SessionContext;
  sessionId: string;
  scopes: string[];
}
export interface SessionServiceOptions {
  now?: () => Date;
  webLifetimeMs?: number;
  accessLifetimeMs?: number;
  refreshLifetimeMs?: number;
}
const roleNames: readonly Role[] = [
  'SUPER_ADMIN',
  'TENANT_ADMIN',
  'COMPLIANCE_MANAGER',
  'REVIEWER',
  'RULE_OPERATOR',
  'VIEWER',
  'AUDIT_OPERATOR',
];
const extensionScopeNames = [
  'web_capture:create',
  'web_capture:read',
  'web_capture:correct',
  'audit:create',
  'audit:read',
  'feedback:create',
] as const;
const allowedScopes = (role: Role): readonly string[] =>
  role === 'SUPER_ADMIN'
    ? extensionScopeNames
    : role === 'AUDIT_OPERATOR'
      ? [
          'web_capture:create',
          'web_capture:read',
          'web_capture:correct',
          'audit:create',
          'audit:read',
        ]
      : role === 'REVIEWER' || role === 'COMPLIANCE_MANAGER'
        ? ['web_capture:read', 'audit:read', 'feedback:create']
        : ['web_capture:read', 'audit:read'];
const token = (prefix: string) => prefix + randomBytes(32).toString('base64url');
const isToken = (value: string, prefix: string) =>
  new RegExp(`^${prefix}[A-Za-z0-9_-]{43}$`, 'u').test(value);
const loginHash = (value: string) => hashSensitiveValue(value.trim().toLowerCase());
let dummyVerifier: Promise<string> | undefined;

/** Database identity is reloaded on every request; no client supplied role is trusted. */
export class AuthSessionService {
  private readonly revisions = new WeakMap<SessionContext, number>();
  private readonly now: () => Date;
  private readonly webLifetime: number;
  private readonly accessLifetime: number;
  private readonly refreshLifetime: number;
  constructor(
    readonly repository: AuthRepository,
    options: SessionServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.webLifetime = Math.min(options.webLifetimeMs ?? 8 * 60 * 60_000, 8 * 60 * 60_000);
    this.accessLifetime = Math.min(options.accessLifetimeMs ?? 15 * 60_000, 15 * 60_000);
    this.refreshLifetime = Math.min(
      options.refreshLifetimeMs ?? 24 * 60 * 60_000,
      24 * 60 * 60_000,
    );
  }
  private context(principal: AuthPrincipal | undefined): SessionContext {
    if (!principal || !roleNames.includes(principal.role as Role))
      throw new AuthSessionError('ACCESS_DENIED');
    const context: SessionContext = {
      userId: principal.userId,
      displayName: principal.displayName,
      tenantId: principal.tenantId,
      role: principal.role as Role,
    };
    this.revisions.set(context, principal.authVersion ?? 1);
    return context;
  }
  private async current(userId: string, tenantId: string) {
    return this.context(await this.repository.findPrincipal(userId, tenantId));
  }
  private web(context: SessionContext): { result: WebLoginResult; record: AuthSessionRecord } {
    const accessToken = token('jca_web_');
    const expiresAt = new Date(this.now().getTime() + this.webLifetime).toISOString();
    const sessionId = randomUUID();
    return {
      result: {
        accessToken,
        expiresAt,
        context,
        sessionId,
        csrfToken: hashSensitiveValue(`csrf:${accessToken}`),
      },
      record: {
        authVersion: this.revisions.get(context) ?? 1,
        id: sessionId,
        userId: context.userId,
        tenantId: context.tenantId,
        kind: 'WEB',
        accessHash: hashSensitiveValue(accessToken),
        accessExpiresAt: expiresAt,
        scopes: [],
      },
    };
  }
  async login(input: {
    loginName: string;
    password: string;
    tenantId?: string;
  }): Promise<WebLoginResult> {
    const hash = loginHash(input.loginName);
    if (!(await this.repository.admitLogin(hash, this.now().toISOString(), 5, 15 * 60_000)))
      throw new AuthSessionError('RATE_LIMITED');
    const credential = await this.repository.findCredential(hash);
    dummyVerifier ??= hashPassword('constant-unmatched-password-verifier');
    const valid = await verifyPassword(
      input.password,
      credential?.passwordHash ?? (await dummyVerifier),
    );
    if (!credential?.enabled || !valid) throw new AuthSessionError('INVALID_CREDENTIALS');
    const principals = await this.repository.listPrincipals(credential.userId);
    const principal =
      input.tenantId === undefined
        ? principals[0]
        : principals.find((p) => p.tenantId === input.tenantId);
    if (!principal) throw new AuthSessionError('INVALID_CREDENTIALS');
    if ((principal.authVersion ?? 1) !== credential.authVersion)
      throw new AuthSessionError('INVALID_CREDENTIALS');
    const context = this.context(principal);
    const created = this.web(context);
    await this.repository.createSession(created.record);
    await this.repository.clearLoginAttempts(hash);
    try {
      await this.authenticate(created.result.accessToken);
    } catch {
      throw new AuthSessionError('INVALID_CREDENTIALS');
    }
    return created.result;
  }
  async authenticate(accessToken: string): Promise<AuthenticatedSession> {
    const kind = isToken(accessToken, 'jca_web_')
      ? 'WEB'
      : isToken(accessToken, 'jca_ext_')
        ? 'EXTENSION'
        : undefined;
    if (!kind) throw new AuthSessionError('SESSION_INVALID');
    const record = await this.repository.findSession(hashSensitiveValue(accessToken));
    if (!record || record.kind !== kind || record.revokedAt)
      throw new AuthSessionError('SESSION_INVALID');
    if (Date.parse(record.accessExpiresAt) <= this.now().getTime())
      throw new AuthSessionError('SESSION_EXPIRED');
    let context: SessionContext;
    try {
      context = await this.current(record.userId, record.tenantId);
    } catch {
      throw new AuthSessionError('SESSION_INVALID');
    }
    if (record.authVersion !== this.revisions.get(context))
      throw new AuthSessionError('SESSION_INVALID');
    const scopes =
      record.kind === 'EXTENSION'
        ? record.scopes.filter((scope) => allowedScopes(context.role).includes(scope))
        : [];
    return {
      sessionId: record.id,
      kind: record.kind,
      expiresAt: record.accessExpiresAt,
      context,
      scopes,
      ...(kind === 'WEB' ? { csrfToken: hashSensitiveValue(`csrf:${accessToken}`) } : {}),
    };
  }
  async logout(accessToken: string) {
    const record = await this.repository.findSession(hashSensitiveValue(accessToken));
    if (record) await this.repository.revokeSession(record.id, this.now().toISOString());
  }
  async revoke(accessToken: string) {
    await this.logout(accessToken);
  }
  async revokeAll(userId: string) {
    await this.repository.revokeAll(userId, this.now().toISOString());
  }
  async listTenants(userId: string): Promise<Array<{ tenantId: string; role: Role }>> {
    return (await this.repository.listPrincipals(userId))
      .filter((p) => roleNames.includes(p.role as Role))
      .map((p) => ({ tenantId: p.tenantId, role: p.role as Role }));
  }
  async switchTenant(accessToken: string, tenantId: string): Promise<WebLoginResult> {
    const session = await this.authenticate(accessToken);
    if (session.kind !== 'WEB') throw new AuthSessionError('ACCESS_DENIED');
    const created = this.web(await this.current(session.context.userId, tenantId));
    if (
      !(await this.repository.replaceWebSession(
        session.sessionId,
        created.record,
        this.now().toISOString(),
      ))
    )
      throw new AuthSessionError('SESSION_INVALID');
    return created.result;
  }
  async authorizeExtension(input: {
    userId: string;
    tenantId: string;
    sessionId: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    scopes: string[];
  }): Promise<{ authorizationCode: string; expiresAt: string }> {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(input.codeChallenge))
      throw new AuthSessionError('PKCE_INVALID');
    const context = await this.current(input.userId, input.tenantId);
    if (
      input.scopes.length === 0 ||
      input.scopes.length > extensionScopeNames.length ||
      input.scopes.some((s) => !allowedScopes(context.role).includes(s))
    )
      throw new AuthSessionError('ACCESS_DENIED');
    const authorizationCode = token('jca_code_');
    const expiresAt = new Date(this.now().getTime() + 5 * 60_000).toISOString();
    await this.repository.createCode({
      authVersion: this.revisions.get(context) ?? 1,
      codeHash: hashSensitiveValue(authorizationCode),
      issuedFromSessionId: input.sessionId,
      userId: context.userId,
      tenantId: context.tenantId,
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      scopes: [...new Set(input.scopes)],
      expiresAt,
    });
    return { authorizationCode, expiresAt };
  }
  private extensionTokens() {
    return { accessToken: token('jca_ext_'), refreshToken: token('jca_ref_') };
  }
  private async extensionResult(
    tokens: { accessToken: string; refreshToken: string },
    record: AuthSessionRecord,
  ): Promise<ExtensionTokenResult> {
    let context: SessionContext;
    try {
      context = await this.current(record.userId, record.tenantId);
    } catch {
      await this.repository.revokeSession(record.id, this.now().toISOString());
      throw new AuthSessionError('SESSION_INVALID');
    }
    if (record.authVersion !== this.revisions.get(context)) {
      await this.repository.revokeSession(record.id, this.now().toISOString());
      throw new AuthSessionError('SESSION_INVALID');
    }
    return {
      ...tokens,
      expiresAt: record.accessExpiresAt,
      refreshExpiresAt: record.refreshExpiresAt!,
      context,
      sessionId: record.id,
      scopes: record.scopes.filter((s) => allowedScopes(context.role).includes(s)),
    };
  }
  async exchangeCode(input: {
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    authorizationCode: string;
  }): Promise<ExtensionTokenResult> {
    if (!isToken(input.authorizationCode, 'jca_code_')) throw new AuthSessionError('PKCE_INVALID');
    let challenge: string;
    try {
      challenge = createPkceChallenge(input.codeVerifier);
    } catch {
      throw new AuthSessionError('PKCE_INVALID');
    }
    const tokens = this.extensionTokens();
    const now = this.now();
    const record: AuthSessionRecord = {
      authVersion: 0,
      id: randomUUID(),
      userId: '',
      tenantId: '',
      kind: 'EXTENSION',
      clientId: input.clientId,
      scopes: [],
      accessHash: hashSensitiveValue(tokens.accessToken),
      accessExpiresAt: new Date(
        now.getTime() + Math.min(this.accessLifetime, this.refreshLifetime),
      ).toISOString(),
      refreshHash: hashSensitiveValue(tokens.refreshToken),
      refreshExpiresAt: new Date(now.getTime() + this.refreshLifetime).toISOString(),
    };
    const created = await this.repository.consumeCode({
      codeHash: hashSensitiveValue(input.authorizationCode),
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      codeChallenge: challenge,
      now: now.toISOString(),
      session: record,
    });
    if (!created) throw new AuthSessionError('PKCE_INVALID');
    return this.extensionResult(tokens, created);
  }
  async refresh(input: { clientId: string; refreshToken: string }): Promise<ExtensionTokenResult> {
    if (!isToken(input.refreshToken, 'jca_ref_')) throw new AuthSessionError('SESSION_INVALID');
    const tokens = this.extensionTokens();
    const now = this.now();
    const rotated = await this.repository.rotateRefresh({
      refreshHash: hashSensitiveValue(input.refreshToken),
      clientId: input.clientId,
      now: now.toISOString(),
      accessHash: hashSensitiveValue(tokens.accessToken),
      refreshHashNext: hashSensitiveValue(tokens.refreshToken),
      accessExpiresAt: new Date(now.getTime() + this.accessLifetime).toISOString(),
    });
    if (rotated.status === 'REUSED') throw new AuthSessionError('REFRESH_REUSED');
    if (rotated.status !== 'ROTATED') throw new AuthSessionError('SESSION_INVALID');
    return this.extensionResult(tokens, rotated.session);
  }
}
