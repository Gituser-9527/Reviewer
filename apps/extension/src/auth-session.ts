import { AuditApiError, submitAudit } from './api-client.js';
import type { AuditResult, WebJobCapture } from './types.js';

export interface ConnectionConfig {
  apiBaseUrl: string;
  webBaseUrl: string;
  clientId: string;
  devEnabled: boolean;
}
export interface SessionIdentity {
  userId: string;
  tenantId: string;
  role: string;
}
interface ExtensionSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  refreshExpiresAt: string;
  context: SessionIdentity;
  connection?: ConnectionConfig;
}
export interface ExtensionAuthState {
  connection: ConnectionConfig;
  authenticated: boolean;
  context?: SessionIdentity;
  expiresAt?: string;
  devTenantId?: string;
  revocationConfirmed?: boolean;
}
export interface SessionStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
}
interface Dependencies {
  local: SessionStorage;
  session: SessionStorage;
  clientId: string;
  redirectUri: string;
  launchWebAuthFlow(url: string): Promise<string>;
  fetch: typeof fetch;
  now?: () => number;
  onSessionCleared?: () => Promise<void>;
}
export class ExtensionSessionError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
const connectionKey = 'jobComplianceConnection';
const sessionKey = 'jobComplianceAuthSession';
const devKey = 'jobComplianceDevConfig';
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;
const isIdentity = (value: unknown): value is SessionIdentity =>
  isRecord(value) &&
  ['userId', 'tenantId', 'role'].every(
    (key) => typeof value[key] === 'string' && (value[key] as string).length > 0,
  );
const isSession = (value: unknown): value is ExtensionSession =>
  isRecord(value) &&
  typeof value.accessToken === 'string' &&
  value.accessToken.startsWith('jca_ext_') &&
  typeof value.refreshToken === 'string' &&
  value.refreshToken.startsWith('jca_ref_') &&
  typeof value.expiresAt === 'string' &&
  Number.isFinite(Date.parse(value.expiresAt)) &&
  typeof value.refreshExpiresAt === 'string' &&
  Number.isFinite(Date.parse(value.refreshExpiresAt)) &&
  isIdentity(value.context);
const publicIdentity = (value: SessionIdentity): SessionIdentity => ({
  userId: value.userId,
  tenantId: value.tenantId,
  role: value.role,
});
export function isTrustedAuthenticationSender(
  sender: { id?: string; url?: string },
  clientId: string,
  popupUrl: string,
): boolean {
  return sender.id === clientId && sender.url === popupUrl;
}
export function isLoopbackOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}
function connectionOrigin(value: unknown): string {
  if (typeof value !== 'string') throw new ExtensionSessionError('CONNECTION_INVALID');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ExtensionSessionError('CONNECTION_INVALID');
  }
  if (
    (url.protocol !== 'https:' && !isLoopbackOrigin(value)) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new ExtensionSessionError('CONNECTION_INVALID');
  return url.origin;
}
const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/gu, '-')
    .replace(/\//gu, '_')
    .replace(/=+$/gu, '');
export async function createPkce(): Promise<{
  state: string;
  verifier: string;
  challenge: string;
}> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  );
  return { state, verifier, challenge };
}

