// Claude Code defers MCP tools behind ToolSearch unless a tool's listing carries _meta['anthropic/alwaysLoad'] (the Agent SDK's
// per-tool alwaysLoad, sdk.d.ts). The lead's most used tools (its starts and role_result) carry it so a hand-over needs no ToolSearch call first, and
// every other tool of it says it stays deferred. MCP startup does not wait for a server, so on a Claude Code proved to take it
// (the manifest's roleServer.alwaysLoadFrom) the lead's server is loaded as a whole (the server-level alwaysLoad, which makes the
// CLI wait for it before the first turn's prompt). An older CLI, a prerelease or build of a proved one, or one whose version is
// not known, is given the server as before.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { waitFor } = require('../scripts/wait.mjs');
const { serve, TOOLS } = require('../integration/role-tools.cjs');
const { queryOptions } = require('../electron/features/claude-sdk/query.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { resolveClaudeExecutable } = require('../electron/features/claude-sdk/executable.cjs');
const { createLocator } = require('../electron/features/claude-runtime/locator.cjs');
const { fakeFiles, fakeProbe, NATIVE } = require('./helpers/claude-files.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.mjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

const ALWAYS = ['start_role', 'start_roles', 'role_result'];

test('start_role, start_roles and role_result are listed to load always, and the other lead tools stay deferred', async () => {
  const input = new PassThrough(), output = new PassThrough();
  const served = serve({ roles: { list: () => TOOLS, tools: {} }, input, output });
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  await served;
  const { result } = JSON.parse(output.read().toString());
  const loaded = result.tools.filter(tool => tool._meta?.['anthropic/alwaysLoad'] === true).map(tool => tool.name);
  assert.deepEqual(loaded.sort(), [...ALWAYS].sort());
  assert.ok(result.tools.length > ALWAYS.length + 10, 'the rest of the lead tools are still listed');
  assert.ok(result.tools.every(tool => typeof tool._meta?.['anthropic/alwaysLoad'] === 'boolean'), 'none falls to the server-wide default');
});

const FROM = adapterOf('claude').manifest.roleServer.alwaysLoadFrom;
const SERVER = { command: 'node', args: ['dispatch.cjs', 'mcp', 'claude'], env: {} };
const [major, minor, patch] = FROM.split('.').map(Number);
const ABOVE = `${major}.${minor}.${patch + 1}`, BELOW = `${major}.${minor}.${patch - 1}`;

// The options a query of `owner` is given on a Claude Code of `version`, which its check saw printed as a plain release or not
// (`release`); the private settings file each writes goes with the abort.
function optionsOn(t, owner, version, release = true) {
  const abort = new AbortController();
  t.after(() => abort.abort());
  return queryOptions({ owner, cwd: '.', env: {}, roleServer: SERVER, readOnly: false }, { root: false, abort, version, release, policy: () => ({}) });
}
// Everything but the private settings file's path, whose folder is new for each query.
const comparable = options => JSON.stringify({ ...options, settings: null });

test('the floor is a Claude manifest version newer than the oldest Claude Code Agentrix runs', () => {
  assert.match(FROM, /^\d+\.\d+\.\d+$/);
  assert.ok(patch > 0, 'a version just below the floor exists');
  assert.equal(adapterOf('claude').manifest.install.minVersion, '2.1.317');
  assert.equal(FROM, '2.1.341');
});

test('a Claude lead on a proved Claude Code connects its role tools before its first turn', t => {
  for (const version of [ABOVE, FROM, `${major}.${minor + 1}.0`, '2.1.342']) {
    assert.equal(optionsOn(t, 'gui', version).mcpServers.agentrix.alwaysLoad, true, version);
  }
});

// A prerelease or build of a proved version is not the release that was proved, whether its suffix reaches the options in the
// version itself or only in what the check saw (`release`), and a check that does not say is taken as not a plain release.
test('a prerelease or build of a proved Claude Code, or one not known to be a plain release, gets no server-level alwaysLoad', t => {
  for (const version of [`${FROM}-beta.1`, `${FROM}-rc.1`, '2.1.342-beta.1', `${FROM}+abc`]) {
    assert.equal(Object.hasOwn(optionsOn(t, 'gui', version).mcpServers.agentrix, 'alwaysLoad'), false, version);
  }
  for (const release of [false, null, 'true']) {
    assert.equal(Object.hasOwn(optionsOn(t, 'gui', FROM, release).mcpServers.agentrix, 'alwaysLoad'), false, String(release));
  }
  const abort = new AbortController();
  t.after(() => abort.abort());
  const unsaid = queryOptions({ owner: 'gui', cwd: '.', env: {}, roleServer: SERVER }, { root: false, abort, version: FROM, policy: () => ({}) });
  assert.equal(Object.hasOwn(unsaid.mcpServers.agentrix, 'alwaysLoad'), false, 'a check that does not say');
});

test('an older Claude Code, or one whose version is not known, gets the lead\'s server exactly as before', t => {
  const loaded = optionsOn(t, 'gui', ABOVE);
  const { alwaysLoad, ...server } = loaded.mcpServers.agentrix;
  assert.equal(alwaysLoad, true);
  for (const version of [BELOW, '2.1.317', null, undefined, '', 'unknown', '2.1']) {
    const options = optionsOn(t, 'gui', version);
    assert.equal(Object.hasOwn(options.mcpServers.agentrix, 'alwaysLoad'), false, String(version));
    assert.deepEqual(options.mcpServers.agentrix, server, 'the rest of the server is unchanged');
    assert.equal(comparable(options), comparable({ ...loaded, mcpServers: { agentrix: server } }), 'the rest of the options are unchanged');
  }
});

test('a role\'s result server keeps the default on every Claude Code', t => {
  for (const version of [ABOVE, FROM, BELOW, null]) {
    assert.equal(Object.hasOwn(optionsOn(t, 'dispatch', version).mcpServers.agentrix_role, 'alwaysLoad'), false, String(version));
  }
});

// The session takes the version the check that found its CLI read (executable.cjs): no second `--version` run.
async function leadServer(t, found, more = {}) {
  const fake = fakeSdk({ auto: false });
  const locator = found && { locate: async () => found, refresh: async () => assert.fail('the session reads no fresh version') };
  const spec = { agent: 'claude', owner: 'gui', runtimeSessionId: randomUUID(), terminalId: 'terminal', projectId: 'project',
    cwd: __dirname, env: { PATH: '' }, model: 'opus', effort: 'high', roleServer: SERVER, ...more.spec };
  const session = createClaudeSession(spec, () => {}, { loadSdk: async () => fake.sdk,
    resolveExecutable: more.resolveExecutable || (() => resolveClaudeExecutable({ locator })), launchRemote: more.launchRemote,
    credentials: { status: () => ({ saved: true }), read: () => 'synthetic-injected-key' }, usage: {} });
  t.after(() => session.close());
  await session.start();
  session.send({ clientMessageId: randomUUID(), text: 'hello' }).catch(() => {});
  await waitFor(() => fake.calls.length > 0, 'the first query opens', 5000);
  return fake.calls[0].options.mcpServers.agentrix;
}

test('a lead session gives its server alwaysLoad from the version its CLI check read', async t => {
  const found = (version, nativeRelease = true) => ({ native: { file: `synthetic-claude-${version}-${nativeRelease}`, version, via: 'path', fileShown: 'claude' }, nativeRelease });
  assert.equal((await leadServer(t, found(ABOVE))).alwaysLoad, true);
  assert.equal(Object.hasOwn(await leadServer(t, found(BELOW)), 'alwaysLoad'), false);
  assert.equal(Object.hasOwn(await leadServer(t, found(ABOVE, false)), 'alwaysLoad'), false);
  assert.equal(Object.hasOwn(await leadServer(t, { native: { file: 'synthetic-claude-unread', via: 'path', fileShown: 'claude' } }), 'alwaysLoad'), false);
});

// This computer: the locator reads `--version`'s output once, and what follows the x.y.z it keeps decides, all the way to the options.
test('a lead session on this computer adds alwaysLoad only for a Claude Code that printed a plain release', async t => {
  const folder = 'D:\\tools', file = `${folder}\\claude.exe`;
  const printed = { '2.1.341 (Claude Code)': true, '2.1.342 (Claude Code)': true, '2.1.341-beta.1 (Claude Code)': false,
    '2.1.341-rc.1 (Claude Code)': false, '2.1.342-beta.1 (Claude Code)': false, '2.1.341+abc (Claude Code)': false };
  for (const [output, loads] of Object.entries(printed)) {
    const options = { env: { PATH: folder }, platform: 'win32', arch: 'x64', home: 'D:\\Users\\u', storedPath: async () => null };
    const locator = createLocator({ ...options, files: fakeFiles({ [file]: { size: NATIVE, mtimeMs: output.length } }), probe: fakeProbe({ [file]: output }).probe });
    const server = await leadServer(t, null, { resolveExecutable: () => resolveClaudeExecutable({ ...options, locator }) });
    assert.equal(Object.hasOwn(server, 'alwaysLoad'), loads, output);
    assert.equal((await locator.locate(options)).native.version, output.slice(0, 7), 'the version itself keeps its x.y.z');
  }
});

// An SSH project: the server's check answer (claude-check) carries `release`, which reaches the session's options.
test('an SSH lead session adds alwaysLoad only when the server\'s check saw a plain release', async t => {
  const answers = [[{ version: '2.1.341', release: true }, true], [{ version: '2.1.342', release: true }, true],
    [{ version: '2.1.341', release: false }, false], [{ version: '2.1.342', release: false }, false], [{ version: '2.1.341' }, false]];
  for (const [answer, loads] of answers) {
    const connection = { request: async op => op === 'claude-check' ? { ...answer, root: false } : assert.fail(op), close() {}, appliedRouting: null };
    const launchRemote = async () => ({ connection, cwd: '/srv/project', context: '', roleServer: SERVER });
    const server = await leadServer(t, null, { spec: { kind: 'ssh' }, launchRemote, resolveExecutable: () => assert.fail('a local Claude Code lookup') });
    assert.equal(Object.hasOwn(server, 'alwaysLoad'), loads, JSON.stringify(answer));
  }
});
