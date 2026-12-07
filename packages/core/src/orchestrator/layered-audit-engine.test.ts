import { describe, expect, it, vi } from 'vitest';
import type { JobPostingInput } from '@job-compliance/shared';
import type { LLMProvider } from '../llm/types.js';
import { LayeredAuditEngine } from './layered-audit-engine.js';
import { ReflectionChecker } from './reflection-checker.js';

const input: JobPostingInput = {
  title: '行政专员',
  description: '负责文件整理，录用后需完成资金周转任务。',
  location: '上海',
  salary: { text: '8000元/月' },
};
const options = {
  tenantId: 'tenant-semantic',
  ruleEngine: { evaluate: () => [] },
  evidenceRetriever: { retrieve: async () => [] },
};
const semantic = {
  categories: ['FEE_DEPOSIT'],
  severity: 'CRITICAL',
  confidence: 0.95,
  matchedSegments: ['资金周转任务'],
  reasonCodes: ['SUSPECTED_FEE'],
  requiresDeepReview: true,
};
function provider(data: unknown = semantic): LLMProvider {
  return {
    name: 'controlled-fake',
    model: 'fake-v1',
    complete: vi.fn(async () => ({
      provider: 'controlled-fake',
      model: 'fake-v1',
      content: JSON.stringify(data),
      fallbackUsed: false,
    })),
  };
}

