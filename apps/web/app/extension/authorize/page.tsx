'use client';

import Link from 'next/link';
import { Suspense, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useAuth } from '../../auth/auth-provider';
import { authenticatedFetch } from '../../auth/client';
import { extensionCallback, parseExtensionAuthorization } from './authorization';

function ExtensionConsent() {
  const query = useSearchParams();
  const auth = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useMemo(
    () => parseExtensionAuthorization(new URLSearchParams(query.toString())),
    [query],
  );
  if (request === null)
    return (
      <main className="session-page">
        <section className="audit-form session-card">
          <h1>授权请求无效</h1>
          <p>请关闭此页面，并从管理员提供的扩展重新发起登录。</p>
        </section>
      </main>
    );
  if (auth.status === 'loading')
    return (
      <main className="session-page">
        <p role="status">正在确认登录状态…</p>
      </main>
    );
  if (auth.status !== 'authenticated') {
    const returnTo = `/extension/authorize?${query.toString()}`;
    return (
      <main className="session-page">
        <section className="audit-form session-card">
          <h1>连接招聘审核扩展</h1>
          <p>请先登录工作台，再确认扩展访问权限。</p>
          <Link className="submit-button" href={`/login?returnTo=${encodeURIComponent(returnTo)}`}>
            登录并继续
          </Link>
        </section>
      </main>
    );
  }
  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await authenticatedFetch('/api/auth/extension/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: request.clientId,
          redirectUri: request.redirectUri,
          codeChallenge: request.codeChallenge,
          codeChallengeMethod: 'S256',
          scopes: request.scopes,
        }),
      });
      if (!response.ok) throw new Error('授权未完成，请确认扩展已登记且当前账号拥有相应权限。');
      const result = (await response.json()) as { authorizationCode?: unknown };
      if (typeof result.authorizationCode !== 'string' || !result.authorizationCode)
        throw new Error('授权响应无效，请重新发起登录。');
      window.location.assign(extensionCallback(request, result.authorizationCode));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '授权未完成。');
      setBusy(false);
    }
  };
  return (
    <main className="session-page">
      <section className="audit-form session-card">
        <p className="section-label">Extension connection</p>
        <h1>授权招聘审核扩展</h1>
        <p>
          当前账号：{auth.displayName} · 当前租户：{auth.tenantId}
        </p>
        <p>扩展客户端：{request.clientId}</p>
        <p>授权后，扩展可在你的操作下提交或读取当前租户的审核数据；不会自动提交招聘网站操作。</p>
        <ul>
          {request.scopes.map((scope) => (
            <li key={scope}>
              <code>{scope}</code>
            </li>
          ))}
        </ul>
        {error ? (
          <p className="error-message" role="alert">
            {error}
          </p>
        ) : null}
        <button
          className="submit-button"
          type="button"
          disabled={busy}
          onClick={() => void approve()}
        >
          {busy ? '正在连接…' : '确认授权并连接'}
        </button>
        <p>
          <Link className="text-link" href="/">
            取消并返回工作台
          </Link>
        </p>
      </section>
    </main>
  );
}

export default function ExtensionAuthorizationPage() {
  return (
    <Suspense
      fallback={
        <main className="session-page">
          <p>正在加载授权请求…</p>
        </main>
      }
    >
      <ExtensionConsent />
    </Suspense>
  );
}
