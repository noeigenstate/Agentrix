// The three permissions the owner's own Claude Code sessions run with (Settings → Claude Code 权限), in the order they are offered:
// 'full' asks nothing but the owner's own ask rules and Claude's questions, 'risky' (the default) asks what Claude Code's safety
// checks, ask rules and questions bring up, 'ask' is Claude Code's default mode (commands and edits ask first). Main and the window
// read these names (src/shared/claude-permissions.ts); electron/features/claude-sdk/query.cjs decides by them.
export const CLAUDE_PERMISSIONS = Object.freeze(['full', 'risky', 'ask']);
export const DEFAULT_CLAUDE_PERMISSIONS = 'risky';
