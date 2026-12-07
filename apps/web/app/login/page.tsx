'use client';

import { Suspense, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { loginWebSession, safeReturnTo } from '../auth/client';

function LoginForm() {
  const router = useRouter();
  const search = useSearchParams();
  const [loginName, setLoginName] = useState('');
  const [password, setPassword] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await loginWebSession({
        loginName: loginName.trim(),
        password,
        ...(tenantId.trim() ? { tenantId: tenantId.trim() } : {}),
      });
      setPassword('');
      router.replace(safeReturnTo(search.get('returnTo')));
    } catch (cause) {
      setPassword('');
      setError(cause instanceof Error ? cause.message : '登录未成功，请重试。');
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="session-page">
      <section className="audit-form session-card">
        <p className="section-label">Job Compliance Review</p>
        <h1>登录审核工作台</h1>
        <p>请使用管理员开通的账号登录。账号权限和可访问租户由服务端确认。</p>
        <form onSubmit={(event) => void submit(event)}>
          <label>
            <span>账号</span>
            <input
              name="username"
              autoComplete="username"
              required
              maxLength={200}
              value={loginName}
              onChange={(event) => setLoginName(event.target.value)}
            />
          </label>
          <label>
            <span>密码</span>
            <input
              name="password"
              type="password"
              autoComplete="current-password"
              required
              maxLength={256}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <label>
            <span>租户（可选）</span>
            <input
              name="tenantId"
              autoComplete="off"
              maxLength={200}
              value={tenantId}
              onChange={(event) => setTenantId(event.target.value)}
            />
          </label>
          <small>通常无需填写租户；存在多个成员关系时，可填写管理员提供的租户标识。</small>
          {error ? (
            <p className="error-message" role="alert">
              {error}
            </p>
          ) : null}
          <button className="submit-button" type="submit" disabled={busy}>
            {busy ? '正在登录…' : '登录'}
          </button>
        </form>
        <small>会话过期后需要重新登录；忘记密码请联系管理员重置。</small>
      </section>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <main className="session-page">
          <p>正在加载登录页面…</p>
        </main>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
