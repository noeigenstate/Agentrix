const os = require('node:os');
const path = require('node:path');
const { readClaudeAccount } = require('../agents/claude-account-usage.cjs');
const { readCodexAccount } = require('../agents/codex-account-usage.cjs');
const { readAgyAccount, agyAccountLimits, isUsageGroup, QUOTA_INTERVAL } = require('../agy-acp/usage.cjs');
const { localModel } = require('./registry.mjs');

const claude = {
  roomBilling: session => session?.usage?.provider?.kind === 'api' ? 'api' : 'subscription',
  accountReader: readClaudeAccount,
  applyRecord: (meter, record) => meter.applyClaude(record),
  observeCachedAccount: (meter, account, direct) => meter.observeClaudeAccount(account, direct),
  dashboardSession: session => session.claudeSessionId,
  quotaHome: (_session, env) => env.CLAUDE_CONFIG_DIR,
  defaultHome: '.claude',
};
const codex = {
  accountReader: readCodexAccount,
  applyRecord: (meter, record) => meter.applyCodex(record),
  observeResetAccount: (meter, account) => meter.observeCodexAccount(account),
  dashboardSession: session => session.rootThreadId || session.reportedThreadId,
  quotaHome: (session, env) => session.codexHome || env.CODEX_HOME,
  defaultHome: '.codex',
};

const agy = {
  accountReader: readAgyAccount,
  focusedLimits: agyAccountLimits,
  focusedInterval: QUOTA_INTERVAL,
  quotaGroupId: id => isUsageGroup(id) ? id : null,
  quotaGroupOfModel(model) {
    const id = localModel(model);
    return id === 'unreported' ? null : id.startsWith('gemini-') ? 'gemini' : '3p';
  },
  dashboardSession: session => session.reportedThreadId,
  quotaHome: (_session, env) => path.resolve(env.USERPROFILE || env.HOME || os.homedir(), '.gemini'),
};

module.exports = { claude, codex, agy };
