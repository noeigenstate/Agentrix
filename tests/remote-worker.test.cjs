const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function pythonProbe(t, script, timeout = 20_000) {
  const envelope = require('../integration/shims/intercept.cjs').runtimeFiles()['shims/launchers.cjs'];
  const wire = envelope.split('\n')[0].slice('const terminalWire = '.length, -1);
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', script,
    path.join(__dirname, '../integration/remote-worker.py'), wire], { encoding: 'utf8', timeout, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  if (result.error?.code === 'ENOENT') { t.skip('Python missing'); return null; }
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
}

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
        channel.receive({'op': 'claude-lead', 'id': 4, 'claudeLead': {'seatsMap': {}, 'conductor': False}})
        assert messages[-1]['ok'], messages
        result = subprocess.run([server['command']] + server['args'], input=frames.encode(), cwd=info['cwd'],
                                env=dict(os.environ, **server['env']), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15)
        assert result.returncode == 0, result.stderr.decode()
        replies = {item['id']: item['result'] for item in map(json.loads, result.stdout.splitlines())}
        assert replies[2]['tools'] == [] and replies[3]['isError'], replies
        assert 'Conductor mode is off' in replies[3]['content'][0]['text'], replies
    finally:
        channel.close()
`;
  const result = spawnSync('python3', ['-c', script, path.join(integration, 'remote-worker.py'), process.execPath],
    { input: JSON.stringify(payload), encoding: 'utf8', timeout: 40_000 });
  if (result.error?.code === 'ENOENT') { t.skip('Python missing'); return; }
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

// Found on a real CentOS host: the host's Node planner saw a bootstrap without a format and answered the old bare word,
// which the versioned wrapper rejected, so `claude` returned silently.
test('the SSH Bash wrapper asks the host Node planner for versioned fields even with an unversioned bootstrap', {
  skip: process.platform === 'win32' && 'the remote worker runs only on POSIX hosts',
}, t => {
  const script = String.raw`
import ast, os, pathlib, shutil, subprocess, sys, tempfile, json
bash = shutil.which('bash')
if not bash:
    print('SKIP Bash missing'); sys.exit(0)
