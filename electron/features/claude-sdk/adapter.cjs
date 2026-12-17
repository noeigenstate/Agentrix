const { decide } = require('../claude-runtime/decide.cjs');

// An SSH session runs the server's Claude Code on the server's sign-in: this computer's key, CLI and limits are no fact of it.
function select(native, spec, card, _settings, options) {
  const facts = spec.kind === 'ssh' ? [] : native.facts(spec.projectId, card, { running: options.running === true });
  return decide(facts, { owner: spec.owner, trial: spec.apiTrial, ...options });
}

function observeSubagents(spec, report) {
  spec.onSubagent = (signal, binding) => report(spec, signal, binding);
}

const native = { load: () => require('./index.cjs').createClaudeRuntime };
const nativePolicy = {
  path: 'api',
  transport: 'claude-sdk',
  observationCommands: ['/context', '/cost', '/status', '/usage'],
  observationUnavailable: 'Claude API 暂时不可用，不能读取。',
  unavailable: 'Claude API 路径当前不可用。',
  select,
  usageFacts: (runtime, projectId) => runtime.facts(projectId),
  usesClaudeAvailability: true,
  // An SSH project's Claude seats are available when the server's own Claude Code can run (manifest models.sshCheck).
  remoteCheck: (connection, signal) => require('./remote.cjs').checkRemote(connection, signal),
  remoteQuotaUnavailable: '暂时无法读取远端 Claude Code 的额度。',
  remoteLimits: (remote, context) => require('./remote.cjs').remoteClaudeLimits(remote, context),
  configure(spec, _getSettings, mayContinue) { spec.mayContinue = mayContinue; },
  refresh: runtime => runtime.refreshAvailability?.(),
  // A provider limit held for the key lets one new owner session in ten minutes try the API again.
  claimTrial(native, spec) { if (spec.owner !== 'dispatch' && spec.kind !== 'ssh') spec.apiTrial = native.claimApiRetry?.(spec.projectId); },
  prepareResume: (runtime, options) => runtime.prepareResume(options),
  replayHistory: (runtime, options) => runtime.replayHistory(options),
  fileCommands: true,
  observeSubagents,
  bootstrapLead: true,
  nativeConnection: (host, runtime) => runtime.connection(host.nativeRuntimeSessionId),
};

module.exports = { native, nativePolicy };
