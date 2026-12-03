// The shared role-definition rules main and the role editor both apply (electron/features/routing/role-definition.mjs).
declare module '*electron/features/routing/role-definition.mjs' {
  type RoleAccess = import('../../../shared/types').RoleAccess;
  type RoleDefinition = import('../../../shared/types').RoleDefinition;
  export const ROLE_ACCESS: readonly RoleAccess[];
  export const ROLE_DEFINITION_LIMITS: Readonly<{ description: readonly [number, number] }>;
  export function normalizeRoleDefinition(value: unknown): { definition: RoleDefinition; error?: never } | { definition?: never; error: { code: 'role-definition'; field: string } };
}
