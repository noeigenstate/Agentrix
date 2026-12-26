const { test, resources, codexReadDelayEnv } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { agentEnvironment, roleEnvironment, ROLE_HIDDEN } = require('../electron/features/agent-projection/env.cjs');
const { codexThreadConfig, readHostSetup, hostRules, ISOLATION, OWN_AGENTS_LIMIT } = require('../electron/features/agent-projection/codex.cjs');
const { apiEnvironment } = require('../electron/features/claude-sdk/credentials.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { ownAgentsOff, sessionMode } = require('../electron/features/agent-projection/own-agents.cjs');
// 1 when a thread config carries every limit that stops Codex's own sub-agents, 0 when it carries none.
const limited = config => Object.keys(OWN_AGENTS_LIMIT).filter(key => config[key] === OWN_AGENTS_LIMIT[key]).length / Object.keys(OWN_AGENTS_LIMIT).length;
const { updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');

const has = (env, name) => Object.keys(env).some(key => key.toUpperCase() === name.toUpperCase());

test('the scrub removes host keys, tokens and account overrides in any spelling and keeps routes, PATH, proxies and certificates', () => {
  const host = { Path: 'C:/bin', OPENAI_API_KEY: 'x', codex_api_key: 'x', CODEX_ACCESS_TOKEN: 'x', CODEX_REFRESH_TOKEN_URL_OVERRIDE: 'x',
    CODEX_CHATGPT_BASE_URL: 'x', CODEX_BASE_URL: 'x', CODEX_SQLITE_HOME: 'x', Gemini_Api_Key: 'x', GOOGLE_API_KEY: 'x',
    GOOGLE_APPLICATION_CREDENTIALS: 'x', AGY_ADC_AUTH: 'x', AGY_ACCOUNT: 'x', ANTHROPIC_API_KEY: 'x', anthropic_auth_token: 'x',
    CLAUDE_CODE_OAUTH_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3', ANTHROPIC_FOUNDRY_API_KEY: 'x', claude_code_session_access_token: 'x',
    ANTHROPIC_BASE_URL: 'x', CLAUDE_CODE_USE_BEDROCK: '1', HTTPS_PROXY: 'http://proxy', no_proxy: 'local', NODE_EXTRA_CA_CERTS: 'ca.pem', SSL_CERT_FILE: 'cert.pem',
    CODEX_CA_CERTIFICATE: 'ca.pem', AGY_CA_CERT: 'ca.pem', JAVA_HOME: 'C:/java', CODEX_HOME: 'C:/codex', CLAUDE_CONFIG_DIR: 'C:/claude' };
  const env = agentEnvironment(host);
  for (const name of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_REFRESH_TOKEN_URL_OVERRIDE', 'CODEX_CHATGPT_BASE_URL',
    'CODEX_BASE_URL', 'CODEX_SQLITE_HOME', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'AGY_ADC_AUTH', 'AGY_ACCOUNT',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'ANTHROPIC_FOUNDRY_API_KEY',
    'CLAUDE_CODE_SESSION_ACCESS_TOKEN'])
    assert.equal(has(env, name), false, name);
  assert.deepEqual(Object.keys(env).sort(), ['AGY_CA_CERT', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CONFIG_DIR', 'CODEX_CA_CERTIFICATE', 'CODEX_HOME', 'HTTPS_PROXY', 'JAVA_HOME',
    'NODE_EXTRA_CA_CERTS', 'Path', 'SSL_CERT_FILE', 'no_proxy']);
  assert.equal(host.OPENAI_API_KEY, 'x', 'the host env is not changed');
});

test("a project's Codex home replaces the host's in every spelling, and the saved Claude key is set after the scrub", () => {
  const env = agentEnvironment({ codex_home: 'C:/host', Codex_Home: 'C:/host2', PATH: 'p' }, { CODEX_HOME: 'C:/project' });
  assert.deepEqual(env, { PATH: 'p', CODEX_HOME: 'C:/project' });
  const host = { PATH: 'p', ANTHROPIC_API_KEY: 'host-key', ANTHROPIC_BASE_URL: 'https://gateway.invalid', OPENAI_API_KEY: 'x' };
  const plan = apiEnvironment(host, null);
  assert.equal(has(plan, 'ANTHROPIC_API_KEY'), false, 'a plan sign-in never sees the host key');
  assert.equal(plan.ANTHROPIC_BASE_URL, 'https://gateway.invalid', 'and keeps the host route');
  const keyed = apiEnvironment(host, 'saved-key');
  assert.equal(keyed.ANTHROPIC_API_KEY, 'saved-key');
  assert.equal(has(keyed, 'ANTHROPIC_BASE_URL'), false, 'the saved key has its route pinned in settings instead');
  assert.equal(has(keyed, 'OPENAI_API_KEY'), false);
  for (const key of [null, 'saved-key']) for (const owner of ['gui', 'dispatch']) {
    assert.equal(has(apiEnvironment({ claude_code_effort_level: 'max' }, key, owner), 'CLAUDE_CODE_EFFORT_LEVEL'), false, 'the chosen depth runs');
  }
});

test('a Codex thread config turns off hooks, memories, plugins, apps and notify and always sets developer instructions', () => {
  const bare = codexThreadConfig();
  assert.deepEqual(bare, { ...ISOLATION, developer_instructions: '' });
  for (const [key, value] of [['features.hooks', false], ['features.memories', false], ['memories.generate_memories', false],
    ['memories.use_memories', false], ['features.plugins', false], ['features.apps', false]]) assert.equal(bare[key], value, key);
  assert.deepEqual(bare.notify, []);
  assert.equal(codexThreadConfig({}, {}, 'context').developer_instructions, 'context');
});

test("host MCP servers and owner skills are turned off by name and file while project servers and Agentrix's own server stay", async () => {
  const replies = {
    'config/read': { config: { mcp_servers: { node_repl: {}, project_tool: {} } },
      origins: { 'mcp_servers.node_repl.command': { name: { type: 'user' } }, 'mcp_servers.project_tool.command': { name: { type: 'project' } } } },
    'skills/list': { data: [{ skills: [{ name: 'mine', scope: 'user', path: 'C:/home/.agents/skills/mine/SKILL.md' },
      { name: 'mine', scope: 'user', path: 'C:/home/.agents/skills/mine/SKILL.md' }, { name: 'repo', scope: 'repo', path: 'C:/repo/skills/repo/SKILL.md' },
      { name: 'system', scope: 'system', path: 'C:/codex/system/SKILL.md' }] }] },
  };
  const setup = await readHostSetup({ request: async method => replies[method] }, 'C:/repo');
  assert.deepEqual(setup, { servers: ['node_repl'], skills: ['C:/home/.agents/skills/mine/SKILL.md'] });
  const own = { agentrix: { command: 'node', args: ['role.cjs'] } };
  const config = codexThreadConfig(setup, own);
  assert.deepEqual(config.mcp_servers, { node_repl: { enabled: false }, agentrix: own.agentrix });
  assert.deepEqual(config['skills.config'], [{ path: 'C:/home/.agents/skills/mine/SKILL.md', enabled: false }]);
  assert.deepEqual(await readHostSetup({ request: async () => { throw new Error('unsupported'); } }, 'C:/repo'), { servers: [], skills: [] },
    'a read Codex does not answer leaves its part empty');
});

test("a Codex thread keeps 5000 tokens of a command's output, or as many as its configuration sets", async () => {
  const setup = value => readHostSetup({ request: async method => method === 'config/read' ? { config: { tool_output_token_limit: value } } : null }, 'C:/repo');
  assert.equal(codexThreadConfig(await setup(null)).tool_output_token_limit, 5000);
  assert.equal(codexThreadConfig(await setup(12000), {}, '', true).tool_output_token_limit, 12000);
  assert.equal(codexThreadConfig().tool_output_token_limit, 5000, 'a configuration Codex does not answer for counts as none');
});

test('every Codex start and resume carries the projection, runs without host routing variables and tells a global rules file', async t => {
  // The real path: the stand-in names skills after its working folder, which macOS reports under /private/var.
  const lifetime = resources(t), root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-projection-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'codex-home'), log = path.join(root, 'requests.jsonl');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'AGENTS.md'), 'global rules');
  assert.equal(hostRules(home), path.join(home, 'AGENTS.md'));
  const launches = [], events = [];
  const factory = createCodexRuntime({ resolveExecutable: async () => 'synthetic-only', now: () => 1000,
    spawnProcess: (_file, args, options) => {
      launches.push(options.env);
      return lifetime.child(spawn(process.execPath, [path.join(__dirname, 'fixtures/codex-app-server.cjs')], {
        ...options, cwd: root, env: codexReadDelayEnv({ ...options.env, SYNTHETIC_CODEX_MODE: 'host-setup', SYNTHETIC_CODEX_LOG: log }) }));
    } });
  const spec = { projectId: 'project', terminalId: 'terminal', runtimeSessionId: 'runtime', cwd: root, owner: 'gui',
    model: 'synthetic-model', effort: 'high', fast: false,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CODEX_HOME: home, OPENAI_API_KEY: 'host', HTTPS_PROXY: 'http://proxy' } };
  const started = factory.create(spec, event => events.push(event));
  lifetime.defer('close started', () => started.close());
  await started.start();
  // One session holds a thread at a time.
  await started.close();
  const resumed = factory.create({ ...spec, runtimeSessionId: 'runtime-2' }, () => {});
  lifetime.defer('close resumed', () => resumed.close());
  await resumed.resume({ providerSessionId: 'synthetic-thread' });

  for (const env of launches) {
    assert.equal(has(env, 'OPENAI_API_KEY'), false);
    assert.equal(env.HTTPS_PROXY, 'http://proxy');
  }
  const requests = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  // The capability probe also names these methods, with no parameters; a thread call carries its config.
  const threads = requests.filter(request => ['thread/start', 'thread/resume'].includes(request.method) && request.params?.config);
  assert.deepEqual(threads.map(request => request.method), ['thread/start', 'thread/resume']);
  for (const { params: { config } } of threads) {
    for (const [key, value] of Object.entries(ISOLATION)) assert.deepEqual(config[key], value, key);
    assert.equal(config.developer_instructions, '');
    assert.deepEqual(config.mcp_servers, { node_repl: { enabled: false } });
    assert.deepEqual(config['skills.config'], [{ path: path.join(root, 'owner', 'SKILL.md'), enabled: false }]);
    assert.equal(config.model_reasoning_effort, 'high');
  }
  const notice = events.find(event => event.type === 'session.notice');
  assert.equal(notice.payload.code, 'host_rules');
  // native: a CI temp folder under an 8.3 short name (RUNNER~1) resolves to its long name only through the OS call.
  assert.equal(fs.realpathSync.native(notice.payload.path), fs.realpathSync.native(path.join(home, 'AGENTS.md')));
});

