const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { refreshRemoteRouting } = require('../electron/features/ssh/routing.cjs');

function pythonProbe(t, script, timeout = 20_000) {
  const envelope = require('../integration/shims/intercept.cjs').runtimeFiles()['shims/launchers.cjs'];
  const wire = envelope.split('\n')[0].slice('const terminalWire = '.length, -1);
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', script,
    path.join(__dirname, '../integration/remote-worker.py'), wire], { encoding: 'utf8', timeout, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  if (result.error?.code === 'ENOENT') { t.skip('Python missing'); return null; }
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
}

test('SSH validates replica spelling and resolves the enabled specialty or its parent', t => {
  pythonProbe(t, String.raw`
import runpy, sys
worker = runpy.run_path(sys.argv[1])
valid, choose = worker['VALID_SEAT'].fullmatch, worker['launch_seat_choice']
seat = 'developer/frontend#2'
assert valid(seat) and valid('x-editor#4') and not valid('developer#1') and not valid('developer#10')
assert choose(seat, {'developer': {}}) == ('developer', {})
assert choose(seat, {'developer': {}, 'frontend': {}}) == ('frontend', {})
assert choose('developer/orchestrator#3', {'orchestrator': {}}) == (None, None)
`);
});

test('the real Python SSH worker installs a working Claude role MCP package', {
  skip: process.platform === 'win32' && 'requires the POSIX remote worker and Unix socket',
}, t => {
  const integration = path.join(__dirname, '../integration');
  const { runtimeFiles, dispatchCompanions } = require('../integration/dispatch.cjs');
  const payload = { dispatchHelper: fs.readFileSync(path.join(integration, 'dispatch.cjs'), 'utf8'), dispatchModules: runtimeFiles(),
    dispatchCompanions: Object.fromEntries(dispatchCompanions.map(name => [name, fs.readFileSync(path.join(integration, name), 'utf8')])) };
  const script = String.raw`
import json, os, runpy, subprocess, sys, tempfile
from unittest.mock import patch
worker_source = runpy.run_path(sys.argv[1])
payload = json.load(sys.stdin)
with tempfile.TemporaryDirectory(prefix='remote-role-e2e-') as home, patch.dict(os.environ, HOME=os.environ.get('HOME', '')):
    os.environ['HOME'] = home
    node = sys.argv[2]
    login_path = os.path.dirname(node) + os.pathsep + os.environ['PATH']
    messages = []
    channel = worker_source['Channel'](1, messages.append)
    worker = channel.worker
    try:
        lookup = {'AGENTRIX_NODE': node, 'AGENTRIX_PATH': login_path}
        config = dict(payload, path=home, projectId='test-project', token='test-token', native=True, claudeLead={'conductor': True})
        with patch.dict(worker.install_dispatch.__func__.__globals__, login_tools=lambda _: lookup):
            channel.open(config)
        info = messages[-1]['info']
        assert info['root'] == home or info['root'] == os.path.realpath(home), info
        assert info['roleServer']['args'][-2:] == ['mcp', 'codex'], info
        server = worker.role_server('claude')
        assert server['command'] == node and server['env']['PATH'] == login_path, server
        assert not os.path.exists(os.path.join(os.path.dirname(server['args'][0]), 'electron/features/memory'))
        request = lambda id, method, params: json.dumps(dict(id=id, jsonrpc='2.0', method=method, params=params)) + '\n'
        frames = request(1, 'initialize', {'protocolVersion': '2025-06-18'}) + request(2, 'tools/list', {})
        frames += request(3, 'tools/call', {'name':'roles_status'})
        frames += request(5, 'tools/call', {'name':'task_board'})
        result = subprocess.run([server['command']] + server['args'], input=frames.encode(), cwd=info['cwd'],
                                env=dict(os.environ, **server['env']), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15)
        assert result.returncode == 0, result.stderr.decode()
        replies = {item['id']: item['result'] for item in map(json.loads, result.stdout.splitlines())}
        assert replies[1]['serverInfo']['name'] == 'agentrix', replies
        assert 'start_role' in [tool['name'] for tool in replies[2]['tools']], replies
        assert json.loads(replies[3]['content'][0]['text'])['roles'] == [], replies
        assert json.loads(replies[5]['content'][0]['text']) == {'available': False, 'reason': 'ssh_memory_on_desktop'}, replies
        # A save made while the session is open brings the team's guide: a role added since has its card on the server.
        import hashlib
        text = 'Guide\n\n<!-- agentrix:role:' + 'ab' * 16 + ' Um9sZQ== -->\n'
        key = hashlib.sha256(text.encode()).hexdigest()
        channel.receive({'op': 'claude-lead', 'id': 40, 'claudeLead': {'seatsMap': {}, 'conductor': True}, 'guide': {'key': key, 'text': text}})
        assert messages[-1]['ok'], messages
        kept = os.path.join(home, '.local', 'state', 'agentrix', 'ssh-routing', key, 'model-routing.md')
        assert open(kept, encoding='utf-8').read() == text, kept
        channel.receive({'op': 'claude-lead', 'id': 41, 'claudeLead': {'seatsMap': {}, 'conductor': True}, 'guide': {'key': 'bad', 'text': text}})
        assert not messages[-1]['ok'], messages
        channel.receive({'op': 'claude-lead', 'id': 4, 'claudeLead': {'seatsMap': {}, 'conductor': False}})
        assert messages[-1]['ok'], messages
        frames = request(1, 'initialize', {'protocolVersion': '2025-06-18'}) + request(2, 'tools/list', {})
        frames += request(3, 'tools/call', {'name':'start_role', 'arguments': {'seat':'developer', 'title':'Check', 'brief':'Check.', 'readOnly': True}})
        result = subprocess.run([server['command']] + server['args'], input=frames.encode(), cwd=info['cwd'],
                                env=dict(os.environ, **server['env']), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15)
        assert result.returncode == 0, result.stderr.decode()
        replies = {item['id']: item['result'] for item in map(json.loads, result.stdout.splitlines())}
        # The lead lists its role tools in either mode (a CLI reads the list once); they refuse while the mode is native.
        assert 'start_role' in [tool['name'] for tool in replies[2]['tools']] and replies[3]['isError'], replies[3]
        assert 'Conductor mode is off' in replies[3]['content'][0]['text'], replies
    finally:
        channel.close()
`;
  const result = spawnSync('python3', ['-c', script, path.join(integration, 'remote-worker.py'), process.execPath],
    { input: JSON.stringify(payload), encoding: 'utf8', timeout: 40_000 });
  if (result.error?.code === 'ENOENT') { t.skip('Python missing'); return; }
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('closing an SSH terminal reaps its shell and keeps the jobs started to outlive it', {
  skip: process.platform === 'win32' && 'requires a POSIX pty and Bash',
}, t => {
  pythonProbe(t, String.raw`
import os, pty, runpy, shutil, signal, sys, tempfile, time
worker = runpy.run_path(sys.argv[1])['Worker']
class Terminal: reap_terminal, end_terminal = worker.reap_terminal, worker.end_terminal
def alive(pid):
    try: os.kill(pid, 0); return True
    except ProcessLookupError: return False
def wait_for(ready):
    deadline = time.monotonic() + 10
    while (not ready() and time.monotonic() < deadline): time.sleep(0.05)
    return ready()
with tempfile.TemporaryDirectory(prefix='remote-hangup-') as directory:
    for trap in ('', "trap '' HUP"):
        marks = [os.path.join(directory, '%s-%d' % (name, len(trap))) for name in ('nohup', 'setsid', 'disown')]
        rc = os.path.join(directory, 'rc')
        # Each job answers SIGUSR1 by writing <mark>.ack; it keeps the default SIGHUP action it inherited.
        job = "sh -c 'm=%s; ack() { : > $m.ack; }; trap ack USR1; echo $$ > $m; while :; do sleep 1; done' >/dev/null 2>&1"
        with open(rc, 'w') as target:
            target.write('\n'.join([trap, 'nohup ' + job % marks[0] + ' &', 'setsid ' + job % marks[1] + ' &', job % marks[2] + ' & disown', '']))
        child, master = pty.fork()
        if child == 0: os.execv(shutil.which('bash'), ['bash', '--noprofile', '--rcfile', rc, '-i'])
        wait_for(lambda: all(os.path.exists(mark) and os.path.getsize(mark) for mark in marks))
        jobs = [int(open(mark).read()) for mark in marks]
        terminal = Terminal(); terminal.child = child
        terminal.end_terminal()
        os.close(master)
        try: os.waitpid(child, os.WNOHANG); raise AssertionError('the shell was not reaped')
        except ChildProcessError: pass
        # Any hangup was raised before the shell was reaped. SIGHUP is the lowest pending signal, so a job it would
        # kill never runs the later USR1 trap: an acknowledgment proves the job outlived the hangup.
        for pid in jobs: os.kill(pid, signal.SIGUSR1)
        assert wait_for(lambda: all(os.path.exists(mark + '.ack') for mark in marks)), (trap, jobs)
        assert all(map(alive, jobs)), (trap, jobs)
        for pid in jobs: os.kill(pid, signal.SIGKILL)
`);
});

test('the SSH worker replaces a complete Claude lead seat and retains it after invalid updates', t => {
  pythonProbe(t, String.raw`
import pathlib, runpy, sys, tempfile
module = runpy.run_path(sys.argv[1])
messages = []
connection = module['Channel'](1, messages.append)
with tempfile.TemporaryDirectory(prefix='remote-lead-') as directory:
    connection.worker.temp = directory
    file = pathlib.Path(directory) / 'dispatch.json.lead'
    mode = pathlib.Path(directory) / 'dispatch.json.mode'
    seat_env = file.with_suffix('.lead.env')
    mode_env = mode.with_suffix('.mode.env')
    seats = {'researcher': {'model':'sonnet', 'effort':'high'}}
    first = {'model':'claude-opus-5-5[1m]', 'effort':'high', 'fast':True, 'ultracode':True, 'seatsMap':seats}
    current = {'model':'sonnet', 'effort':'medium'}
    connection.worker.write_claude_lead(first)
    assert file.read_bytes() == b'claude-opus-5-5[1m]\nhigh\n1\n{"researcher":{"model":"sonnet","effort":"high"}}\nultracode\n'
    def fields(sidecar, kind):
        return module['read_key_value'](sidecar.read_bytes().decode('utf-8'), 'agentrix.' + kind)
    assert fields(seat_env, 'lead-seat') == dict(format='agentrix.lead-seat', version='1', model=first['model'], effort='high',
                                                  fast='1', ultracode='1', seats='{"researcher":{"model":"sonnet","effort":"high"}}')
    def update(lead, ok):
        connection.receive({'op':'claude-lead', 'id':len(messages)+1, 'claudeLead':lead})
        assert messages[-1]['type'] == 'response' and messages[-1]['ok'] is ok, messages
    update(dict(current, conductor=True), True)
    assert mode.read_text() == 'conductor'
    assert fields(mode_env, 'session-mode')['mode'] == 'conductor'
    saved_seat, saved_mode = seat_env.read_bytes(), mode_env.read_bytes()
    for bad in [dict(current, model='bad&model'), dict(current, model='x'*161), dict(current, effort='High'),
                dict(current, effort='x'*33), dict(current, fast='true'), dict(current, ultracode=1), dict(current, conductor=1), dict(first, seatsMap={'padding':'x'*8192})]:
        update(bad, False)
        assert file.read_bytes() == b'sonnet\nmedium\n0\nnull\n'
        assert mode.read_text() == 'conductor'
        assert seat_env.read_bytes() == saved_seat and mode_env.read_bytes() == saved_mode
    update({'seatsMap': {}, 'conductor': False}, True)
    assert mode.read_text() == 'native'
    assert fields(mode_env, 'session-mode')['mode'] == 'native'
    update(None, True)
    assert file.read_bytes() == b''
    assert not seat_env.exists()
`);
});

test('the SSH lookup requires a supported version and preserves exact path bytes amid login noise', t => {
  pythonProbe(t, String.raw`
import os, runpy, sys
from unittest.mock import Mock, patch
worker = runpy.run_path(sys.argv[1])
assert 'AGENTRIX_LOOKUP_VERSION=1' in worker['TOOL_LOOKUP']
path = '/tools/测试=a=b'.encode('utf-8')
output = b'login banner\nAGENTRIX_CODEX=\nAGENTRIX_AGY=' + path + b'/agy\nAGENTRIX_NODE=/bin/node\nAGENTRIX_PATH=' + path + b'\n'
run = Mock()
with patch.dict(worker['login_tools'].__globals__, run_session=run):
    run.return_value = Mock(stdout=output + b'AGENTRIX_LOOKUP_VERSION=1\n', stderr=b'', returncode=0)
    tools = worker['login_tools']({})
    assert tools['AGENTRIX_CODEX'] == '' and tools['AGENTRIX_NODE'] == '/bin/node'
    assert os.fsencode(tools['AGENTRIX_PATH']) == path
    assert os.fsencode(tools['AGENTRIX_AGY']) == path + b'/agy'
    for field in (b'', b'AGENTRIX_LOOKUP_VERSION=23\n', b'AGENTRIX_LOOKUP_VERSION=01\n'):
        run.return_value.stdout = output + field
        try:
            worker['login_tools']({})
        except worker['WireError'] as error:
            assert error.code == 'wire.unsupported_version' and 'AGENTRIX_LOOKUP_VERSION' in str(error)
        else:
            raise AssertionError(field)
`);
});

test('the SSH notifier sends the versioned prompt and the typed agentrix with the session token, and no other word', t => {
  const output = pythonProbe(t, String.raw`
import json, os, runpy, socket, sys
from unittest.mock import patch
worker = runpy.run_path(sys.argv[1])
def notify(argv):
    with patch.object(socket, 'socket') as connect, patch.object(socket, 'AF_UNIX', 1, create=True), \
         patch.object(sys, 'argv', ['notify.py'] + argv), patch.dict(os.environ, AGENTRIX_TOKEN='fixture', AGENTRIX_SOCKET='fixture'):
        try: exec(worker['NOTIFY_SOURCE'], {})
        except SystemExit: pass
    sent = connect.return_value.__enter__.return_value.sendall
    return json.loads(sent.call_args[0][0]) if sent.called else None
prompt = notify(['shell-prompt', '1'])
assert (prompt['v'], prompt['type'], prompt['token'], prompt['codexAvailable'], prompt['cwd']) == (1, 'shell-prompt', 'fixture', True, os.getcwd()), prompt
view = notify(['open-view'])
assert sorted(view) == ['sentAt', 'token', 'type', 'v'] and (view['v'], view['type'], view['token']) == (1, 'open-view', 'fixture'), view
for argv in (['agent-started', '', 'claude'], ['codex-started', '', 'codex', '[]'], ['claude-hook', 'stop'], ['notify', '{}'], []):
    assert notify(argv) is None, argv
print('notifier OK')
`);
  if (output !== null) assert.match(output, /notifier OK/);
});

test('SSH keeps the versioned launch snapshot fixed while the live seat map changes', t => {
  pythonProbe(t, String.raw`
import contextlib, json, pathlib, runpy, socket, sys, tempfile
from unittest.mock import patch
module = runpy.run_path(sys.argv[1])
new = {'reviewer': {'model': 'sonnet', 'effort': 'medium'}}
coder = {'reviewer': {'model': 'gpt-6.2-sol', 'effort': 'high', 'fast': True}}
with tempfile.TemporaryDirectory(prefix='ssh-launch-seats-') as directory:
    worker = module['Worker'](lambda event: None)
    folder = pathlib.Path(directory)
    worker.coding_root, worker.token = directory, 'fixture'
    worker.claude_lead = {'seatsMap': new, 'launchSeatsMap': coder}
    def install_note(note, native, guide):
        worker.dispatch_server = {'env': {'AGENTRIX_BOOTSTRAP': str(folder / 'dispatch.json')}}
        (folder / 'events.sock').touch()
        return note
    fixtures = (patch.object(worker, 'startup_note', install_note), patch.object(tempfile, 'mkdtemp', return_value=directory),
                patch.object(socket, 'socket'), patch.object(socket, 'AF_UNIX', 1, create=True),
                patch.object(module['threading'], 'Thread'), patch.dict(worker.agent_environment.__globals__, prune_guide_state=lambda *_: None))
    with contextlib.ExitStack() as stack:
        for fixture in fixtures: stack.enter_context(fixture)
        env, _ = worker.agent_environment('', native=True)
    assert 'AGENTRIX_TOKEN' not in env
    token_file = pathlib.Path(env['AGENTRIX_EVENT_TOKEN_FILE'])
    assert token_file.read_text(encoding='utf-8') == worker.token
    if sys.platform != 'win32': assert token_file.stat().st_mode & 0o777 == 0o600
    bootstrap = pathlib.Path(env['AGENTRIX_BOOTSTRAP'])
    assert json.loads(bootstrap.with_suffix('.json.seats').read_bytes())['seats'] == new
    launch = bootstrap.with_suffix('.json.launch-seats')
    encoded = {'format':'agentrix.seat-map', 'version':1, 'seats':coder}
    assert json.loads(launch.read_bytes()) == json.loads(env['AGENTRIX_SEATS']) == encoded
    worker.write_claude_lead({'seatsMap': {}})
    assert json.loads(launch.read_bytes()) == encoded
`);
});

test('routing saves queue only the latest connecting-host update and bound ready-host requests', async () => {
  const ready = Promise.withResolvers(), changed = Promise.withResolvers(), requests = [];
  const remote = { connected: false, ready: ready.promise, request: async (op, data, { timeout }) => requests.push([op, data, { timeout }]) };
  const callbacks = { bound: () => true, changed: changed.resolve, failed: () => assert.fail('unexpected routing failure') };
  const old = { seatsMap: { designer: { model: 'opus' } } }, next = { seatsMap: { designer: { model: 'sonnet' } } };
  const routing = { effective: next.seatsMap, roles: [] };
  assert.equal(refreshRemoteRouting(remote, old, null, callbacks), null);
  assert.equal(refreshRemoteRouting(remote, next, routing, callbacks), null);
  assert.deepEqual(requests, []);
  remote.connected = true;
  ready.resolve();
  await changed.promise;
  assert.deepEqual(requests, [['claude-lead', { claudeLead: next }, { timeout: 15000 }]]);
  assert.deepEqual(remote.appliedRouting, routing);
  // The team's guide as it is now goes with the save, beside the seats.
  const guide = { key: 'a'.repeat(64), text: 'Guide' };
  await refreshRemoteRouting(remote, next, routing, { ...callbacks, changed() {}, guide });
  assert.deepEqual(requests.at(-1), ['claude-lead', { claudeLead: next, guide }, { timeout: 15000 }]);
  requests.pop();

  const receipt = Promise.withResolvers();
  remote.request = () => receipt.promise;
  const pending = refreshRemoteRouting(remote, old, null, callbacks);
  assert.ok(pending instanceof Promise);
  receipt.reject(new Error('synthetic timeout'));
  await pending;
  assert.deepEqual(remote.appliedRouting, routing);

  const modeChanges = [];
  remote.request = async () => {};
  const modeCallbacks = { ...callbacks, changed: modeChanged => modeChanges.push(modeChanged) };
  for (const conductor of [false, true, true, false]) await refreshRemoteRouting(remote, { ...next, conductor }, routing, modeCallbacks);
  assert.deepEqual(modeChanges, [false, true, false, true]);
});

function routingChannel(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [], changed = [], errors = [];
  let result;
  const reply = (id, ok = true) => remote.receive({ type: 'response', id, ok, value: ok });
  const link = { attach: () => 1, detach() {}, send(message) {
    if (message.op === 'open') return;
    requests.push(message);
    if (result === 'timeout') t.mock.timers.tick(15000);
    else reply(message.id, result);
  } };
  const remote = new RemoteConnection({ id: 'p', path: '/project' }, { integrationDir: path.join(__dirname, '../integration') }, () => link);
  t.after(() => remote.close());
  remote.receive({ type: 'ready', info: { root: '/project' } });
  const save = async (model, outcome) => {
    result = outcome;
    const seatsMap = { reviewer: { model } };
    await refreshRemoteRouting(remote, { conductor: true, seatsMap }, { effective: seatsMap }, {
      bound: () => true, changed: () => changed.push(remote.appliedRouting.effective.reviewer.model),
      t: text => 'translated ' + text, failed: error => errors.push(error), guide: { key: 'a'.repeat(64), text: 'Guide' },
    });
    return requests.at(-1).id;
  };
  const retry = (ms, ok) => { result = ok; t.mock.timers.tick(ms); return remote.routingPending.attempt; };
  return { remote, requests, save, reply, retry, changed, errors };
}

test('a late SSH routing success updates the seats once and never rolls back a newer save', async t => {
  const f = routingChannel(t);
  const first = await f.save('opus', 'timeout');
  assert.equal(f.remote.pending.size, 0);
  f.reply(first); f.reply(first);
  assert.deepEqual([f.changed, f.errors], [['opus'], []]);
  const second = await f.save('sonnet', 'timeout');
  await f.save('opus', true);
  f.reply(second);
  t.mock.timers.tick(60000);
  assert.deepEqual([f.changed, f.requests.length], [['opus', 'opus'], 3]);
});

test('rejected SSH routing retries back off, report once and stop on replacement or close', async t => {
  const f = routingChannel(t);
  await f.save('sonnet', false);
  await f.save('opus', false);
  await f.retry(500, false);
  assert.deepEqual({ ...f.requests[2], id: 0 }, { ...f.requests[1], id: 0 });
  assert.match(f.errors[0]?.message ?? '', /^translated .*服务器/);
  await f.retry(999, false);
  assert.equal(f.requests.length, 3);
  await f.retry(1, true);
  assert.deepEqual([f.changed, f.errors.length], [['opus'], 1]);
  await f.save('sonnet', false);
  f.remote.close();
  t.mock.timers.tick(60000);
  assert.equal(f.remote.routingPending, undefined);
});
