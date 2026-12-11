const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const WORKER_PATH = path.join(__dirname, '../integration/remote-worker.py');

function runPython(t, script, extraArgs = [], timeout = 30_000) {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, ['-B', '-c', script, WORKER_PATH, process.execPath, ...extraArgs], {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  if (result.error?.code === 'ENOENT') { t.skip('Python missing'); return null; }
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
  return result.stdout;
}

const FAKE_DISPATCH = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || 'start';
const record = process.env.FAKE_RECORD;
const stdin = args[0] === 'intervene' ? fs.readFileSync(0, 'utf8') : '';
if (record) {
  const imagesFile = process.env.AGENTRIX_ROOM_IMAGES_FILE || null;
  let imagesManifest = null;
  if (imagesFile) {
    try { imagesManifest = JSON.parse(fs.readFileSync(imagesFile, 'utf8')); } catch {}
  }
  fs.writeFileSync(record, JSON.stringify({
    args,
    stdin,
    cwd: process.cwd(),
    ownerMessageId: process.env.AGENTRIX_ROOM_OWNER_MESSAGE_ID || null,
    peerAsk: process.env.AGENTRIX_ROOM_PEER_ASK || null,
    imagesFile,
    imagesManifest,
    standaloneRoot: process.env.AGENTRIX_STANDALONE_TEAM_ROOT || null,
    handoffFile: process.env.AGENTRIX_SSH_HANDOFF_FILE || null,
  }));
}
const argValue = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
if (args[0] === 'intervene') {
  const id = args[1];
  const controlId = argValue('--control-id');
  if (mode === 'queued') {
    console.log(JSON.stringify({ v: 1, type: 'dispatch.intervention', id, messageId: controlId, status: 'queued' }));
    process.exit(0);
  }
  if (mode === 'closed') {
    console.log(JSON.stringify({ v: 1, type: 'dispatch.intervention', id, messageId: controlId, status: 'rejected', reason: 'worker_ended' }));
    process.exit(1);
  }
  if (mode === 'full') {
    console.log(JSON.stringify({ v: 1, type: 'dispatch.failed', id: null, message: '工作者收件箱已满，请稍后再试。' }));
    process.exit(1);
  }
  if (mode === 'hang') {
    setTimeout(() => {}, 60_000);
    return;
  }
  process.exit(1);
}
const runId = argValue('--run-id');
const cwd = argValue('--cwd');
const receiptDir = process.env.FAKE_RECEIPT_DIR;
if (mode === 'start' || mode === 'detached' || mode === 'start_pid' || mode === 'start_broker') {
  if (receiptDir) {
    fs.mkdirSync(receiptDir, { recursive: true });
    const file = path.join(receiptDir, runId + '.json');
    const receipt = {
      version: 2, format: 'agentrix.detached-run', id: runId, argv: args, source: 'dispatch',
      cwd, out: argValue('--out'), createdAt: Date.now(), helperPid: Number(process.env.FAKE_HELPER_PID || 43210),
      activity: {},
    };
    try { fs.writeFileSync(file, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (error.code === 'EEXIST') {
        console.log(JSON.stringify({ v: 1, type: 'dispatch.failed', id: runId, code: 'duplicate_run', message: 'EEXIST: run already exists' }));
        process.exit(1);
      }
      throw error;
    }
  }
  const kind = mode === 'detached' ? 'dispatch.detached' : 'dispatch.started';
  const pidField = mode === 'start_pid' ? { pid: Number(process.env.FAKE_HELPER_PID || 43210) }
    : mode === 'start_broker' ? { pid: 'broker' }
    : { helperPid: Number(process.env.FAKE_HELPER_PID || 43210) };
  console.log(JSON.stringify({ v: 1, type: kind, id: runId, session: 'sess-1', ...pidField }));
  process.exit(0);
}
if (mode === 'blocked' || mode === 'blocked_empty_title') {
  console.log(JSON.stringify({
    v: 1, type: 'dispatch.blocked', id: runId,
    blockedBy: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', seat: 'backend', title: mode === 'blocked' ? '后端正在修改' : '   ' },
  }));
  process.exit(1);
}
if (mode === 'resume_missing') {
  console.log(JSON.stringify({ v: 1, type: 'dispatch.start-failed', id: runId, code: 'thread_resume', message: 'Session not found on server' }));
  process.exit(1);
}
if (mode === 'start_timeout') {
  console.log(JSON.stringify({ v: 1, type: 'dispatch.start-failed', id: runId, code: 'timeout', message: 'resume timed out after 30 s' }));
  process.exit(1);
}
console.log(JSON.stringify({ v: 1, type: 'dispatch.failed', id: runId, code: 'runtime_error', message: 'synthetic failure' }));
process.exit(1);
`;

test('dispatch-launch invokes dispatch.cjs with expected args, handles soft constraints, and rejects every hard constraint', t => {
  const out = runPython(t, String.raw`
import json, os, pathlib, runpy, subprocess, sys, tempfile, uuid
from unittest.mock import patch

mod = runpy.run_path(sys.argv[1])
node = sys.argv[2]
fake_src = sys.argv[3]

with tempfile.TemporaryDirectory(prefix='ssh-room-launch-') as base:
    root = pathlib.Path(base) / 'repo'
    sub = root / 'sub'
    outside = pathlib.Path(base) / 'outside'
    temp = pathlib.Path(base) / 'temp'
    for d in (sub, outside, temp): d.mkdir(parents=True)
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    fake_script = pathlib.Path(base) / 'fake-dispatch.cjs'
    fake_script.write_text(fake_src, encoding='utf-8')
    handoff = pathlib.Path(base) / 'handoff.md'
    handoff.write_text('# Background\n', encoding='utf-8')
    record = pathlib.Path(base) / 'recorded.json'

    worker = mod['Worker'](lambda _: None)
    worker.initialize({'path': str(root), 'token': 'tok', 'projectId': 'proj'})
    worker.temp = str(temp)
    worker.agent_env = dict(os.environ)
    worker.handoff_path = lambda: str(handoff)
    seats = {
        'orchestrator': {'model': 'claude-opus-5-5', 'effort': 'high', 'access': 'all'},
        'backend': {'model': 'claude-opus-5-5', 'effort': 'high', 'access': 'all'},
        'architect': {'model': 'gpt-6.2', 'effort': 'high', 'access': 'read'},
        'frontend': {'model': 'agy:gemini-3-pro', 'effort': 'medium', 'access': 'scoped'},
        'reviewer': {'model': 'claude-sonnet-5-5', 'effort': 'high', 'access': 'all'},
    }
    worker.write_claude_lead({'conductor': True, 'seatsMap': seats})
    detached_dir = str(root / '.git' / 'agentrix' / 'detached')
    def set_fake(mode, helper_pid=43210, use_receipt=True):
        env = {'PATH': os.environ.get('PATH', ''), 'FAKE_MODE': mode, 'FAKE_RECORD': str(record), 'FAKE_HELPER_PID': str(helper_pid)}
        if use_receipt: env['FAKE_RECEIPT_DIR'] = detached_dir
        worker.dispatch_server = {'command': node, 'args': [str(fake_script), 'mcp'], 'env': env}
    set_fake('start')

    def req(**over):
        base_req = {
            'runId': str(uuid.uuid4()), 'messageId': str(uuid.uuid4()),
            'seat': 'backend', 'agent': 'claude', 'title': '后端 · 回答主人',
            'text': '主人消息内容', 'readOnly': False, 'cwd': str(root),
        }
        base_req.update(over)
        return base_req

    # 1. Writable Claude launch (--permission acceptEdits, --allow **, --reserve-writer, --run-id, --detach)
    r1 = req(includeBackground=True)
    res = worker.dispatch_launch(r1)
    assert res == {'status': 'started', 'runId': r1['runId']}, res
    seen = json.loads(record.read_text(encoding='utf-8'))
    assert seen['args'][:6] == ['claude', '--events', 'jsonl', '--run-id', r1['runId'], '--detach'], seen
    assert '--permission' in seen['args'] and 'acceptEdits' in seen['args'], seen
    assert '--allow' in seen['args'] and '**' in seen['args'] and '--reserve-writer' in seen['args'], seen
    assert seen['ownerMessageId'] == r1['messageId'], seen
    assert seen['handoffFile'] == str(handoff), seen
    assert worker.launched_runs[r1['runId']]['pid'] == 43210, worker.launched_runs

    # 2. Tighten readOnly=True on access='all' seat + default cwd + resume + unreadable handoff soft-ignored
    handoff.unlink()
    r2 = req(readOnly=True, cwd=None, resume='session-abc_123', includeBackground=True)
    res2 = worker.dispatch_launch(r2)
    assert res2 == {'status': 'started', 'runId': r2['runId']}, res2
    seen2 = json.loads(record.read_text(encoding='utf-8'))
    assert 'dontAsk' in seen2['args'] and '--reserve-writer' not in seen2['args'] and '--allow' not in seen2['args'], seen2
    assert '--resume' in seen2['args'] and 'session-abc_123' in seen2['args'], seen2
    assert seen2['handoffFile'] is None, seen2

    # 3. Read-only Codex and agy use --read-only
    r3 = req(seat='architect', agent='codex', readOnly=True, cwd=str(sub), text='')
    assert worker.dispatch_launch(r3)['status'] == 'started'
    seen3 = json.loads(record.read_text(encoding='utf-8'))
    assert seen3['args'][0] == 'codex' and '--read-only' in seen3['args'] and '--permission' not in seen3['args'], seen3

    r4 = req(seat='frontend', agent='agy', readOnly=True)
    assert worker.dispatch_launch(r4)['status'] == 'started'
    seen4 = json.loads(record.read_text(encoding='utf-8'))
    assert seen4['args'][0] == 'agy' and '--read-only' in seen4['args'], seen4

    # 3b. dispatch.started with pid (no helperPid) tracked even without receipt; non-int pid falls back to receipt
    set_fake('start_pid', helper_pid=45678, use_receipt=False)
    r_pid = req()
    assert worker.dispatch_launch(r_pid) == {'status': 'started', 'runId': r_pid['runId']}
    assert worker.launched_runs[r_pid['runId']]['pid'] == 45678, worker.launched_runs[r_pid['runId']]
    set_fake('start_broker', helper_pid=45679, use_receipt=True)
    r_broker = req()
    assert worker.dispatch_launch(r_broker) == {'status': 'started', 'runId': r_broker['runId']}
    assert worker.launched_runs[r_broker['runId']]['pid'] == 45679, worker.launched_runs[r_broker['runId']]

    # 4. Writer blocked response (including empty title fallback to seat name)
    set_fake('blocked')
    res_blocked = worker.dispatch_launch(req())
    assert res_blocked == {'status': 'blocked', 'blockedBy': {
        'id': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'seat': 'backend', 'title': '后端正在修改'}}, res_blocked
    set_fake('blocked_empty_title')
    res_blocked_empty = worker.dispatch_launch(req())
    assert res_blocked_empty == {'status': 'blocked', 'blockedBy': {
        'id': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'seat': 'backend', 'title': 'backend'}}, res_blocked_empty

    # 5. Soft constraints: missing cwd with resume -> resume_unavailable; dispatch resume failure -> resume_unavailable; timeout -> failed
    set_fake('start')
    res_cwd = worker.dispatch_launch(req(cwd=str(root / 'gone-worktree'), resume='sess-old'))
    assert res_cwd['status'] == 'resume_unavailable', res_cwd
    res_cwd_no_resume = worker.dispatch_launch(req(cwd=str(root / 'gone-worktree'), resume=None))
    assert res_cwd_no_resume['status'] == 'failed' and res_cwd_no_resume['code'] == 'invalid_cwd', res_cwd_no_resume
    set_fake('resume_missing')
    assert worker.dispatch_launch(req(resume='sess-old'))['status'] == 'resume_unavailable'
    set_fake('start_timeout')
    res_to = worker.dispatch_launch(req(resume='sess-old'))
    assert res_to['status'] == 'failed' and res_to['code'] == 'timeout', res_to

    # 6. Hard constraints: duplicate runId (in-memory AND O_EXCL receipt on disk)
    set_fake('start')
    dup_mem = worker.dispatch_launch(req(runId=r1['runId']))
    assert dup_mem['status'] == 'failed' and dup_mem['code'] == 'duplicate_run', dup_mem
    worker.launched_runs.pop(r1['runId'])
    dup_disk = worker.dispatch_launch(req(runId=r1['runId']))
    assert dup_disk['status'] == 'failed' and dup_disk['code'] == 'duplicate_run', dup_disk

    # 7. Hard constraints: readOnly cannot be loosened (read, scoped, reviewer)
    for seat, agent in (('architect', 'codex'), ('frontend', 'agy'), ('reviewer', 'claude')):
        res_ro = worker.dispatch_launch(req(seat=seat, agent=agent, readOnly=False))
        assert res_ro['status'] == 'failed' and res_ro['code'] == 'read_only_required', (seat, res_ro)

    # 8. Hard constraints: orchestrator seat, unknown seat, agent mismatch, cwd outside root
    for orch_seat in ('orchestrator', 'orchestrator/lead', 'developer/orchestrator'):
        res_orch = worker.dispatch_launch(req(seat=orch_seat, agent='claude', readOnly=True))
        assert res_orch['status'] == 'failed' and res_orch['code'] == 'invalid_request' and res_orch['reason'], (orch_seat, res_orch)
    assert worker.dispatch_launch(req(seat='qa', agent='claude'))['code'] == 'unknown_seat'
    assert worker.dispatch_launch(req(seat='backend', agent='codex'))['code'] == 'agent_mismatch'
    for bad_cwd in (str(outside), str(outside / 'missing'), 'relative/dir', str(root) + '\x00x'):
        res_bad = worker.dispatch_launch(req(cwd=bad_cwd, resume='sess-1'))
        assert res_bad['status'] == 'failed' and res_bad['code'] == 'invalid_cwd', (bad_cwd, res_bad)

    # 9. Hard constraints: invalid fields & 64 KiB frame limit
    for bad in (
        req(runId='not-uuid'), req(messageId='not-uuid'), req(seat='../bad'), req(agent='other'),
        req(title=''), req(title='bad\ntitle'), req(title='x' * 1025),
        req(text='a\x00b'), req(text='x' * 4501), req(text='\U0001f600' * 4200),
        req(readOnly='false'), req(readOnly=0), req(resume='-bad'), req(resume='a/b'), req(includeBackground=1),
    ):
        r = worker.dispatch_launch(bad)
        assert r['status'] == 'failed' and r['code'] == 'invalid_request', (bad, r)
    assert worker.dispatch_launch(req(), frame_bytes=65537)['code'] == 'invalid_request'

    # 10. Hard constraints: native mode, missing dispatch_server, stopping
    worker.write_claude_lead({'conductor': False, 'seatsMap': seats})
    assert worker.dispatch_launch(req())['code'] == 'conductor_required'
    worker.write_claude_lead({'conductor': True, 'seatsMap': seats})
    saved_server = worker.dispatch_server
    worker.dispatch_server = None
    assert worker.dispatch_launch(req())['code'] == 'worker_unavailable'
    worker.dispatch_server = saved_server
    worker.stopping = True
    assert worker.dispatch_launch(req())['code'] == 'worker_unavailable'
print('launch OK')
`, [FAKE_DISPATCH]);
  if (out !== null) assert.match(out, /launch OK/);
});

test('dispatch-intervene queues text via stdin (Git and non-Git) and rejects closed, full, oversized, and invalid inputs', t => {
  const out = runPython(t, String.raw`
import json, os, pathlib, runpy, subprocess, sys, tempfile, uuid
from unittest.mock import patch

mod = runpy.run_path(sys.argv[1])
node = sys.argv[2]
fake_src = sys.argv[3]

with tempfile.TemporaryDirectory(prefix='ssh-room-intervene-') as base:
    root = pathlib.Path(base) / 'repo'
    nongit = pathlib.Path(base) / 'nongit'
    outside = pathlib.Path(base) / 'outside'
    for d in (root, nongit, outside): d.mkdir()
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    fake_script = pathlib.Path(base) / 'fake-dispatch.cjs'
    fake_script.write_text(fake_src, encoding='utf-8')
    record = pathlib.Path(base) / 'recorded.json'

    worker = mod['Worker'](lambda _: None)
    worker.initialize({'path': str(root), 'token': 'tok', 'projectId': 'proj'})
    worker.agent_env = dict(os.environ)
    def set_fake(mode):
        worker.dispatch_server = {'command': node, 'args': [str(fake_script), 'mcp'],
            'env': {'PATH': os.environ.get('PATH', ''), 'FAKE_MODE': mode, 'FAKE_RECORD': str(record)}}
    def req(**over):
        base_req = {
            'runId': str(uuid.uuid4()), 'controlId': str(uuid.uuid4()), 'messageId': str(uuid.uuid4()),
            'cwd': str(root), 'text': '请优先看第一段\n第二行\t补充',
        }
        base_req.update(over)
        return base_req

    # 1. Normal path
    set_fake('queued')
    r1 = req()
    assert worker.dispatch_intervene(r1) == {'status': 'queued'}
    seen = json.loads(record.read_text(encoding='utf-8'))
    assert seen['args'] == ['intervene', r1['runId'], '--events', 'jsonl', '--cwd', os.path.realpath(root),
                            '--control-id', r1['controlId'], '--message-id', r1['messageId']], seen
    assert seen['stdin'] == r1['text'], seen

    # 2. Inbox closed / worker ended
    set_fake('closed')
    res_closed = worker.dispatch_intervene(req())
    assert res_closed == {'status': 'rejected', 'reason': 'worker_ended'}, res_closed

    # 3. Inbox full (> 4 MiB)
    set_fake('full')
    res_full = worker.dispatch_intervene(req())
    assert res_full['status'] == 'rejected' and '收件箱已满' in res_full['reason'], res_full

    # 4. Timeout -> unknown
    set_fake('hang')
    with patch.object(mod['Worker'], 'dispatch_intervene', mod['Worker'].dispatch_intervene):
        saved_timeout = mod['Worker'].dispatch_intervene.__globals__['DISPATCH_INTERVENE_TIMEOUT']
        mod['Worker'].dispatch_intervene.__globals__['DISPATCH_INTERVENE_TIMEOUT'] = 0.2
        try:
            res_to = worker.dispatch_intervene(req())
        finally:
            mod['Worker'].dispatch_intervene.__globals__['DISPATCH_INTERVENE_TIMEOUT'] = saved_timeout
    assert res_to == {'status': 'unknown', 'reason': 'timeout'}, res_to

    # 5. Non-Git directory now succeeds and injects AGENTRIX_STANDALONE_TEAM_ROOT
    set_fake('queued')
    worker.initialize({'path': str(nongit), 'token': 'tok', 'projectId': 'proj'})
    res_ng = worker.dispatch_intervene(req(cwd=str(nongit)))
    assert res_ng == {'status': 'queued'}, res_ng
    seen_ng = json.loads(record.read_text(encoding='utf-8'))
    assert seen_ng['standaloneRoot'] == os.path.realpath(nongit), seen_ng

    # 6. Invalid parameters, cwd outside root, frame > 32 KiB, worker unavailable
    worker.initialize({'path': str(root), 'token': 'tok', 'projectId': 'proj'})
    for bad, expected in (
        (req(runId='bad'), 'invalid_run_id'),
        (req(controlId='bad'), 'invalid_control_id'),
        (req(messageId='bad'), 'invalid_message_id'),
        (req(text=''), 'invalid_text'),
        (req(text='   \n\t '), 'invalid_text'),
        (req(text='x' * 4001), 'invalid_text'),
        (req(text='bad\x00text'), 'invalid_text'),
        (req(text='bad\x07bell'), 'invalid_text'),
        (req(cwd='relative'), 'invalid_cwd'),
        (req(cwd=str(outside)), 'invalid_cwd'),
        (req(cwd=str(root / 'missing')), 'invalid_cwd'),
    ):
        res = worker.dispatch_intervene(bad)
        assert res == {'status': 'rejected', 'reason': expected}, (bad, res)
    assert worker.dispatch_intervene(req(), frame_bytes=32769) == {'status': 'rejected', 'reason': 'request_too_large'}
    worker.dispatch_server = None
    assert worker.dispatch_intervene(req()) == {'status': 'rejected', 'reason': 'worker_unavailable'}
print('intervene OK')
`, [FAKE_DISPATCH]);
  if (out !== null) assert.match(out, /intervene OK/);
});

test('dispatch-writers lists live writers, skips corrupt/dead/readonly entries, bounds output, and keeps channel open on bad requests', t => {
  const out = runPython(t, String.raw`
import json, os, pathlib, queue, runpy, subprocess, sys, tempfile, threading, time, uuid
from unittest.mock import patch

mod = runpy.run_path(sys.argv[1])

with tempfile.TemporaryDirectory(prefix='ssh-room-writers-') as base:
    root = pathlib.Path(base) / 'repo'
    nongit = pathlib.Path(base) / 'nongit'
    outside = pathlib.Path(base) / 'outside'
    for d in (root, nongit, outside): d.mkdir()
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    board = root / '.git' / 'agentrix' / 'board'
    board.mkdir(parents=True)

    live_w1 = str(uuid.uuid4())
    live_w2 = str(uuid.uuid4())
    live_empty_seat = str(uuid.uuid4())
    live_empty_legacy = str(uuid.uuid4())
    dead_w = str(uuid.uuid4())
    ro_w = str(uuid.uuid4())
    legacy_ro = str(uuid.uuid4())
    corrupt_w = str(uuid.uuid4())

    def write_board(rid, data):
        (board / (rid + '.json')).write_text(json.dumps(data), encoding='utf-8')

    write_board(live_w1, {'format': 'agentrix.board', 'version': 1, 'id': live_w1, 'pid': 101, 'title': '后端改动', 'role': '执行',
                          'agent': 'claude', 'model': 'opus', 'cwd': str(root), 'allow': ['**'], 'readOnly': False, 'startedAt': 1, 'seat': 'backend'})
    write_board(live_w2, {'id': live_w2, 'pid': 102, 'title': '旧格式写者', 'role': '执行', 'allow': ['a.js']})
    write_board(live_empty_seat, {'format': 'agentrix.board', 'version': 1, 'id': live_empty_seat, 'pid': 106, 'title': '  \t ', 'role': '执行',
                                  'agent': 'claude', 'model': 'opus', 'cwd': str(root), 'allow': ['**'], 'readOnly': False, 'startedAt': 4, 'seat': 'frontend'})
    write_board(live_empty_legacy, {'id': live_empty_legacy, 'pid': 107, 'title': '', 'role': '执行', 'allow': ['b.js']})
    write_board(dead_w, {'format': 'agentrix.board', 'version': 1, 'id': dead_w, 'pid': 103, 'title': '死进程', 'role': '执行',
                         'agent': 'codex', 'model': 'gpt', 'cwd': str(root), 'allow': ['**'], 'readOnly': False, 'startedAt': 2, 'seat': 'backend'})
    write_board(ro_w, {'format': 'agentrix.board', 'version': 1, 'id': ro_w, 'pid': 104, 'title': '只读调查', 'role': '调查',
                       'agent': 'codex', 'model': 'gpt', 'cwd': str(root), 'allow': [], 'readOnly': True, 'startedAt': 3, 'seat': 'architect'})
    write_board(legacy_ro, {'id': legacy_ro, 'pid': 105, 'title': '审查角色', 'role': '审查', 'allow': []})
    (board / (corrupt_w + '.json')).write_text('{not valid json', encoding='utf-8')
    (board / 'not-a-uuid.json').write_text('{}', encoding='utf-8')

    worker = mod['Worker'](lambda _: None)
    worker.initialize({'path': str(root), 'token': 'tok', 'projectId': 'proj'})
    alive_map = {101: True, 102: True, 103: False, 104: True, 105: True, 106: True, 107: True}
    with patch.dict(worker.dispatch_writers.__func__.__globals__, process_alive=lambda pid: alive_map.get(pid, True)):
        result = worker.dispatch_writers(str(root))
        assert result['git'] is True, result
        by_id = {w['id']: w for w in result['writers']}
        assert set(by_id) == {live_w1, live_w2, live_empty_seat, live_empty_legacy}, by_id
        assert by_id[live_w1] == {'id': live_w1, 'seat': 'backend', 'title': '后端改动'}
        assert by_id[live_w2] == {'id': live_w2, 'seat': None, 'title': '旧格式写者'}
        assert by_id[live_empty_seat] == {'id': live_empty_seat, 'seat': 'frontend', 'title': 'frontend'}
        assert by_id[live_empty_legacy] == {'id': live_empty_legacy, 'seat': None, 'title': live_empty_legacy}

        # Cap at 32 entries and 16 KiB response
        for i in range(40):
            rid = str(uuid.uuid4())
            write_board(rid, {'format': 'agentrix.board', 'version': 1, 'id': rid, 'pid': 200 + i, 'title': 'T' * 50,
                              'role': '执行', 'agent': 'claude', 'model': 'opus', 'cwd': str(root), 'allow': ['**'], 'readOnly': False, 'startedAt': i})
        bounded = worker.dispatch_writers(str(root))
        assert len(bounded['writers']) == 32, len(bounded['writers'])
        assert len(json.dumps(bounded, ensure_ascii=True)) <= 16384

    # Non-git folder
    worker.initialize({'path': str(nongit), 'token': 'tok', 'projectId': 'proj'})
    assert worker.dispatch_writers(str(nongit)) == {'git': False, 'writers': []}

    # Channel serve() test: invalid/oversized new ops never disconnect the channel
    lines, written, channels, arrived = queue.Queue(), [], {}, threading.Condition()
    def send(msg): lines.put((json.dumps({'channel': 1, **msg}) + '\n').encode('utf-8'))
    def write(message):
        with arrived:
            written.append(message)
            arrived.notify_all()
    def wait_for(pred):
        with arrived:
            if not arrived.wait_for(lambda: any(pred(m) for m in written), timeout=5):
                raise AssertionError(f'missing message in {written!r}')
            return next(m for m in written if pred(m))

    with patch.object(mod['Worker'], 'spawn_terminal', lambda self, c, r, n: None):
        t = threading.Thread(target=mod['serve'], args=(lambda _n: lines.get(), write, channels), daemon=True)
        t.start()
        send({'op': 'open', 'path': str(root), 'token': 'tok', 'projectId': 'proj'})
        wait_for(lambda m: m['type'] == 'ready')
        # Oversized dispatch-writers (>8KiB), outside-root dispatch-writers, oversized dispatch-launch (>64KiB), oversized dispatch-intervene (>32KiB)
        send({'op': 'dispatch-writers', 'id': 10, 'cwd': str(root), 'pad': 'x' * 9000})
        r10 = wait_for(lambda m: m.get('id') == 10)
        assert r10['ok'] is False, r10
        send({'op': 'dispatch-writers', 'id': 11, 'cwd': str(outside)})
        r11 = wait_for(lambda m: m.get('id') == 11)
        assert r11['ok'] is False, r11
        send({'op': 'dispatch-launch', 'id': 12, 'pad': 'x' * 70000})
        r12 = wait_for(lambda m: m.get('id') == 12)
        assert r12['ok'] is True and r12['value']['status'] == 'failed' and r12['value']['code'] == 'invalid_request', r12
        send({'op': 'dispatch-intervene', 'id': 13, 'pad': 'x' * 35000})
        r13 = wait_for(lambda m: m.get('id') == 13)
        assert r13['ok'] is True and r13['value'] == {'status': 'rejected', 'reason': 'request_too_large'}, r13
        # Channel is still alive and serves normal requests afterwards
        send({'op': 'directory', 'id': 14, 'path': ''})
        r14 = wait_for(lambda m: m.get('id') == 14)
        assert r14['ok'] is True, r14
        send({'op': 'shutdown'})
        lines.put(b'')
        t.join(timeout=5)
print('writers+channel OK')
`);
  if (out !== null) assert.match(out, /writers\+channel OK/);
});

test('POSIX outbox replays room-message frames alongside dispatch frames and lazy conductor switch installs dispatch', {
  skip: process.platform === 'win32' && 'requires POSIX descriptor-relative outbox and Unix sockets',
}, t => {
  const integration = path.join(__dirname, '../integration');
  const { runtimeFiles, dispatchCompanions } = require('../integration/dispatch.cjs');
  const payload = {
    dispatchHelper: fs.readFileSync(path.join(integration, 'dispatch.cjs'), 'utf8'),
    dispatchModules: runtimeFiles(),
    dispatchCompanions: Object.fromEntries(dispatchCompanions.map(name => [name, fs.readFileSync(path.join(integration, name), 'utf8')])),
  };
  const script = String.raw`
import hashlib, hmac, json, os, pathlib, runpy, sys, tempfile, uuid
from unittest.mock import patch

mod = runpy.run_path(sys.argv[1])
node = sys.argv[2]
payload = json.load(sys.stdin)

with tempfile.TemporaryDirectory(prefix='ssh-room-posix-') as home, patch.dict(os.environ, HOME=os.environ.get('HOME', '')):
    os.environ['HOME'] = home
    login_path = os.path.dirname(node) + os.pathsep + os.environ['PATH']
    messages = []
    channel = mod['Channel'](1, messages.append)
    worker = channel.worker
    try:
        lookup = {'AGENTRIX_NODE': node, 'AGENTRIX_PATH': login_path}
        config = dict(payload, path=home, projectId='proj', token='tok', native=True, claudeLead={'conductor': False, 'seatsMap': {}})
        with patch.dict(worker.install_dispatch.__func__.__globals__, login_tools=lambda _: lookup):
            channel.open(config)
            assert worker.dispatch_server is None, 'native mode open without reading note skips install_dispatch'
            channel.receive({'op': 'claude-lead', 'id': 2, 'claudeLead': {'conductor': True, 'seatsMap': {'backend': {'model': 'opus', 'effort': 'high', 'access': 'all'}}}})
            assert messages[-1]['ok'] is True and worker.dispatch_server is not None, messages
            assert worker.dispatch_replay_started is True

        # Outbox replays room-message frames until acknowledged
        events = []
        worker.emit = events.append
        run_id = str(uuid.uuid4())
        folder = pathlib.Path(worker.dispatch_outbox(), run_id)
        folder.mkdir(parents=True)
        key = worker.token.encode('utf-8')
        key_id = hashlib.sha256(key).hexdigest()
        def sign(seq, kind, extra=None):
            body = dict(id=run_id, type=kind, seq=seq, version=1, projectId=worker.project_id, keyId=key_id, **(extra or {}))
            raw = json.dumps(body, sort_keys=True, separators=(',', ':')).encode('utf-8')
            return dict(body, mac=hmac.new(key, raw, hashlib.sha256).hexdigest())
        (folder / '1.json').write_text(json.dumps(sign(1, 'room-message', {'runId': run_id, 'messageId': str(uuid.uuid4()), 'kind': 'owner-reply', 'text': 'hi'})), encoding='utf-8')
        (folder / '2.json').write_text(json.dumps(sign(2, 'dispatch-end')), encoding='utf-8')
        (folder / '3.json').write_text(json.dumps(sign(3, 'shell-prompt')), encoding='utf-8')
        worker.replay_dispatch()
        assert [e['event']['type'] for e in events] == ['room-message', 'dispatch-end'], events
        worker.ack_dispatch(sign(1, 'dispatch-ack'))
        assert not (folder / '1.json').exists() and (folder / '2.json').exists()
    finally:
        channel.close()
print('posix OK')
`;
  const result = spawnSync('python3', ['-B', '-c', script, WORKER_PATH, process.execPath], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 40_000,
  });
  if (result.error?.code === 'ENOENT') { t.skip('Python missing'); return; }
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
  assert.match(result.stdout, /posix OK/);
});

test('POSIX dispatch-launch timeout kills an already-detached process group and grandchild before cleaning up', {
  skip: process.platform === 'win32' && 'requires POSIX sessions and /proc process tree reaping',
}, t => {
  const launcherSrc = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const argValue = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const runId = argValue('--run-id');
const cwd = argValue('--cwd');
const detachedCode = [
  "const fs = require('node:fs'), { spawn } = require('node:child_process');",
  "const leaf = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });",
  "fs.writeFileSync(process.env.PIDS_FILE, JSON.stringify({ helper: process.pid, leaf: leaf.pid }));",
  "setTimeout(() => {}, 60000);",
].join('');
const midCode = [
  "const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');",
  "const helper = spawn(process.execPath, ['-e', process.env.DETACHED_CODE], { detached: true, stdio: 'ignore', env: process.env });",
  "helper.unref();",
  "fs.mkdirSync(process.env.RECEIPT_DIR, { recursive: true });",
  "fs.writeFileSync(path.join(process.env.RECEIPT_DIR, process.env.RUN_ID + '.json'), JSON.stringify({",
  "  version: 2, format: 'agentrix.detached-run', id: process.env.RUN_ID, argv: [], source: 'dispatch',",
  "  cwd: process.env.RUN_CWD, out: process.env.RUN_OUT, createdAt: Date.now(), helperPid: helper.pid, activity: {}",
  "}), { mode: 0o600 });",
  "const end = Date.now() + 5000; while (!fs.existsSync(process.env.PIDS_FILE) && Date.now() < end) {}",
].join('');
spawnSync(process.execPath, ['-e', midCode], {
  env: { ...process.env, DETACHED_CODE: detachedCode, RUN_ID: runId, RUN_CWD: cwd, RUN_OUT: argValue('--out') },
  stdio: 'ignore',
});
setTimeout(() => {}, 60000);
`;
  const script = String.raw`
import json, os, pathlib, runpy, signal, subprocess, sys, tempfile, time, uuid

mod = runpy.run_path(sys.argv[1])
node = sys.argv[2]
launcher_src = sys.argv[3]

with tempfile.TemporaryDirectory(prefix='ssh-room-timeout-') as base:
    root, temp = pathlib.Path(base) / 'repo', pathlib.Path(base) / 'temp'
    root.mkdir(); temp.mkdir()
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    launcher = pathlib.Path(base) / 'hang-launcher.cjs'
    launcher.write_text(launcher_src, encoding='utf-8')
    pids_file, receipt_dir = pathlib.Path(base) / 'pids.json', root / '.git' / 'agentrix' / 'detached'
    worker = mod['Worker'](lambda _: None)
    worker.initialize({'path': str(root), 'token': 'tok', 'projectId': 'proj'})
    worker.temp, worker.agent_env = str(temp), dict(os.environ)
    worker.write_claude_lead({'conductor': True, 'seatsMap': {'backend': {'model': 'claude-opus-5-5', 'effort': 'high', 'access': 'all'}}})
    worker.dispatch_server = {'command': node, 'args': [str(launcher), 'mcp'],
        'env': {'PATH': os.environ.get('PATH', ''), 'PIDS_FILE': str(pids_file), 'RECEIPT_DIR': str(receipt_dir)}}
    run_id = str(uuid.uuid4())
    g = worker.dispatch_launch.__func__.__globals__
    saved = g['DISPATCH_LAUNCH_TIMEOUT']
    g['DISPATCH_LAUNCH_TIMEOUT'] = 1.5
    try:
        res = worker.dispatch_launch({
            'runId': run_id, 'messageId': str(uuid.uuid4()), 'seat': 'backend', 'agent': 'claude',
            'title': '后端 · 超时测试', 'text': 'hello', 'readOnly': False, 'cwd': str(root),
        })
    finally:
        g['DISPATCH_LAUNCH_TIMEOUT'] = saved
    assert res['status'] == 'failed' and res['code'] == 'timeout' and res['reason'], res
    assert run_id not in worker.launched_runs and not (temp / 'room-runs' / run_id).exists()
    pids = json.loads(pids_file.read_text(encoding='utf-8'))
    try:
        # A detached process is no child of this one, so nothing signals its end: poll until none is alive, within a bound.
        deadline, alive = time.monotonic() + 3.0, lambda: any(mod['process_alive'](pid) is True for pid in pids.values())
        while (time.monotonic() < deadline and alive()): time.sleep(0.05)
        assert not any(mod['process_alive'](pid) is True for pid in pids.values()), ('orphaned detached process left alive', pids)
    finally:
        for pid in pids.values():
            try: os.kill(pid, signal.SIGKILL)
            except OSError: pass
print('posix timeout OK')
`;
  const result = spawnSync('python3', ['-B', '-c', script, WORKER_PATH, process.execPath, launcherSrc], {
    encoding: 'utf8', timeout: 30_000,
  });
  if (result.error?.code === 'ENOENT') { t.skip('Python missing'); return; }
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
  assert.match(result.stdout, /posix timeout OK/);
});

