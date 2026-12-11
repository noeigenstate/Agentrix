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
const { argumentsOf, startDetached, run, detachedRuns, renderDispatchLine, briefOf, readSshRoomImages, loadRoomImageFiles, runtimeFiles, dispatchCompanions } = require('../integration/dispatch.cjs');
const { projectTeam, standaloneTeam, coordinationTeam } = require('../electron/features/team/team.cjs');
const { RunInbox, MAX_INBOX, controlOf } = require('../electron/features/team/inbox.cjs');
const { standaloneTeamDirectory } = require('../electron/session-files.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { callRoomRole } = require('../integration/role-tools.cjs');
const { readRoleRoomBinding } = require('../integration/role-artifacts.cjs');
const { started: startEvent } = require('./helpers/dispatch-events.cjs');

const codexStandIn = path.resolve(__dirname, 'fixtures/codex-app-server.cjs');
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('VP8 ')]);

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

function writeImageFile(file, bytes = PNG_BYTES) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return file;
}

test('standaloneTeamDirectory, standaloneTeam and coordinationTeam scope non-Git dirs and enforce private ownership', t => {
  const f = tempRepo(t, false), sub = path.join(f.repo, 'nested'), outside = path.join(f.dir, 'outside');
  fs.mkdirSync(sub, { mode: 0o700 });
  fs.mkdirSync(outside, { mode: 0o700 });
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-standalone-team-')));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  assert.equal(projectTeam(f.repo, true), null);
  const rootTeam = standaloneTeam(f.repo, f.repo, true, { temporary: tempRoot });
  const subTeam = standaloneTeam(f.repo, sub, false, { temporary: tempRoot });
  assert.ok(rootTeam && subTeam);
  assert.equal(rootTeam.directory, subTeam.directory);
  assert.equal(standaloneTeam(f.repo, outside, true, { temporary: tempRoot }), null);

  const env = { ...dispatchEnvironment(), AGENTRIX_STANDALONE_TEAM_ROOT: f.repo };
  const resolved = coordinationTeam(sub, { create: true, env, temporary: tempRoot });
  assert.equal(resolved.git, false);
  assert.equal(resolved.team.directory, rootTeam.directory);
  assert.deepEqual(coordinationTeam(sub, { create: true, env: dispatchEnvironment(), temporary: tempRoot }), { team: null, git: false });
  assert.deepEqual(coordinationTeam(outside, { create: true, env, temporary: tempRoot }), { team: null, git: false });

  // POSIX ownership, mode narrowing, symlink and bad-permission rejection.
  const makeFakeFs = ({ owner, mode, symlink = false, chmodFails = false }) => {
    const modes = new Map();
    return {
      ...fs,
      mkdirSync: () => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }); },
      lstatSync: folder => ({ uid: owner, mode: modes.get(folder) ?? mode, isDirectory: () => !symlink, isSymbolicLink: () => symlink }),
      chmodSync: (folder, value) => { if (chmodFails) throw Object.assign(new Error('denied'), { code: 'EPERM' }); modes.set(folder, 0o40000 | value); },
    };
  };
  const checkDir = opts => standaloneTeamDirectory(f.repo, { create: true, files: makeFakeFs(opts), temporary: tempRoot, platform: 'linux', uid: 1000 });
  assert.ok(checkDir({ owner: 1000, mode: 0o40775 }));
  assert.throws(() => checkDir({ owner: 1001, mode: 0o40700 }), /Unsafe standalone team directory/);
  assert.throws(() => checkDir({ owner: 1000, mode: 0o40775, chmodFails: true }), /Unsafe standalone team directory/);
  assert.throws(() => checkDir({ owner: 1000, mode: 0o120777, symlink: true }), /Unsafe standalone team directory/);
  assert.throws(() => standaloneTeam(f.repo, f.repo, true, {
    files: makeFakeFs({ owner: 1000, mode: 0o40755, chmodFails: true }), temporary: tempRoot, platform: 'linux', uid: 1000,
  }), /Unsafe standalone team directory/);
});