test("a role and a conductor-mode lead run without their CLI's own sub-agents, and a native-mode lead keeps them", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-own-agents-')), bootstrapFile = path.join(root, 'lead.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(ownAgentsOff({ owner: 'dispatch' }), true, 'a role works alone');
  assert.equal(ownAgentsOff({ owner: 'dispatch', bootstrapFile }), true);
  assert.equal(ownAgentsOff({ owner: 'gui' }), false, 'a session with no mode sidecar is no lead the owner switches');
  assert.equal(ownAgentsOff({ owner: 'gui', bootstrapFile }), false);
  updateBootstrapMode(bootstrapFile, true);
  assert.deepEqual([sessionMode(bootstrapFile), ownAgentsOff({ owner: 'gui', bootstrapFile })], ['conductor', true]);
  // Read at the moment of asking: the same spec answers for the mode the owner switched to.
  updateBootstrapMode(bootstrapFile, false);
  assert.deepEqual([sessionMode(bootstrapFile), ownAgentsOff({ owner: 'gui', bootstrapFile })], ['native', false]);
  fs.writeFileSync(bootstrapFile + '.mode.env', 'not a mode file');
  assert.equal(ownAgentsOff({ owner: 'gui', bootstrapFile }), true, 'a sidecar that cannot be read is taken for a conductor');
  assert.equal(limited(codexThreadConfig()), 0, 'Codex keeps its own agents when nothing takes them away');
  assert.equal(limited(codexThreadConfig({}, {}, '', true)), 1);
  assert.equal(codexThreadConfig({}, {}, '', true)['agents.enabled'], undefined, 'the switch a thread never recovers from is not used');
});

