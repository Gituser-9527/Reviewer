'use client';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  authenticatedFetch,
  loadWebSession,
  logoutWebSession,
  parseWebSession,
  setWebSession,
  subscribeWebSession,
  type WebSession,
} from './client';
import { hasAnyPermission, hasPermission, type Permission, type Role } from './permissions';
interface AuthContextValue {
  userId: string;
  displayName: string;
  tenantId: string;
  role: Role;
  permissions: Permission[];
  status: 'loading' | 'authenticated' | 'anonymous';
  can: (permission: Permission) => boolean;
  canAny: (required: readonly Permission[]) => boolean;
  fetchWithAuth: typeof authenticatedFetch;
  refresh: () => Promise<void>;
  logout: (all?: boolean) => Promise<void>;
  switchTenant: (tenantId: string) => Promise<void>;
}
const AuthContext = createContext<AuthContextValue | undefined>(undefined);
export function AuthProvider({ children }: Readonly<{ children: ReactNode }>) {
  const [session, setSession] = useState<WebSession | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    try {
      setSession(await loadWebSession(true));
    } catch {
      setSession(null);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    const unsubscribe = subscribeWebSession((value) => {
      setSession(value);
      setLoading(false);
    });
    void refresh();
    return unsubscribe;
  }, [refresh]);
  useEffect(() => {
    if (session === null) return;
    const timeout = setTimeout(
      () => setWebSession(null),
      Math.max(0, Date.parse(session.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [session]);
  const value = useMemo<AuthContextValue>(
    () => ({
      userId: session?.userId ?? '',
      displayName: session?.displayName ?? session?.userId ?? '',
      tenantId: session?.tenantId ?? '',
      role: session?.role ?? 'VIEWER',
      permissions: session?.permissions ?? [],
      status: loading ? 'loading' : session === null ? 'anonymous' : 'authenticated',
      can: (permission) => session !== null && hasPermission(session.permissions, permission),
      canAny: (required) => session !== null && hasAnyPermission(session.permissions, required),
      fetchWithAuth: authenticatedFetch,
      refresh,
      logout: logoutWebSession,
      switchTenant: async (tenantId) => {
        const response = await authenticatedFetch('/api/auth/switch-tenant', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tenantId }),
        });
        const next = response.ok ? parseWebSession(await response.json()) : null;
        if (next === null) throw new Error('无法切换到该租户。');
        setWebSession(next);
        window.location.reload();
      },
    }),
    [loading, refresh, session],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) throw new Error('useAuth must be used within AuthProvider.');
  return context;
}
