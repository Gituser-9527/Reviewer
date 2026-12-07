import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hashSensitiveValue } from '@job-compliance/core';
import { z } from 'zod';
import type { AuthSessionService, AuthenticatedSession } from './session-service.js';
import {
  AuthorizationError,
  permissionsForRole,
  type AuthServices,
  type Permission,
} from './service.js';
import type { ProductService } from '../product/service.js';

export interface AuthHttpConfiguration {
  webOrigin?: string;
  extensionClients?: Record<string, string>;
  secureCookies?: boolean;
  allowTestIdentity?: boolean;
}

export class AuthHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(code);
  }
}

const cookieName = 'jca_session';
const writeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const scopePermission: Record<string, Permission> = {
  'audit:create': 'audit:write',
  'audit:read': 'audit:read',
  'web_capture:create': 'audit:write',
  'web_capture:read': 'audit:read',
  'web_capture:correct': 'audit:write',
  'feedback:create': 'learning-feedback:write',
};
const publicPaths = new Set([
  '/health',
  '/health/live',
  '/health/ready',
  '/api/docs',
  '/api/openapi.json',
  '/v1/openapi.json',
  '/api/auth/login',
  '/api/auth/extension/token',
  '/api/auth/extension/refresh',
  '/api/auth/extension/revoke',
  '/api/trial-requests',
  '/api/product/plans',
  '/api/help-center',
]);
const tenantRoutePrefixes = [
  '/api/auth/',
  '/api/audit/',
  '/api/reviews',
  '/api/learning-feedback',
  '/api/settings/',
  '/api/web-captures',
  '/api/beta-trial/',
  '/api/product/',
];