test('a Codex lead resumes its thread in a fresh app-server when its mode is switched: without its own sub-agents, and with them again', async t => {
  const lifetime = resources(t), root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-own-agents-codex-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'codex-home'), log = path.join(root, 'requests.jsonl'), bootstrapFile = path.join(root, 'lead.json');
  fs.mkdirSync(home);
  updateBootstrapMode(bootstrapFile, false);
  let launches = 0;
  const events = [];
  const factory = createCodexRuntime({ resolveExecutable: async () => 'synthetic-only', now: () => 1000,
    spawnProcess: (_file, args, options) => {
      launches++;
      return lifetime.child(spawn(process.execPath, [path.join(__dirname, 'fixtures/codex-app-server.cjs')], {
        ...options, cwd: root, env: codexReadDelayEnv({ ...options.env, SYNTHETIC_CODEX_LOG: log }) }));
    } });
  const session = factory.create({ projectId: 'project', terminalId: 'terminal', runtimeSessionId: 'runtime', cwd: root, owner: 'gui', bootstrapFile,
    model: 'synthetic-model', effort: 'high', fast: false, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CODEX_HOME: home } },
  event => events.push(event));
  lifetime.defer('close session', () => session.close());
  const { providerSessionId } = await session.start();
  const threads = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(request => ['thread/start', 'thread/resume'].includes(request.method) && request.params?.config);
  await session.applyMode();
  assert.equal(launches, 1, 'a native-mode lead keeps its app-server and its own agents');
  assert.equal(limited(threads()[0].params.config), 0);

  updateBootstrapMode(bootstrapFile, true);
  const states = events.length;
  await session.applyMode();
  assert.equal(launches, 2, 'the app-server is retired and a fresh one opened');
  const resumed = threads().at(-1);
  assert.deepEqual([resumed.method, resumed.params.threadId, limited(resumed.params.config)], ['thread/resume', providerSessionId, 1]);
  assert.equal(session.snapshot().state, 'idle');
  const told = events.slice(states).filter(event => event.type === 'session.state').map(event => event.payload.state);
  assert.ok(!told.some(state => ['disconnected', 'failed', 'stopped'].includes(state)), 'retiring its own app-server is no disconnect: ' + told);
  assert.ok(!events.slice(states).some(event => event.replay), 'the history the stream already holds is not replayed');

  await session.applyMode();
  assert.equal(launches, 2, 'a thread already open for the mode is left alone');
  // Back in native mode the same thread reopens once more, and has its own sub-agents again.
  updateBootstrapMode(bootstrapFile, false);
  await session.applyMode();
  const restored = threads().at(-1);
  assert.deepEqual([launches, restored.method, restored.params.threadId, limited(restored.params.config)], [3, 'thread/resume', providerSessionId, 0]);
  assert.equal(session.snapshot().state, 'idle');
});

test('roleEnvironment and ROLE_HIDDEN strip internal room image, peer ask and standalone team root variables in any case', () => {
  const source = {
    PATH: '/usr/bin',
    KEEP_ME: 'ok',
    AGENTRIX_ROOM_IMAGES_FILE: '/tmp/agentrix-1/room-runs/r/room-images.json',
    Agentrix_Standalone_Team_Root: '/srv/project',
    AGENTRIX_ROOM_OWNER_MESSAGE_ID: 'msg-1',
    AGENTRIX_BOOTSTRAP: '/tmp/agentrix-1/dispatch.json',
  };
  const filtered = roleEnvironment(source);
  assert.deepEqual(filtered, { PATH: '/usr/bin', KEEP_ME: 'ok' });
  for (const name of ['AGENTRIX_ROOM_IMAGES_FILE', 'AGENTRIX_STANDALONE_TEAM_ROOT']) {
    assert.ok(ROLE_HIDDEN.some(rule => rule.test(name) && rule.test(name.toLowerCase())), `${name} must match ROLE_HIDDEN`);
  }
});
