const { createUsageHost, createClaudeAccountService } = require('../electron/features/agents/usage-host.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { UsageMeter, claudeAccount, selectClaudeAccount } = require('../electron/features/agents/agent-usage.cjs');
const { CodexAccountUsage, accountResult } = require('../electron/features/agents/codex-account-usage.cjs');
const { ClaudeAccountUsage, readClaudeAccount } = require('../electron/features/agents/claude-account-usage.cjs');
const { promptText } = require('../electron/prompt-queue.cjs');

const { defineMain } = require('./helpers/main-modules.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const flush = () => new Promise(resolve => setImmediate(resolve));
const account = (at = 1000, percent = 12, resetsAt = null) => ({ limits: [{ minutes: 300, percent, resetsAt }], at, source: 'Claude Code' });
const session = (terminalId, agent = 'claude', projectId = 'local') => ({
  terminalId, projectId, sessionId: `pty-${terminalId}`, cliActive: true, agent, usage: new UsageMeter(agent),
  promptQueue: { list: () => [], finish() {} },
});

function watcherFs(existsSync = () => true) {
  const watchers = [];
  return { watchers, fs: { existsSync, watch(folder, options, callback) {
    const watcher = { folder, options, callback, closed: false, unreffed: false, close() { this.closed = true; }, unref() { this.unreffed = true; }, on(_event, listener) { this.error = listener; } };
    watchers.push(watcher); return watcher;
  } } };
}

function runtime(overrides = {}) {
  const sessions = overrides.sessions || new Map([['one', session('one')]]);
  const context = { restorePlans: new Map(), readingHistory: { summary: () => null },
    UsageMeter, promptText, sessions, process, path, Date, setTimeout, clearTimeout, setInterval, clearInterval, callsOf: () => null, dispatchedOnly: () => null,
    fs: watcherFs().fs, quitting: false, scheduleState() {},
    store: { projects: [{ id: 'local', kind: 'local' }, { id: 'remote', kind: 'ssh' }], settings: {}, expectCompletion: () => assert.fail('background usage must not rearm completion'), setRestore() {} },
    claudeAccountFiles: () => [path.join(os.tmpdir(), 'usage-cache', '.claude.json')],
    claudeAccount: async () => account(), agentSettings: previous => previous,
    ClaudeAccountUsage, readClaudeAccount: async () => ({ state: 'skipped', reason: 'fixture' }),
    electronNet: { fetch: () => assert.fail('unexpected Chromium fetch') },
    codexProvider: async () => id => id, claudeProvider: async () => 'Anthropic', claudeConfigDir: () => '',
    followClaude() {}, applyActivity() {}, broadcast() {}, startSkillSession() {}, endSkillSession() {}, isLocalAgentCommand: (_agent, text) => text.startsWith('/'),
    localShell: () => ({ kind: 'pwsh' }), t: value => value, getBranch: () => '', startupErrors: new Map(),
    windowZoom: null, macTitlebar: null, app: { getVersion: () => 'test' },
    ...overrides,
  };
  const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
  context.adapterOf = id => id === 'claude' ? { ...adapterOf(id), usage: { ...adapterOf(id).usage, accountReader: context.readClaudeAccount } } : adapterOf(id);
  for (const project of context.store.projects) {
    project.terminals = [...sessions.values()].filter(s => s.projectId === project.id && s.terminalId !== project.id).map(s => ({ id: s.terminalId }));
    project.primaryTerminalClosed = !sessions.has(project.id);
  }
  const usage = createUsageHost(context);
  context.claudeAccounts = createClaudeAccountService({ ...context, ...usage });
  const activity = createClaudeActivity(context);
  Object.assign(context, usage, { publishCliState: activity.publishCliState, claudeActivity: activity.claudeActivity }, createShellEvents(context));
  defineMain(context, 'acceptDispatchEvent');
  const api = { ...usage, claudeActivity: context.claudeActivity, onEvent: context.onEvent,
    claudeAccounts: context.claudeAccounts, projects: context.store.projects, publicState: createPublicState(context).publicState, resources: usage.usageResources };
  // Claude's handler also rebinds the transcript's background tasks; the handlers close over their project and file.
  api.history = (s, agent) => {
    const project = { id: s.projectId, kind: 'local' };
    let history;
    if (agent === 'claude') {
      createClaudeActivity({ ...context, claudeConfigDir: () => os.tmpdir(), prepareReading: async () => {},
        callsOf: () => ({ setFolder() {}, bindBackground() {} }),
        TranscriptTail: class { constructor(_file, options) { history = options.onHistory; } }, monitorActivity: () => ({ stop() {} }),
      }).followClaude(project, s, { sessionId: 'transcript', transcriptPath: path.join(os.tmpdir(), 'transcript.jsonl') });
      return history;
    }
    createShellEvents({ ...context, usageHistory: api.usageHistory, monitorActivity: () => null,
      CodexActivityReader: class { constructor(_cwd, _home, _since, options) { history = options.onHistory; } },
    }).watchCodexActivity(project, s, {});
    return history;
  };
  api.close = () => { context.quitting = true; api.disposeClaudeAccounts(); api.scheduleUsageRollover(); };
  return api;
}

const fixtures = path.join(__dirname, 'fixtures/usage-refresh');

