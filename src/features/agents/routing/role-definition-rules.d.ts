// The shared role-definition rules main and the role editor both apply (electron/features/routing/role-definition.mjs).
declare module '*electron/features/routing/role-definition.mjs' {
  type RoleAccess = import('../../../shared/types').RoleAccess;
  type RoleDefinition = import('../../../shared/types').RoleDefinition;
  export const ROLE_ACCESS: readonly RoleAccess[];
  export const ROLE_CARD_MAX_BYTES: number;
  export const ROLE_DEFINITION_LIMITS: Readonly<{ description: readonly [number, number]; cardBytes: number }>;
  export function roleCardBytes(name: string, definition: RoleDefinition): number;
  export function normalizeRoleDefinition(value: unknown, options?: { name?: string }):
    { definition: RoleDefinition; error?: never }
    | { definition?: never; error: { code: 'role-definition'; field: string } | { code: 'role-card-too-large'; field: string; bytes: number; limit: number } };
}
