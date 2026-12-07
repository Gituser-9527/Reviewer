import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LLMProvider } from '@job-compliance/core';
import type { AuditResult } from '@job-compliance/shared';
import { buildApp } from '../app.js';
import { InMemoryHumanReviewStore } from '../reviews/store.js';
import { IncidentResponseService } from '../incidents/service.js';
import { auditOperatorIdentity } from '../test-helpers/auth.js';

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const posting = (tenantId = 'tenant_semantic') => ({
  tenantId,
  jobPostingId: 'semantic-regression',
  company: { name: '测试招聘主体' },
  job: {
    title: '运营专员',
    description: '负责日常运营，需先购买指定学习方案方可安排面试。',
    location: '北京',
    salary: '8000-12000元/月',
    employmentType: 'full_time',
  },
  options: { jurisdiction: 'CN_MAINLAND', enableRag: false, enableRewrite: false },
});

function fakeProvider() {
  const complete = vi.fn<LLMProvider['complete']>().mockResolvedValue({
    provider: 'controlled-fake',
    model: 'semantic-regression-v1',
    content: JSON.stringify({
      categories: ['FEE_DEPOSIT'],
      severity: 'HIGH',
      confidence: 0.95,
      matchedSegments: ['需先购买指定学习方案方可安排面试'],
      reasonCodes: ['POSSIBLE_PAID_RECRUITMENT'],
      requiresDeepReview: true,
    }),
    fallbackUsed: false,
  });
  return {
    name: 'controlled-fake',
    model: 'semantic-regression-v1',
    complete,
  } satisfies LLMProvider;
}

async function createCapture(app: ReturnType<typeof buildApp>) {
  const extensionClientId = 'semantic-regression-client';
  const auth = await app.inject({
    method: 'POST',
    url: '/api/extension-auth/authorize',
    headers: auditOperatorIdentity('tenant_semantic'),
    payload: { extensionClientId, scopes: ['web_capture:create', 'audit:create'] },
  });
  expect(auth.statusCode).toBe(200);
  const exchange = await app.inject({
    method: 'POST',
    url: '/api/extension-auth/token',
    payload: {
      extensionClientId,
      authorizationCode: auth.json<{ authorizationCode: string }>().authorizationCode,
    },
  });
  expect(exchange.statusCode).toBe(200);
  const headers = {
    authorization: `Bearer ${exchange.json<{ accessToken: string }>().accessToken}`,
  };
  const body = posting();
  const created = await app.inject({
    method: 'POST',
    url: '/api/web-captures',
    headers,
    payload: {
      sourceType: 'BROWSER_EXTENSION',
      pageUrl: 'https://example.test/jobs/semantic-regression',
      pageTitle: body.job.title,
      adapter: { id: 'test', version: '1', confidence: 1 },
      job: {
        title: { value: body.job.title },
        description: { value: body.job.description },
        location: { value: body.job.location },
        salary: { value: body.job.salary },
      },
      rawContent: { mainText: body.job.description },
      completenessScore: 1,
      extractionWarnings: [],
    },
  });
  expect(created.statusCode).toBe(201);
  return { headers, captureId: created.json<{ captureId: string }>().captureId };
}