test('non-Git standalone team supports --reserve-writer, intervene, stop, Git-only guards, and mid-run git init fallback', async t => {
  const f = tempRepo(t, false), sub = path.join(f.repo, 'sub');
  fs.mkdirSync(sub, { mode: 0o700 });
  const env = { ...dispatchEnvironment(), AGENTRIX_STANDALONE_TEAM_ROOT: f.repo };
  const team = standaloneTeam(f.repo, sub, true);
  t.after(() => fs.rmSync(team.directory, { recursive: true, force: true }));

  // Git-only context is suppressed when git === false.
  const idA = randomUUID(), idB = randomUUID();
  team.register({ title: 'Writer A', role: '执行', agent: 'codex', model: 'gpt-6.1-sol', cwd: sub, allow: ['**'], readOnly: false, seat: 'backend' }, idA);
  const nonGitBrief = briefOf({ cwd: sub, allow: ['**'] }, Buffer.from('Task.'), team, { id: idB, git: false }).toString();
  assert.doesNotMatch(nonGitBrief, /# Working now|# Repository/);

  // --reserve-writer blocks a second writer in non-Git standalone team.
  let blockedOut = '';
  const blockedCode = await run([...launchArgs({ ...f, repo: sub }, ['--run-id', idB, '--reserve-writer']), '--events', 'jsonl'], {
    env, stdout: { write: c => { blockedOut += c; } }, launch: () => assert.fail('blocked standalone writer launched'),
  });
  assert.equal(blockedCode, 1);
  assert.equal(parseJsonl(blockedOut)[0].type, 'dispatch.blocked');
  assert.equal(parseJsonl(blockedOut)[0].blockedBy.id, idA);

  // Open inbox, then initialize Git mid-run: intervene and stop must fall back to the standalone team.
  const inbox = new RunInbox(team, idA);
  await inbox.open();
  git(f.repo, 'init', '-q');

  let intOut = '';
  const cid = randomUUID(), mid = randomUUID();
  const intCode = await run(['intervene', idA, '--cwd', sub, '--control-id', cid, '--message-id', mid], {
    env, stdin: 'mid-run after git init', stdout: { write: c => { intOut += c; } }, launch: () => assert.fail('no launch'),
  });
  assert.equal(intCode, 0, intOut);
  assert.equal(parseJsonl(intOut)[0].status, 'queued');

  let stopOut = '';
  const stopCode = await run(['stop', idA, '--cwd', sub, '--reason', 'owner', '--events', 'jsonl'], {
    env, stdout: { write: c => { stopOut += c; } }, launch: () => assert.fail('no launch'),
  });
  assert.equal(stopCode, 0, stopOut);
  assert.ok(parseJsonl(stopOut).some(e => e.code === 'stop_queued'));

  const controls = await inbox.take();
  assert.equal(controls.length, 2);
  assert.equal(controls[0].text, 'mid-run after git init');
  assert.equal(controls[1].type, 'stop');
  team.release(idA);
});

test('inbox controlOf and intervene --json-stdin validate imageFiles, brokerImageRef, limits and mutual exclusion', async t => {
  const f = tempRepo(t);
  const { team, id } = openLiveWorker(f.repo, { seat: 'backend', title: 'Image Role' });
  const inbox = new RunInbox(team, id);
  await inbox.open();
  const mid = randomUUID(), imgs = [0, 1, 2, 3].map(i => path.join(f.dir, `img-${i}.png`));

  // Valid imageFiles (4) and brokerImageRef via --json-stdin.
  const invoke = async (args, payload) => {
    let stdout = '';
    const code = await run(args, { env: dispatchEnvironment(), stdin: payload, stdout: { write: c => { stdout += c; } }, launch: () => assert.fail('no launch') });
    return { code, event: parseJsonl(stdout)[0] };
  };
  const cid1 = randomUUID(), cid2 = randomUUID();
  const r1 = await invoke(['intervene', id, '--cwd', f.repo, '--control-id', cid1, '--message-id', mid, '--json-stdin'], JSON.stringify({ text: '看图', imageFiles: imgs }));
  assert.equal(r1.code, 0, JSON.stringify(r1));
  const r2 = await invoke(['intervene', id, '--cwd', f.repo, '--control-id', cid2, '--message-id', mid, '--json-stdin'], JSON.stringify({ text: '再看', brokerImageRef: cid2 }));
  assert.equal(r2.code, 0, JSON.stringify(r2));
  const items = await inbox.take();
  assert.deepEqual(items[0].room, { ownerMessageId: mid, imageFiles: imgs });
  assert.deepEqual(items[1].room, { ownerMessageId: mid, brokerImageRef: cid2 });

  // Constraint rejections: >4 images, relative/traversal/bad ext, invalid ref, mutual exclusion, bad JSON.
  for (const bad of [
    JSON.stringify({ text: 'too many', imageFiles: [...imgs, path.join(f.dir, 'img-4.png')] }),
    JSON.stringify({ text: 'rel', imageFiles: ['relative/a.png'] }),
    JSON.stringify({ text: 'trav', imageFiles: [f.dir + path.sep + '..' + path.sep + 'escape.png'] }),
    JSON.stringify({ text: 'ext', imageFiles: [path.join(f.dir, 'doc.txt')] }),
    JSON.stringify({ text: 'badref', brokerImageRef: 'not-a-uuid' }),
    JSON.stringify({ text: 'both', imageFiles: [imgs[0]], brokerImageRef: randomUUID() }),
    '{broken-json',
    JSON.stringify({ text: 'extra', unknownField: 1 }),
  ]) {
    const res = await invoke(['intervene', id, '--cwd', f.repo, '--control-id', randomUUID(), '--message-id', mid, '--json-stdin'], bad);
    assert.equal(res.code, 1, bad);
    assert.equal(res.event.status, 'rejected');
  }
  assert.throws(() => controlOf({
    id: randomUUID(), at: Date.now(), text: 'mix',
    room: { ownerMessageId: mid, images: ['data:image/png;base64,AA=='], imageFiles: [imgs[0]] },
  }), /invalid_room_images/);
});

test('SSH room image helpers enforce count, 4 MiB limit, magic match, non-symlink and POSIX permissions', t => {
  const f = tempRepo(t, false);
  const png = writeImageFile(path.join(f.dir, 'a.png'), PNG_BYTES);
  const jpg = writeImageFile(path.join(f.dir, 'b.jpg'), JPG_BYTES);
  const webp = writeImageFile(path.join(f.dir, 'c.webp'), WEBP_BYTES);
  const badMagic = writeImageFile(path.join(f.dir, 'fake.png'), JPG_BYTES);
  const big = writeImageFile(path.join(f.dir, 'big.png'), Buffer.concat([PNG_BYTES, Buffer.alloc(4 * 1024 * 1024)]));
  const manifest = path.join(f.dir, 'room-images.json');
  fs.writeFileSync(manifest, JSON.stringify({ imageFiles: [png, jpg, webp] }), { mode: 0o600 });

  assert.deepEqual(readSshRoomImages(manifest).imageFiles, [png, jpg, webp]);
  assert.deepEqual(loadRoomImageFiles([png, jpg, webp]), [png, jpg, webp]);
  const urls = loadRoomImageFiles([png, jpg, webp], { asDataUrl: true });
  assert.ok(urls[0].startsWith('data:image/png;base64,') && urls[1].startsWith('data:image/jpeg;base64,') && urls[2].startsWith('data:image/webp;base64,'));

  assert.throws(() => loadRoomImageFiles([png, jpg, webp, png, jpg]), err => err.code === 'too_many_images');
  assert.throws(() => loadRoomImageFiles([big]), err => err.code === 'images_too_large');
  assert.throws(() => loadRoomImageFiles([badMagic]), err => err.code === 'invalid_image_type');

  const fakeBadMode = { ...fs, lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }), openSync: () => 99, closeSync: () => {},
    fstatSync: () => ({ isFile: () => true, size: PNG_BYTES.length, uid: 1000, mode: 0o100644 }), readSync: () => 0 };
  const fakeSymlink = { ...fs, lstatSync: () => ({ isFile: () => false, isSymbolicLink: () => true }) };
  assert.throws(() => loadRoomImageFiles([png], { platform: 'linux', uid: 1000, files: fakeBadMode }), err => err.code === 'image_expired');
  assert.throws(() => loadRoomImageFiles([png], { platform: 'linux', uid: 1000, files: fakeSymlink }), err => err.code === 'image_expired');
});

