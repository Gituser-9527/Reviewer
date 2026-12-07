import { describe, expect, it } from 'vitest';
import { extensionCallback, parseExtensionAuthorization } from './authorization';

function query() {
  return new URLSearchParams({
    client_id: 'registered-fixture',
    redirect_uri: `https://${'a'.repeat(32)}.chromiumapp.org/auth`,
    code_challenge_method: 'S256',
    code_challenge: 'A'.repeat(43),
    state: 'S'.repeat(32),
    scope: 'audit:create audit:read',
  });
}

describe('extension authorization consent parameters', () => {
  it('returns the code only to the validated callback and preserves state', () => {
    const input = parseExtensionAuthorization(query());
    expect(input).not.toBeNull();
    const result = new URL(extensionCallback(input!, 'synthetic-one-time-code'));
    expect(result.hostname).toBe(`${'a'.repeat(32)}.chromiumapp.org`);
    expect(result.searchParams.get('state')).toBe('S'.repeat(32));
    expect(result.searchParams.get('code')).toBe('synthetic-one-time-code');
  });
  it.each([
    ['redirect_uri', 'https://example.test/auth'],
    ['redirect_uri', `https://${'a'.repeat(32)}.chromiumapp.org.evil.test/auth`],
    ['redirect_uri', `https://${'a'.repeat(32)}.chromiumapp.org/auth?target=outside`],
    ['redirect_uri', `https://${'a'.repeat(32)}.chromiumapp.org/other`],
    ['code_challenge_method', 'plain'],
    ['code_challenge', 'short'],
    ['state', 'short'],
    ['scope', 'global:manage'],
  ])('rejects an invalid %s', (name, value) => {
    const input = query();
    input.set(name, value);
    expect(parseExtensionAuthorization(input)).toBeNull();
  });
});
