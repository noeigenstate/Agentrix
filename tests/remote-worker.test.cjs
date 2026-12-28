const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { refreshRemoteRouting } = require('../electron/features/ssh/routing.cjs');
const { enrichRemoteDirectory } = require('../electron/features/files/remote-files.cjs');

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

const workerIn = String.raw`
import base64, os, runpy, subprocess, sys, tempfile
from unittest.mock import patch
source = runpy.run_path(sys.argv[1])
def opened(root):
    worker = source['Worker'](lambda message: None)
    worker.initialize({'path': root, 'token': 'test', 'projectId': 'test'})
    return worker
def refusal(call, *args, **options):
    try: call(*args, **options)
    except ValueError as error: return str(error)
    raise AssertionError('not refused')
`;

test('SSH neither shows nor saves UTF-32LE and binary files as UTF-16 text, and keeps the bytes of real UTF-16', t => {
  pythonProbe(t, String.raw`${workerIn}
encoded = lambda text: base64.b64encode(text.encode('utf-8')).decode('ascii')
with tempfile.TemporaryDirectory() as root:
    worker = opened(root)
    def put(name, data):
        with open(os.path.join(root, name), 'wb') as target: target.write(data)
    def get(name):
        with open(os.path.join(root, name), 'rb') as saved: return saved.read()
    refused = {'utf32.txt': b'\xff\xfe\0\0A\0\0\0B\0\0\0', 'le.dat': b'\xff\xfe' + 'ab\0cd'.encode('utf-16-le'), 'be.dat': b'\xfe\xff' + 'ab\0cd'.encode('utf-16-be')}
    for name, data in refused.items():
        put(name, data)
        preview = worker.preview(name, 0)
        assert preview['kind'] == 'unsupported', (name, preview)
        revision = preview['revision'].split('#')[0]
        for held in [revision, '%s#2-%d-0' % (revision, len(data))] + ([revision + '#4-4-0'] if name == 'utf32.txt' else []):
            message = refusal(worker.save_file, name, 0, held, encoded('x'))
            assert '请重新读取' in message or '不支持文本编辑' in message, message
        assert get(name) == data, name
    for name, bom, encoding in (('le.txt', b'\xff\xfe', 'utf-16-le'), ('be.txt', b'\xfe\xff', 'utf-16-be')):
        text = '中文\r\n\U0001f600 end'
        put(name, bom + text.encode(encoding))
        preview = worker.preview(name, 0)
        saved = worker.save_file(name, 0, preview['revision'], encoded(preview['content']))
        assert get(name) == bom + text.encode(encoding), name
        assert '不支持文本编辑' in refusal(worker.save_file, name, 0, saved['revision'], encoded('a\0b'))
        worker.save_file(name, 0, saved['revision'], encoded(text + '!'))
        assert get(name) == bom + (text + '!').encode(encoding), name
`);
});

test('SSH stages, unstages and reverts one half of a type change in the order Git can apply, and takes blank context lines', t => {
  pythonProbe(t, String.raw`${workerIn}
with tempfile.TemporaryDirectory() as root:
    worker = opened(root)
    def git(*args, **options): return subprocess.run(['git'] + list(args), cwd=root, check=True, stdout=subprocess.PIPE, **options).stdout.decode().strip()
    def put(name, data):
        with open(os.path.join(root, name), 'wb') as target: target.write(data)
    def halves(staged=False):
        first, second = worker.git('diff', {'path': 'link', 'staged': staged})['output'].split('diff --git ')[1:]
        return 'diff --git ' + first, 'diff --git ' + second
    def apply(patch, **options): return worker.git('apply', dict(options, path='link', patch=patch))
    entry = lambda: git('ls-files', '-s', '--', 'link')[:6]
    git('init', '-q'); git('config', 'core.autocrlf', 'false'); git('config', 'core.symlinks', 'true')
    git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid')
    put('link', b'one\n\ntwo\n'); git('add', '.'); git('commit', '-qm', 'base')
    target = git('hash-object', '-w', '--stdin', input=b'elsewhere')
    make_link = lambda: git('update-index', '--add', '--cacheinfo', '120000,' + target + ',link')

    # Unstaging frees the path first: the addition, then the deletion.
    make_link()
    removed, added = halves(staged=True)
    assert '文件类型已改变' in refusal(apply, removed, cached=True, reverse=True)
    assert entry() == '120000'
    apply(added, cached=True, reverse=True)
    assert entry() == ''
    apply(removed, cached=True, reverse=True)
    assert entry() == '100644'

    # Staging the worktree's plain file over the link in the index: the deletion first.
    make_link()
    removed, added = halves()
    assert '文件类型已改变' in refusal(apply, added, cached=True)
    assert '无效的补丁' in refusal(apply, removed.replace('elsewhere', 'other'), cached=True)
    apply(removed, cached=True)
    assert entry() == ''

    # Reverting in the worktree takes the addition away first.
    make_link()
    removed, added = halves()
    assert '文件类型已改变' in refusal(apply, removed, reverse=True)
    apply(added, reverse=True)
    assert not os.path.lexists(os.path.join(root, 'link'))

    # Git can leave out the space of a blank context line; the window's patch has it.
    git('reset', '-q', '--hard'); git('config', 'diff.suppressBlankEmpty', 'true')
    put('link', b'ONE\n\ntwo\n')
    current = worker.git('diff', {'path': 'link'})['output']
    assert '\n\n' in current, current
    apply(current.replace('\n\n', '\n \n'), cached=True)
    assert git('show', ':link') == 'ONE\n\ntwo'
`);
});