/** Background-only authentication. Public results never expose credentials. */
export class ExtensionSessionManager {
  private refreshing: Promise<ExtensionSession> | undefined;
  private loggingIn: Promise<ExtensionAuthState> | undefined;
  private loggingOut: Promise<{ revocationConfirmed: boolean }> | undefined;
  private generation = 0;
  constructor(private readonly dependencies: Dependencies) {}
  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }
  private async config(): Promise<ConnectionConfig> {
    const stored = (await this.dependencies.local.get(connectionKey))[connectionKey];
    if (
      isRecord(stored) &&
      typeof stored.apiBaseUrl === 'string' &&
      typeof stored.webBaseUrl === 'string'
    )
      return {
        apiBaseUrl: connectionOrigin(stored.apiBaseUrl),
        webBaseUrl: connectionOrigin(stored.webBaseUrl),
        clientId: this.dependencies.clientId,
        devEnabled: stored.devEnabled === true && isLoopbackOrigin(stored.apiBaseUrl),
      };
    const dev = (await this.dependencies.session.get(devKey))[devKey];
    if (
      isRecord(dev) &&
      dev.devEnabled === true &&
      typeof dev.apiBaseUrl === 'string' &&
      isLoopbackOrigin(dev.apiBaseUrl)
    )
      return {
        apiBaseUrl: connectionOrigin(dev.apiBaseUrl),
        webBaseUrl: connectionOrigin(dev.apiBaseUrl),
        clientId: this.dependencies.clientId,
        devEnabled: true,
      };
    return {
      apiBaseUrl: '',
      webBaseUrl: '',
      clientId: this.dependencies.clientId,
      devEnabled: false,
    };
  }
  async configure(input: unknown): Promise<ExtensionAuthState> {
    if (!isRecord(input)) throw new ExtensionSessionError('CONNECTION_INVALID');
    const apiBaseUrl = connectionOrigin(input.apiBaseUrl);
    const devEnabled = input.devEnabled === true;
    if (devEnabled && !isLoopbackOrigin(apiBaseUrl))
      throw new ExtensionSessionError('DEV_LOOPBACK_REQUIRED');
    const webBaseUrl = connectionOrigin(input.webBaseUrl || (devEnabled ? apiBaseUrl : ''));
    const config = { apiBaseUrl, webBaseUrl, clientId: this.dependencies.clientId, devEnabled };
    const previous = await this.config();
    if (
      previous.apiBaseUrl !== apiBaseUrl ||
      previous.webBaseUrl !== webBaseUrl ||
      previous.devEnabled !== devEnabled
    )
      await this.logout();
    await this.dependencies.local.set({ [connectionKey]: config });
    if (devEnabled) {
      const old = (await this.dependencies.session.get(devKey))[devKey];
      const accessToken =
        typeof input.accessToken === 'string' && input.accessToken.trim()
          ? input.accessToken.trim()
          : isRecord(old) && old.apiBaseUrl === apiBaseUrl && typeof old.accessToken === 'string'
            ? old.accessToken
            : '';
      const tenantId = typeof input.tenantId === 'string' ? input.tenantId.trim() : '';
      await this.dependencies.session.set({
        [devKey]: { apiBaseUrl, tenantId, accessToken, devEnabled: true },
      });
    } else await this.dependencies.session.set({ [devKey]: null });
    return this.state(false);
  }
  private async readSession(): Promise<ExtensionSession | undefined> {
    const value = (await this.dependencies.session.get(sessionKey))[sessionKey];
    if (!isSession(value) || !isRecord(value.connection)) return undefined;
    try {
      const connection = value.connection;
      if (
        connection.clientId !== this.dependencies.clientId ||
        connectionOrigin(connection.apiBaseUrl) !== connection.apiBaseUrl ||
        connectionOrigin(connection.webBaseUrl) !== connection.webBaseUrl ||
        connection.devEnabled !== false
      )
        return undefined;
      return value;
    } catch {
      return undefined;
    }
  }
  private async clearSession(): Promise<void> {
    this.generation++;
    await this.dependencies.session.set({ [sessionKey]: null });
    await this.dependencies.onSessionCleared?.();
  }
  private async json(config: ConnectionConfig, path: string, init: RequestInit): Promise<unknown> {
    try {
      const response = await this.dependencies.fetch(`${config.apiBaseUrl}${path}`, {
        ...init,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok)
        throw new ExtensionSessionError(
          response.status === 401 || response.status === 403
            ? 'AUTH_REQUIRED'
            : 'AUTH_SERVICE_UNAVAILABLE',
        );
      return await response.json();
    } catch (error) {
      if (error instanceof ExtensionSessionError) throw error;
      throw new ExtensionSessionError('AUTH_SERVICE_UNAVAILABLE');
    }
  }
  async login(): Promise<ExtensionAuthState> {
    if (this.loggingIn) return this.loggingIn;
    const pending = this.performLogin();
    this.loggingIn = pending;
    try {
      return await pending;
    } finally {
      if (this.loggingIn === pending) this.loggingIn = undefined;
    }
  }
  private async performLogin(): Promise<ExtensionAuthState> {
    const config = await this.config();
    if (!config.apiBaseUrl || !config.webBaseUrl || config.devEnabled)
      throw new ExtensionSessionError('CONNECTION_INVALID');
    await this.logout();
    const generation = this.generation;
    const pkce = await createPkce();
    const authorization = new URL('/extension/authorize', config.webBaseUrl);
    authorization.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: this.dependencies.redirectUri,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      state: pkce.state,
      scope: 'audit:create audit:read',
    }).toString();
    let returned: string;
    try {
      returned = await this.dependencies.launchWebAuthFlow(authorization.toString());
    } catch {
      throw new ExtensionSessionError('AUTH_CANCELLED');
    }
    const redirected = new URL(returned);
    const expected = new URL(this.dependencies.redirectUri);
    if (
      redirected.origin !== expected.origin ||
      redirected.pathname !== expected.pathname ||
      redirected.hash ||
      redirected.searchParams.getAll('state').length !== 1 ||
      redirected.searchParams.get('state') !== pkce.state ||
      redirected.searchParams.getAll('code').length !== 1 ||
      !redirected.searchParams.get('code')
    )
      throw new ExtensionSessionError('AUTH_CALLBACK_INVALID');
    const value = await this.json(config, '/api/auth/extension/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: config.clientId,
        redirectUri: this.dependencies.redirectUri,
        codeVerifier: pkce.verifier,
        authorizationCode: redirected.searchParams.get('code'),
      }),
    });
    if (!isSession(value)) throw new ExtensionSessionError('AUTH_RESPONSE_INVALID');
    if (generation !== this.generation) {
      await this.revokeToken(config, value.accessToken);
      throw new ExtensionSessionError('AUTH_CANCELLED');
    }
    await this.dependencies.session.set({
      [sessionKey]: { ...value, context: publicIdentity(value.context), connection: config },
    });
    return this.state(false);
  }
  private async refresh(config: ConnectionConfig, force = false): Promise<ExtensionSession> {
    if (this.refreshing) return this.refreshing;
    if (this.loggingOut) throw new ExtensionSessionError('AUTH_REQUIRED');
    const generation = this.generation;
    const pending = (async () => {
      const current = await this.readSession();
      if (
        !current ||
        current.connection?.apiBaseUrl !== config.apiBaseUrl ||
        current.connection?.webBaseUrl !== config.webBaseUrl ||
        current.connection?.clientId !== config.clientId ||
        config.devEnabled ||
        Date.parse(current.refreshExpiresAt) <= this.now()
      ) {
        await this.clearSession();
        throw new ExtensionSessionError('AUTH_REQUIRED');
      }
      if (!force && Date.parse(current.expiresAt) > this.now() + 30_000) return current;
      try {
        const value = await this.json(config, '/api/auth/extension/refresh', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientId: config.clientId, refreshToken: current.refreshToken }),
        });
        if (!isSession(value)) throw new ExtensionSessionError('AUTH_RESPONSE_INVALID');
        if (generation !== this.generation) {
          const revoked = await this.revokeToken(config, value.accessToken);
          throw new ExtensionSessionError(
            revoked ? 'AUTH_REQUIRED' : 'AUTH_REVOCATION_UNCONFIRMED',
          );
        }
        const session = { ...value, context: publicIdentity(value.context), connection: config };
        await this.dependencies.session.set({ [sessionKey]: session });
        return session;
      } catch (error) {
        if (
          error instanceof ExtensionSessionError &&
          ['AUTH_REQUIRED', 'AUTH_RESPONSE_INVALID'].includes(error.code)
        )
          await this.clearSession();
        throw error;
      }
    })();
    this.refreshing = pending;
    try {
      return await pending;
    } finally {
      if (this.refreshing === pending) this.refreshing = undefined;
    }
  }
  async state(checkServer = true): Promise<ExtensionAuthState> {
    const config = await this.config();
    if (config.devEnabled) {
      const dev = (await this.dependencies.session.get(devKey))[devKey];
      return {
        connection: config,
        authenticated: false,
        ...(isRecord(dev) && typeof dev.tenantId === 'string' ? { devTenantId: dev.tenantId } : {}),
      };
    }
    if (!(await this.readSession())) return { connection: config, authenticated: false };
    try {
      const session = await this.refresh(config);
      if (checkServer) {
        const identity = await this.json(config, '/api/auth/me', {
          headers: { authorization: `Bearer ${session.accessToken}` },
        });
        if (!isIdentity(identity)) throw new ExtensionSessionError('AUTH_RESPONSE_INVALID');
        if (
          identity.tenantId !== session.context.tenantId ||
          identity.userId !== session.context.userId
        )
          throw new ExtensionSessionError('AUTH_RESPONSE_INVALID');
        return {
          connection: config,
          authenticated: true,
          context: publicIdentity(identity),
          expiresAt: session.expiresAt,
        };
      }
      return {
        connection: config,
        authenticated: true,
        context: publicIdentity(session.context),
        expiresAt: session.expiresAt,
      };
    } catch (error) {
      if (
        error instanceof ExtensionSessionError &&
        ['AUTH_REQUIRED', 'AUTH_RESPONSE_INVALID'].includes(error.code)
      ) {
        await this.clearSession();
        return { connection: config, authenticated: false };
      }
      throw error;
    }
  }
  private async revokeToken(
    config: Pick<ConnectionConfig, 'apiBaseUrl'>,
    accessToken: string,
  ): Promise<boolean> {
    try {
      const response = await this.dependencies.fetch(
        `${config.apiBaseUrl}/api/auth/extension/revoke`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${accessToken}` },
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        },
      );
      return response.ok;
    } catch {
      return false;
    }
  }
  async logout(): Promise<{ revocationConfirmed: boolean }> {
    if (this.loggingOut) return this.loggingOut;
    const pending = this.performLogout();
    this.loggingOut = pending;
    try {
      return await pending;
    } finally {
      if (this.loggingOut === pending) this.loggingOut = undefined;
    }
  }
  private async performLogout(): Promise<{ revocationConfirmed: boolean }> {
    const pendingRefresh = this.refreshing;
    const session = await this.readSession();
    await this.clearSession();
    await this.dependencies.session.set({ [devKey]: null });
    let revocationConfirmed = true;
    if (session?.connection?.apiBaseUrl) {
      revocationConfirmed = await this.revokeToken(session.connection, session.accessToken);
    }
    if (pendingRefresh) {
      try {
        await pendingRefresh;
      } catch (error) {
        if (!(error instanceof ExtensionSessionError) || error.code !== 'AUTH_REQUIRED')
          revocationConfirmed = false;
      }
    }
    return { revocationConfirmed };
  }
  async submit(capture: WebJobCapture): Promise<AuditResult> {
    const config = await this.config();
    if (config.devEnabled) {
      const dev = (await this.dependencies.session.get(devKey))[devKey];
      if (
        !isRecord(dev) ||
        dev.devEnabled !== true ||
        dev.apiBaseUrl !== config.apiBaseUrl ||
        !isLoopbackOrigin(config.apiBaseUrl) ||
        typeof dev.tenantId !== 'string' ||
        typeof dev.accessToken !== 'string' ||
        !dev.accessToken
      )
        throw new ExtensionSessionError('AUTH_REQUIRED');
      return submitAudit({
        capture,
        apiBaseUrl: config.apiBaseUrl,
        tenantId: dev.tenantId,
        accessToken: dev.accessToken,
        fetch: this.dependencies.fetch,
      });
    }
    let session = await this.refresh(config);
    try {
      return await submitAudit({
        capture,
        apiBaseUrl: config.apiBaseUrl,
        tenantId: session.context.tenantId,
        accessToken: session.accessToken,
        fetch: this.dependencies.fetch,
      });
    } catch (error) {
      if (!(error instanceof AuditApiError) || !['AUTH_REQUIRED', 'FORBIDDEN'].includes(error.code))
        throw error;
      if (error.code === 'FORBIDDEN') {
        await this.clearSession();
        throw new ExtensionSessionError('AUTH_REQUIRED');
      }
      session = await this.refresh(config, true);
      try {
        return await submitAudit({
          capture,
          apiBaseUrl: config.apiBaseUrl,
          tenantId: session.context.tenantId,
          accessToken: session.accessToken,
          fetch: this.dependencies.fetch,
        });
      } catch (retried) {
        if (
          retried instanceof AuditApiError &&
          ['AUTH_REQUIRED', 'FORBIDDEN'].includes(retried.code)
        )
          await this.clearSession();
        throw retried;
      }
    }
  }
}