test('SSH Codex delivers staged imageFiles on launch and steer and cleans them up on exit', async t => {
  const f = tempRepo(t, false), codexLog = path.join(f.dir, 'codex.jsonl');
  const imagesDir = path.join(f.dir, 'run-stage', 'images'), manifest = path.join(f.dir, 'run-stage', 'room-images.json');
  const initImg = writeImageFile(path.join(imagesDir, '0.png'), PNG_BYTES);
  fs.writeFileSync(manifest, JSON.stringify({ imageFiles: [initImg] }), { mode: 0o600 });
  const env = { ...dispatchEnvironment(), AGENTRIX_REMOTE_ROLE_TOOLS: '1', AGENTRIX_STANDALONE_TEAM_ROOT: f.repo,
    AGENTRIX_ROOM_IMAGES_FILE: manifest, AGENTRIX_ROOM_OWNER_MESSAGE_ID: randomUUID(),
    SYNTHETIC_CODEX_MODE: 'worker', SYNTHETIC_CODEX_LOG: codexLog, CODEX_HOME: path.join(f.dir, 'codex-home') };
  const team = standaloneTeam(f.repo, f.repo, true);
  t.after(() => fs.rmSync(team.directory, { recursive: true, force: true }));

  const steerCid = randomUUID(), steerDir = path.join(team.directory, 'room-images', steerCid);
  const steerImg = writeImageFile(path.join(steerDir, '0.jpg'), JPG_BYTES);
  let steered = false;
  const events = [];
  const code = await run(['codex', '--role', 'exec', '--title', 'SSH Codex Img', '--model', 'gpt-6.1-sol', '--effort', 'high',
    '--cwd', f.repo, '--brief', f.brief, '--out', f.out, '--allow', '**'], {
    env, stdout: null, onEvent: event => {
      events.push(event);
      if (event.type === 'dispatch.started' && !steered) {
        steered = true;
        void run(['intervene', event.id, '--cwd', f.repo, '--control-id', steerCid, '--message-id', randomUUID(), '--json-stdin'], {
          env, stdin: JSON.stringify({ text: '补充图片', imageFiles: [steerImg] }), stdout: null, launch: () => assert.fail('no launch'),
        });
      }
    },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [codexStandIn, ...args] }),
  });
  assert.equal(code, 0, JSON.stringify(events));
  assert.match(renderDispatchLine(events.find(e => e.type === 'dispatch.ended')), /scope unchecked \(not a git working tree\)/);
  const rpc = parseJsonl(fs.readFileSync(codexLog, 'utf8'));
  const startCall = rpc.find(r => r.method === 'turn/start' && Array.isArray(r.params?.input));
  const steerCall = rpc.find(r => r.method === 'turn/steer' && Array.isArray(r.params?.input));
  assert.ok(startCall?.params?.input?.some(i => i.type === 'localImage' && i.path === initImg), JSON.stringify(startCall));
  assert.ok(steerCall?.params?.input?.some(i => i.type === 'localImage' && i.path === steerImg), JSON.stringify(steerCall));
  assert.equal(fs.existsSync(initImg), false, 'initial staged image cleaned up');
  assert.equal(fs.existsSync(manifest), false, 'manifest cleaned up');
  assert.equal(fs.existsSync(steerImg), false, 'intervene staged image cleaned up');
  assert.equal(fs.existsSync(steerDir), false, 'intervene staging dir cleaned up');
});

