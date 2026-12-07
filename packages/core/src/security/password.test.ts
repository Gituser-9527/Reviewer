import { describe, expect, it } from 'vitest';
import { createPkceChallenge, hashPassword, verifyPassword } from './password.js';

describe('password verification', () => {
  it('uses independent salts, preserves Unicode and rejects a different password', async () => {
    const password = 'Synthetic-口令-Only-2026';
    const first = await hashPassword(password),
      second = await hashPassword(password);
    expect(first).not.toBe(second);
    expect(first).not.toContain(password);
    expect(await verifyPassword(password, first)).toBe(true);
    expect(await verifyPassword(password + 'x', first)).toBe(false);
    expect(await verifyPassword(password, 'scrypt$v1$malformed')).toBe(false);
  });
  it('bounds password hashing and rejects insufficient provisioned passwords', async () => {
    await expect(hashPassword('short')).rejects.toThrow('PASSWORD_POLICY_INVALID');
    await expect(hashPassword('x'.repeat(257))).rejects.toThrow('PASSWORD_POLICY_INVALID');
    expect(await verifyPassword('x'.repeat(257), 'malformed')).toBe(false);
  });
  it('implements the RFC 7636 S256 challenge vector', () => {
    expect(createPkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
    expect(() => createPkceChallenge('short')).toThrow('PKCE_INVALID');
  });
});