function origin(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && url.origin === value ? value : undefined;
  } catch {
    return undefined;
  }
}
function equal(left: string, right: string): boolean {
  const a = Buffer.from(left),
    b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
function readCookie(request: FastifyRequest): string | undefined {
  const entries = (request.headers.cookie ?? '')
    .split(';')
    .map((value) => value.trim())
    .filter((value) => value.startsWith(`${cookieName}=`));
  if (entries.length > 1)
    throw new AuthorizationError('AUTHENTICATION_REQUIRED', 'Authentication is required.');
  return entries[0]?.slice(cookieName.length + 1);
}
function bearer(request: FastifyRequest): string | undefined {
  const value = request.headers.authorization;
  return typeof value === 'string' && value.startsWith('Bearer ') ? value.slice(7) : undefined;
}
function permissions(session: AuthenticatedSession): Permission[] {
  const current = permissionsForRole(session.context.role);
  return session.kind === 'WEB'
    ? current
    : current.filter((permission) =>
        session.scopes.some((scope) => scopePermission[scope] === permission),
      );
}

/** Binds only server-verified identities and installs the production private-route floor. */
export function registerSessionAuthentication(
  app: FastifyInstance,
  auth: AuthServices,
  sessions: AuthSessionService | undefined,
  product: ProductService,
  configuration: AuthHttpConfiguration = {},
): { configured: boolean } {
  const allowTestIdentity =
    process.env.NODE_ENV === 'test' && configuration.allowTestIdentity !== false;
  const webOrigin = origin(
    configuration.webOrigin ??
      process.env.AUTH_WEB_ORIGIN ??
      (process.env.NODE_ENV === 'production' ? undefined : 'http://localhost:3000'),
  );
  const secure = process.env.NODE_ENV === 'production' || configuration.secureCookies === true;
  let clients: Record<string, string> = {};
  try {
    clients = z
      .record(z.string().min(1), z.string())
      .parse(
        configuration.extensionClients ?? JSON.parse(process.env.AUTH_EXTENSION_CLIENTS ?? '{}'),
      );
  } catch {
    throw new Error('Invalid AUTH_EXTENSION_CLIENTS configuration.');
  }
  const extensionOrigins = new Set<string>();
  for (const redirect of Object.values(clients)) {
    const match = /^https:\/\/([a-p]{32})\.chromiumapp\.org\/auth$/u.exec(redirect);
    if (!match)
      throw new Error('Extension redirect URI must be an exact Chromium identity callback.');
    extensionOrigins.add(`chrome-extension://${match[1]}`);
  }
  const devEnabled =
    process.env.NODE_ENV !== 'production' && process.env.DEV_EXTENSION_AUTH_ENABLED === 'true';
  if (devEnabled)
    for (const value of (process.env.DEV_EXTENSION_ORIGINS ?? '').split(','))
      if (/^chrome-extension:\/\/[a-p]{32}$/u.test(value.trim()))
        extensionOrigins.add(value.trim());
  const verified = new WeakMap<FastifyRequest, AuthenticatedSession>();
  const ipAttempts = new Map<string, { count: number; until: number }>();
  const service = () => {
    if (
      !sessions ||
      !webOrigin ||
      (process.env.NODE_ENV === 'production' && !webOrigin.startsWith('https://'))
    )
      throw new AuthHttpError(503, 'AUTH_NOT_CONFIGURED');
    return sessions;
  };
  const current = (request: FastifyRequest, kind?: 'WEB' | 'EXTENSION') => {
    const session = verified.get(request);
    if (!session || (kind !== undefined && session.kind !== kind))
      throw new AuthorizationError('AUTHENTICATION_REQUIRED', 'Authentication is required.');
    return session;
  };
  const identity = (session: AuthenticatedSession) => ({
    ...session.context,
    permissions: permissions(session),
    expiresAt: session.expiresAt,
    ...(session.kind === 'WEB' ? { csrfToken: session.csrfToken } : {}),
  });
  const setCookie = (reply: FastifyReply, token: string, expiresAt: string) =>
    reply.header(
      'Set-Cookie',
      `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Expires=${new Date(expiresAt).toUTCString()}${secure ? '; Secure' : ''}`,
    );
  const clearCookie = (reply: FastifyReply) =>
    reply.header(
      'Set-Cookie',
      `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`,
    );

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0] ?? '';
    if (path.startsWith('/api/extension-auth/') && !allowTestIdentity)
      throw new AuthHttpError(404, 'LEGACY_EXTENSION_AUTH_UNAVAILABLE');
    const suppliedOrigin =
      typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
    if (suppliedOrigin !== undefined) {
      if (suppliedOrigin !== webOrigin && !extensionOrigins.has(suppliedOrigin))
        throw new AuthHttpError(403, 'ORIGIN_FORBIDDEN');
      const requestedHeaders = String(request.headers['access-control-request-headers'] ?? '')
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean);
      const allowedHeaders = ['authorization', 'content-type', 'x-tenant-id', 'x-csrf-token'];
      const allowedMethods =
        suppliedOrigin === webOrigin ? ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] : ['GET', 'POST'];
      if (
        request.method === 'OPTIONS' &&
        (requestedHeaders.some((value) => !allowedHeaders.includes(value)) ||
          !allowedMethods.includes(
            String(request.headers['access-control-request-method'] ?? '').toUpperCase(),
          ))
      )
        throw new AuthHttpError(403, 'CORS_REQUEST_FORBIDDEN');
      reply
        .header('Access-Control-Allow-Origin', suppliedOrigin)
        .header('Access-Control-Allow-Methods', `${allowedMethods.join(', ')}, OPTIONS`)
        .header('Access-Control-Allow-Headers', allowedHeaders.join(', '))
        .header('Vary', 'Origin');
      if (suppliedOrigin === webOrigin) reply.header('Access-Control-Allow-Credentials', 'true');
      if (request.method === 'OPTIONS') return reply.code(204).send();
    }
    if (path.startsWith('/api/auth/')) reply.header('Cache-Control', 'no-store');
    if (publicPaths.has(path)) {
      if (path === '/api/auth/login' && suppliedOrigin !== webOrigin)
        throw new AuthHttpError(403, 'ORIGIN_FORBIDDEN');
      if (path.startsWith('/api/auth/') && writeMethods.has(request.method)) {
        const key = hashSensitiveValue(request.ip),
          now = Date.now();
        if (ipAttempts.size > 5000) ipAttempts.clear();
        const attempt = ipAttempts.get(key);
        const next =
          attempt && attempt.until > now
            ? { ...attempt, count: attempt.count + 1 }
            : { count: 1, until: now + 15 * 60_000 };
        ipAttempts.set(key, next);
        if (next.count > 60) throw new AuthHttpError(429, 'AUTH_RATE_LIMITED');
      }
      return;
    }
    const token = bearer(request);
    const webToken = readCookie(request);
    if (
      token?.startsWith('jca_ref_') ||
      token?.startsWith('jca_web_') ||
      token?.startsWith('jca_code_')
    )
      throw new AuthorizationError('AUTHENTICATION_REQUIRED', 'Authentication is required.');
    if (token?.startsWith('jca_ext_') || (token === undefined && webToken !== undefined)) {
      const session = await service().authenticate(token ?? webToken!);
      if (session.kind !== (token === undefined ? 'WEB' : 'EXTENSION'))
        throw new AuthorizationError('AUTHENTICATION_REQUIRED', 'Authentication is required.');
      verified.set(request, session);
      auth.authService.bindVerifiedContext(request, {
        ...session.context,
        permissions: permissions(session),
        tenantBound: true,
        ...(session.kind === 'EXTENSION' ? { scopes: session.scopes } : {}),
      });
      if (session.kind === 'WEB' && writeMethods.has(request.method)) {
        if (
          suppliedOrigin !== webOrigin ||
          typeof request.headers['x-csrf-token'] !== 'string' ||
          !session.csrfToken ||
          !equal(request.headers['x-csrf-token'], session.csrfToken)
        )
          throw new AuthHttpError(403, 'CSRF_INVALID');
      }
    } else if (token !== undefined || typeof request.headers['x-api-key'] === 'string') {
      const apiKey = product.extractApiKey(request.headers as Record<string, unknown>);
      if (apiKey !== undefined) {
        if (
          !(
            path.startsWith('/v1/') ||
            path === '/api/audit/job' ||
            path.startsWith('/api/audit/batch')
          )
        )
          throw new AuthorizationError('FORBIDDEN', 'API key is not authorized for this route.');
        const context = product.authenticateApiKey(apiKey);
        auth.authService.bindVerifiedContext(request, {
          userId: context.apiKeyId,
          role: 'AUDIT_OPERATOR',
          tenantId: context.tenantId,
          permissions: ['audit:read', 'audit:write'],
          tenantBound: true,
        });
      } else if (!(allowTestIdentity && path.startsWith('/api/web-captures')))
        auth.authService.getContext(request);
    }
    if (!allowTestIdentity || verified.has(request)) auth.authService.getContext(request);
  });

  app.addHook('preHandler', async (request) => {
    const path = request.url.split('?')[0] ?? '';
    if (publicPaths.has(path)) return;
    const context = auth.authService.verifiedContext(request);
    if (allowTestIdentity && context === undefined) return;
    const actor = context ?? auth.authService.getContext(request);
    const session = verified.get(request);
    if (
      session?.kind === 'EXTENSION' &&
      !(
        path === '/api/auth/me' ||
        path.startsWith('/api/audit/') ||
        path.startsWith('/api/web-captures')
      )
    )
      throw new AuthorizationError(
        'FORBIDDEN',
        'Extension credentials are not authorized for this route.',
      );
    if (session?.kind === 'EXTENSION' && path.startsWith('/api/audit/')) {
      const requiredScope = writeMethods.has(request.method) ? 'audit:create' : 'audit:read';
      if (!session.scopes.includes(requiredScope))
        throw new AuthorizationError('FORBIDDEN', 'Required extension scope is missing.');
    }
    const values = [request.params, request.query, request.body].flatMap((value) =>
      typeof value === 'object' && value !== null && 'tenantId' in value
        ? [(value as { tenantId: unknown }).tenantId]
        : [],
    );
    if (
      path !== '/api/auth/switch-tenant' &&
      values.some((value) => typeof value === 'string' && value !== actor.tenantId)
    ) {
      if (product.extractApiKey(request.headers as Record<string, unknown>) !== undefined)
        throw new AuthHttpError(403, 'API_KEY_TENANT_MISMATCH');
      throw new AuthorizationError('TENANT_FORBIDDEN', 'Tenant data is outside current scope.');
    }
    const headerTenant = request.headers['x-tenant-id'];
    if (headerTenant !== undefined && headerTenant !== actor.tenantId)
      throw new AuthorizationError('TENANT_FORBIDDEN', 'Tenant data is outside current scope.');
    if (path.startsWith('/v1/')) return; // Stable integration routes perform API-key/tenant authorization.
    if (tenantRoutePrefixes.some((prefix) => path.startsWith(prefix))) return;
    if (path.startsWith('/api/extension-auth/') && allowTestIdentity) return;
    auth.authService.requirePermission(request, 'global:manage');
  });

  const loginBody = z
    .object({
      loginName: z.string().trim().min(1).max(200),
      password: z.string().min(1).max(1024),
      tenantId: z.string().min(1).max(200).optional(),
    })
    .strict();
  app.post('/api/auth/login', async (request, reply) => {
    const body = loginBody.parse(request.body);
    const login = await service().login({
      loginName: body.loginName,
      password: body.password,
      ...(body.tenantId === undefined ? {} : { tenantId: body.tenantId }),
    });
    const session = await service().authenticate(login.accessToken);
    setCookie(reply, login.accessToken, login.expiresAt);
    return reply.send(identity(session));
  });
  app.get('/api/auth/me', async (request, reply) => {
    const session = verified.get(request);
    return reply
      .header('Cache-Control', 'no-store')
      .send(session ? identity(session) : auth.authService.currentUserPayload(request));
  });
  app.get('/api/auth/tenants', async (request) => ({
    items: await service().listTenants(current(request, 'WEB').context.userId),
  }));
  app.post('/api/auth/switch-tenant', async (request, reply) => {
    current(request, 'WEB');
    const body = z
      .object({ tenantId: z.string().min(1).max(200) })
      .strict()
      .parse(request.body);
    const switched = await service().switchTenant(readCookie(request)!, body.tenantId);
    const session = await service().authenticate(switched.accessToken);
    setCookie(reply, switched.accessToken, switched.expiresAt);
    return reply.send(identity(session));
  });
  app.post('/api/auth/logout', async (request, reply) => {
    current(request, 'WEB');
    await service().logout(readCookie(request)!);
    clearCookie(reply);
    return reply.code(204).send();
  });
  app.post('/api/auth/logout-all', async (request, reply) => {
    await service().revokeAll(current(request, 'WEB').context.userId);
    clearCookie(reply);
    return reply.code(204).send();
  });

  const client = (clientId: string, redirectUri?: string) => {
    if (
      !Object.hasOwn(clients, clientId) ||
      (redirectUri !== undefined && clients[clientId] !== redirectUri)
    )
      throw new AuthHttpError(400, 'EXTENSION_CLIENT_INVALID');
  };
  app.post('/api/auth/extension/authorize', async (request) => {
    const session = current(request, 'WEB');
    const body = z
      .object({
        clientId: z.string().min(1).max(200),
        redirectUri: z.string().url(),
        codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
        codeChallengeMethod: z.literal('S256'),
        scopes: z
          .array(
            z.enum([
              'audit:create',
              'audit:read',
              'web_capture:create',
              'web_capture:read',
              'web_capture:correct',
              'feedback:create',
            ]),
          )
          .min(1)
          .max(6),
      })
      .strict()
      .parse(request.body);
    client(body.clientId, body.redirectUri);
    const allowed = permissions(session);
    if (body.scopes.some((scope) => !allowed.includes(scopePermission[scope]!)))
      throw new AuthorizationError('FORBIDDEN', 'Requested scope is not permitted.');
    return service().authorizeExtension({
      ...body,
      sessionId: session.sessionId,
      userId: session.context.userId,
      tenantId: session.context.tenantId,
    });
  });
  app.post('/api/auth/extension/token', async (request) => {
    const body = z
      .object({
        clientId: z.string().min(1).max(200),
        redirectUri: z.string().url(),
        codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/u),
        authorizationCode: z.string().min(20).max(200),
      })
      .strict()
      .parse(request.body);
    client(body.clientId, body.redirectUri);
    return service().exchangeCode(body);
  });
  app.post('/api/auth/extension/refresh', async (request) => {
    const body = z
      .object({ clientId: z.string().min(1).max(200), refreshToken: z.string().min(20).max(200) })
      .strict()
      .parse(request.body);
    client(body.clientId);
    return service().refresh(body);
  });
  app.post('/api/auth/extension/revoke', async (request, reply) => {
    // Expired access credentials may revoke their own family, but never grant access.
    const token = bearer(request);
    if (!token || !/^jca_ext_[A-Za-z0-9_-]{43}$/u.test(token))
      throw new AuthorizationError('AUTHENTICATION_REQUIRED', 'Authentication is required.');
    await service().revoke(token);
    return reply.code(204).send();
  });
  return {
    configured:
      sessions !== undefined &&
      webOrigin !== undefined &&
      (process.env.NODE_ENV !== 'production' || webOrigin.startsWith('https://')),
  };
}