test('Antigravity usage on a plain SSH shell installs the role helper once, and again only after an install that failed', t => {
  pythonProbe(t, String.raw`${workerIn}
import json, threading
from types import SimpleNamespace
with tempfile.TemporaryDirectory() as root:
    worker = opened(root)
    scope = worker.agy_usage.__func__.__globals__
    with patch.object(subprocess, 'Popen') as launch:
        assert worker.agy_usage() is None, 'a channel without its session environment yet starts nothing'
        worker.temp, worker.agent_env = root, dict(os.environ)
        worker.dispatch_source = '// helper'
        worker.dispatch_companions = {name: '// companion' for name in source['DISPATCH_COMPANIONS']}
        worker.dispatch_modules = {'features/agy-acp/usage-reader.cjs': '// reader'}
        worker.handoff_path = lambda: os.path.join(root, 'handoff.md')
        installs, outcomes = [], [ValueError('login shell failed'), ('fixture-node', root)]
        def requirements():
            installs.append(1)
            outcome = outcomes.pop(0)
            if isinstance(outcome, Exception): raise outcome
            return outcome
        worker.dispatch_requirements, worker.start_dispatch_replay = requirements, lambda: None
        launch.return_value = SimpleNamespace(returncode=0, communicate=lambda timeout: (json.dumps([{'id': 'gemini'}]).encode(), None))
        with patch.object(os.path, 'expanduser', lambda name: root):
            assert worker.agy_usage() is None and not launch.called, 'the install failed'
            readings = []
            readers = [threading.Thread(target=lambda: readings.append(worker.agy_usage())) for _ in range(3)]
            for reader in readers: reader.start()
            for reader in readers: reader.join()
        assert readings == [[{'id': 'gemini'}]] * 3, readings
        assert len(installs) == 2, installs
        assert launch.call_args[0][0][0] == 'fixture-node' and launch.call_args[1]['env']['PATH'] == root
    worker.stop() if os.name == 'posix' else os.unlink(worker.dispatch_lease)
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

const terminalJob = String.raw`
import os, sys
from pathlib import Path

def start_job(mark, notify, probe):
    if mark.name == 'setsid':
        # Bash can make a job a group leader, which cannot call setsid. Its child can.
        if os.fork(): os._exit(0)
        os.setsid()
    pending = mark.with_suffix('.tmp')
    pending.write_text(str(os.getpid()))
    pending.rename(mark)
    notify()
    if probe():
        mark.with_suffix('.ack').touch()
        notify()
`;

test('the SSH session fixture detaches before reporting readiness without a setsid executable', t => {
  pythonProbe(t, String.raw`
${terminalJob}
import tempfile
from unittest.mock import patch
with tempfile.TemporaryDirectory() as directory, patch.object(os, 'fork', create=True, return_value=0) as fork, patch.object(os, 'setsid', create=True) as setsid:
    mark = Path(directory, 'setsid')
    def check_start():
        fork.assert_called_once_with()
        assert not mark.exists(), 'ready before setsid'
    setsid.side_effect = check_start
    events = []
    ack = mark.with_suffix('.ack')
    start_job(mark, lambda: events.append((mark.exists(), ack.exists())), lambda: True)
    setsid.assert_called_once_with()
    assert int(mark.read_text()) == os.getpid()
    assert events == [(True, False), (True, True)]
    closed = Path(directory, 'disown')
    start_job(closed, lambda: None, lambda: b'')
    assert not closed.with_suffix('.ack').exists()
`);
});

test('closing an SSH terminal reaps its shell and keeps the jobs started to outlive it', {
  skip: process.platform === 'win32' && 'requires a POSIX pty and Bash',
}, t => {
  pythonProbe(t, String.raw`
import os, runpy, select, shlex, shutil, sys, tempfile, time
from contextlib import ExitStack
from pathlib import Path
Worker = runpy.run_path(sys.argv[1])['Worker']

def state(mark):
    info = dict(alive=False, pid=None, pgid=None, sid=None)
    if mark.exists():
        pid = info['pid'] = int(mark.read_text())
        try: info.update(alive=True, pgid=os.getpgid(pid), sid=os.getsid(pid))
        except ProcessLookupError: pass
    return info

def wait_for(events, files):
    deadline = time.monotonic() + 10
    for path in files:
        while not path.exists():
            readable, _, _ = select.select([events], [], [], max(0, deadline - time.monotonic()))
            if not readable or not os.read(events, 4096):
                raise AssertionError('not ready: ' + path.name)

def start_bash(terminal, folder, jobs, same_group, requests):
    env = dict(os.environ, HOME=str(folder), HISTFILE=os.devnull, TMOUT='30', TERM='xterm-256color')
    if not same_group:
        # Use the worker's controlling PTY and reader. Bash hangs up each tracked job's group, so
        # with job control disabled even nohup's group would include the disowned job.
        rc = folder / 'bashrc'
        rc.write_text('\n'.join(['set -m', 'nohup ' + jobs[0], jobs[1], jobs[2], '']))
        terminal.coding_root = str(folder)
        terminal.agent_environment = lambda _: (env, str(rc))
        terminal.start_terminal(90, 24)
        return terminal.child
    # Isolate the worker's own signals: no controlling tty to hang up the foreground group on
    # session exit, and no other job for Bash to hang up. The shell waits on the probe's pipe.
    child = os.fork()
    if child:
        terminal.child = child
        return child
    try:
        os.setsid()
        script = 'set +m\n' + jobs[0] + f'\nread -r _ <&{requests}'
        os.execve(shutil.which('bash'), ['bash', '--noprofile', '--norc', '-ic', script], env)
    finally: os._exit(127)

def check_jobs(directory, script, trap, same_group=False):
    folder = Path(directory, 'shared' if same_group else str(len(trap)))
    folder.mkdir()
    marks = [folder / 'disown'] if same_group else [folder / name for name in ('nohup', 'setsid', 'disown')]
    disowned = folder / 'disowned'
    snapshots = {}
    def snapshot(stage):
        snapshots[stage] = {mark.name: state(mark) for mark in marks}
        print(trap, stage, snapshots[stage], file=sys.stderr)

    with ExitStack() as pipes:
        # Each job reads one byte after shutdown, or EOF on any failure, including loss of the probe.
        events, writer = os.pipe()
        for fd in (events, writer): pipes.callback(os.close, fd)
        requests, sender = os.pipe()
        for fd in (requests, sender): pipes.callback(os.close, fd)
        for fd in (writer, requests): os.set_inheritable(fd, True)
        command = shlex.quote(sys.executable) + ' ' + shlex.quote(str(script)) + ' '
        jobs = [command + shlex.quote(str(mark)) + f' {writer} {requests} </dev/null >/dev/null 2>&1 &' for mark in marks]
        jobs[-1] += ' disown "$!" && ' + (trap or ':') + ' && : > ' + shlex.quote(str(disowned)) + f' && printf . >&{writer}'
        terminal = Worker(lambda _: None)
        with ExitStack() as shell:
            shell.callback(snapshot, 'after')
            shell.callback(terminal.stop)
            shell.callback(snapshot, 'before')
            child = start_bash(terminal, folder, jobs, same_group, requests)
            wait_for(events, marks + [disowned])
            group = os.getpgid(child)
        before, after = snapshots['before'], snapshots['after']
        assert all(job['alive'] for job in before.values()), before
        if same_group:
            assert before['disown']['pgid'] == group, (group, before)
        else:
            assert before['setsid']['sid'] == before['setsid']['pid'], before
            assert before['disown']['pgid'] == before['disown']['pid'] != group, (group, before)
            assert before['disown']['sid'] == child, before
        try: os.waitpid(child, os.WNOHANG); raise AssertionError('the shell was not reaped')
        except ChildProcessError: pass
        assert after == before, (before, after)
        os.write(sender, b'.' * len(marks))
        wait_for(events, (mark.with_suffix('.ack') for mark in marks))

with tempfile.TemporaryDirectory(prefix='remote-hangup-') as directory:
    script = Path(directory, 'job.py')
    script.write_text(${JSON.stringify(terminalJob)} + '''
start_job(Path(sys.argv[1]), lambda: os.write(int(sys.argv[2]), b'.'), lambda: os.read(int(sys.argv[3]), 1))
''')
    check_jobs(directory, script, '', same_group=True)
    for trap in ('', "trap '' HUP"): check_jobs(directory, script, trap)
`, 60_000);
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
                dict(current, effort='x'*33), dict(current, fast='true'), dict(current, ultracode=1), dict(current, conductor=1), dict(first, seatsMap={'padding':'x'*module['SEAT_MAP_LIMIT']})]:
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

test('a save the desktop gave up on cannot land over the next one of the same file', t => {
  pythonProbe(t, String.raw`
import base64, os, runpy, sys, tempfile, threading
module = runpy.run_path(sys.argv[1])
encode = lambda text: base64.b64encode(text).decode("ascii")
with tempfile.TemporaryDirectory() as root:
    worker = module["Worker"](lambda _: None)
    worker.root = os.path.realpath(root)
    name = os.path.join(worker.root, "a.txt")
    with open(name, "wb") as target: target.write(b"orig")
    revision = worker.preview("a.txt", 0)["revision"]
    replace, held, go, outcomes = os.replace, threading.Event(), threading.Event(), {}
    def slow_replace(source, target):
        if threading.current_thread().name == "stale":
            held.set(); go.wait(10)
        return replace(source, target)
    def save(text, channel=worker):
        try: channel.save_file("a.txt", 0, revision, encode(text)); outcomes[text] = "saved"
        except ValueError as error: outcomes[text] = str(error)
    other = module["Worker"](lambda _: None)
    other.root = worker.root
    os.replace = slow_replace
    try:
        stale = threading.Thread(target=save, args=(b"stale",), name="stale"); stale.start()
        assert held.wait(10)
        save(b"fresh"); save(b"tab", other)
        with open(os.path.join(root, "b.txt"), "wb") as target: target.write(b"b")
        worker.save_file("b.txt", 0, worker.preview("b.txt", 0)["revision"], encode(b"free"))
        go.set(); stale.join(10)
    finally: os.replace = replace
    with open(name, "rb") as source: content = source.read()
    busy = "此文件正在保存，请稍候。"
    assert content == b"stale" and outcomes == {b"stale": "saved", b"fresh": busy, b"tab": busy}, (content, outcomes)
    save(b"late")
    assert outcomes[b"late"] not in ("saved", busy), outcomes
    worker.save_file("a.txt", 0, worker.preview("a.txt", 0)["revision"], encode(b"next"))
`);
});

test('a folder of an SSH project comes with its rows’ size and time, so the desktop asks for no file of it one by one', async t => {
  const output = pythonProbe(t, String.raw`
import json, os, runpy, sys, tempfile
module = runpy.run_path(sys.argv[1])
with tempfile.TemporaryDirectory() as root:
    worker = module["Worker"](lambda _: None)
    worker.root = os.path.realpath(root)
    os.makedirs(os.path.join(root, "src", "nested"))
    for index in range(3):
        name = os.path.join(root, "src", "f%d.txt" % index)
        with open(name, "wb") as target: target.write(b"x" * index)
        os.utime(name, (1700000000, 1700000000))
    listing = worker.directory("src", 0)
    print(json.dumps([listing, {entry["path"]: worker.metadata(entry["path"]) for entry in listing["entries"]}]))
`);
  if (output === null) return;
  const [listing, asked] = JSON.parse(output), requests = [];
  const remote = { closed: false, request: async (_op, { path: name }) => { requests.push(name); return asked[name]; } };
  const { entries } = await enrichRemoteDirectory(remote, listing);
  assert.deepEqual(requests, [], 'nothing is asked for again');
  const bare = { ...listing, entries: listing.entries.map(({ name, path: at, kind }) => ({ name, path: at, kind })) };
  assert.deepEqual(entries, (await enrichRemoteDirectory(remote, bare)).entries, 'and each row is what asking for it answers');
  assert.equal(requests.length, 4, 'a remote side without them is still asked for each');
  assert.deepEqual(entries.map(entry => [entry.name, entry.size]), [['nested', undefined], ['f0.txt', 0], ['f1.txt', 1], ['f2.txt', 2]]);
});
