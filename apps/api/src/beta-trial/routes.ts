import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthServices } from '../auth/service.js';
import {
  betaTrialReportQuerySchema,
  betaTrialRunListQuerySchema,
  betaTrialRunParamsSchema,
  recordHumanResultBodySchema,
  tenantModeParamsSchema,
  updateTenantModeBodySchema,
} from './schemas.js';
import type { BetaTrialService } from './service.js';

export interface BetaTrialRoutesDependencies {
  betaTrialService: BetaTrialService;
  authServices: AuthServices;
}

export function registerBetaTrialRoutes(
  app: FastifyInstance,
  dependencies: BetaTrialRoutesDependencies,
): void {
  const service = dependencies.betaTrialService;
  const auth = dependencies.authServices.authService;
  const scopedTenant = (request: FastifyRequest, tenantId?: string) => {
    const actor = auth.requirePermission(request, 'audit:read');
    auth.requireTenantScope(request);
    if (tenantId !== undefined) auth.requireTenantAccess(request, tenantId);
    return tenantId ?? actor.tenantId;
  };

  app.get('/api/beta-trial/tenant-modes', async (request, reply) => {
    const tenantId = scopedTenant(request);
    return reply.send({
      items: service
        .listTenantModes()
        .filter((item) => tenantId === undefined || item.tenantId === tenantId),
    });
  });

  app.get('/api/beta-trial/tenant-modes/:tenantId', async (request, reply) => {
    const params = tenantModeParamsSchema.parse(request.params);
    scopedTenant(request, params.tenantId);
    return reply.send(service.getTenantMode(params.tenantId));
  });

  app.patch('/api/beta-trial/tenant-modes/:tenantId', async (request, reply) => {
    const params = tenantModeParamsSchema.parse(request.params);
    const actor = auth.requirePermission(request, 'runtime:write');
    auth.requireTenantAccess(request, params.tenantId);
    const body = updateTenantModeBodySchema.parse(request.body);
    const updated = service.setTenantMode({
      tenantId: params.tenantId,
      mode: body.mode,
      enabled: body.enabled,
      updatedBy: actor.userId,
    });
    return reply.send(updated);
  });

  app.get('/api/beta-trial/runs', async (request, reply) => {
    const query = betaTrialRunListQuerySchema.parse(request.query);
    const tenantId = scopedTenant(request, query.tenantId);
    const items = service.listRuns({
      ...(tenantId === undefined ? {} : { tenantId }),
      ...(query.mode === undefined ? {} : { mode: query.mode }),
      ...(query.mismatchOnly === undefined ? {} : { mismatchOnly: query.mismatchOnly }),
    });
    return reply.send({ items });
  });

  app.get('/api/beta-trial/runs/:id', async (request, reply) => {
    const tenantId = scopedTenant(request);
    const params = betaTrialRunParamsSchema.parse(request.params);
    const run = service.findRunById(params.id);
    if (run === undefined || (tenantId !== undefined && run.tenantId !== tenantId)) {
      return reply.code(404).send({
        requestId: request.id,
        error: {
          code: 'BETA_TRIAL_RUN_NOT_FOUND',
          message: 'Beta trial run was not found.',
          retryable: false,
        },
      });
    }
    return reply.send(run);
  });

  app.post('/api/beta-trial/runs/:id/human-result', async (request, reply) => {
    const actor = auth.requirePermission(request, 'review:write');
    const params = betaTrialRunParamsSchema.parse(request.params);
    const run = service.findRunById(params.id);
    if (!run || (actor.tenantId !== undefined && run.tenantId !== actor.tenantId))
      return reply.code(404).send({
        error: {
          code: 'BETA_TRIAL_RUN_NOT_FOUND',
          message: 'Beta trial run was not found.',
          retryable: false,
        },
      });
    auth.requireTenantAccess(request, run.tenantId);
    const body = recordHumanResultBodySchema.parse(request.body);
    const updated = service.recordHumanResult({
      trialRunId: params.id,
      ...(body.auditRunId === undefined ? {} : { auditRunId: body.auditRunId }),
      reviewerId: actor.userId,
      finalDecision: body.finalDecision,
      feedbackType: body.feedbackType,
      ...(body.comment === undefined ? {} : { comment: body.comment }),
    });
    if (updated === undefined) {
      return reply.code(404).send({
        requestId: request.id,
        error: {
          code: 'BETA_TRIAL_RUN_NOT_FOUND',
          message: 'Beta trial run was not found.',
          retryable: false,
        },
      });
    }
    return reply.send(updated);
  });

  app.get('/api/beta-trial/reports/daily', async (request, reply) => {
    const query = betaTrialReportQuerySchema.parse(request.query);
    const tenantId = scopedTenant(request, query.tenantId);
    return reply.send(
      service.generateDailyReport({
        ...(tenantId === undefined ? {} : { tenantId }),
        ...(query.date === undefined ? {} : { date: query.date }),
        ...(query.mode === undefined ? {} : { mode: query.mode }),
      }),
    );
  });

  app.get('/api/beta-trial/reports/shadow-comparison', async (request, reply) => {
    const query = betaTrialReportQuerySchema.parse(request.query);
    const tenantId = scopedTenant(request, query.tenantId);
    return reply.send(
      service.generateDailyReport({
        ...(tenantId === undefined ? {} : { tenantId }),
        ...(query.date === undefined ? {} : { date: query.date }),
        mode: 'shadow_mode',
      }),
    );
  });
}
