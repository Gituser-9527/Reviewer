import { describe, expect, it, vi } from 'vitest';
import { SecretEncryptionService, type LLMProvider } from '@job-compliance/core';
import type { PostgresLLMPersistenceRepository } from '@job-compliance/database';
import { LLMSettingsService } from '../settings/service.js';
import { TenantLLMProviderResolver } from '../settings/provider-resolver.js';
import { createTenantSemanticRuntimeResolver } from './semantic-runtime.js';

describe('tenant semantic runtime resolution', () => {
  it('uses the production provider resolver and decrypts only the selected tenant default', async () => {
    const encryption = new SecretEncryptionService(Buffer.alloc(32, 7));
    const encryptedApiKey = await encryption.encrypt('synthetic-regression-api-key');
    const decrypt = vi.spyOn(encryption, 'decrypt');
    const repository = {
      findDefault: vi
        .fn()
        .mockResolvedValue({
          id: 'synthetic-connection',
          tenantId: 'tenant-a',
          provider: 'OPENAI_COMPATIBLE',
          auditModel: 'tenant-model-v1',
          encryptedApiKey,
          maxRetries: 0,
        }),
    };
    const providers = new TenantLLMProviderResolver(
      repository as unknown as PostgresLLMPersistenceRepository,
      encryption,
    );
    const runtime = await createTenantSemanticRuntimeResolver(
      new LLMSettingsService(),
      providers,
    )('tenant-a');
    expect(repository.findDefault).toHaveBeenCalledExactlyOnceWith('tenant-a');
    expect(decrypt).toHaveBeenCalledExactlyOnceWith(encryptedApiKey);
    expect(runtime.provider?.model).toBe('tenant-model-v1');
  });
  it('binds policy and verified default provider resolution to the same tenant', async () => {
    const settings = new LLMSettingsService();
    const provider = { name: 'fake', model: 'fake-v1', complete: vi.fn() } satisfies LLMProvider;
    const providers = { resolveDefault: vi.fn().mockResolvedValue({ provider }) };
    const runtime = await createTenantSemanticRuntimeResolver(settings, providers)('tenant-a');
    expect(providers.resolveDefault).toHaveBeenCalledExactlyOnceWith('tenant-a', 'FAST_AUDIT');
    expect(runtime.provider).toBe(provider);
    expect(runtime.policy).toMatchObject({
      version: 'routing-v1',
      fastLLMEnabled: true,
      providerErrorFallback: 'MANUAL_REVIEW',
    });
  });

  it('does not resolve credentials for a disabled tenant policy, regardless of legacy fallback configuration', async () => {
    const settings = new LLMSettingsService();
    await settings.updatePolicy('tenant-a', { enabled: false, providerErrorFallback: 'RULE_ONLY' });
    const providers = { resolveDefault: vi.fn() };
    const runtime = await createTenantSemanticRuntimeResolver(settings, providers)('tenant-a');
    expect(runtime.policy).toMatchObject({
      fastLLMEnabled: false,
      providerErrorFallback: 'MANUAL_REVIEW',
    });
    expect(providers.resolveDefault).not.toHaveBeenCalled();
  });

  it('does not resolve credentials when fast semantic auditing is disabled', async () => {
    const settings = new LLMSettingsService();
    await settings.updatePolicy('tenant-a', { fastLLMEnabled: false });
    const providers = { resolveDefault: vi.fn() };
    const runtime = await createTenantSemanticRuntimeResolver(settings, providers)('tenant-a');
    expect(runtime.policy?.fastLLMEnabled).toBe(false);
    expect(providers.resolveDefault).not.toHaveBeenCalled();
  });

  it('rejects a policy returned for another tenant before resolving credentials', async () => {
    const settings = new LLMSettingsService();
    const providers = { resolveDefault: vi.fn() };
    const policy = await settings.policy('tenant-other');
    await expect(
      createTenantSemanticRuntimeResolver({ policy: async () => policy }, providers)('tenant-a'),
    ).rejects.toThrow('SEMANTIC_TENANT_MISMATCH');
    expect(providers.resolveDefault).not.toHaveBeenCalled();
  });

  it('rejects invalid runtime policy without resolving credentials', async () => {
    const settings = new LLMSettingsService();
    await settings.updatePolicy('tenant-a', { fastLLMTimeoutMs: Number.NaN });
    const providers = { resolveDefault: vi.fn() };
    await expect(
      createTenantSemanticRuntimeResolver(settings, providers)('tenant-a'),
    ).rejects.toThrow();
    expect(providers.resolveDefault).not.toHaveBeenCalled();
  });
});
