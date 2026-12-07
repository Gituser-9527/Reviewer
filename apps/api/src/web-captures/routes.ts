import type { HumanReviewStore } from '../reviews/store.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AuthorizationError, type AuthServices } from '../auth/service.js';
import { z } from 'zod';
import type { AuditJobHandler } from '../audit/routes.js';
import type { AuditRunStore } from '../audit/store.js';
import { ExtensionAuthError, type ExtensionAuthService } from '../extension-auth/service.js';
import type { InMemoryWebCaptureStore } from './store.js';
const captureSchema = z.object({
  sourceType: z.enum(['BROWSER_EXTENSION', 'PUBLIC_URL']),
  pageUrl: z.string().url(),
  pageTitle: z.string().max(500),
  adapter: z.object({ id: z.string(), version: z.string(), confidence: z.number().min(0).max(1) }),
  job: z.record(z.string(), z.unknown()),
  rawContent: z.object({
    mainText: z.string().max(100_000),
    structuredData: z.unknown().optional(),
  }),
  completenessScore: z.number().min(0).max(1),
  extractionWarnings: z.array(z.string().max(500)).max(100),
});
const bearer = (value: unknown) =>
  typeof value === 'string' && value.startsWith('Bearer ') ? value.slice(7) : undefined;
const context = (
  service: ExtensionAuthService,
  request: FastifyRequest,
  scope: Parameters<ExtensionAuthService['authenticate']>[1],
  authServices: AuthServices,
) => {
  const token = bearer(request.headers.authorization);
  if (!token) throw new ExtensionAuthError('EXTENSION_NOT_AUTHENTICATED');
  if (token.startsWith('jca_ext_')) {
    const actor = authServices.authService.requirePermission(
      request,
      scope.endsWith(':read') ? 'audit:read' : 'audit:write',
    );
    if (!actor.scopes?.includes(scope))
      throw new AuthorizationError('FORBIDDEN', 'Required extension scope is missing.');
    return { context: actor };
  }
  return service.authenticate(token, scope);
};
export function registerWebCaptureRoutes(
  app: FastifyInstance,
  dependencies: {
    auth: ExtensionAuthService;
    authServices: AuthServices;
    store: InMemoryWebCaptureStore;
    auditStore: AuditRunStore;
    reviewStore: HumanReviewStore;
    auditJob: AuditJobHandler;
  },
): void {
  app.post('/api/web-captures', async (request, reply) => {
    const token = context(
      dependencies.auth,
      request,
      'web_capture:create',
      dependencies.authServices,
    );
    const body = captureSchema.parse(request.body);
    const capture = dependencies.store.create(
      { ...body, captureId: '', capturedAt: new Date().toISOString() },
      { tenantId: token.context.tenantId ?? 'default', userId: token.context.userId },
    );
    return reply.code(201).send(capture);
  });
  app.get('/api/web-captures/:id', async (request, reply) => {
    const token = context(
      dependencies.auth,
      request,
      'web_capture:read',
      dependencies.authServices,
    );
    const id = z.object({ id: z.string() }).parse(request.params).id;
    const capture = dependencies.store.get(id, token.context.tenantId ?? 'default');
    return capture
      ? reply.send(capture)
      : reply.code(404).send({ error: { code: 'CAPTURE_NOT_FOUND' } });
  });
  app.post('/api/web-captures/:id/audit', async (request, reply) => {
    const token = context(dependencies.auth, request, 'audit:create', dependencies.authServices);
    const id = z.object({ id: z.string() }).parse(request.params).id;
    const tenantId = token.context.tenantId ?? 'default';
    const capture = dependencies.store.get(id, tenantId);
    if (!capture) return reply.code(404).send({ error: { code: 'CAPTURE_NOT_FOUND' } });
    const title = capture.job.title?.value ?? capture.pageTitle;
    const description = capture.job.description?.value ?? capture.rawContent.mainText;
    if (!title || !description)
      return reply.code(422).send({ error: { code: 'CAPTURE_VALIDATION_FAILED' } });
    const auditRequest = {
      tenantId,
      jobPostingId: capture.captureId,
      company: { name: capture.job.companyName?.value ?? 'Unknown' },
      job: {
        title,
        description,
        ...(capture.job.location ? { location: capture.job.location.value } : {}),
        ...(capture.job.salary ? { salary: capture.job.salary.value } : {}),
      },
      options: { jurisdiction: 'CN_MAINLAND' as const, enableRewrite: false, enableRag: false },
    };
    const coreInput = {
      title,
      description,
      externalId: capture.captureId,
      companyName: auditRequest.company.name,
    };
    const result = await dependencies.auditJob(coreInput, auditRequest);
    await dependencies.auditStore.save(result, { tenantId, jobPosting: coreInput });
    if (result.decision === 'MANUAL_REVIEW')
      await dependencies.reviewStore.createFromAuditResult(result, coreInput);
    dependencies.store.markAudited(id, tenantId, result.auditId);
    return reply.code(201).send(result);
  });
}
