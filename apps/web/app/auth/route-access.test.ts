import { describe, expect, it } from 'vitest';
import { hasAnyPermission, routePermissions, type Permission, type RouteKey } from './permissions';

describe('session route access matches the tenant partition boundary', () => {
  it.each([
    '/overview',
    '/rules',
    '/evals',
    '/monitoring',
    '/red-team',
    '/releases',
    '/appeals',
    '/qa',
    '/uat',
    '/pilot',
  ] as RouteKey[])(
    'keeps the unpartitioned %s module behind global management permission',
    (path) => {
      const tenantPermissions: Permission[] = [
        'audit:read',
        'review:read',
        'review:write',
        'rule:read',
        'eval:read',
        'runtime:read',
        'settings:read',
      ];
      expect(hasAnyPermission(tenantPermissions, routePermissions[path])).toBe(false);
      expect(hasAnyPermission(['global:manage'], routePermissions[path])).toBe(true);
    },
  );
  it('keeps the tenant audit, review, settings, beta report and help routes available to their server-authorized roles', () => {
    expect(hasAnyPermission(['audit:read', 'audit:write'], routePermissions['/'])).toBe(true);
    expect(hasAnyPermission(['review:read'], routePermissions['/reviews'])).toBe(true);
    expect(hasAnyPermission(['settings:read'], routePermissions['/settings'])).toBe(true);
    expect(hasAnyPermission(['audit:read'], routePermissions['/beta-trial'])).toBe(true);
    expect(hasAnyPermission([], routePermissions['/help-center'])).toBe(true);
  });
});
