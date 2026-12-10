const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { argumentsOf, startDetached, run, detachedRuns, renderDispatchLine } = require('../integration/dispatch.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { RunInbox, MAX_INBOX } = require('../electron/features/team/inbox.cjs');
const { started: startEvent } = require('./helpers/dispatch-events.cjs');

const helper = path.resolve(__dirname, '../integration/dispatch.cjs');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

function tempRepo(t, inGit = true) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ssh-room-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { mode: 0o700 });
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  if (inGit) {
    git(repo, 'init', '-q');
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'init');
  }
  const brief = path.join(dir, 'brief.md'), out = path.join(dir, 'answer.md');
  fs.writeFileSync(brief, 'Task brief.\n', { mode: 0o600 });
  return { dir, repo, brief, out };
}

function launchArgs({ repo, brief, out }, extra = [], title = 'Writable Task') {
  return ['codex', '--detach', '--role', 'exec', '--title', title, '--model', 'gpt-6.1-sol',
    '--effort', 'high', '--cwd', repo, '--brief', brief, '--out', out, '--allow', '**', ...extra];
}

function fakeDetachedLaunch(store, { onLaunch, crash = false } = {}) {
  return (_file, args, options) => {
    const id = path.basename(args.at(-1), '.json');
    onLaunch?.(id, store.read(id), options);
    const child = new EventEmitter();
    child.unref = () => {};
    child.kill = () => {};
    queueMicrotask(() => {
      child.emit('spawn');
      if (crash) child.emit('exit', 1, null);
      else void store.update(id, { admitted: true, started: startEvent(id) });
    });
    return child;
  };
}

