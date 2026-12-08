const { test, resources, codexReadDelayEnv } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { agentEnvironment } = require('../electron/features/agent-projection/env.cjs');
const { codexThreadConfig, readHostSetup, hostRules, ISOLATION } = require('../electron/features/agent-projection/codex.cjs');
const { apiEnvironment } = require('../electron/features/claude-sdk/credentials.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');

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

test('every Codex start and resume carries the projection, runs without host routing variables and tells a global rules file', async t => {
  const lifetime = resources(t), root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-projection-'));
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
  assert.equal(fs.realpathSync(notice.payload.path), fs.realpathSync(path.join(home, 'AGENTS.md')));
});
