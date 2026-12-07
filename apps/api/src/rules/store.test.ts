import { fileURLToPath } from 'node:url';
import { YamlRuleEngine } from '@job-compliance/core';
import { afterEach, describe, expect, it } from 'vitest';
import { FileRuleManagementStore } from './store.js';

const originalWorkingDirectory = process.cwd();
const apiWorkspaceDirectory = fileURLToPath(new URL('../../', import.meta.url));

afterEach(() => {
  process.chdir(originalWorkingDirectory);
});

describe('FileRuleManagementStore', () => {
  it('loads the production YAML rules when the API starts from its workspace directory', async () => {
    process.chdir(apiWorkspaceDirectory);

    const store = new FileRuleManagementStore();
    const rulesDirectory = await store.getRulesDirectoryForVersion('CN_MAINLAND', '1.0.0');
    const engine = await YamlRuleEngine.fromDirectory(rulesDirectory);

    expect(engine.evaluate({
      rawText: '招聘行政专员，入职需缴纳保证金。',
      normalizedText: '招聘行政专员，入职需缴纳保证金。',
      extractedFacts: { fields: {}, missingFields: [] },
      jurisdiction: 'CN_MAINLAND',
      ruleVersion: '1.0.0',
    }).map((hit) => hit.ruleId)).toContain('CN_FEE_DEPOSIT_001');
  });
});