test('room-image upload enforces magic, quota, TTL, cleanup, and stages images for launch and intervene', t => {
  const out = runPython(t, String.raw`
import base64, errno, json, os, pathlib, runpy, shutil, subprocess, sys, tempfile, time, uuid
from unittest.mock import patch

mod = runpy.run_path(sys.argv[1])
node = sys.argv[2]
fake_src = sys.argv[3]
PNG = b'\x89PNG\r\n\x1a\n' + b'\x00' * 32
JPG = b'\xff\xd8\xff\xe0' + b'\x00' * 32
WEBP = b'RIFF\x24\x00\x00\x00WEBP' + b'\x00' * 32

with tempfile.TemporaryDirectory(prefix='ssh-room-img-') as base:
    root = pathlib.Path(base) / 'repo'
    nongit = pathlib.Path(base) / 'nongit'
    temp = pathlib.Path(tempfile.mkdtemp(prefix='agentrix-'))
    try:
        root.mkdir(); nongit.mkdir()
        subprocess.run(['git', 'init', '-q', str(root)], check=True)
        fake_script = pathlib.Path(base) / 'fake-dispatch.cjs'
        fake_script.write_text(fake_src, encoding='utf-8')
        record = pathlib.Path(base) / 'recorded.json'

        worker = mod['Worker'](lambda _: None)
        worker.initialize({'path': str(root), 'token': 'tok', 'projectId': 'proj'})
        worker.temp = str(temp)
        worker.agent_env = dict(os.environ)
        seats = {
            'backend': {'model': 'claude-opus-5-5', 'effort': 'high', 'access': 'all'},
            'architect': {'model': 'gpt-6.2', 'effort': 'high', 'access': 'read'},
            'frontend': {'model': 'agy:gemini-3-pro', 'effort': 'medium', 'access': 'scoped'},
        }
        worker.write_claude_lead({'conductor': True, 'seatsMap': seats})
        def set_fake(mode):
            worker.dispatch_server = {'command': node, 'args': [str(fake_script), 'mcp'],
                'env': {'PATH': os.environ.get('PATH', ''), 'FAKE_MODE': mode, 'FAKE_RECORD': str(record)}}
        set_fake('start')

        def upload_img(ext, data):
            started = worker.start_room_image(ext, len(data))
            tid = started['id']
            for off in range(0, len(data), 256 * 1024):
                chunk = base64.b64encode(data[off:off + 256 * 1024]).decode('ascii')
                worker.upload_chunk(tid, off, chunk)
            return worker.finish_upload(tid)

        # 1. Legal PNG / JPEG / WebP uploads return opaque {imageId, mimeType, size} with no path
        u_png = upload_img('png', PNG)
        u_jpg = upload_img('jpg', JPG)
        u_webp = upload_img('webp', WEBP)
        assert set(u_png) == {'imageId', 'mimeType', 'size'} and 'path' not in u_png, u_png
        assert u_png['mimeType'] == 'image/png' and u_jpg['mimeType'] == 'image/jpeg' and u_webp['mimeType'] == 'image/webp'

        # 2. Invalid extension, size, magic mismatch (temp cleaned), cancel
        for bad_ext in ('gif', 'svg', 'bmp', '../png', None):
            try: worker.start_room_image(bad_ext, 10); assert False
            except ValueError as e: assert 'PNG' in str(e)
        for bad_size in (0, -1, '10', 4 * 1024 * 1024 + 1):
            try: worker.start_room_image('png', bad_size); assert False
            except ValueError: pass
        bad_tid = worker.start_room_image('png', len(JPG))['id']
        worker.upload_chunk(bad_tid, 0, base64.b64encode(JPG).decode('ascii'))
        try: worker.finish_upload(bad_tid); assert False
        except ValueError as e: assert 'PNG' in str(e)
        assert bad_tid not in worker.uploads
        img_dir = temp / 'room-images'
        assert not [p for p in img_dir.iterdir() if p.name.startswith('.agentrix-upload-')]
        cancel_tid = worker.start_room_image('png', len(PNG))['id']
        worker.cancel_upload(cancel_tid)
        assert cancel_tid not in worker.uploads

        # 3. Launch Codex & agy reusing same imageIds (multi-target) + EXDEV fallback copy + resume_unavailable reuse
        def lreq(**over):
            d = {'runId': str(uuid.uuid4()), 'messageId': str(uuid.uuid4()), 'seat': 'architect', 'agent': 'codex',
                 'title': '架构师', 'text': '看图', 'readOnly': True, 'cwd': str(root)}
            d.update(over); return d
        r_codex = lreq(imageIds=[u_png['imageId'], u_jpg['imageId']])
        assert worker.dispatch_launch(r_codex)['status'] == 'started'
        seen = json.loads(record.read_text(encoding='utf-8'))
        assert seen['imagesFile'].endswith('room-images.json')
        assert len(seen['imagesManifest']['imageFiles']) == 2
        assert seen['imagesManifest']['imageFiles'][0].endswith(os.path.join('images', '0.png'))
        assert pathlib.Path(seen['imagesManifest']['imageFiles'][1]).read_bytes() == JPG

        # Fallback copy when os.link raises EXDEV
        real_link = os.link
        def fail_exdev(src, dst, *a, **kw):
            if os.path.basename(os.path.dirname(dst)) == 'images': raise OSError(errno.EXDEV, 'cross-device')
            return real_link(src, dst, *a, **kw)
        with patch.object(mod['os'], 'link', side_effect=fail_exdev):
            r_agy = lreq(seat='frontend', agent='agy', imageIds=[u_png['imageId'], u_webp['imageId']])
            assert worker.dispatch_launch(r_agy)['status'] == 'started'
            seen_agy = json.loads(record.read_text(encoding='utf-8'))
            assert pathlib.Path(seen_agy['imagesManifest']['imageFiles'][1]).read_bytes() == WEBP

        # resume_unavailable cleans run_dir but keeps source room-images for fallback relaunch
        set_fake('resume_missing')
        r_fail = lreq(resume='sess-old', imageIds=[u_png['imageId']])
        assert worker.dispatch_launch(r_fail)['status'] == 'resume_unavailable'
        assert not (temp / 'room-runs' / r_fail['runId']).exists()
        set_fake('start')
        assert worker.dispatch_launch(lreq(imageIds=[u_png['imageId']]))['status'] == 'started'

        # 4. Launch Claude with brokerImageRef === runId
        r_claude = lreq(seat='backend', agent='claude', readOnly=False)
        r_claude['brokerImageRef'] = r_claude['runId']
        assert worker.dispatch_launch(r_claude)['status'] == 'started'
        seen_c = json.loads(record.read_text(encoding='utf-8'))
        assert seen_c['imagesManifest'] == {'brokerImageRef': r_claude['runId']}, seen_c
        assert not (temp / 'room-runs' / r_claude['runId'] / 'images').exists()

        # 5. Launch hard rejections: >4 images, empty, total >4MiB, agent mismatch, mutual exclusion, missing/expired
        assert worker.dispatch_launch(lreq(imageIds=[u_png['imageId']] * 5))['code'] == 'too_many_images'
        assert worker.dispatch_launch(lreq(imageIds=[]))['code'] == 'invalid_request'
        assert worker.dispatch_launch(lreq(seat='backend', agent='claude', imageIds=[u_png['imageId']]))['code'] == 'invalid_request'
        r_bad_ref = lreq(brokerImageRef=str(uuid.uuid4()))
        assert worker.dispatch_launch(r_bad_ref)['code'] == 'invalid_request'
        r_mismatch_ref = lreq(seat='backend', agent='claude', brokerImageRef=str(uuid.uuid4()))
        assert worker.dispatch_launch(r_mismatch_ref)['code'] == 'invalid_request'
        r_both = lreq(seat='backend', agent='claude', imageIds=[u_png['imageId']])
        r_both['brokerImageRef'] = r_both['runId']
        assert worker.dispatch_launch(r_both)['code'] == 'invalid_request'
        assert worker.dispatch_launch(lreq(imageIds=[str(uuid.uuid4())]))['code'] == 'image_unavailable'
        big_png = b'\x89PNG\r\n\x1a\n' + b'\x00' * (2 * 1024 * 1024 + 100)
        u_big1 = upload_img('png', big_png)
        u_big2 = upload_img('png', big_png)
        assert worker.dispatch_launch(lreq(imageIds=[u_big1['imageId'], u_big2['imageId']]))['code'] == 'image_too_large'

        # TTL expiry (5 min) rejects expired image and prunes it on next upload
        exp_file = img_dir / (u_webp['imageId'] + '.webp')
        old_time = time.time() - 400
        os.utime(exp_file, (old_time, old_time))
        assert worker.dispatch_launch(lreq(imageIds=[u_webp['imageId']]))['code'] == 'image_unavailable'
        assert not exp_file.exists()

        # Post-upload tampered magic header returns invalid_image_type (not invalid_image)
        u_tamper = upload_img('png', PNG)
        tamper_file = img_dir / (u_tamper['imageId'] + '.png')
        tamper_file.write_bytes(b'NOT_A_PNG_AT_ALL')
        assert worker.dispatch_launch(lreq(imageIds=[u_tamper['imageId']]))['code'] == 'invalid_image_type'
        tamper_file.unlink()

        # 6. dispatch-intervene with imageIds (Git, idempotent duplicate controlId, rejected cleanup, 24h orphan sweep) & brokerImageRef
        set_fake('queued')
        def ireq(**over):
            d = {'runId': str(uuid.uuid4()), 'controlId': str(uuid.uuid4()), 'messageId': str(uuid.uuid4()),
                 'cwd': str(root), 'text': '看这张图'}
            d.update(over); return d
        orphan = root / '.git' / 'agentrix' / 'room-images' / str(uuid.uuid4())
        orphan.mkdir(parents=True)
        (orphan / '0.png').write_bytes(PNG)
        os.utime(orphan, (time.time() - 90000, time.time() - 90000))
        i1 = ireq(imageIds=[u_png['imageId']])
        assert worker.dispatch_intervene(i1) == {'status': 'queued'}
        assert not orphan.exists(), '24h orphan swept'
        seen_i1 = json.loads(record.read_text(encoding='utf-8'))
        assert '--json-stdin' in seen_i1['args']
        payload_i1 = json.loads(seen_i1['stdin'])
        assert payload_i1['text'] == i1['text'] and len(payload_i1['imageFiles']) == 1
        assert pathlib.Path(payload_i1['imageFiles'][0]).read_bytes() == PNG
        # Duplicate controlId retry reuses existing staged directory
        assert worker.dispatch_intervene(i1) == {'status': 'queued'}
        # Rejected intervene removes newly staged directory
        set_fake('closed')
        i_rej = ireq(imageIds=[u_png['imageId']])
        assert worker.dispatch_intervene(i_rej)['status'] == 'rejected'
        assert not (root / '.git' / 'agentrix' / 'room-images' / i_rej['controlId']).exists()
        # brokerImageRef === controlId
        set_fake('queued')
        i_ref = ireq()
        i_ref['brokerImageRef'] = i_ref['controlId']
        assert worker.dispatch_intervene(i_ref) == {'status': 'queued'}
        seen_ref = json.loads(record.read_text(encoding='utf-8'))
        assert '--json-stdin' in seen_ref['args']
        assert json.loads(seen_ref['stdin']) == {'text': i_ref['text'], 'brokerImageRef': i_ref['controlId']}
        # Intervene image rejections
        assert worker.dispatch_intervene(ireq(imageIds=[u_png['imageId']] * 5)) == {'status': 'rejected', 'reason': 'too_many_images'}
        assert worker.dispatch_intervene(ireq(imageIds=[u_big1['imageId'], u_big2['imageId']])) == {'status': 'rejected', 'reason': 'image_too_large'}
        assert worker.dispatch_intervene(ireq(brokerImageRef=str(uuid.uuid4()))) == {'status': 'rejected', 'reason': 'invalid_broker_image_ref'}
        i_both = ireq(imageIds=[u_png['imageId']])
        i_both['brokerImageRef'] = i_both['controlId']
        assert worker.dispatch_intervene(i_both) == {'status': 'rejected', 'reason': 'invalid_images'}

        # 7. Quota limit (64 files) and Worker.stop() cleanup
        with patch.dict(worker.start_room_image.__func__.__globals__, ROOM_IMAGE_QUOTA_FILES=5):
            # Already 4 files stored (u_png, u_jpg, u_big1, u_big2); 1 more fits, 2nd fails quota
            u_fifth = upload_img('png', PNG)
            try: worker.start_room_image('png', len(PNG)); assert False
            except ValueError as e: assert '满' in str(e)
        worker.stop()
        assert not temp.exists(), 'Worker.stop() removes temp/room-images'
    finally:
        shutil.rmtree(temp, ignore_errors=True)
print('room images OK')
`, [FAKE_DISPATCH]);
  if (out !== null) assert.match(out, /room images OK/);
});

