import { AuthenticationError, AuthorizationError, NotFoundError, ValidationError } from '../core/errors.js';

export const ROLES = Object.freeze(['sysadmin', 'owner', 'operator', 'viewer', 'worker']);
export const PERMISSIONS = Object.freeze([
  'tenant:admin', 'token:revoke', 'billing:read', 'billing:write', 'workflow:read', 'workflow:write',
  'run:read', 'run:submit', 'run:control', 'dlq:read', 'dlq:replay', 'events:read', 'lease:work',
]);

export const ROLE_PERMISSIONS = Object.freeze({
  sysadmin: Object.freeze(['tenant:admin', 'token:revoke']),
  owner: Object.freeze([
    'token:revoke', 'billing:read', 'billing:write', 'workflow:read', 'workflow:write',
    'run:read', 'run:submit', 'run:control', 'dlq:read', 'dlq:replay', 'events:read',
  ]),
  operator: Object.freeze([
    'billing:read', 'workflow:read', 'workflow:write', 'run:read', 'run:submit',
    'run:control', 'dlq:read', 'dlq:replay', 'events:read',
  ]),
  viewer: Object.freeze(['billing:read', 'workflow:read', 'run:read', 'dlq:read', 'events:read']),
  worker: Object.freeze(['lease:work']),
});

export function can(role, permission) {
  return ROLES.includes(role) && ROLE_PERMISSIONS[role].includes(permission);
}

export function authorize(principal, permission, { tenantId } = {}) {
  if (!principal) throw new AuthenticationError('Authentication required');
  if (!PERMISSIONS.includes(permission)) {
    throw new ValidationError('Unknown permission', { details: { field: 'permission' } });
  }
  const { role } = principal;
  if (!can(role, permission)) {
    throw new AuthorizationError('Permission denied', { details: { role, permission } });
  }
  if (role === 'sysadmin') return tenantId ?? null;
  if (tenantId !== undefined && tenantId !== principal.tenantId) {
    throw new AuthorizationError('Tenant mismatch', { code: 'CROSS_TENANT_FORBIDDEN', details: { tenantId } });
  }
  return principal.tenantId;
}

export function assertTenantResource(principal, resourceTenantId) {
  if (principal.role !== 'sysadmin' && principal.tenantId !== resourceTenantId) {
    throw new NotFoundError('Resource not found');
  }
}
