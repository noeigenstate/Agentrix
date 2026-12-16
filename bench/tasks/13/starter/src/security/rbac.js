// Roles, permissions and tenant isolation checks. Draft: nothing works yet.

export const ROLES = [];
export const PERMISSIONS = [];
export const ROLE_PERMISSIONS = {};

export function can(role, permission) {
  throw new Error('not implemented');
}

export function authorize(principal, permission, { tenantId } = {}) {
  throw new Error('not implemented');
}

export function assertTenantResource(principal, resourceTenantId) {
  throw new Error('not implemented');
}