describe('tenant semantic audit integration', () => {
  it('uses the authenticated tenant runtime, persists the semantic finding and opens a review ticket', async () => {
    const provider = fakeProvider();
    const resolveSemanticRuntime = vi
      .fn()
      .mockResolvedValue({ provider, policy: { version: 'tenant-routing-v2' } });
    const reviewStore = new InMemoryHumanReviewStore();
    const app = buildApp({ resolveSemanticRuntime, reviewStore });
    apps.push(app);

    const response = await app.inject({
      method: 'POST',
      url: '/api/audit/job',
      headers: auditOperatorIdentity('tenant_semantic'),
      payload: posting(),
    });
    expect(response.statusCode).toBe(201);
    const result = response.json<AuditResult>();
    expect(resolveSemanticRuntime).toHaveBeenCalledExactlyOnceWith('tenant_semantic');
    expect(provider.complete).toHaveBeenCalledOnce();
    expect(result.decision).toBe('MANUAL_REVIEW');
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'FEE_DEPOSIT', checkerId: expect.any(String) }),
      ]),
    );
    expect(result.context.modelVersion).toBe('semantic-regression-v1');
    expect(result.context.promptVersion).toBeTruthy();
    const ticket = await reviewStore.findByIdForTenant(result.auditId, 'tenant_semantic');
    expect(ticket?.findings).toEqual(result.findings);
    const stored = await app.inject({
      method: 'GET',
      url: `/api/audit/runs/${result.auditId}?tenantId=tenant_semantic`,
      headers: auditOperatorIdentity('tenant_semantic'),
    });
    expect(stored.statusCode).toBe(200);
    expect(stored.json<AuditResult>().findings).toEqual(result.findings);
  });

  it('does not resolve or call a provider when a hard rule already blocks', async () => {
    const resolveSemanticRuntime = vi
      .fn()
      .mockRejectedValue(new Error('configuration unavailable'));
    const app = buildApp({ resolveSemanticRuntime });
    apps.push(app);
    const body = posting();
    body.job.description = '招聘运营专员，入职需要缴纳押金。';
    const response = await app.inject({
      method: 'POST',
      url: '/api/audit/job',
      headers: auditOperatorIdentity('tenant_semantic'),
      payload: body,
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<AuditResult>().decision).toBe('REJECT');
    expect(resolveSemanticRuntime).not.toHaveBeenCalled();
  });

  it('rejects another tenant before resolving any model configuration', async () => {
    const resolveSemanticRuntime = vi.fn();
    const app = buildApp({ resolveSemanticRuntime });
    apps.push(app);
    const response = await app.inject({
      method: 'POST',
      url: '/api/audit/job',
      headers: auditOperatorIdentity('tenant_other'),
      payload: posting(),
    });
    expect(response.statusCode).toBe(403);
    expect(resolveSemanticRuntime).not.toHaveBeenCalled();
  });

  it('opens review when runtime resolution fails without exposing its error', async () => {
    const app = buildApp({
      resolveSemanticRuntime: async () => {
        throw new Error('private-provider-error-marker');
      },
    });
    apps.push(app);
    const response = await app.inject({
      method: 'POST',
      url: '/api/audit/job',
      headers: auditOperatorIdentity('tenant_semantic'),
      payload: posting(),
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<AuditResult>().decision).toBe('MANUAL_REVIEW');
    expect(response.body).not.toContain('private-provider-error-marker');
  });

  it('opens review when no tenant provider is configured', async () => {
    const app = buildApp();
    apps.push(app);
    const response = await app.inject({
      method: 'POST',
      url: '/api/audit/job',
      headers: auditOperatorIdentity('tenant_semantic'),
      payload: posting(),
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<AuditResult>().decision).toBe('MANUAL_REVIEW');
  });

  it('opens a review ticket for a semantic finding submitted through web capture', async () => {
    const provider = fakeProvider();
    const reviewStore = new InMemoryHumanReviewStore();
    const app = buildApp({ resolveSemanticRuntime: async () => ({ provider }), reviewStore });
    apps.push(app);
    const { headers, captureId } = await createCapture(app);
    const response = await app.inject({
      method: 'POST',
      url: `/api/web-captures/${captureId}/audit`,
      headers,
    });
    expect(response.statusCode).toBe(201);
    const result = response.json<AuditResult>();
    expect(result.decision).toBe('MANUAL_REVIEW');
    const ticket = await reviewStore.findByIdForTenant(result.auditId, 'tenant_semantic');
    expect(ticket?.auditRunId).toBe(result.auditId);
    expect(ticket?.findings).toEqual(result.findings);
  });

  it('honors the emergency model switch even for the web capture entry point', async () => {
    const provider = fakeProvider();
    const resolveSemanticRuntime = vi.fn().mockResolvedValue({ provider });
    const incidents = new IncidentResponseService();
    incidents.updateSwitch({ key: 'disable_llm', enabled: true });
    const app = buildApp({ resolveSemanticRuntime, incidentResponseService: incidents });
    apps.push(app);
    const { headers, captureId } = await createCapture(app);
    const response = await app.inject({
      method: 'POST',
      url: `/api/web-captures/${captureId}/audit`,
      headers,
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<AuditResult>().decision).toBe('MANUAL_REVIEW');
    expect(resolveSemanticRuntime).not.toHaveBeenCalled();
    expect(provider.complete).not.toHaveBeenCalled();
  });
});
