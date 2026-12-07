const { decide } = require('../claude-runtime/decide.cjs');

function select(native, spec, card, _settings, options) {
  return decide(native.facts(spec.projectId, card, { running: options.running === true }), { owner: spec.owner, trial: spec.apiTrial, ...options });
}

function observeSubagents(spec, report) {
  spec.onSubagent = (signal, binding) => report(spec, signal, binding);
  spec.onSeat = (observed, binding) => report(spec, { ...observed, kind: 'seat', terminalId: spec.terminalId }, binding);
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
  configure(spec, _getSettings, mayContinue) { spec.mayContinue = mayContinue; },
  refresh: runtime => runtime.refreshAvailability?.(),
  // A provider limit held for the key lets one new owner session in ten minutes try the API again.
  claimTrial(native, spec) { if (spec.owner !== 'dispatch') spec.apiTrial = native.claimApiRetry?.(spec.projectId); },
  prepareResume: (runtime, options) => runtime.prepareResume(options),
  fileCommands: true,
  observeSubagents,
  bootstrapLead: true,
  nativeConnection: (host, runtime) => runtime.connection(host.nativeRuntimeSessionId),
};

module.exports = { native, nativePolicy };
