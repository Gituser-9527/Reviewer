import { randomUUID } from 'node:crypto';
import { hashPassword, hashSensitiveValue } from '@job-compliance/core';
import { PostgresAuthRepository } from '@job-compliance/database';
import { roles } from './service.js';

/** Administrative maintenance only. Secrets are read from the invoking environment, never argv. */
async function main(): Promise<void> {
  const command = process.argv[2];
  if (
    process.argv.length !== 3 ||
    !['create', 'reset-password', 'disable-user', 'grant-membership', 'revoke-sessions'].includes(
      command ?? '',
    )
  )
    throw new Error('AUTH_ADMIN_COMMAND_INVALID');
  const connectionString = process.env.DATABASE_URL;
  const loginName = process.env.AUTH_ADMIN_LOGIN_NAME?.trim().toLowerCase();
  if (!connectionString || !loginName || loginName.length > 200)
    throw new Error('AUTH_ADMIN_CONFIGURATION_REQUIRED');
  const repo = new PostgresAuthRepository(connectionString);
  try {
    const loginHash = hashSensitiveValue(loginName);
    const existing = await repo.findCredential(loginHash);
    const now = new Date().toISOString();
    if (command === 'create' || command === 'grant-membership') {
      const tenantId = process.env.AUTH_ADMIN_TENANT_ID?.trim();
      const displayName = process.env.AUTH_ADMIN_DISPLAY_NAME?.trim() ?? '审核用户';
      const role = process.env.AUTH_ADMIN_ROLE;
      if (
        !tenantId ||
        tenantId.length > 200 ||
        !role ||
        !roles.includes(role as (typeof roles)[number]) ||
        displayName.length > 200
      )
        throw new Error('AUTH_ADMIN_CONFIGURATION_REQUIRED');
      if (command === 'create' && existing) throw new Error('AUTH_ADMIN_ACCOUNT_EXISTS');
      if (command === 'grant-membership' && !existing)
        throw new Error('AUTH_ADMIN_ACCOUNT_UNAVAILABLE');
      const passwordHash =
        command === 'create'
          ? await hashPassword(process.env.AUTH_ADMIN_PASSWORD ?? '')
          : existing!.passwordHash;
      await repo.provision({
        userId: existing?.userId ?? randomUUID(),
        displayName,
        tenantId,
        role,
        loginHash,
        passwordHash,
      });
    } else {
      if (!existing) throw new Error('AUTH_ADMIN_ACCOUNT_UNAVAILABLE');
      if (command === 'reset-password')
        await repo.resetPassword(
          existing.userId,
          await hashPassword(process.env.AUTH_ADMIN_PASSWORD ?? ''),
          now,
        );
      else if (command === 'disable-user') await repo.disableUser(existing.userId, now);
      else await repo.revokeAll(existing.userId, now, 'MAINTENANCE');
    }
    // Intentionally no account name, tenant, password, verifier, session ID or connection string.
    process.stdout.write(JSON.stringify({ status: 'COMPLETED', operation: command }) + '\n');
  } finally {
    await repo.close();
  }
}
main().catch(() => {
  process.stderr.write(
    'Authentication account maintenance failed. Check local configuration and database access.\n',
  );
  process.exitCode = 1;
});
