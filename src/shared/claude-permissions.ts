import { CLAUDE_PERMISSIONS, DEFAULT_CLAUDE_PERMISSIONS } from '../../electron/claude-permissions.mjs';

export { CLAUDE_PERMISSIONS, DEFAULT_CLAUDE_PERMISSIONS };
export type ClaudePermissions = typeof CLAUDE_PERMISSIONS[number];
export const isClaudePermissions = (value: unknown): value is ClaudePermissions => (CLAUDE_PERMISSIONS as readonly unknown[]).includes(value);
