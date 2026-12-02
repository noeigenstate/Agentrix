// Main's rule for the owner's @ (electron/features/agents/owner-mention.mjs), as the window imports it in src/shared/owner-mention.ts.
declare module '*/owner-mention.mjs' {
  export const OWNER_MENTIONS: Readonly<{ zh: string; en: string }>;
  export function detectOwnerMention(text: unknown): { matched: true; token: string; excerpt: string } | null;
  export function hasOwnerMention(text: unknown): boolean;
}
