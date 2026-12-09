const { inspectAgy, locateAgy } = require('./locator.cjs');
const { TRANSPORT } = require('./session.cjs');
const { remoteMessages, startupMessage } = require('./messages.cjs');
const { workerManifest } = require('../cli-adapters/workers.cjs');
const { remoteAgyLimits } = require('./usage.cjs');
const { isCatalogModel } = require('./models.cjs');

const remoteMinimum = workerManifest('agy').install.minVersion;

function createInstall(inspect = inspectAgy) {
  let last = null;
  async function locate(env) { return last = await inspect(env); }
  return { locate, refresh: locate, peek: () => last, detect: env => !!locateAgy(env), terminalExecutable: env => last?.file ?? locateAgy(env),
    stateOf: result => ({ ...result, ...(result.file && { fileShown: result.file }) }) };
}

const native = { load: async () => (await import('./index.cjs')).createAgyRuntime };
const nativePolicy = {
  path: 'native',
  transport: TRANSPORT,
  observationCommands: [],
  launchOptions: true,
  historyList: true,
  rememberModelOptions: true,
  isCatalogModel,
  remoteProcessOptions: purpose => ({ purpose, minimumVersion: remoteMinimum }),
  remoteQuotaUnavailable: '暂时无法读取远端 agy 的额度。',
  remoteLimits: remote => remoteAgyLimits(remote),
  remoteHistoryError: error => remoteMessages[error.code],
  missingResume: '没有找到可恢复的 Google Antigravity CLI（agy）会话。',
  restoreWithoutNative: 'Google Antigravity CLI（agy）原生模式连接失败，请重试。',
  permissions: settings => ({ permissions: settings?.agyPermissions ?? 'full' }),
  ownerContext: (spec, { roleTools, notes }) => ({
    ...notes.startup(spec.context).config, ...(spec.roleServer && roleTools.config(spec.roleServer)),
    ...(spec.child?.channel && { serverTranscript: id => serverTranscript(spec.child.channel, id) }),
  }),
  newConversationIdentity: started => started.providerSessionId,
  startupCode: 'agy_start_failed',
  startupMessage,
};

// An SSH conversation's transcript tail, read on the server in agy's own data folder (worker agy_transcript), for the times of the
// messages a resumed view replays, as a local view reads them from its profile.
async function serverTranscript(channel, sessionId) {
  const { Readable } = require('node:stream');
  const value = await channel.request('agy-transcript', { sessionId }, { timeout: 16000 });
  const text = typeof value?.data === 'string' ? Buffer.from(value.data, 'base64').toString('utf8') : '';
  return value && { ...await require('./index.cjs').readTranscriptLines(Readable.from([text]), value.tail === true), mtimeMs: value.mtimeMs, birthtimeMs: value.birthtimeMs };
}

async function modelProbe(host, cwd, installed) {
  if (!installed()) return null;
  const createAgyRuntime = await native.load();
  return createAgyRuntime({ dataDir: host.dataDir ?? host.app?.getPath('userData'), spawnProcess: host.spawn, report: host.report })
    .models({ cwd, env: host.process?.env }).catch(error => {
      const catalogCode = { agy_auth_required: 'auth_required', agy_cli_required: 'cli_required', agy_cli_outdated: 'cli_outdated' }[error.code];
      throw Object.assign(error, { catalogCode });
    });
}

module.exports = { createInstall, modelProbe, native, nativePolicy };