test('SSH Claude passes imageRefs on launch and imageRef on control.deliver without sending base64 over inbox', async t => {
  const f = tempRepo(t, false), runRef = randomUUID(), ctrlRef = randomUUID();
  const manifest = path.join(f.dir, 'claude-images.json');
  fs.writeFileSync(manifest, JSON.stringify({ brokerImageRef: runRef }), { mode: 0o600 });
  const seen = { runs: [], delivers: [] };
  const control = createDispatchControl({ resolveRun: req => ({ run: { runId: req.runId, projectId: req.projectId, cwd: req.cwd, agent: 'claude', allow: req.allow, readOnly: false } }) });
  t.after(() => control.close());
  control.onRequest('claude-sdk.run', async (_run, payload, stream) => {
    seen.runs.push(payload);
    if (payload.resume) {
      stream.emit({ type: 'path.changed', payload: { previous: null, selected: 'subscription', reason: null } });
      stream.emit({ providerSessionId: 'claude-sess', type: 'turn.started', turnId: 't2', payload: { origin: 'user', clientMessageId: 'resume-in' } });
      stream.emit({ providerSessionId: 'claude-sess', type: 'input.receipt', turnId: 't2', payload: { clientMessageId: 'resume-in', status: 'consumed' } });
      stream.emit({ providerSessionId: 'claude-sess', type: 'item.upsert', turnId: 't2', payload: { kind: 'agent-message', status: 'completed', content: { text: 'Resumed OK' } } });
      stream.emit({ providerSessionId: 'claude-sess', type: 'turn.completed', turnId: 't2', payload: { status: 'completed' } });
      return { status: 'completed' };
    }
    let release;
    const done = new Promise(resolve => { release = resolve; });
    stream.onControl(msg => {
      if (msg.type === 'intervene') {
        seen.delivers.push(msg);
        stream.emit({ providerSessionId: 'claude-sess', type: 'item.upsert', turnId: 't1', payload: { kind: 'agent-message', status: 'completed', content: { text: 'OK' } } });
        stream.emit({ providerSessionId: 'claude-sess', type: 'turn.completed', turnId: 't1', payload: { status: 'completed' } });
        release({ status: 'completed' });
        return 'delivered';
      }
      return 'delivered';
    });
    stream.emit({ type: 'path.changed', payload: { previous: null, selected: 'subscription', reason: null } });
    stream.emit({ providerSessionId: 'claude-sess', type: 'turn.started', turnId: 't1', payload: { origin: 'user' } });
    return done;
  });
  const { address } = await control.listen();
  const bootstrap = path.join(f.dir, 'bootstrap.json');
  fs.writeFileSync(bootstrap, JSON.stringify({
    pipeName: path.join(f.dir, 'events.sock'), controlAddress: address, controlCapability: 'cap', sessionKey: 'key', projectId: 'pane',
  }), { mode: 0o600 });
  const env = { ...dispatchEnvironment(), AGENTRIX_REMOTE_ROLE_TOOLS: '1', AGENTRIX_STANDALONE_TEAM_ROOT: f.repo,
    AGENTRIX_BOOTSTRAP: bootstrap, AGENTRIX_ROOM_IMAGES_FILE: manifest, AGENTRIX_ROOM_OWNER_MESSAGE_ID: randomUUID() };
  const team = standaloneTeam(f.repo, f.repo, true);
  t.after(() => fs.rmSync(team.directory, { recursive: true, force: true }));

  let sent = false;
  const code = await run(['claude', '--role', 'exec', '--title', 'SSH Claude Ref', '--model', 'claude-sonnet-5-5', '--effort', 'high',
    '--permission', 'acceptEdits', '--cwd', f.repo, '--brief', f.brief, '--out', f.out, '--allow', '**'], {
    env, stdout: null, resolveExecutable: () => assert.fail('claude uses broker'),
    onEvent: event => {
      if (event.type === 'dispatch.started' && !sent) {
        sent = true;
        void run(['intervene', event.id, '--cwd', f.repo, '--control-id', ctrlRef, '--message-id', randomUUID(), '--json-stdin'], {
          env, stdin: JSON.stringify({ text: '带引用插话', brokerImageRef: ctrlRef }), stdout: null, launch: () => assert.fail('no launch'),
        });
      }
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(seen.runs[0].imageRefs, [runRef]);
  assert.equal(seen.runs[0].images, undefined);
  assert.equal(seen.delivers[0].imageRef, ctrlRef);
  assert.equal(seen.delivers[0].images, undefined);
  assert.deepEqual(seen.runs[1].imageRefs, [ctrlRef]);
  assert.equal(fs.existsSync(manifest), false);
});

async function runCarriedAgyImages(t, imageSupported) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ssh-agy-img-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project'), home = path.join(root, 'home'), trace = path.join(root, 'trace.jsonl');
  const dataDir = path.join(home, '.local', 'state', 'agentrix', 'ssh-dispatch', 'b'.repeat(64));
  fs.mkdirSync(cwd, { mode: 0o700 }); fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const integration = path.resolve(__dirname, '../integration');
  for (const file of ['dispatch.cjs', ...dispatchCompanions]) fs.copyFileSync(path.join(integration, file), path.join(dataDir, file));
  for (const [name, source] of Object.entries(runtimeFiles())) {
    const target = path.join(dataDir, 'electron', name);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, source, { mode: 0o600 });
  }
  const fakeAcp = path.join(root, 'fake-acp.cjs'), envDump = path.join(root, 'child-env.json');
  fs.writeFileSync(fakeAcp, `const fs = require('node:fs'), rl = require('node:readline').createInterface({ input: process.stdin });
fs.writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({
  images: process.env.AGENTRIX_ROOM_IMAGES_FILE ?? null,
  peerAsk: process.env.AGENTRIX_ROOM_PEER_ASK ?? null,
  standalone: process.env.AGENTRIX_STANDALONE_TEAM_ROOT ?? null,
}));
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const sid = '670f1895-da18-4940-b596-4e80e0c3c387';
rl.on('line', line => {
  const m = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(trace)}, line + '\\n');
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: ${imageSupported} } } } });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: sid, configOptions: [] } });
  else if (m.method === 'session/set_config_option') send({ id: m.id, result: { configOptions: [{ id: m.params.configId, currentValue: m.params.value }] } });
  else if (m.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } } });
    send({ id: m.id, result: { stopReason: 'end_turn', usage: { outputTokens: 10 } } });
  }
});\n`, { mode: 0o600 });
  const brief = path.join(root, 'brief.md'), out = path.join(root, 'out.md');
  fs.writeFileSync(brief, 'Describe image.', { mode: 0o600 });
  const img = writeImageFile(path.join(root, 'stage', 'images', '0.png'), PNG_BYTES);
  const manifest = path.join(root, 'stage', 'room-images.json');
  fs.writeFileSync(manifest, JSON.stringify({ imageFiles: [img] }), { mode: 0o600 });
  const runner = `const { spawn } = require('node:child_process'); const { run } = require(process.argv[1]); const events = [];
run(['agy', '--role', 'exec', '--title', 'SSH Agy Img', '--model', 'gemini-3.8-flash', '--effort', 'low',
  '--cwd', process.argv[2], '--brief', process.argv[3], '--out', process.argv[4], '--allow', '**'], {
  env: process.env, onEvent: e => events.push(e),
  resolveExecutable: (_a, args) => ({ file: process.execPath, args: [process.argv[5], ...args] }),
  launch: (file, args, opts) => spawn(file, args, opts),
}).then(code => console.log(JSON.stringify({ code, events })));`;
  const env = { ...dispatchEnvironment(), HOME: home, USERPROFILE: home, AGENTRIX_REMOTE_ROLE_TOOLS: '1',
    AGENTRIX_STANDALONE_TEAM_ROOT: cwd, AGENTRIX_ROOM_IMAGES_FILE: manifest, AGENTRIX_ROOM_OWNER_MESSAGE_ID: randomUUID(),
    AGENTRIX_ROOM_PEER_ASK: JSON.stringify({ id: randomUUID(), runId: randomUUID(), seat: 'qa', taskId: 't1' }) };
  const res = spawnSync(process.execPath, ['-e', runner, path.join(dataDir, 'dispatch.cjs'), cwd, brief, out, fakeAcp], {
    cwd, env, encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  const team = standaloneTeam(cwd, cwd, false);
  if (team) fs.rmSync(team.directory, { recursive: true, force: true });
  assert.equal(res.error, undefined, res.error?.message + '\n' + res.stderr);
  assert.ok(res.stdout.trim(), 'empty stdout; stderr=' + res.stderr);
  return { ...JSON.parse(res.stdout), img, manifest,
    childEnv: fs.existsSync(envDump) ? JSON.parse(fs.readFileSync(envDump, 'utf8')) : null,
    trace: fs.existsSync(trace) ? parseJsonl(fs.readFileSync(trace, 'utf8')) : [] };
}

test('SSH agy (sshRuntime) sends image data-URLs, hides internal env vars from CLI child, cleans up, and reports image_unsupported', async t => {
  const ok = await runCarriedAgyImages(t, true);
  assert.equal(ok.code, 0, JSON.stringify(ok.events));
  assert.deepEqual(ok.childEnv, { images: null, peerAsk: null, standalone: null }, 'internal env vars must not reach role CLI');
  const prompt = ok.trace.find(row => row.method === 'session/prompt');
  assert.ok(prompt.params.prompt.some(block => block.type === 'image' && block.mimeType === 'image/png' && block.data === PNG_BYTES.toString('base64')));
  assert.equal(fs.existsSync(ok.img), false, 'agy staged image cleaned up');
  assert.equal(fs.existsSync(ok.manifest), false, 'agy manifest cleaned up');

  const unsupported = await runCarriedAgyImages(t, false);
  assert.equal(unsupported.code, 1);
  const failed = unsupported.events.find(e => e.type === 'dispatch.start-failed');
  assert.equal(failed.code, 'image_unsupported');
  assert.match(failed.message, /当前 Antigravity 会话没有提供图片输入/);
  assert.equal(fs.existsSync(unsupported.img), false, 'staged image cleaned up on failure');
});

test('broker role rejects reply_owner once session.state enters terminal stopped before run settlement finishes', async t => {
  const f = tempRepo(t, false);
  const ownerMessageId = randomUUID();
  const control = createDispatchControl({
    resolveRun: req => ({ run: { runId: req.runId, projectId: req.projectId, cwd: req.cwd, agent: 'claude', allow: req.allow, readOnly: false } }),
  });
  t.after(() => control.close());
  let replyWhileLive, replyAfterStopped;
  control.onRequest('claude-sdk.run', async (boundRun, payload, stream) => {
    stream.emit({ type: 'path.changed', payload: { previous: null, selected: 'subscription', reason: null } });
    stream.emit({ providerSessionId: 'claude-stop-sess', type: 'session.state', payload: { state: 'running' } });
    stream.emit({ providerSessionId: 'claude-stop-sess', type: 'turn.started', turnId: 't1', payload: { origin: 'user' } });
    let binding = null;
    for (let i = 0; i < 100 && !(binding = await readRoleRoomBinding(payload.roleResultFolder, boundRun.runId)); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(binding, 'room role server binding should exist');
    replyWhileLive = await callRoomRole(binding, 'reply_owner', { message_id: ownerMessageId, text: 'live reply' });
    // Enter terminal session.state 'stopped' while claude-sdk.run has not yet resolved (brokerDone/ending still false).
    // The run reads the stop from its stream in its own time; it must refuse a reply before this handler lets the run settle.
    stream.emit({ providerSessionId: 'claude-stop-sess', type: 'session.state', payload: { state: 'stopped' } });
    const replyAfter = () => callRoomRole(binding, 'reply_owner', { message_id: ownerMessageId, text: 'after stopped' })
      .then(() => ({ ok: true }), error => ({ error: error.message }));
    for (let i = 0; i < 100 && !(replyAfterStopped = await replyAfter()).error; i++) await new Promise(resolve => setTimeout(resolve, 10));
    stream.emit({ providerSessionId: 'claude-stop-sess', type: 'turn.completed', turnId: 't1', payload: { status: 'failed' } });
    return { status: 'failed' };
  });
  const { address } = await control.listen();
  const bootstrap = path.join(f.dir, 'bootstrap.json');
  fs.writeFileSync(bootstrap, JSON.stringify({
    pipeName: path.join(f.dir, 'events.sock'), controlAddress: address, controlCapability: 'cap', sessionKey: 'key', projectId: 'pane',
  }), { mode: 0o600 });
  const env = { ...dispatchEnvironment(), AGENTRIX_REMOTE_ROLE_TOOLS: '1', AGENTRIX_STANDALONE_TEAM_ROOT: f.repo,
    AGENTRIX_BOOTSTRAP: bootstrap, AGENTRIX_ROOM_OWNER_MESSAGE_ID: ownerMessageId };
  const team = standaloneTeam(f.repo, f.repo, true);
  t.after(() => fs.rmSync(team.directory, { recursive: true, force: true }));

  await run(['claude', '--seat', 'developer', '--role', 'exec', '--title', 'Broker Stopped Reply', '--model', 'claude-sonnet-5-5', '--effort', 'high',
    '--permission', 'acceptEdits', '--cwd', f.repo, '--brief', f.brief, '--out', f.out, '--allow', '**'], {
    env, stdout: null, resolveExecutable: () => assert.fail('claude uses broker'),
  });
  assert.deepEqual(replyWhileLive, { ok: true });
  assert.equal(replyAfterStopped?.error, 'room_unavailable');
});
