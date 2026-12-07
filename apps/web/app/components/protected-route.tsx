'use client';

import Link from 'next/link';
import { useEffect, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '../auth/auth-provider';
import { safeReturnTo } from '../auth/client';
import type { Permission } from '../auth/permissions';
import { useLanguage } from '../i18n/language-provider';
import { EmptyState, RiskBadge } from './ui';

export function ProtectedRoute({
  permissions,
  children,
}: Readonly<{
  permissions: Permission[];
  children: ReactNode;
}>) {
  const auth = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const { messages } = useLanguage();
  const t = messages.permissions;

  useEffect(() => {
    if (auth.status === 'anonymous') {
      const target = safeReturnTo(`${pathname}${window.location.search}`);
      router.replace(`/login?returnTo=${encodeURIComponent(target)}`);
    }
  }, [auth.status, pathname, router]);

  if (auth.status !== 'authenticated')
    return (
      <main className="no-permission-page">
        <p role="status">
          {auth.status === 'loading' ? '正在确认登录状态…' : '登录已过期，请重新登录。'}
        </p>
      </main>
    );

  if (auth.canAny(permissions)) {
    return <>{children}</>;
  }

  return (
    <main className="no-permission-page">
      <EmptyState
        title={t.noAccessTitle}
        description={t.noAccessDescription}
        action={
          <div className="no-permission-actions">
            <RiskBadge level="medium">{auth.role}</RiskBadge>
            {permissions.length > 0 ? (
              <div className="permission-explainer">
                <span>{t.requiredPermissions}</span>
                <code>{permissions.join(', ')}</code>
                <span>{t.currentPermissions}</span>
                <code>{auth.permissions.join(', ') || '-'}</code>
              </div>
            ) : null}
            <Link className="ghost-button" href="/overview">
              {t.backToDashboard}
            </Link>
          </div>
        }
      />
    </main>
  );
}
