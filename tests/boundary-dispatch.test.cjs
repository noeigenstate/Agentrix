const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');
require('./fixtures/team-isolation.cjs');
// Guards for integration/BOUNDARY.md (Dispatch) that no behaviour test covers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');
const { briefOf, runtimeFiles, dispatchCompanions, PLAIN_REPLIES, TASK_HANDBACK } = require('../integration/dispatch.cjs');
const sshRuntime = require('../electron/features/cli-adapters/ssh-runtime.cjs');
const { ROLE_ANSWER_RULE, reportRules } = require('../electron/features/agents/role-definition.cjs');
const { LOCKED_CONTEXT } = require('../electron/features/agents/dispatch-memory.cjs');
const { readKeyValue } = require('../electron/features/agents/dispatch-events.cjs');
const { copyHelper } = require('../electron/features/lab/session.cjs');
const { memoryModules } = require('../electron/features/lab/executor.cjs');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const requires = source => [...source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map(match => match[1]);

// The rules a shorter brief must never lose, whatever the CLI, the brief's size, its reader or the machine the helper runs on.
function assertKeptRules(text, { agent, readOnly, small, toOwner, label }) {
  const has = (pattern, what) => assert.match(text, pattern, `${label}: ${what}`);
  if (readOnly) {
    has(agent === 'codex'
      ? /^- Scope: This task is read-only: do not change, create, or delete project files\. You may use the system temp directory for temporary files\. Clean them up afterward\.$/m
      : /^- Scope: This task is read-only: do not change, create, or delete project files\.$/m, 'read-only scope');
    if (agent === 'claude') has(/^- Read-only tool permissions do not sandbox shell commands\. Run only commands that leave files unchanged\.$/m, 'shell scope');
    if (agent === 'agy') has(/^- For this read-only role, execute only commands that leave files unchanged\.$/m, 'shell scope');
    if (small) has(/# Files you may change\n\nNone\./, 'no files');
  } else {
    has(/# Files you may change\n\n- `src\/a\.js`\n\nChange nothing else; other changes are rejected\. If you need another file, stop and say which and why\./, 'file scope');
    // The helper looked in the project, on the server for SSH, and found none: the role is told so and searches for none.
    has(/^- Code standard: this project has none\.$/m, 'code standard');
  }
  if (agent === 'agy') has(/^- ACP approvals do not sandbox other commands: run only what this role allows\.$/m, 'ACP commands');
  // Tools may write the system temp folder and caches, so a role does not point them into the project.
  has(new RegExp('^- Never commit, push, run git reset --hard, change files outside the project '
    + '\\(system temp and caches aside; never move them into it\\), stop processes by name \\(only your own, by PID\\), or start another worker or agent\\.$', 'm'),
    'git, project, temp, processes and agents');
  has(/^- Never ask the user, run a GUI smoke test, or read or write the system clipboard; answer owner messages with reply_owner and keep working\.$/m, 'user, GUI and clipboard');
  assert.doesNotMatch(text, /reply_role|ask_role/, `${label}: no role-to-role tools`);
  has(new RegExp('^- (?:Take the smaller option, note the other; add nothing unasked\\. )?Scope, UI or behavior changes and irreversible actions '
    + 'are decisions; record refusals in needsApproval and never work around them\\.$', 'm'), 'refusals');
  has(/^Call finish_role with answer and deadEnds \(required, \[\] if none[^)]*\)\. Once it saves, send nothing more, not even a short confirmation; without the tool, send final text\.$/m, 'finish_role');
  assert.ok(text.endsWith(TASK_HANDBACK), `${label}: the handback reminder follows the task`);
  has(/^- Code and comments follow the project\.$/m, 'code follows the project');
  assert.equal(text.split(reportRules('zh')).length, 2, `${label}: the Chinese answer rule once`);
  assert.ok(!text.includes(ROLE_ANSWER_RULE.en), `${label}: no English answer rule`);
  assert.doesNotMatch(text, /ExitPlanMode/, `${label}: the tool layer denies ExitPlanMode`);
  if (toOwner) {
    has(/# Your answer goes to the owner\n\nAnswer the owner, not the lead\.\nCall finish_role /, 'owner answer');
    assert.doesNotMatch(text, /finish_role\.findings/, `${label}: no notes for the lead`);
  }
}

test('local and SSH helpers keep every safety, scope, handback and language rule in each CLI and brief size', t => {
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
  const task = Buffer.from('用户的任务。'), team = { context: () => [] };
  assert.ok(!('features/cli-adapters/ssh-runtime.cjs' in carried), 'only this computer builds the map a server receives');
  assert.deepEqual(remote.openDispatchMemory(cwd, { env: { AGENTRIX_REMOTE_ROLE_TOOLS: '1' } }), { available: false, reason: 'ssh_memory_on_desktop' });
  assert.equal(remote.PLAIN_REPLIES, PLAIN_REPLIES);
  const variants = { write: { allow: ['src/a.js'] }, read: { allow: [], readOnly: true }, smallWrite: { allow: ['src/a.js'], small: true },
    smallRead: { allow: [], readOnly: true, small: true }, toOwner: { allow: ['src/a.js'], toOwner: true } };
  for (const [where, render, env] of [['local', briefOf, {}], ['ssh', remote.briefOf, { AGENTRIX_REMOTE_ROLE_TOOLS: '1' }]]) {
    for (const agent of ['claude', 'codex', 'agy']) for (const [name, variant] of Object.entries(variants)) {
      const options = { agent, cwd, ...variant, ...(agent === 'claude' && variant.readOnly && { readOnly: false, permission: 'dontAsk' }) };
      const text = render(options, task, team, { env }).toString('utf8');
      const label = `${where}/${agent}/${name}`;
      assertKeptRules(text, { agent, readOnly: !!variant.readOnly, small: !!variant.small, toOwner: !!variant.toOwner, label });
      // No project memory reached this brief, so it names no memory tool.
      assert.doesNotMatch(text, /memory_search|memory_get|file_history|my_task|task_board|check_result|propose_memory/, label);
    }
  }
  // The owner's locked entries and rules come in the memory context, which a role card never pushes out.
  const locked = LOCKED_CONTEXT + '- contract billing: amounts are cents\n\n## Owner rules\n- Keep cents: never floats';
  for (const agent of ['claude', 'codex', 'agy']) for (const small of [false, true]) {
    const text = briefOf({ agent, cwd, allow: ['src/a.js'], small, roleCard: 'R'.repeat(4096) }, task, team, { memoryContext: locked }).toString();
    assert.ok(text.includes(locked), `${agent} small=${small} keeps the locked context and owner rules`);
  }
});

test('the carried intercept runtime includes the nine launchers in a CJS envelope', async t => {
  const carried = runtimeFiles();
  assert.equal(typeof carried['shims/intercept.cjs'], 'string');
  assert.ok(Object.keys(carried).every(name => /^[\w-]+(?:\/[\w-]+)*\.cjs$/.test(name)), 'the SSH carrier remains CJS-only');
  const install = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agx-packed-shims-'));
  t.after(() => fs.promises.rm(install, { recursive: true, force: true }));
  await require('../scripts/after-pack.cjs').copyDispatchRuntime(install);
  const localMemory = ['features/agents/dispatch-memory.cjs', ...['db.cjs', 'query.cjs', 'write.cjs', 'predicates.cjs'].map(file => `features/memory/${file}`)];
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

// A server gets each module without its whole-line comments: the same code on the same lines.
test('SSH receives the code of every shared module unchanged, each line where it was', () => {
  const files = runtimeFiles(), carried = JSON.parse(JSON.stringify(files)), printer = ts.createPrinter({ removeComments: true });
  const code = text => printer.printFile(ts.createSourceFile('module.cjs', text, ts.ScriptTarget.Latest));
  const bytes = map => Object.keys(carried).reduce((sum, file) => sum + Buffer.byteLength(map[file]), 0);
  for (const [file, text] of Object.entries(carried)) {
    assert.equal(code(text), code(files[file]), file);
    assert.equal(text.split('\n').length, files[file].split('\n').length, file);
    if (file.startsWith('shims/')) assert.equal(text, files[file]);
  }
  assert.ok(bytes(carried) < bytes(files));
});

test('SSH receives a module whole when a line of one of its template strings begins like a comment', t => {
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agx-ssh-code-')), file = path.join(folder, 'outbox.cjs');
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const carried = text => {
    fs.writeFileSync(file, text);
    const files = sshRuntime.runtimeFiles({ runtime: path.join(root, 'electron'), outboxFile: file, shims: {} });
    return JSON.parse(JSON.stringify(files))['dispatch-outbox.cjs'];
  };
  const nested = '// note\nmodule.exports = `a${[1].map(() => `\n  // kept \`${1}\n`)}`;\n';
  assert.equal(carried(nested), nested);
  assert.equal(carried("// a ` note\nmodule.exports = `a${\n  // gone\n  1}`;\n"), "\nmodule.exports = `a${\n\n  1}`;\n");
});

// The Lab's private bundle runs purely from memory with nothing on disk, so every carried module must load via memoryModules.
test("the lab's private helper bundle carries runtimeFiles() and loads every module from memory", async t => {
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agx-lab-bundle-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const modules = JSON.parse(fs.readFileSync(await copyHelper(path.join(root, 'integration/dispatch.cjs'), temp), 'utf8'));
  const expected = ['dispatch.cjs', ...Object.keys(runtimeFiles()).map(file => 'electron/' + file)].sort();
  assert.deepEqual(Object.keys(modules).sort(), expected);
  const bundledDispatch = memoryModules(modules);
  assert.equal(bundledDispatch.PLAIN_REPLIES, PLAIN_REPLIES);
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
  const files = runtimeFiles();
  for (const file of ['shared/stdio-rpc.cjs', 'features/agy-acp/index.cjs', 'features/agy-acp/usage-reader.cjs', 'features/agents/role-definition.cjs',
    'features/team/run-liveness.cjs']) {
    assert.ok(file in carried, file);
    assert.equal(files[file], read(`electron/${file}`));
  }
  assert.equal(files['features/agents/owner-mention.cjs'],
    read('electron/features/agents/owner-mention.mjs').replace(/^export\s*(\{[^}]+\});[ \t]*\r?$/m, 'module.exports = $1;'));
  assert.ok(count <= limit('DISPATCH_MODULE_COUNT') * 0.75, `${count} runtime modules leave under 25% of DISPATCH_MODULE_COUNT`);
  assert.ok(bytes <= limit('DISPATCH_MODULE_BYTES') * 0.75, `${bytes} bytes of runtime modules leave under 25% of DISPATCH_MODULE_BYTES`);
  // A Windows checkout (CI's included) has CRLF endings, and the worker counts the bytes it is sent.
  const crlfBytes = Object.values(carried).reduce((sum, text) => sum + Buffer.byteLength(text.replace(/\r?\n/g, '\r\n')), 0);
  assert.ok(crlfBytes <= limit('DISPATCH_MODULE_BYTES') * 0.75, `${crlfBytes} CRLF bytes of runtime modules leave under 25% of DISPATCH_MODULE_BYTES`);
  assert.ok(count === 67, `SSH carries ${count} runtime modules; expected 67`);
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
