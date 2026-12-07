// This explicit test entry point never connects to the configured application database.
import process from 'node:process';
import { buildApp } from '../../api/src/app.ts';
import { AuthSessionService } from '../../api/src/auth/session-service.ts';
import { hashPassword, hashSensitiveValue } from '@job-compliance/core';
import { InMemoryAuthRepository } from '@job-compliance/database';

if (process.env.NODE_ENV !== 'test' || !process.send) throw new Error('TEST_ENTRY_POINT_REQUIRED');
const webOrigin = process.env.WEB_SESSION_E2E_ORIGIN;
if (!/^http:\/\/127\.0\.0\.1:\d+$/u.test(webOrigin ?? ''))
  throw new Error('LOOPBACK_ORIGIN_REQUIRED');
const extensionClient = process.env.WEB_SESSION_E2E_EXTENSION_CLIENT;
if (extensionClient !== undefined && !/^[a-p]{32}$/u.test(extensionClient)) {
  throw new Error('INVALID_TEST_EXTENSION_CLIENT');
}
const extensionClients =
  extensionClient === undefined
    ? {}
    : { [extensionClient]: `https://${extensionClient}.chromiumapp.org/auth` };
delete process.env.DATABASE_URL;
delete process.env.LLM_SECRET_ENCRYPTION_KEY;
process.env.DEV_EXTENSION_AUTH_ENABLED = 'false';

const repository = new InMemoryAuthRepository();
const passwordHash = await hashPassword('synthetic-password-for-web-auth-e2e');
for (const [loginName, role] of [
  ['operator-fixture', 'AUDIT_OPERATOR'],
  ['reviewer-fixture', 'REVIEWER'],
]) {
  await repository.provision({
    userId: loginName,
    displayName: 'Synthetic Web E2E',
    loginHash: hashSensitiveValue(loginName),
    passwordHash,
    tenantId: 'tenant-web-auth-e2e',
    role,
  });
}
const app = buildApp({
  authSessionService: new AuthSessionService(repository),
  authConfiguration: {
    webOrigin,
    extensionClients,
    secureCookies: false,
    allowTestIdentity: false,
  },
});
await app.listen({ host: '127.0.0.1', port: 0 });
const address = app.server.address();
if (address === null || typeof address === 'string') throw new Error('FIXTURE_LISTEN_FAILED');
process.send({ port: address.port });
process.on('SIGTERM', () => {
  void app.close().then(() => process.exit(0));
});
process.on('disconnect', () => {
  void app.close().then(() => process.exit(0));
});