function parseJsonl(text) {
  return text.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function openLiveWorker(repo, { id = randomUUID(), seat = 'backend', title = 'Active Worker', readOnly = false, role = '执行', pid = process.pid } = {}) {
  const team = projectTeam(repo, true);
  team.register({ title, role, agent: 'codex', model: 'gpt-6.1-sol', cwd: repo, allow: readOnly ? [] : ['**'], readOnly, ...(seat ? { seat } : {}) }, id);
  if (pid !== process.pid) {
    const file = path.join(team.board, id + '.json');
    const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
    entry.pid = pid;
    fs.writeFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  }
  return { team, id };
}

test('--run-id uses caller UUID for detached receipt, strips flag from saved argv, and rejects duplicates and invalid UUIDs', async t => {
  const f = tempRepo(t), chosen = randomUUID(), store = detachedRuns(f.repo, true);
  let savedEntry, stdout = '';
  const code = await startDetached(launchArgs(f, ['--run-id', chosen]), {
    env: dispatchEnvironment(), store, jsonl: true, stdout: { write: chunk => { stdout += chunk; } },
    launch: fakeDetachedLaunch(store, { onLaunch: (id, entry) => { assert.equal(id, chosen); savedEntry = entry; } }),
  });
  assert.equal(code, 0);
  assert.equal(savedEntry.id, chosen);
  assert.ok(!savedEntry.argv.includes('--run-id') && !savedEntry.argv.includes(chosen) && !savedEntry.argv.includes('--detach'));
  assert.ok(fs.existsSync(store.file(chosen)));
  const events = parseJsonl(stdout);
  assert.equal(events[0].type, 'dispatch.started');
  assert.equal(events[0].id, chosen);

  // Duplicate --run-id is refused atomically by O_EXCL in startDetached and via run().
  await assert.rejects(
    startDetached(launchArgs(f, ['--run-id', chosen]), { env: dispatchEnvironment(), store, stdout: { write() {} }, launch: () => assert.fail('duplicate launched') }),
    error => error.code === 'EEXIST' && error.message.includes(chosen),
  );
  let dupOut = '';
  const dupCode = await run([...launchArgs(f, ['--run-id', chosen]), '--events', 'jsonl'], {
    env: dispatchEnvironment(), stdout: { write: chunk => { dupOut += chunk; } }, launch: () => assert.fail('duplicate launched'),
  });
  assert.equal(dupCode, 1);
  assert.equal(parseJsonl(dupOut)[0].type, 'dispatch.failed');
  assert.match(parseJsonl(dupOut)[0].message, new RegExp(chosen));

  // Invalid --run-id values and non-detached usage are rejected with clear reasons.
  for (const bad of ['not-a-uuid', '../escape', '1234']) {
    assert.throws(() => argumentsOf(launchArgs(f, ['--run-id', bad])), /UUID/i);
    let badOut = '';
    const badCode = await run([...launchArgs(f, ['--run-id', bad]), '--events', 'jsonl'], {
      env: dispatchEnvironment(), stdout: { write: chunk => { badOut += chunk; } }, launch: () => assert.fail('invalid run-id launched'),
    });
    assert.equal(badCode, 1);
    assert.equal(parseJsonl(badOut)[0].type, 'dispatch.failed');
    assert.match(parseJsonl(badOut)[0].message, /UUID/i);
  }
  let nonDetachedOut = '';
  const nonDetachedCode = await run(launchArgs(f, ['--run-id', randomUUID()]).filter(a => a !== '--detach').concat(['--events', 'jsonl']), {
    env: dispatchEnvironment(), stdout: { write: chunk => { nonDetachedOut += chunk; } }, launch: () => assert.fail('non-detached launched'),
  });
  assert.equal(nonDetachedCode, 1);
  assert.match(parseJsonl(nonDetachedOut)[0].message, /--detach/);
});

test('--reserve-writer reserves the writer slot when free, ignores read-only or dead peers, and releases on failed launch', async t => {
  const f = tempRepo(t);
  const { team } = openLiveWorker(f.repo, { seat: 'reviewer', title: 'Read-only Reviewer', readOnly: true, role: '审查' });
  // Also place a dead writer entry that team.live() must prune.
  openLiveWorker(f.repo, { seat: 'backend', title: 'Dead Writer', readOnly: false, pid: 999_999_999 });

  const id1 = randomUUID(), store = detachedRuns(f.repo, true);
  let sawBoardDuringLaunch = false, savedEntry;
  const code = await startDetached(launchArgs(f, ['--run-id', id1, '--reserve-writer']), {
    env: dispatchEnvironment(), store, jsonl: true, stdout: { write() {} },
    launch: fakeDetachedLaunch(store, {
      onLaunch: (id, entry) => {
        savedEntry = entry;
        sawBoardDuringLaunch = team.live().some(row => row.id === id && row.readOnly === false);
      },
    }),
  });
  assert.equal(code, 0);
  assert.equal(sawBoardDuringLaunch, true);
  assert.ok(!savedEntry.argv.includes('--reserve-writer'));
  team.release(id1);

  // If launch crashes before confirmation, the writer reservation is cleaned up so the next writer is not blocked.
  const id2 = randomUUID();
  const failedCode = await startDetached(launchArgs(f, ['--run-id', id2, '--reserve-writer']), {
    env: dispatchEnvironment(), store, jsonl: true, stdout: { write() {} },
    launch: fakeDetachedLaunch(store, { crash: true }),
  });
  assert.equal(failedCode, 1);
  assert.equal(team.live().some(row => row.id === id2), false);

  // Outside Git, --reserve-writer still allows idle launch without error.
  const nonGit = tempRepo(t, false), ngId = randomUUID(), ngStore = detachedRuns(nonGit.repo, true);
  const ngCode = await startDetached(launchArgs(nonGit, ['--run-id', ngId, '--reserve-writer']), {
    env: dispatchEnvironment(), store: ngStore, jsonl: true, stdout: { write() {} },
    launch: fakeDetachedLaunch(ngStore),
  });
  assert.equal(ngCode, 0);
});

test('--reserve-writer emits dispatch.blocked and exits non-zero when a writer is active, while read-only roles are not blocked', async t => {
  const f = tempRepo(t);
  const { team, id: activeId } = openLiveWorker(f.repo, { seat: 'backend', title: 'Editing API', readOnly: false });
  const blockedId = randomUUID(), store = detachedRuns(f.repo, true);
  let stdout = '';
  const code = await run([...launchArgs(f, ['--run-id', blockedId, '--reserve-writer']), '--events', 'jsonl'], {
    env: dispatchEnvironment(), stdout: { write: chunk => { stdout += chunk; } }, launch: () => assert.fail('blocked writer must not launch'),
  });
  assert.equal(code, 1);
  const events = parseJsonl(stdout);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'dispatch.blocked');
  assert.equal(events[0].id, blockedId);
  assert.deepEqual(events[0].blockedBy, { id: activeId, seat: 'backend', title: 'Editing API' });
  assert.equal(fs.existsSync(store.file(blockedId)), false, 'blocked launch leaves no orphan receipt');
  assert.equal(team.live().some(row => row.id === blockedId), false);
  assert.match(renderDispatchLine(events[0]), /blocked .*backend \(Editing API\)/);

  // A read-only launch with --reserve-writer is not blocked by an active writer.
  const roId = randomUUID();
  const roCode = await startDetached(['codex', '--detach', '--read-only', '--reserve-writer', '--run-id', roId, '--role', 'investigate',
    '--title', 'Read Only', '--model', 'gpt-6.1-sol', '--effort', 'high', '--cwd', f.repo, '--brief', f.brief, '--out', f.out], {
    env: dispatchEnvironment(), store, jsonl: true, stdout: { write() {} }, launch: fakeDetachedLaunch(store),
  });
  assert.equal(roCode, 0);

  // Active writer without seat reports seat: null.
  team.release(activeId);
  const { id: seatlessId } = openLiveWorker(f.repo, { seat: null, title: 'No Seat Writer', readOnly: false });
  let out2 = '';
  const code2 = await run([...launchArgs(f, ['--run-id', randomUUID(), '--reserve-writer']), '--events', 'jsonl'], {
    env: dispatchEnvironment(), stdout: { write: chunk => { out2 += chunk; } }, launch: () => assert.fail('blocked writer must not launch'),
  });
  assert.equal(code2, 1);
  assert.deepEqual(parseJsonl(out2)[0].blockedBy, { id: seatlessId, seat: null, title: 'No Seat Writer' });
});