describe('LayeredAuditEngine semantic aggregation', () => {
  it('turns a located semantic risk into review with real source evidence rather than a model-only block', async () => {
    const result = await new LayeredAuditEngine(provider()).audit(input, options);
    expect(result.decision).toBe('MANUAL_REVIEW');
    expect(result.riskLevel).toBe('HIGH');
    expect(result.findings[0]).toMatchObject({
      checkerId: 'fast-semantic-risk',
      decision: 'MANUAL_REVIEW',
    });
    expect(result.findings[0]?.ruleId).toBeUndefined();
    expect(result.evidence[0]).toMatchObject({
      sourceType: 'JOB_TEXT',
      fieldPath: 'description',
      quote: '资金周转任务',
    });
    expect(input.description.slice(result.evidence[0]?.start, result.evidence[0]?.end)).toBe(
      '资金周转任务',
    );
    expect(result.context).toMatchObject({
      modelProvider: 'controlled-fake',
      modelName: 'fake-v1',
      promptVersion: 'fast-semantic-v2',
    });
    expect(
      new ReflectionChecker().check(result, { sourceText: `${input.title}\n${input.description}` })
        .passed,
    ).toBe(true);
  });

  it('does not invent source evidence when a model quote is absent from the input', async () => {
    const result = await new LayeredAuditEngine(
      provider({ ...semantic, matchedSegments: ['模型编造的原文'] }),
    ).audit(input, options);
    expect(result.decision).toBe('MANUAL_REVIEW');
    expect(result.riskLevel).toBe('MEDIUM');
    expect(result.evidence).toEqual([]);
    expect(result.findings[0]?.metadata).toHaveProperty('manualReviewReason');
  });

  it.each(['missing', 'disabled', 'failure', 'invalid', 'low-confidence', 'deep-review'])(
    'fails closed for %s semantic checks',
    async (condition) => {
      const fake = provider(
        condition === 'invalid'
          ? { categories: 'invalid' }
          : {
              ...semantic,
              severity: 'LOW',
              categories: [],
              matchedSegments: [],
              confidence: condition === 'low-confidence' ? 0.1 : 0.95,
              requiresDeepReview: condition === 'deep-review',
            },
      );
      if (condition === 'failure')
        fake.complete = vi.fn(async () => {
          throw new Error('secret-provider-payload');
        });
      const policy = {
        version: 'test',
        skipLLMWhenRuleDecisionIsDeterministic: true,
        fastLLMEnabled: condition !== 'disabled',
        fastLLMTimeoutMs: 10,
        providerErrorFallback: 'RULE_ONLY' as const,
      };
      const result = await new LayeredAuditEngine(
        condition === 'missing' ? undefined : fake,
        policy,
      ).audit(input, options);
      expect(result.decision).toBe('MANUAL_REVIEW');
      expect(result.checkerResults).toContainEqual(
        expect.objectContaining({ checkerId: 'fast-semantic-risk' }),
      );
      expect(JSON.stringify(result)).not.toContain('secret-provider-payload');
    },
  );

  it('keeps a validated high-confidence clean response as pass', async () => {
    const result = await new LayeredAuditEngine(
      provider({
        ...semantic,
        severity: 'LOW',
        categories: [],
        matchedSegments: [],
        requiresDeepReview: false,
      }),
    ).audit(input, options);
    expect(result.decision).toBe('PASS');
    expect(result.findings).toEqual([]);
  });

  it('does not resolve model credentials after a deterministic hard rule', async () => {
    const resolveRuntime = vi.fn(async () => {
      throw new Error('must-not-resolve');
    });
    const result = await new LayeredAuditEngine(undefined, undefined, resolveRuntime).audit(input, {
      ...options,
      ruleEngine: {
        evaluate: () => [
          {
            ruleId: 'HARD_FEE',
            ruleVersion: 'test-v1',
            action: 'reject' as const,
            matchedConditionIds: [],
            category: 'FEE_DEPOSIT' as const,
            severity: 'CRITICAL' as const,
            decision: 'REJECT' as const,
            message: '存在收费风险',
            matchedText: ['资金周转任务'],
            suggestion: '人工核验',
            evidence: [],
          },
        ],
      },
    });
    expect(result.decision).toBe('REJECT');
    expect(resolveRuntime).not.toHaveBeenCalled();
  });

  it('redacts source text before calling even a custom provider', async () => {
    const fake = provider({
      ...semantic,
      categories: [],
      matchedSegments: [],
      requiresDeepReview: false,
    });
    await new LayeredAuditEngine(fake).audit(
      { ...input, description: `${input.description} 手机13800138000` },
      options,
    );
    expect(JSON.stringify(vi.mocked(fake.complete).mock.calls)).not.toContain('13800138000');
  });

  it('enforces an engine timeout for providers that ignore timeout options', async () => {
    const fake = provider();
    fake.complete = vi.fn(() => new Promise<never>(() => undefined));
    const result = await new LayeredAuditEngine(fake, {
      version: 'timeout-test',
      skipLLMWhenRuleDecisionIsDeterministic: true,
      fastLLMEnabled: true,
      fastLLMTimeoutMs: 5,
      providerErrorFallback: 'MANUAL_REVIEW',
    }).audit(input, options);
    expect(result.decision).toBe('MANUAL_REVIEW');
    expect(result.checkerResults.at(-1)?.errorCode).toBe('LLM_TIMEOUT');
  });

  it('requests review on resolver failures without leaking internal errors', async () => {
    const result = await new LayeredAuditEngine(undefined, undefined, async () => {
      throw new Error('private-connection-details');
    }).audit(input, options);
    expect(result.decision).toBe('MANUAL_REVIEW');
    expect(JSON.stringify(result)).not.toContain('private-connection-details');
  });

  it('does not let an existing warning bypass semantic failure review', async () => {
    const result = await new LayeredAuditEngine().audit(input, {
      ...options,
      ruleEngine: {
        evaluate: () => [
          {
            ruleId: 'WARNING',
            ruleVersion: 'test-v1',
            action: 'allow_with_warning' as const,
            matchedConditionIds: [],
            category: 'OTHER' as const,
            severity: 'LOW' as const,
            decision: 'ALLOW_WITH_WARNING' as const,
            message: '格式提示',
            matchedText: ['文件整理'],
            evidence: [],
          },
        ],
      },
    });
    expect(result.decision).toBe('MANUAL_REVIEW');
    expect(result.findings.some((finding) => finding.ruleId === 'WARNING')).toBe(true);
  });

  it('requests review if part of a long posting could not be sent to the model', async () => {
    const fake = provider({
      ...semantic,
      severity: 'LOW',
      categories: [],
      matchedSegments: [],
      requiresDeepReview: false,
    });
    const result = await new LayeredAuditEngine(fake).audit(
      { ...input, description: `${'普通职责'.repeat(4000)}尾部隐含风险` },
      options,
    );
    expect(result.decision).toBe('MANUAL_REVIEW');
    expect(result.findings[0]?.metadata?.manualReviewReason).toBe('SEMANTIC_INPUT_TRUNCATED');
  });

  it('includes structured requirements in model input and source evidence', async () => {
    const fake = provider({ ...semantic, matchedSegments: ['资金周转任务'] });
    const result = await new LayeredAuditEngine(fake).audit(
      { ...input, description: '负责文件整理。', requirements: ['需要完成资金周转任务'] },
      options,
    );
    expect(result.decision).toBe('MANUAL_REVIEW');
    expect(result.evidence[0]?.fieldPath).toBe('requirements[0]');
    expect(JSON.stringify(vi.mocked(fake.complete).mock.calls)).toContain('需要完成资金周转任务');
  });

  it('retains safe model usage and exact returned model identity in checker metadata', async () => {
    const fake = provider();
    fake.complete = vi.fn(async () => ({
      provider: 'actual-provider',
      model: 'actual-version',
      content: JSON.stringify(semantic),
      fallbackUsed: false,
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    }));
    const result = await new LayeredAuditEngine(fake).audit(input, options);
    expect(result.checkerResults.at(-1)).toMatchObject({
      metadata: {
        promptVersion: 'fast-semantic-v2',
        modelProvider: 'actual-provider',
        modelVersion: 'actual-version',
        usage: { totalTokens: 120 },
      },
    });
    expect(result.context.modelVersion).toBe('actual-version');
  });

  it('cannot pass an inconsistent high-severity response without categories', async () => {
    const result = await new LayeredAuditEngine(
      provider({ ...semantic, categories: [], matchedSegments: [], requiresDeepReview: false }),
    ).audit(input, options);
    expect(result.decision).toBe('MANUAL_REVIEW');
  });

  it.each([
    { severity: 'MEDIUM', matchedSegments: [] },
    { severity: 'LOW', matchedSegments: ['资金周转任务'] },
  ])('cannot pass a partial semantic concern without categories: %j', async (partial) => {
    const result = await new LayeredAuditEngine(
      provider({ ...semantic, ...partial, categories: [], requiresDeepReview: false }),
    ).audit(input, options);
    expect(result.decision).toBe('MANUAL_REVIEW');
    expect(result.findings[0]?.metadata?.manualReviewReason).toBeTruthy();
  });
});
