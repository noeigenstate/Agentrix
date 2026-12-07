require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');

const { argumentsOf, commandOf } = require('../integration/dispatch.cjs');
const { calls, violations } = require('./fixtures/codex-launch-sites.cjs');
const admitted = require('./fixtures/codex-launch-sites.json');
function files(folder) {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(folder, entry.name);
    return entry.isDirectory() ? files(file) : /\.(?:cjs|js|ts|tsx|py)$/.test(file) ? [file] : [];
  });
}

test('Python lookup follows CI order and supports python3-only and py-only hosts', () => {
  const { findPython } = require('../scripts/python-command.cjs');
  for (const available of ['python3', 'python', 'py']) {
    const seen = [], found = findPython((command, args) => { seen.push([command, args]); return { status: command === available ? 0 : 127, stdout: command === available ? '3\n' : '' }; });
    assert.equal(found.command, available); assert.deepEqual(found.args, available === 'py' ? ['-3'] : []);
    assert.deepEqual(seen.map(([command]) => command), ['python3', 'python', 'py'].slice(0, seen.length));
  }
});
test('all fourteen review regressions and Python process launches require admission', () => {
  const samples = [
    "terminal.write('codex\\r')",
    "const args=['exec','--skip-git-repo-check','-'];spawn(file,args)",
    "return ['exec',...settings,'-C',cwd,'-o',out,...images,'-s',sandbox,'-']",
    "spawn(file,['ex'+'ec','--json'])",
    "const EXEC='exec';spawn(file,[EXEC,'--json'])",
    "resolveExecutable('codex',['exec','--full-auto'])",
    "pty.spawn('codex',[])",
    "pty.spawn(cli.file,[...prefix,'--remote',address])",
    "terminal.write('codex --yolo\\r')",
    "terminal.write('codex\\n')",
    "terminal.write('codex'+'\\r')",
    "terminal.write(`codex -m ${model}\\r`)",
    "terminal.write(`${bin} resume ${id}\\r`)",
    "return ['exec','-m',options.model,'--json']",
  ];
  for (const sample of samples) assert.ok(violations(sample, 'sample.cjs').length, sample);
  assert.ok(violations("const start = spawn; start(file,args)", 'sample.cjs').length);
  assert.ok(violations("const {spawn:start}=require('child_process');start(file,args)", 'sample.cjs').length);
  const prior = 'function send(command){ terminal.write(command); }';
  const allowed = new Set(calls(prior, 'existing.cjs').map(site => site.id));
  assert.deepEqual(violations(prior.replace('terminal.write', 'const unrelated = 1;terminal.write'), 'existing.cjs', allowed), [],
    'unrelated surrounding code does not change a call fingerprint');
  assert.ok(violations(prior.replace('write(command)', "write('codex\\r')"), 'existing.cjs', allowed).length);
  assert.deepEqual(calls("const re=/x/; re.exec(text); /x/.exec(text); new RegExp('x').exec(text); stream.write(data); process.stdout.write(data)", 'noise.cjs'), []);
  assert.ok(violations('subprocess.Popen([bin, "exec"])', 'sample.py').length);
  assert.ok(violations('from subprocess import Popen as start\nstart([bin])', 'sample.py').length);
  assert.ok(violations('os.write(master, command)', 'sample.py').length);
  assert.deepEqual(calls('output.write(data)', 'noise.py'), []);
  assert.notEqual(calls("spawn(file,['a  b'])")[0].id, calls("spawn(file,['a b'])")[0].id, 'literal argument bytes remain part of the fingerprint');
  assert.ok(violations("require('node:child_process').exec(command)", 'sample.cjs').length);
  assert.ok(violations("const args=['app-server'];spawn(file,args)", 'sample.cjs').length,
    'even superficially safe new launches require explicit review');
});

test('test team admission refuses the actual repository even when Git ceiling was omitted', () => {
  const { projectTeam } = require('../electron/features/team/team.cjs');
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  delete process.env.GIT_CEILING_DIRECTORIES;
  try { assert.equal(projectTeam(path.resolve(__dirname, '..'), true), null); }
  finally { if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = previous; }
});