tree = ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'))
source = next(ast.literal_eval(node.value) for node in tree.body if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == 'BASH_SOURCE' for target in node.targets))
source = source[source.index('__pg_read_wire()'):source.index('\n__pg_prompt()')]
with tempfile.TemporaryDirectory(prefix='remote-planner-') as directory:
    root = pathlib.Path(directory)
    (root / 'bootstrap.json').write_text(json.dumps({'shims': ''}), encoding='utf-8')
    rc = root / 'test.bash'
    rc.write_text('__pg_role_node=$AGENTRIX_TEST_NODE\n__pg_role_intercept=$AGENTRIX_TEST_INTERCEPT\n' + source
      + '\nreply=$(__pg_launch_plan claude classify --version) || exit 9\nroute=\n__pg_read_wire agentrix.launch-route <<< "$reply" || exit 8\nprintf "%s\\n" "$route"\n')
    environment = {key:value for key,value in os.environ.items() if key not in ('BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'AGENTRIX_LAUNCH_WIRE')}
    environment.update(HOME=str(root), AGENTRIX_BOOTSTRAP=str(root / 'bootstrap.json'), AGENTRIX_TEST_NODE=os.environ['AGENTRIX_TEST_NODE'], AGENTRIX_TEST_INTERCEPT=os.environ['AGENTRIX_TEST_INTERCEPT'], ELECTRON_RUN_AS_NODE='1')
    result = subprocess.run([bash, '--noprofile', '--norc', str(rc)], env=environment, text=True, capture_output=True, timeout=15)
    assert result.returncode == 0, (result.returncode, result.stdout, result.stderr)
    assert result.stdout.splitlines() == ['utility'], (result.stdout, result.stderr)
print('remote planner fields OK')
`;
  process.env.AGENTRIX_TEST_NODE = process.execPath;
  process.env.AGENTRIX_TEST_INTERCEPT = path.join(__dirname, '../integration/shims/intercept.cjs');
  t.after(() => { delete process.env.AGENTRIX_TEST_NODE; delete process.env.AGENTRIX_TEST_INTERCEPT; });
  const output = pythonProbe(t, script);
  if (output?.includes('SKIP Bash missing')) t.skip('Bash missing');
  else if (output !== null) assert.match(output, /remote planner fields OK/);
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
with patch.object(worker['subprocess'], 'run') as run:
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

test('the SSH notifier versions shell and hook events and keeps the legacy start name on the wire', t => {
  pythonProbe(t, String.raw`
import io, json, os, runpy, socket, sys
from unittest.mock import patch
worker = runpy.run_path(sys.argv[1])
for argv, payload, kind in [
        (['shell-prompt', '1', '0'], {}, 'shell-prompt'),
        (['codex-started', '', 'codex', '["resume","--last"]'], {}, 'codex-started'),
        (['claude-hook', 'stop'], {'session_id':'fixture'}, 'agent-activity'),
        (['notify', '{"type":"agent-turn-complete","thread-id":"t","turn-id":"r"}'], {}, 'turn-complete')]:
    with patch.object(socket, 'socket') as connect, patch.object(socket, 'AF_UNIX', 1, create=True), \
         patch.object(sys, 'argv', ['notify.py'] + argv), patch.object(sys, 'stdin', io.StringIO(json.dumps(payload))), \
         patch.dict(os.environ, AGENTRIX_TOKEN='fixture', AGENTRIX_SOCKET='fixture'):
        exec(worker['NOTIFY_SOURCE'], {})
    sent = connect.return_value.__enter__.return_value.sendall.call_args[0][0]
    assert sent.endswith(b'\n')
    event = json.loads(sent)
    assert (event['v'], event['type'], event['token']) == (1, kind, 'fixture')
`);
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

const bashSeatProbe = String.raw`
import json, os, pathlib, runpy, shutil, subprocess, sys, tempfile
module = runpy.run_path(sys.argv[1])
bash = os.environ.get('AGENTRIX_TEST_BASH') or shutil.which('bash', path='/usr/bin:/bin')
if not bash:
    print('SKIP Bash missing')
    sys.exit(0)
with tempfile.TemporaryDirectory(prefix='remote-lead-shell-') as directory:
    root = pathlib.Path(directory)
    notify = root / 'notify'
    notify.write_bytes(module['NOTIFY_SOURCE'].encode('utf-8'))
    (root / 'terminal-wire.json').write_text(sys.argv[2], encoding='utf-8')
    stub = root / 'claude'
    stub.write_bytes('''#!/bin/sh
IFS= read -r settings < "$2" || :
fast=0
ultra=0
case $settings in *'"fastMode": true'*) fast=1;; esac
case $settings in *'"ultracode": true'*) ultra=1;; esac
printf 'settings=%s|%s\\n' "$fast" "$ultra"
printf "values=%s|%s|%s" "$ANTHROPIC_DEFAULT_HAIKU_MODEL" "$CLAUDE_CODE_SUBAGENT_MODEL" "$AGENTRIX_SEATS"
shift 2
printf "|%s" "$@"
printf "\\n"
'''.encode('utf-8'))
    stub.chmod(0o700)
    worker = module['Worker'](lambda _event: None)
    worker.temp = directory
    worker.write_claude_lead({'model':'sonnet', 'effort':'high', 'fast':True, 'ultracode':True, 'seatsMap':{}})
    rc = root / 'agentrix.bash'
    rc.write_bytes(module['BASH_SOURCE'].encode('utf-8'))
    probe = '''
source "$1"
__pg_emit() { :; }
PATH="$PWD:$PATH"
[[ $(type -P claude) -ef ./claude ]] || exit 87
claude --resume fixture
claude
claude --version
__pg_role_tools='--mcp-config=fixture'
printf '\\357\\273\\277' > "$AGENTRIX_CLAUDE_LEAD_FILE.env"
printf '%s\\n' 'seats={}' 'ultracode=0' 'effort=medium' 'format=agentrix.lead-seat' 'model=opus' 'version=1' >> "$AGENTRIX_CLAUDE_LEAD_FILE.env"
printf %s 'fast=1' >> "$AGENTRIX_CLAUDE_LEAD_FILE.env"
printf '%s\\n' 'mode=conductor' 'format=agentrix.session-mode' 'version=1' > dispatch.json.mode.env
claude
printf '%s\\n' sonnet high 0 opus haiku '{}' > "$AGENTRIX_CLAUDE_LEAD_FILE"
printf '%s\\n' 'seats={}' 'ultracode=1' 'effort=high' 'format=agentrix.lead-seat' 'model=opus' 'version=71' 'fast=1' > "$AGENTRIX_CLAUDE_LEAD_FILE.env"
printf '%s\\n' 'version=71' 'mode=conductor' 'format=agentrix.session-mode' > dispatch.json.mode.env
claude
rm -- "$AGENTRIX_CLAUDE_LEAD_FILE.env" dispatch.json.mode.env
claude
printf '%s\\n' sonnet high 0 > "$AGENTRIX_CLAUDE_LEAD_FILE"
claude
: > "$AGENTRIX_CLAUDE_LEAD_FILE"
claude
'''
    env = {key: value for key, value in os.environ.items() if not key.startswith(('AGENTRIX_', 'CLAUDE_', 'ANTHROPIC_')) and key != 'BASH_ENV'}
    env.update(HOME=root.as_posix(), AGENTRIX_ROOT=root.as_posix(), AGENTRIX_PYTHON=pathlib.Path(sys.executable).as_posix(),
               AGENTRIX_NOTIFY_FILE=(root/'notify').as_posix(), AGENTRIX_READING_NOTE_FILE=(root/'note').as_posix(),
               AGENTRIX_CLAUDE_LEAD_FILE=(root/'dispatch.json.lead').as_posix(), AGENTRIX_CLAUDE_BACKGROUND_FILE=(root/'policy').as_posix())
    result = subprocess.run([bash, '--noprofile', '--norc', '-c', probe, 'probe', rc.as_posix()], cwd=directory,
                            env=env, encoding='utf-8', stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90 if sys.platform == 'win32' else 40)
    assert result.returncode == 0, result.stderr
    conversation = ['--model', 'sonnet', '--effort', 'high']
    def seat_map(seats):
        return json.dumps({'format':'agentrix.seat-map', 'version':1, 'seats':seats}, separators=(',', ':'))
    assert [line.split('|') for line in result.stdout.splitlines() if line.startswith('values=')] == [
        ['values=', '', seat_map({}), *conversation, '--resume', 'fixture'],
        ['values=', '', seat_map({}), *conversation],
        ['values=', '', seat_map(None), '--version'],
        ['values=', '', seat_map({}), '--model', 'opus', '--effort', 'medium', '--mcp-config=fixture'],
        ['values=', '', seat_map(None), ''],
        ['values=', '', seat_map({}), *conversation],
        ['values=', '', seat_map(None), *conversation],
        ['values=', '', seat_map(None), ''],
    ], result.stdout
    assert [line for line in result.stdout.splitlines() if line.startswith('settings=')] == [
        'settings=1|1', 'settings=1|1', 'settings=0|0', 'settings=1|0', 'settings=0|0', 'settings=0|0', 'settings=0|0', 'settings=0|0',
    ], result.stdout + result.stderr
    assert result.stderr.splitlines().count('座位文件版本不受支持') == 1, result.stderr
`;

test('the remote Bash wrapper reports launch failures, uses a login PATH when needed, and tolerates empty launch arrays under nounset', { timeout: 90000 }, t => {
  const output = pythonProbe(t, String.raw`
import os, pathlib, runpy, shutil, subprocess, sys, tempfile
module = runpy.run_path(sys.argv[1])
bash = os.environ.get('AGENTRIX_TEST_BASH') or shutil.which('bash', path='/usr/bin:/bin')
if not bash:
    print('SKIP Bash missing')
    sys.exit(0)
with tempfile.TemporaryDirectory(prefix='remote-launch-') as directory:
    root = pathlib.Path(directory)
    rc = root / 'agentrix.bash'
    rc.write_bytes(module['BASH_SOURCE'].encode())
    tools = root / 'login-tools'
    tools.mkdir()
    cli = tools / 'claude'
    cli.write_bytes(b'#!/bin/sh\ncommand -v launch-marker >/dev/null || exit 89\nprintf "CLI=%s\\n" "$*"\n')
    cli.chmod(0o700)
    marker = tools / 'launch-marker'
    marker.write_bytes(b'#!/bin/sh\nexit 0\n')
    marker.chmod(0o700)
    worker = module['Worker'](lambda _: None)
    worker.temp = directory
    worker.write_claude_lead({'model':'sonnet','effort':'high','conductor':True})
    env = {key: value for key, value in os.environ.items() if not key.startswith('AGENTRIX_') and key != 'BASH_ENV'}
    env.update(HOME=root.as_posix(), AGENTRIX_ROOT=root.as_posix(), AGENTRIX_PYTHON=pathlib.Path(sys.executable).as_posix(),
               AGENTRIX_NOTIFY_FILE=(root/'notify.py').as_posix(), AGENTRIX_READING_NOTE_FILE=(root/'note').as_posix(),
               AGENTRIX_CLAUDE_LEAD_FILE=(root/'dispatch.json.lead').as_posix(), AGENTRIX_CLAUDE_BACKGROUND_FILE=(root/'policy').as_posix())
    probe = r"""
source "$1"
set -u
PATH=/usr/bin:/bin
__pg_login_path="$PWD/login-tools:$PATH"
__pg_emit() {
  if [[ $1 == agent-started || $1 == agent-exited ]]; then printf 'EVENT=%s:%s\n' "$1" "$2"; fi
}
fixture_plan() {
  if [[ $4 == classify ]]; then
    if [[ $failure == classify ]]; then return 5; fi
    local version=1 route=print
    if [[ $failure == route ]]; then version=2; fi
    if [[ $failure == shims ]]; then route=conversation; fi
    printf 'format=agentrix.launch-route\nversion=%s\nroute=%s\n' "$version" "$route"
  else
    local version=1
    if [[ $failure == words ]]; then version=2; fi
    printf 'format=agentrix.launch-words\0version=%s\0' "$version"
    if [[ $failure == wordsExit ]]; then return 9; fi
  fi
}
__pg_role_node=fixture_plan __pg_role_intercept=fixture
for failure in classify route words wordsExit inputs settings shims; do
  if [[ $failure == settings ]]; then mktemp() { return 1; }; fi
  if [[ $failure == shims ]]; then __pg_role_error=unavailable; fi
  claude test
  printf 'STATUS=%s:%s\n' "$failure" "$?"
done
rm -f -- dispatch.json.mode.env
printf 'native\r\n' > dispatch.json.mode
session_mode=
__pg_load_mode dispatch.json.mode && printf 'MODE=%s\n' "$session_mode"
"""
    result = subprocess.run([bash, '--noprofile', '--norc', '-c', probe, 'probe', rc.as_posix()], cwd=directory,
                            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=65)
    rows = [line for line in result.stdout.decode('utf-8').splitlines() if line.startswith(('STATUS=', 'EVENT=', 'CLI=', 'MODE='))]
    assert rows == ['STATUS=classify:5','STATUS=route:3','EVENT=agent-started:test','EVENT=agent-exited:1','STATUS=words:1',
                    'EVENT=agent-started:test','EVENT=agent-exited:1','STATUS=wordsExit:1',
                    'EVENT=agent-started:test','CLI=test','EVENT=agent-exited:0','STATUS=inputs:0','EVENT=agent-started:test',
                    'EVENT=agent-exited:1','STATUS=settings:1','STATUS=shims:1','MODE=native'], (rows, result.stderr.decode('utf-8'))
    messages = result.stderr.decode('utf-8').splitlines()
    assert len(messages) == 6 and all('退出码' in message for message in messages), messages
`, 80000);
  if (output?.includes('SKIP Bash missing')) t.skip('Bash is unavailable');
});

test('SSH Bash applies Fast and Ultracode on conversation launches and reads legacy lead files', {
  skip: process.platform === 'win32' && !process.env.AGENTRIX_TEST_BASH,
}, t => {
  const output = pythonProbe(t, bashSeatProbe, process.platform === 'win32' ? 110_000 : 50_000);
  if (output?.includes('SKIP Bash missing')) t.skip('Bash missing');
});

test('routing saves queue only the latest connecting-host update and bound ready-host requests', async () => {
  const { refreshRemoteRouting } = require('../electron/features/ssh/routing.cjs');
  const ready = Promise.withResolvers(), changed = Promise.withResolvers(), requests = [];
  const remote = { connected: false, ready: ready.promise, request: async (...args) => requests.push(args) };
  const callbacks = { bound: () => true, changed: changed.resolve, failed: () => assert.fail('unexpected routing failure') };
  const old = { seatsMap: { designer: { model: 'opus' } } }, next = { seatsMap: { designer: { model: 'sonnet' } } };
  const routing = { effective: next.seatsMap, roles: [] };
  assert.equal(refreshRemoteRouting(remote, old, null, callbacks), null);
  assert.equal(refreshRemoteRouting(remote, next, routing, callbacks), null);
  assert.deepEqual(requests, []);
  remote.connected = true;
  ready.resolve();
  await changed.promise;
  assert.deepEqual(requests, [['claude-lead', { claudeLead: next }, { timeout: 3000 }]]);
  assert.deepEqual(remote.appliedRouting, routing);

  const receipt = Promise.withResolvers(), failed = [];
  remote.request = () => receipt.promise;
  const pending = refreshRemoteRouting(remote, old, null, { ...callbacks, failed: () => failed.push('failed') });
  assert.ok(pending instanceof Promise);
  receipt.reject(new Error('synthetic timeout'));
  await pending;
  assert.deepEqual(failed, ['failed']);
  assert.deepEqual(remote.appliedRouting, routing);

  const modeChanges = [];
  remote.request = async () => {};
  const modeCallbacks = { ...callbacks, changed: modeChanged => modeChanges.push(modeChanged) };
  for (const conductor of [false, true, true, false]) await refreshRemoteRouting(remote, { ...next, conductor }, routing, modeCallbacks);
  assert.deepEqual(modeChanges, [false, true, false, true]);
});
