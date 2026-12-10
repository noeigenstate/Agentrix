import { CLAUDE_BILLING } from '../../electron/claude-billing.mjs';

export { CLAUDE_BILLING };
export type ClaudeBilling = typeof CLAUDE_BILLING[number];
export const isClaudeBilling = (value: unknown): value is ClaudeBilling => (CLAUDE_BILLING as readonly unknown[]).includes(value);