test('concurrent --reserve-writer launches allow exactly one writer and block the other atomically', async t => {
  const f = tempRepo(t), store = detachedRuns(f.repo, true);
  const idA = randomUUID(), idB = randomUUID();
  let outA = '', outB = '';
  const [codeA, codeB] = await Promise.all([
    startDetached(launchArgs(f, ['--run-id', idA, '--reserve-writer'], 'Writer A'), {
      env: dispatchEnvironment(), store, jsonl: true, stdout: { write: c => { outA += c; } }, launch: fakeDetachedLaunch(store),
    }),
    startDetached(launchArgs(f, ['--run-id', idB, '--reserve-writer'], 'Writer B'), {
      env: dispatchEnvironment(), store, jsonl: true, stdout: { write: c => { outB += c; } }, launch: fakeDetachedLaunch(store),
    }),
  ]);
  assert.deepEqual([codeA, codeB].sort(), [0, 1]);
  const winner = codeA === 0 ? { id: idA, title: 'Writer A' } : { id: idB, title: 'Writer B' };
  const loserEvents = parseJsonl(codeA === 0 ? outB : outA);
  assert.equal(loserEvents.length, 1);
  assert.equal(loserEvents[0].type, 'dispatch.blocked');
  assert.deepEqual(loserEvents[0].blockedBy, { id: winner.id, seat: null, title: winner.title });
});

