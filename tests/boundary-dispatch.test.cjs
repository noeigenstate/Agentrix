const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');
require('./fixtures/team-isolation.cjs');
// Guards for integration/BOUNDARY.md (Dispatch) that no behaviour test covers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');
const { briefOf, runtimeFiles, dispatchCompanions, REPORT_RULES_SECTION } = require('../integration/dispatch.cjs');
const { ROLE_ANSWER_RULE } = require('../electron/features/agents/role-definition.cjs');
const { frontMatter } = require('../electron/shared/front-matter.cjs');
const { readKeyValue } = require('../electron/features/agents/dispatch-events.cjs');
const { copyHelper } = require('../electron/features/lab/session.cjs');
const { memoryModules } = require('../electron/features/lab/executor.cjs');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const requires = source => [...source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map(match => match[1]);

test('local and SSH layouts give both providers the shipped plain replies body in every brief size', t => {
  const install = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agx-dispatch-carried-'));
  t.after(() => fs.rmSync(install, { recursive: true, force: true }));
  const cwd = path.join(install, 'project'), remoteHelper = path.join(install, 'dispatch.cjs');
  fs.mkdirSync(cwd);
  fs.writeFileSync(remoteHelper, read('integration/dispatch.cjs'));
  const carried = JSON.parse(JSON.stringify(runtimeFiles()));
  for (const [name, content] of Object.entries(carried)) {
    const target = path.join(install, 'electron', name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const remote = require(remoteHelper);
  const body = frontMatter(read('resources/skills/plain-reply/SKILL.md')).body.replace(/\r\n/g, '\n').trim();
  const task = Buffer.from('用户的任务。');
  assert.deepEqual(JSON.parse(JSON.stringify(remote.runtimeFiles())), carried);
  assert.deepEqual(remote.openDispatchMemory(cwd, { env: { AGENTRIX_REMOTE_ROLE_TOOLS: '1' } }), { available: false, reason: 'ssh_memory_on_desktop' });
  for (const render of [briefOf, remote.briefOf]) for (const agent of ['claude', 'codex', 'agy']) for (const small of [false, true]) {
    const [rules, prompt] = render({ agent, cwd, allow: [], small }, task).toString('utf8').split('\n\n# Task\n\n');
    assert.equal(prompt, task.toString('utf8'));
    assert.ok(rules.includes(`\n\n${REPORT_RULES_SECTION}\n\n${body}`));
    assert.equal(rules.split(REPORT_RULES_SECTION).length, 2);
    assert.ok(rules.includes(ROLE_ANSWER_RULE.en) && rules.includes(ROLE_ANSWER_RULE.zh));
    assert.ok(rules.endsWith(`\n\n${body}`));
    assert.equal(rules.split(body).length, 2);
    assert.match(rules, /# Standing rules/);
  }
});

test('the carried intercept runtime includes the nine launchers in a CJS envelope', async t => {
  const carried = runtimeFiles();
  assert.equal(typeof carried['shims/intercept.cjs'], 'string');
  assert.ok(Object.keys(carried).every(name => /^[\w-]+(?:\/[\w-]+)*\.cjs$/.test(name)), 'the SSH carrier remains CJS-only');
  const install = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agx-packed-shims-'));
  t.after(() => fs.promises.rm(install, { recursive: true, force: true }));
  await require('../scripts/after-pack.cjs').copyDispatchRuntime(install);
  const localMemory = ['features/agents/dispatch-memory.cjs', ...['db.cjs', 'query.cjs', 'write.cjs', 'consolidate.cjs', 'dream.cjs', 'dream-ops.cjs',
    'extract.cjs', 'extract-filter.cjs'].map(file => `features/memory/${file}`)];
  for (const relative of localMemory) {
    assert.equal(fs.readFileSync(path.join(install, 'electron', relative), 'utf8'), read(`electron/${relative}`));
  }
  const bundleFile = path.join(install, 'electron/shims/launchers.cjs');
  const bundle = require(bundleFile);
  assert.equal(fs.readFileSync(bundleFile, 'utf8'), carried['shims/launchers.cjs']);
  assert.deepEqual(Object.keys(bundle).sort(), ['.agentrix-shims', 'agy', 'agy.cmd', 'agy.ps1', 'claude', 'claude.cmd', 'claude.ps1', 'codex', 'codex.cmd', 'codex.ps1']);
  for (const [name, source] of Object.entries(bundle)) {
    assert.equal(source, read(`integration/shims/${name}`));
    assert.equal(fs.readFileSync(path.join(install, 'shims', name), 'utf8'), source);
  }
  assert.equal(fs.readFileSync(path.join(install, 'shims/intercept.cjs'), 'utf8'), carried['shims/intercept.cjs']);
  const packaged = require(path.join(install, 'shims/intercept.cjs'));
  assert.equal(packaged.runtimeFiles()['shims/launchers.cjs'], carried['shims/launchers.cjs']);
  assert.equal(readKeyValue(packaged.terminalLaunch({}, 'codex', 'classify', '', ['login']), { format: 'agentrix.launch-route' }).route, 'passthrough');
  assert.equal(readKeyValue(packaged.terminalLaunch({}, 'agy', 'classify', 'native', []), { format: 'agentrix.launch-route' }).route, 'native');
  assert.equal(readKeyValue(packaged.terminalLaunch({}, 'agy', 'classify', 'native', ['acp']), { format: 'agentrix.launch-route' }).route, 'passthrough');
  const transferred = require(path.join(install, 'electron/shims/intercept.cjs'));
  assert.equal(readKeyValue(transferred.terminalLaunch({}, 'claude', 'classify', 'remote', ['-p', 'prompt']), { format: 'agentrix.launch-route' }).route, 'print');
  // The start-up hooks are installed beside them, dotfiles included; they are not carried to SSH hosts.
  const hooks = require('../integration/shims/intercept.cjs').hookFiles();
  assert.ok(Object.keys(hooks).includes('hooks/zsh/.zshenv'));
  for (const [name, source] of Object.entries(hooks)) assert.equal(fs.readFileSync(path.join(install, 'shims', name), 'utf8'), source);
  if (process.platform !== 'win32') {
    for (const name of ['agy', 'codex', 'claude']) assert.equal(fs.statSync(path.join(install, 'shims', name)).mode & 0o777, 0o755);
  }
});

// Plain Node cannot read app.asar and an SSH host has only what was copied, so the helper carries these files beside it.
test("the helper's runtime modules require only Node built-ins and each other", () => {
  const carried = runtimeFiles();
  const loaded = [...read('integration/dispatch.cjs').matchAll(/require\(\s*path\.join\(\s*runtime\s*,\s*'([^']+)'\s*\)\s*\)/g)].map(match => match[1]);
  assert.ok(loaded.length > 0, 'the helper loads its runtime by path.join(runtime, …)');
  for (const file of loaded) assert.ok(file in carried, `dispatch.cjs loads ${file}, which runtimeFiles() does not carry`);
  for (const [file, source] of Object.entries(carried)) {
    for (const name of requires(source)) {
      if (name.startsWith('.')) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), name));
        assert.ok(target in carried, `${file} requires ${name}, which the helper does not carry`);
      } else assert.ok(name.startsWith('node:') || builtinModules.includes(name), `${file} requires ${name}, which plain Node beside the helper cannot load`);
    }
  }
});

// The Lab's private bundle runs purely from memory with nothing on disk, so every carried module must load via memoryModules.
test("the lab's private helper bundle carries runtimeFiles() and loads every module from memory", async t => {
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agx-lab-bundle-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const modules = JSON.parse(fs.readFileSync(await copyHelper(path.join(root, 'integration/dispatch.cjs'), temp), 'utf8'));
  const expected = ['dispatch.cjs', ...Object.keys(runtimeFiles()).map(file => 'electron/' + file)].sort();
  assert.deepEqual(Object.keys(modules).sort(), expected);
  const bundledDispatch = memoryModules(modules);
  assert.equal(bundledDispatch.REPORT_RULES_SECTION, REPORT_RULES_SECTION);
  for (const name of Object.keys(modules)) memoryModules(modules, name);
  const ownerMention = memoryModules(modules, 'electron/features/agents/owner-mention.cjs');
  assert.equal(ownerMention.detectOwnerMention('@主人 请确认')?.token, '@主人');
  assert.equal(ownerMention.detectOwnerMention('@Owner please decide')?.token, '@Owner');
  const incomplete = { ...modules };
  delete incomplete['electron/features/agents/owner-mention.cjs'];
  assert.throws(() => memoryModules(incomplete), /Missing trusted dispatch dependency/);
});

// A test that runs the helper against the CLI installed on the machine passes or fails with that machine.
test('dispatch tests start workers only through an injected fake CLI', () => {
  const files = fs.readdirSync(__dirname).filter(name => name.endsWith('.cjs') && name !== path.basename(__filename))
    .filter(name => /integration\/dispatch\.cjs/.test(fs.readFileSync(path.join(__dirname, name), 'utf8')));
  let runs = 0, entrypoints = 0;
  for (const name of files) {
    const source = fs.readFileSync(path.join(__dirname, name), 'utf8');
    for (const body of source.split(/\ntest\(/)) {
      // Every call of the helper's run(...) names its launcher or executable resolver; another local `run` is not the helper's.
      const bindings = [...body.matchAll(/\{\s*run\s*\}\s*=\s*require\(([^;\n]*)|\b(?:const|let|var|function)\s+run\b/g)]
        .map(match => ({ at: match.index, helper: /dispatch\.cjs|helper/.test(match[1] || '') }));
      for (const match of body.matchAll(/(?<![\w.])run\(/g)) {
        if (!bindings.findLast(binding => binding.at < match.index)?.helper) continue;
        // After the opening parenthesis, so the call ends at its own closing one.
        let depth = 0, end = match.index + 4;
        for (; end < body.length; end++) {
          if (body[end] === '(') depth++;
          else if (body[end] === ')' && depth-- === 0) break;
        }
        const call = body.slice(match.index, end);
        runs++;
        assert.match(call, /\b(?:launch|resolveExecutable)\s*:/, `${name}: ${call.slice(0, 120)}… runs the helper without an injected CLI`);
        // A launcher alone leaves the CLI search to the machine (a Codex in /usr/local/bin or /opt/homebrew/bin, a Claude Code in ~/.local/bin, is found whatever
        // PATH says, and CI has neither): such a call names its `locate` for Codex and its `locateClaude` for Claude Code.
        // A launcher that only fails the test (help and stop never start a worker) needs none.
        if (!/\bresolveExecutable\s*:/.test(call) && !/\blaunch\s*:\s*\(\s*\)\s*=>\s*assert\.fail/.test(call)) {
          assert.match(call, /\blocate\s*:/, `${name}: ${call.slice(0, 120)}… injects a launcher but searches the machine for Codex`);
          assert.match(call, /\blocateClaude\s*:/, `${name}: ${call.slice(0, 120)}… injects a launcher but searches the machine for Claude Code`);
        }
      }
      // Starting the helper's own entrypoint resolves the CLI from PATH, so that PATH must be the test's fake bin alone.
      for (const match of body.matchAll(/spawn(?:Sync)?\(\s*process\.execPath\s*,\s*\[\s*(\w+)\s*,\s*\.\.\./g)) {
        if (!/dispatch\.cjs/.test(body.slice(0, match.index)) || /runner/.test(match[1])) continue;
        entrypoints++;
        assert.match(body.slice(0, match.index), /env\[pathKey\]\s*=\s*\w+;/, `${name}: the helper entrypoint ${match[1]} runs with the machine's PATH`);
        // codex-runtime's search also follows AGENTRIX_CODEX_EXECUTABLE and the profile's install folders.
        assert.match(body.slice(0, match.index), /AGENTRIX_CODEX_EXECUTABLE[\s\S]*LOCALAPPDATA/, `${name}: the helper entrypoint ${match[1]} can find the machine's Codex`);
      }
    }
  }
  assert.ok(runs > 0 && entrypoints > 0, 'the guard found the helper runs it checks');
});

// The SSH worker drops the helper when it or its runtime modules pass its limits; 1.4.0 outgrew the old limits and
// failed every SSH session, so growth must show up here long before it reaches them.
test('the helper and its runtime modules fit the SSH worker limits with a quarter to spare, and the open message fits its line', () => {
  const worker = read('integration/remote-worker.py');
  const limit = name => {
    const match = worker.match(new RegExp(String.raw`^${name} = ([\d* ]+)\r?$`, 'm'));
    assert.ok(match, `integration/remote-worker.py defines ${name}`);
    return match[1].split('*').reduce((product, factor) => product * Number(factor), 1);
  };
  const carried = JSON.parse(JSON.stringify(runtimeFiles())), count = Object.keys(carried).length;
  assert.ok(!('features/codex-app-server/sandbox-refresh.cjs' in carried), 'SSH does not carry the retired role sandbox probe');
  const bytes = Object.values(carried).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.deepEqual(dispatchCompanions, ['role-tools.cjs', 'role-artifacts.cjs']);
  assert.ok(dispatchCompanions.every(file => !(file in carried)));
  const helpers = ['dispatch.cjs', ...dispatchCompanions].map(file => read(`integration/${file}`));
  const helper = helpers.reduce((bytes, text) => bytes + Buffer.byteLength(text), 0);
  const crlfHelper = helpers.reduce((bytes, text) => bytes + Buffer.byteLength(text.replace(/\r?\n/g, '\r\n')), 0);
  assert.equal(carried['shared/stdio-rpc.cjs'], read('electron/shared/stdio-rpc.cjs'));
  assert.equal(carried['features/agy-acp/index.cjs'], read('electron/features/agy-acp/index.cjs'));
  assert.equal(carried['features/agy-acp/usage-reader.cjs'], read('electron/features/agy-acp/usage-reader.cjs'));
  assert.equal(carried['features/agents/role-definition.cjs'], read('electron/features/agents/role-definition.cjs'));
  assert.equal(carried['features/agents/owner-mention.cjs'],
    read('electron/features/agents/owner-mention.mjs').replace(/^export\s*(\{[^}]+\});[ \t]*\r?$/m, 'module.exports = $1;'));
  assert.ok(count <= limit('DISPATCH_MODULE_COUNT') * 0.75, `${count} runtime modules leave under 25% of DISPATCH_MODULE_COUNT`);
  assert.ok(bytes <= limit('DISPATCH_MODULE_BYTES') * 0.75, `${bytes} bytes of runtime modules leave under 25% of DISPATCH_MODULE_BYTES`);
  assert.ok(count === 62, `SSH carries ${count} runtime modules; expected 62`);
  assert.equal(carried['features/team/run-liveness.cjs'], read('electron/features/team/run-liveness.cjs'));
  assert.deepEqual(Object.keys(carried).filter(file => file.startsWith('features/memory/')), []);
  assert.ok(!('features/agents/dispatch-memory.cjs' in carried), 'SSH leaves the dispatch memory module on the desktop');
  assert.ok(helper <= limit('DISPATCH_HELPER_BYTES') * 0.75, `the ${helper}-byte helper leaves under 25% of DISPATCH_HELPER_BYTES`);
  assert.ok(crlfHelper <= limit('DISPATCH_HELPER_BYTES') * 0.75, `the ${crlfHelper}-byte CRLF helper leaves under 25% of DISPATCH_HELPER_BYTES`);
  const { MAX_SSH_GUIDE_BYTES } = require('../electron/features/routing/store.cjs');
  assert.equal(MAX_SSH_GUIDE_BYTES, limit('ROUTING_GUIDE_BYTES'));
  assert.ok(limit('DISPATCH_HELPER_BYTES') + limit('DISPATCH_MODULE_BYTES') + MAX_SSH_GUIDE_BYTES <= limit('MAX_OPEN_MESSAGE') * 0.75,
    'the helper, its modules and the routing guide leave a quarter of MAX_OPEN_MESSAGE for escaping and the envelope');
});

// Main's event loop also serves the pipe, the window and every terminal: a synchronous Git call for a team lookup stalled the control
// registration past the helper's wait, so a worker lost its account name. Main asks locateTeam; only the helper keeps projectTeam.
test('main, the control channel and the sub-agent view make no synchronous Git team lookup', () => {
  const files = ['electron/main.cjs', 'electron/features/agents/dispatch-control.cjs', 'electron/features/agents/subagent-feed.cjs'];
  const syncLookups = new Set(['projectTeam', 'execFileSync', 'execSync', 'spawnSync']);
  for (const file of files) {
    const calls = nodes(syntax(file), node => ts.isCallExpression(node));
    for (const { expression, arguments: [specifier] } of calls) {
      const name = ts.isIdentifier(expression) ? expression.text : ts.isPropertyAccessExpression(expression) ? expression.name.text : null;
      assert.ok(!syncLookups.has(name), `${file} uses synchronous lookup ${name}`);
      if (name === 'require' || expression.kind === ts.SyntaxKind.ImportKeyword) {
        assert.ok(!specifier || !ts.isStringLiteral(specifier) || !specifier.text.endsWith('/team/team.cjs'), file);
      }
    }
  }
  const intake = syntax('electron/features/agents/dispatch-intake.cjs');
  assert.ok(nodes(intake, node => ts.isPropertyAccessExpression(node) && node.name.text === 'locateTeam').length);
});
