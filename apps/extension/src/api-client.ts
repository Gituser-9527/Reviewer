import type { AuditResult, WebJobCapture } from './types.js';
import { isAuditResult } from './types.js';
export class AuditApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export async function submitAudit(input: {
  capture: WebJobCapture;
  apiBaseUrl: string;
  tenantId: string;
  accessToken: string;
  fetch?: typeof fetch;
}): Promise<AuditResult> {
  if (!input.accessToken.trim()) throw new AuditApiError('AUTH_REQUIRED', '请先登录审核服务。');
  const job = input.capture.job;
  if (!job.title.trim() || !job.description.trim())
    throw new AuditApiError('JOB_INCOMPLETE', '岗位名称和描述为必填项。');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await (input.fetch ?? fetch)(
      `${input.apiBaseUrl.replace(/\/$/, '')}/api/audit/job`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${input.accessToken}`,
          'x-tenant-id': input.tenantId,
        },
        body: JSON.stringify({
          tenantId: input.tenantId,
          jobPostingId: input.capture.captureId,
          company: { name: job.companyName?.trim() || '未提供公司' },
          job: {
            title: job.title,
            description: job.description,
            location: job.location || undefined,
            salary: job.salary || undefined,
            employmentType: job.employmentType || undefined,
            requirements: job.requirements.length ? job.requirements : undefined,
          },
          options: { jurisdiction: 'CN_MAINLAND', enableRewrite: false, enableRag: false },
        }),
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      const code =
        response.status === 401
          ? 'AUTH_REQUIRED'
          : response.status === 403
            ? 'FORBIDDEN'
            : response.status === 429
              ? 'RATE_LIMITED'
              : response.status >= 500
                ? 'SERVER_ERROR'
                : 'AUDIT_REQUEST_FAILED';
      throw new AuditApiError(code, `审核请求未完成（${response.status}）。`);
    }
    const data: unknown = await response.json();
    if (!isAuditResult(data))
      throw new AuditApiError('RESULT_SCHEMA_INCOMPATIBLE', '审核结果格式不兼容。');
    return data;
  } catch (error) {
    if (error instanceof AuditApiError) throw error;
    if (error instanceof DOMException && error.name === 'AbortError')
      throw new AuditApiError('NETWORK_TIMEOUT', '审核请求超时。');
    throw new AuditApiError('NETWORK_ERROR', '无法连接审核服务。');
  } finally {
    clearTimeout(timer);
  }
}