test('non-Git standalone team supports writers, dispatch-run, mid-run git init merge, peerAsk launch, and split thread pools', t => {
  const out = runPython(t, String.raw`
import json, os, pathlib, queue, runpy, shutil, subprocess, sys, tempfile, threading, time, uuid
from unittest.mock import patch

mod = runpy.run_path(sys.argv[1])
node = sys.argv[2]
fake_src = sys.argv[3]

with tempfile.TemporaryDirectory(prefix='ssh-room-p2-') as base:
    nongit = pathlib.Path(base) / 'nongit'
    sub = nongit / 'sub'
    temp = pathlib.Path(base) / 'temp'
    for d in (sub, temp): d.mkdir(parents=True)
    fake_script = pathlib.Path(base) / 'fake-dispatch.cjs'
    fake_script.write_text(fake_src, encoding='utf-8')
    record = pathlib.Path(base) / 'recorded.json'

    worker = mod['Worker'](lambda _: None)
    worker.initialize({'path': str(nongit), 'token': 'tok', 'projectId': 'proj'})
    worker.temp = str(temp)
    worker.agent_env = dict(os.environ)
    seats = {
        'backend': {'model': 'claude-opus-5-5', 'effort': 'high', 'access': 'all'},
        'architect': {'model': 'gpt-6.2', 'effort': 'high', 'access': 'read'},
    }
    worker.write_claude_lead({'conductor': True, 'seatsMap': seats})
    worker.dispatch_server = {'command': node, 'args': [str(fake_script), 'mcp'],
        'env': {'PATH': os.environ.get('PATH', ''), 'FAKE_MODE': 'start', 'FAKE_RECORD': str(record)}}

    # 1. Standalone team directory: writers + dispatch-run from subdir + mid-run git init merge & dedup
    standalone = pathlib.Path(worker.standalone_team_dir(create=True))
    try:
        s_board = standalone / 'board'
        s_detached = standalone / 'detached'
        s_board.mkdir(parents=True, exist_ok=True)
        s_detached.mkdir(parents=True, exist_ok=True)
        w1 = str(uuid.uuid4())
        (s_board / (w1 + '.json')).write_text(json.dumps({
            'format': 'agentrix.board', 'version': 1, 'id': w1, 'pid': 201, 'title': '非Git写者', 'role': '执行',
            'agent': 'claude', 'model': 'opus', 'cwd': str(sub), 'allow': ['**'], 'readOnly': False, 'startedAt': 1, 'seat': 'backend',
        }), encoding='utf-8')
        (s_detached / (w1 + '.json')).write_text(json.dumps({
            'version': 2, 'format': 'agentrix.detached-run', 'id': w1, 'argv': [], 'source': 'dispatch',
            'cwd': str(sub), 'out': 'x', 'createdAt': 1, 'helperPid': 999, 'activity': {},
        }), encoding='utf-8')
        with patch.dict(worker.dispatch_writers.__func__.__globals__, process_alive=lambda pid: pid in (201, 202)):
            wr = worker.dispatch_writers(str(sub))
            assert wr == {'git': False, 'writers': [{'id': w1, 'seat': 'backend', 'title': '非Git写者'}]}, wr
            run_info = worker.dispatch_run(w1, str(sub))
            assert run_info['alive'] is True, run_info

            # Mid-run git init: Git board has w2 + duplicate w1; dispatch_writers merges & deduplicates; dispatch_run falls back to standalone
            subprocess.run(['git', 'init', '-q', str(nongit)], check=True)
            g_board = nongit / '.git' / 'agentrix' / 'board'
            g_board.mkdir(parents=True)
            w2 = str(uuid.uuid4())
            for wid, pid, title in ((w1, 201, 'Git侧同ID'), (w2, 202, '新Git写者')):
                (g_board / (wid + '.json')).write_text(json.dumps({
                    'format': 'agentrix.board', 'version': 1, 'id': wid, 'pid': pid, 'title': title, 'role': '执行',
                    'agent': 'claude', 'model': 'opus', 'cwd': str(nongit), 'allow': ['**'], 'readOnly': False, 'startedAt': 2, 'seat': 'backend',
                }), encoding='utf-8')
            merged = worker.dispatch_writers(str(nongit))
            assert merged['git'] is True and len(merged['writers']) == 2, merged
            by_id = {w['id']: w for w in merged['writers']}
            assert set(by_id) == {w1, w2} and by_id[w1]['title'] == 'Git侧同ID'
            assert worker.dispatch_run(w1, str(sub))['alive'] is True
    finally:
        shutil.rmtree(standalone, ignore_errors=True)

    # 2. peerAsk launch: valid sets AGENTRIX_ROOM_PEER_ASK & clears AGENTRIX_ROOM_OWNER_MESSAGE_ID
    ask_id, asker_run = str(uuid.uuid4()), str(uuid.uuid4())
    peer_ask = {'id': ask_id, 'runId': asker_run, 'seat': 'backend', 'taskId': 'task-123'}
    def preq(**over):
        d = {'runId': str(uuid.uuid4()), 'messageId': ask_id, 'seat': 'architect', 'agent': 'codex',
             'title': '架构师 · 回答同事', 'text': '同事提问', 'readOnly': True, 'cwd': str(nongit), 'resume': None, 'peerAsk': peer_ask}
        d.update(over); return d
    worker.agent_env['AGENTRIX_ROOM_OWNER_MESSAGE_ID'] = 'stale-owner-id'
    p1 = preq()
    assert worker.dispatch_launch(p1) == {'status': 'started', 'runId': p1['runId']}
    seen_p = json.loads(record.read_text(encoding='utf-8'))
    assert seen_p['ownerMessageId'] is None, seen_p
    assert json.loads(seen_p['peerAsk']) == peer_ask, seen_p
    assert seen_p['standaloneRoot'] == os.path.realpath(nongit)
    # Duplicate runId rejected
    assert worker.dispatch_launch(preq(runId=p1['runId']))['code'] == 'duplicate_run'
    # Hard rejections: readOnly=False, resume, images, id!=messageId, self seat, bad taskId/fields
    assert worker.dispatch_launch(preq(seat='backend', agent='claude', readOnly=False, peerAsk={**peer_ask, 'seat': 'architect'}))['code'] == 'read_only_required'
    for bad in (
        preq(resume='sess-1'),
        preq(imageIds=[str(uuid.uuid4())]),
        preq(seat='backend', agent='claude', brokerImageRef=str(uuid.uuid4())),
        preq(messageId=str(uuid.uuid4())),
        preq(peerAsk={**peer_ask, 'seat': 'architect'}),
        preq(peerAsk={**peer_ask, 'taskId': ''}),
        preq(peerAsk={**peer_ask, 'taskId': 'x' * 161}),
        preq(peerAsk={**peer_ask, 'taskId': 'bad\nline'}),
        preq(peerAsk={**peer_ask, 'extra': 1}),
    ):
        res_bad = worker.dispatch_launch(bad)
        assert res_bad['status'] == 'failed' and res_bad['code'] == 'invalid_request', (bad, res_bad)

    # 3. Split thread pools: 4 blocked dispatch-launch calls do NOT starve requests pool (real-paths / directory)
    written, arrived = [], threading.Condition()
    def write(message):
        with arrived:
            written.append(message)
            arrived.notify_all()
    channel = mod['Channel'](1, write)
    try:
        assert channel.dispatch_pool._max_workers == 4
        assert channel.requests._max_workers == 8
        channel.worker.initialize({'path': str(nongit), 'token': 'tok', 'projectId': 'proj'})
        entered = threading.Barrier(4, timeout=5)
        release = threading.Event()
        def slow_launch(req, wire_bytes=None):
            entered.wait()
            release.wait(timeout=5)
            return {'status': 'failed', 'code': 'timeout', 'reason': 'blocked'}
        channel.worker.dispatch_launch = slow_launch
        for i in range(4):
            channel.receive({'op': 'dispatch-launch', 'id': 100 + i})
        # With all 4 dispatch_pool workers held, the requests pool still answers both.
        channel.receive({'op': 'real-paths', 'id': 200, 'paths': [str(nongit)]})
        channel.receive({'op': 'directory', 'id': 201, 'path': ''})
        with arrived: arrived.wait_for(lambda: {200, 201} <= {m.get('id') for m in written}, timeout=3)
        assert {200, 201} <= {m.get('id') for m in written}, f'requests pool starved: {written!r}'
        release.set()
    finally:
        channel.close()
print('phase2 OK')
`, [FAKE_DISPATCH]);
  if (out !== null) assert.match(out, /phase2 OK/);
});
