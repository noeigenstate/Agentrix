// The two ways the owner's Claude Code sessions and Claude roles are billed (Settings → 运行方式 → Claude 计费方式), in the order
// they are offered: 'api' bills the saved API key (Claude Code's own sign-in while there is no key or it cannot be used),
// 'subscription' always runs on Claude Code's own sign-in and leaves a saved key unused. Never chosen, the setting is null and
// a saved key is used, as before the setting existed. Main and the window read these names (src/shared/claude-billing.ts);
// electron/features/native-session/settings.cjs checks them and electron/features/claude-sdk/index.cjs bills by them.
export const CLAUDE_BILLING = Object.freeze(['api', 'subscription']);
