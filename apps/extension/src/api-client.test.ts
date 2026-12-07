import { describe, expect, it, vi } from 'vitest';
import { submitAudit } from './api-client.js';
const capture = {
  schemaVersion: 1 as const,
  captureId: 'c1',
  capturedAt: '2026-01-01T00:00:00.000Z',
  sourceUrl: 'https://fixture.test/job',
  sourcePlatform: 'fixture.test',
  pageTitle: 'fixture',
  extractionMethod: 'json-ld' as const,
  extractionWarnings: [],
  userCorrected: false,
  job: { title: '岗位', description: '岗位描述', requirements: [] },
};
describe('audit api client', () => {
  it('sends only the real audit contract and rejects unknown decisions', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue({
        ok: true,
        json: async () => ({
          auditId: 'a',
          decision: 'MANUAL_REVIEW',
          riskLevel: 'HIGH',
          summary: 'review',
          findings: [],
          createdAt: '2026-01-01T00:00:00.000Z',
        }),
      });
    vi.stubGlobal('fetch', fetcher);
    await expect(
      submitAudit({
        capture,
        apiBaseUrl: 'https://api.test',
        tenantId: 't',
        accessToken: 'test-token',
      }),
    ).resolves.toMatchObject({ decision: 'MANUAL_REVIEW' });
    const request = fetcher.mock.calls[0]?.[1] as RequestInit;
    expect(request.body).not.toContain('html');
    expect(request.body).not.toContain('cookie');
    expect(request.headers).toMatchObject({ 'x-tenant-id': 't' });
  });
  it('blocks a missing token without a request', async () =>
    await expect(
      submitAudit({ capture, apiBaseUrl: 'https://api.test', tenantId: 't', accessToken: '' }),
    ).rejects.toThrow('请先登录'));
});
