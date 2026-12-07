const allowedScopes = new Set([
  'audit:create',
  'audit:read',
  'web_capture:create',
  'web_capture:read',
  'web_capture:correct',
  'feedback:create',
]);

export interface ExtensionAuthorization {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scopes: string[];
}

/** This UI validation complements the server's exact registered-client binding. */
export function parseExtensionAuthorization(query: URLSearchParams): ExtensionAuthorization | null {
  try {
    const clientId = query.get('client_id') ?? '';
    const redirectUri = query.get('redirect_uri') ?? '';
    const codeChallenge = query.get('code_challenge') ?? '';
    const state = query.get('state') ?? '';
    const callback = new URL(redirectUri);
    const scopes = [
      ...new Set((query.get('scope') ?? 'audit:create audit:read').split(/\s+/u).filter(Boolean)),
    ];
    if (
      !clientId ||
      clientId.length > 200 ||
      query.get('code_challenge_method') !== 'S256' ||
      !/^[A-Za-z0-9_-]{43}$/u.test(codeChallenge) ||
      !/^[A-Za-z0-9_-]{16,200}$/u.test(state)
    )
      return null;
    if (
      callback.protocol !== 'https:' ||
      !/^[a-p]{32}\.chromiumapp\.org$/u.test(callback.hostname) ||
      callback.pathname !== '/auth' ||
      callback.port ||
      callback.username ||
      callback.password ||
      callback.search ||
      callback.hash
    )
      return null;
    if (scopes.length === 0 || scopes.some((scope) => !allowedScopes.has(scope))) return null;
    return { clientId, redirectUri, codeChallenge, state, scopes };
  } catch {
    return null;
  }
}

export function extensionCallback(input: ExtensionAuthorization, code: string): string {
  const url = new URL(input.redirectUri);
  url.searchParams.set('code', code);
  url.searchParams.set('state', input.state);
  return url.toString();
}
