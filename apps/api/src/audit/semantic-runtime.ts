import type { LayeredAuditPolicy, LLMProvider } from '@job-compliance/core';
import { z } from 'zod';
import type { SettingsServicePort } from '../settings/service.js';

/** Tenant identity is supplied by the authenticated application boundary. */
export type TenantSemanticRuntimeResolver = (tenantId: string) => Promise<{
  provider?: LLMProvider;
  policy?: Partial<LayeredAuditPolicy>;
}>;

export interface TenantAuditProviderResolver {
  resolveDefault(tenantId: string, taskType: 'FAST_AUDIT'): Promise<{ provider: LLMProvider }>;
}

const semanticSettingsSchema = z.object({
  tenantId: z.string().min(1),
  version: z.string().min(1).max(200),
  enabled: z.boolean(),
  fastLLMEnabled: z.boolean(),
  fastLLMTimeoutMs: z.number().finite().positive().max(60_000),
});

/** Resolves tenant settings lazily, after deterministic rule short-circuiting. */
export function createTenantSemanticRuntimeResolver(
  settings: Pick<SettingsServicePort, 'policy'>,
  providers?: TenantAuditProviderResolver,
): TenantSemanticRuntimeResolver {
  return async (tenantId) => {
    const configured = semanticSettingsSchema.parse(await settings.policy(tenantId));
    if (configured.tenantId !== tenantId) throw new Error('SEMANTIC_TENANT_MISMATCH');
    const policy: Partial<LayeredAuditPolicy> = {
      version: configured.version,
      fastLLMEnabled: configured.enabled && configured.fastLLMEnabled,
      fastLLMTimeoutMs: Math.max(100, Math.min(8_000, configured.fastLLMTimeoutMs)),
      // Provider failure cannot authorize a rule-only automatic pass.
      providerErrorFallback: 'MANUAL_REVIEW',
    };
    if (!policy.fastLLMEnabled || providers === undefined) return { policy };
    const { provider } = await providers.resolveDefault(tenantId, 'FAST_AUDIT');
    return { provider, policy };
  };
}