test('intervene queues stdin text into the run inbox and deduplicates repeated control-id deliveries', async t => {
  const f = tempRepo(t);
  const { team, id } = openLiveWorker(f.repo, { seat: 'backend', title: 'Running Role' });
  const inbox = new RunInbox(team, id);
  await inbox.open();

  const controlId = randomUUID(), messageId = randomUUID();
  const invoke = (argv, stdin) => {
    let stdout = '';
    return run(argv, {
      env: dispatchEnvironment(), stdin, stdout: { write: chunk => { stdout += chunk; } },
      launch: () => assert.fail('intervene must never launch a worker'),
    }).then(code => ({ code, events: parseJsonl(stdout) }));
  };

  // Concurrent duplicate deliveries with the same control-id write only once.
  const args = ['intervene', id, '--cwd', f.repo, '--control-id', controlId, '--message-id', messageId];
  const [first, second] = await Promise.all([
    invoke(args, Readable.from(['请先补上错误处理\n再继续。'])),
    invoke(args, Readable.from(['请先补上错误处理\n再继续。'])),
  ]);
  assert.equal(first.code, 0);
  assert.equal(second.code, 0);
  assert.equal(first.events[0].type, 'dispatch.intervention');
  assert.equal(first.events[0].status, 'queued');
  assert.equal(first.events[0].id, id);
  assert.equal(first.events[0].messageId, controlId);

  const inboxFile = path.join(team.directory, 'inbox', id + '.jsonl');
  assert.equal(fs.readFileSync(inboxFile, 'utf8').trim().split('\n').length, 1);

  const received = await inbox.take();
  assert.equal(received.length, 1);
  assert.equal(received[0].id, controlId);
  assert.equal(received[0].text, '请先补上错误处理\n再继续。');
  assert.deepEqual(received[0].room, { ownerMessageId: messageId });

  // Even after inbox.take() read it, re-sending the same control-id does not append a duplicate line.
  const third = await invoke([...args, '--events', 'jsonl'], '请先补上错误处理\n再继续。');
  assert.equal(third.code, 0);
  assert.equal(third.events[0].status, 'queued');
  assert.equal(fs.readFileSync(inboxFile, 'utf8').trim().split('\n').length, 1);
});

test('intervene CLI reads message body from real stdin pipe and emits one JSONL line', t => {
  const f = tempRepo(t);
  const { team, id } = openLiveWorker(f.repo, { seat: 'backend', title: 'CLI Stdin Role' });
  const inbox = new RunInbox(team, id);
  const profile = path.join(f.dir, 'profile'), bin = path.join(f.dir, 'bin');
  fs.mkdirSync(profile, { recursive: true }); fs.mkdirSync(bin, { recursive: true });
  const realGit = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/)[0];
  if (process.platform !== 'win32') fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const env = { ...dispatchEnvironment() };
  for (const key of Object.keys(env)) if (/^(?:AGENTRIX_CODEX_EXECUTABLE|NPM_CONFIG_PREFIX|NPM_CONFIG_USERCONFIG|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|PROGRAMFILES)$/i.test(key)) delete env[key];
  Object.assign(env, { USERPROFILE: profile, HOME: profile, APPDATA: profile, LOCALAPPDATA: profile });
  const cliPath = process.platform === 'win32' ? bin + path.delimiter + path.dirname(realGit) : bin;
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH'; env[pathKey] = cliPath;

  return inbox.open().then(async () => {
    const controlId = randomUUID(), messageId = randomUUID();
    const res = spawnSync(process.execPath, [helper, 'intervene', id, '--cwd', f.repo, '--control-id', controlId, '--message-id', messageId], {
      cwd: f.repo, env, input: '真实 stdin 内容', encoding: 'utf8', windowsHide: true,
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const events = parseJsonl(res.stdout);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'dispatch.intervention');
    assert.equal(events[0].status, 'queued');
    assert.equal(events[0].id, id);
    assert.equal(events[0].messageId, controlId);
    const controls = await inbox.take();
    assert.equal(controls.length, 1);
    assert.equal(controls[0].text, '真实 stdin 内容');
  });
});

