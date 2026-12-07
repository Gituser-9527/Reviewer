export const roles = [
  'SUPER_ADMIN',
  'AUDIT_OPERATOR',
  'TENANT_ADMIN',
  'COMPLIANCE_MANAGER',
  'REVIEWER',
  'RULE_OPERATOR',
  'VIEWER',
] as const;

export type Role = (typeof roles)[number];

export const permissions = [
  'audit:read',
  'audit:write',
  'review:read',
  'review:write',
  'rule:read',
  'rule:edit_draft',
  'rule:approve_publish',
  'rule:rollback',
  'runtime:read',
  'runtime:write',
  'eval:read',
  'eval:write',
  'eval:delete',
  'global:manage',
  'audit_log:read',
  'settings:read',
  'settings:write',
  'learning-feedback:read',
  'learning-feedback:write',
  'learning-feedback:review',
] as const;

export type Permission = (typeof permissions)[number];

export const permissionsByRole: Record<Role, Permission[]> = {
  SUPER_ADMIN: [...permissions],
  AUDIT_OPERATOR: ['audit:read', 'audit:write'],
  TENANT_ADMIN: ['audit:read', 'review:read', 'eval:read'],
  COMPLIANCE_MANAGER: [
    'audit:read',
    'review:read',
    'review:write',
    'rule:read',
    'rule:approve_publish',
    'rule:rollback',
    'runtime:read',
    'eval:read',
    'audit_log:read',
  ],
  REVIEWER: ['audit:read', 'review:read', 'review:write'],
  RULE_OPERATOR: ['rule:read', 'rule:edit_draft', 'review:read', 'eval:read'],
  VIEWER: ['audit:read', 'review:read', 'rule:read', 'runtime:read', 'eval:read'],
};

export type RouteKey =
  | '/'
  | '/overview'
  | '/reviews'
  | '/rules'
  | '/evals'
  | '/monitoring'
  | '/settings'
  | '/red-team'
  | '/releases'
  | '/appeals'
  | '/qa'
  | '/uat'
  | '/incidents'
  | '/beta-launch'
  | '/beta-trial'
  | '/pilot'
  | '/help-center'
  | '/api-docs'
  | '/landing';

export const routePermissions: Record<RouteKey, Permission[]> = {
  '/': ['audit:read'],
  '/overview': ['global:manage'],
  '/reviews': ['review:read'],
  '/rules': ['global:manage'],
  '/evals': ['global:manage'],
  '/monitoring': ['global:manage'],
  '/settings': ['settings:read'],
  '/red-team': ['global:manage'],
  '/releases': ['global:manage'],
  '/appeals': ['global:manage'],
  '/qa': ['global:manage'],
  '/uat': ['global:manage'],
  '/incidents': ['global:manage'],
  '/beta-launch': ['global:manage'],
  '/beta-trial': ['audit:read'],
  '/pilot': ['global:manage'],
  '/help-center': [],
  '/api-docs': [],
  '/landing': [],
};

export function hasPermission(
  userPermissions: readonly Permission[],
  permission: Permission,
): boolean {
  return userPermissions.includes(permission);
}

export function hasAnyPermission(
  userPermissions: readonly Permission[],
  required: readonly Permission[],
): boolean {
  return (
    required.length === 0 ||
    required.some((permission) => hasPermission(userPermissions, permission))
  );
}

export function normalizeRole(value: string | null | undefined): Role {
  return roles.includes(value as Role) ? (value as Role) : 'VIEWER';
}
