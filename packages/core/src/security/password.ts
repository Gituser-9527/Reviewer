import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// OWASP's 32 MiB profile uses p=3 to retain the recommended minimum work factor.
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const derive = (password: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, 64, scryptOptions, (error, value) =>
      error ? reject(error) : resolve(value),
    );
  });

/** Passwords are never normalized or truncated. Only the salted verifier is persisted. */
export async function hashPassword(password: string): Promise<string> {
  if (password.length < 12 || Buffer.byteLength(password, 'utf8') > 256)
    throw new Error('PASSWORD_POLICY_INVALID');
  const salt = randomBytes(16);
  const derived = await derive(password, salt);
  return `scrypt$v1$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export async function verifyPassword(password: string, verifier: string): Promise<boolean> {
  if (Buffer.byteLength(password, 'utf8') > 256) return false;
  const parts = verifier.split('$');
  if (
    parts.length !== 4 ||
    parts[0] !== 'scrypt' ||
    parts[1] !== 'v1' ||
    !/^[A-Za-z0-9_-]{22}$/u.test(parts[2] ?? '') ||
    !/^[A-Za-z0-9_-]{86}$/u.test(parts[3] ?? '')
  )
    return false;
  const expected = Buffer.from(parts[3]!, 'base64url');
  const actual = await derive(password, Buffer.from(parts[2]!, 'base64url'));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** SHA-256 base64url is mandated by RFC 7636; this is protocol encoding, not a credential hash. */
export function createPkceChallenge(verifier: string): string {
  if (!/^[A-Za-z0-9._~-]{43,128}$/u.test(verifier)) throw new Error('PKCE_INVALID');
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}