test('intervene rejects non-git dir, missing/closed/full inbox, invalid args, and invalid stdin text with reasons', async t => {
  const f = tempRepo(t), nonGit = tempRepo(t, false);
  const invoke = async (argv, stdin = 'ok') => {
    let stdout = '';
    const code = await run(argv, {
      env: dispatchEnvironment(), stdin, stdout: { write: chunk => { stdout += chunk; } },
      launch: () => assert.fail('intervene must never launch a worker'),
    });
    const events = parseJsonl(stdout);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'dispatch.intervention');
    return { code, event: events[0] };
  };

  // Invalid CLI arguments (including trying to pass --text on command line).
  const rid = randomUUID(), cid = randomUUID(), mid = randomUUID();
  for (const badArgs of [
    ['intervene', 'not-a-uuid', '--cwd', f.repo, '--control-id', cid, '--message-id', mid],
    ['intervene', rid, '--control-id', cid, '--message-id', mid],
    ['intervene', rid, '--cwd', f.repo, '--control-id', 'bad', '--message-id', mid],
    ['intervene', rid, '--cwd', f.repo, '--control-id', cid, '--message-id', 'bad'],
    ['intervene', rid, '--cwd', f.repo, '--control-id', cid, '--message-id', mid, '--text', 'inline'],
  ]) {
    const res = await invoke(badArgs);
    assert.equal(res.code, 1);
    assert.equal(res.event.status, 'rejected');
    assert.ok(res.event.reason);
  }

  // Invalid stdin text: empty, whitespace, > 4000 chars, control char, oversized buffer.
  for (const badText of ['', '   \n\t ', 'a'.repeat(4001), 'bad\x00text', 'b'.repeat(40000)]) {
    const res = await invoke(['intervene', rid, '--cwd', f.repo, '--control-id', cid, '--message-id', mid], badText);
    assert.equal(res.code, 1);
    assert.equal(res.event.status, 'rejected');
    assert.equal(res.event.reason, 'invalid_text');
  }

  // Non-existent directory and non-Git directory.
  const missingDir = await invoke(['intervene', rid, '--cwd', path.join(f.dir, 'missing'), '--control-id', cid, '--message-id', mid], 'hi');
  assert.equal(missingDir.code, 1);
  assert.equal(missingDir.event.status, 'rejected');
  assert.equal(missingDir.event.reason, 'invalid_cwd');

  const noGit = await invoke(['intervene', rid, '--cwd', nonGit.repo, '--control-id', cid, '--message-id', mid], 'hi');
  assert.equal(noGit.code, 1);
  assert.equal(noGit.event.status, 'rejected');
  assert.equal(noGit.event.reason, 'not_a_git_repository');

  // Unknown/ended run in a Git repo.
  const unknownRun = await invoke(['intervene', rid, '--cwd', f.repo, '--control-id', cid, '--message-id', mid], 'hi');
  assert.equal(unknownRun.code, 1);
  assert.equal(unknownRun.event.status, 'rejected');
  assert.equal(unknownRun.event.reason, 'worker_unavailable');

  // Full inbox (> 4 MiB).
  const { team, id: fullId } = openLiveWorker(f.repo, { seat: 'backend', title: 'Full Inbox Role' });
  const fullInbox = new RunInbox(team, fullId);
  await fullInbox.open();
  fs.writeFileSync(path.join(team.directory, 'inbox', fullId + '.jsonl'), Buffer.alloc(MAX_INBOX - 16, ' '), { mode: 0o600 });
  const fullRes = await invoke(['intervene', fullId, '--cwd', f.repo, '--control-id', randomUUID(), '--message-id', mid], 'new message');
  assert.equal(fullRes.code, 1);
  assert.equal(fullRes.event.status, 'rejected');
  assert.equal(fullRes.event.reason, 'inbox_full');

  // Closed inbox.
  await fullInbox.close();
  const closedRes = await invoke(['intervene', fullId, '--cwd', f.repo, '--control-id', randomUUID(), '--message-id', mid], 'after close');
  assert.equal(closedRes.code, 1);
  assert.equal(closedRes.event.status, 'rejected');
  assert.equal(closedRes.event.reason, 'inbox_closed');
});
