const process = require('node:process');
// Repository-wide coordination for dispatched workers. Git's common directory is shared by worktrees and stays uncommitted.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { queueControl, recordControl, updateWorker, controlOf, readBoard, writeBoard, readRows, runId, validText } = require('./inbox.cjs');
const { processAlive } = require('./run-liveness.cjs');
const { roomMessageOf, dispatchKeyId } = require('../agents/dispatch-events.cjs');
const { standaloneTeamDirectory, isOwnedDirectory } = require('../../session-files.cjs');

const FINDINGS = '## Findings for the ledger';
const git = (cwd, args, options) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...options,
});
const read = file => {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
};
const jsonLine = value => JSON.stringify(value) + '\n';
const LOCK_RETRY = new Set(['ENOENT', 'EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR', 'EPERM', 'EACCES', 'EBUSY']);

function roleChanges({ cwd, commands }) {
  if (commands !== false) {
    return '# Inspecting changes\n\nRun `git --no-optional-locks status --short` and `git --no-pager diff --no-ext-diff --no-textconv HEAD`. '
      + 'Read untracked files listed by status. For committed changes use the base or commit named in the task.';
  }
  const snippet = (args, maxBuffer) => {
    let output;
    try { output = git(cwd, args, { encoding: 'buffer', maxBuffer, timeout: 2000 }); }
    catch (error) {
      if (error.code !== 'ENOBUFS' || !Buffer.isBuffer(error.stdout)) return '(unavailable)';
      output = error.stdout;
    }
    const text = output.subarray(0, maxBuffer).toString('utf8').trimEnd();
    return text + (output.length >= maxBuffer ? '\n… (truncated)' : '') || '(none)';
  };
  const files = snippet(['--no-optional-locks', 'status', '--short', '-uall'], 1024);
  const changes = snippet(['--no-pager', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', 'HEAD', '--'], 2048);
  return `# Changed files (working tree)\n\n${files}\n\n# Tracked changes (bounded excerpts)\n\n${changes}`;
}

function clearDeadLock(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isDirectory()) {
      if (Date.now() - stat.mtimeMs > 10_000) fs.unlinkSync(file);
      return;
    }
    const names = fs.readdirSync(file);
    if (!names.length) { fs.rmdirSync(file); return; }
    if (names.length !== 1) return;
    const owner = /^(\d+)-[\da-f-]{36}$/.exec(names[0]);
    if (!owner) return;
    try { process.kill(Number(owner[1]), 0); return; }
    catch (error) { if (error.code !== 'ESRCH') return; }
    fs.unlinkSync(path.join(file, names[0]));
    fs.rmdirSync(file);
  } catch (error) { if (error.code === 'EACCES' || !LOCK_RETRY.has(error.code)) throw error; }
}

const GIT_ENV = /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|DISCOVERY_ACROSS_FILESYSTEM)$/i;
const SPECIAL_CFG = /^\s*(?:bare\b(?!\s*=\s*false\s*$)|worktree\s*=|worktreeConfig\b|refstorage\b|\[include|\[extensions\][^\n]*\brefstorage\b)/im;

function gitCommonDir(cwd) {
  if (!Object.keys(process.env).some(key => GIT_ENV.test(key))) try {
    const dot = path.join(cwd, '.git'), at = (...p) => fs.lstatSync(path.join(dot, ...p), { throwIfNoEntry: false });
    if (at()?.isDirectory() && at('HEAD')?.isFile() && at('objects')?.isDirectory() && at('refs')?.isDirectory() && at('config')?.isFile()
      && !SPECIAL_CFG.test(read(path.join(dot, 'config')))) return fs.realpathSync.native(dot);
  } catch {}
  try { return path.resolve(cwd, git(cwd, ['rev-parse', '--git-common-dir']).trim()); } catch { return null; }
}

function projectTeam(cwd, create = false) {
  const common = gitCommonDir(cwd);
  return common ? teamAt(common, cwd, create) : null;
}

function standaloneTeam(root, cwd, create = false, options = {}) {
  const { files = fs, platform = process.platform, uid = process.getuid?.() } = options;
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')
    || typeof cwd !== 'string' || !cwd || cwd.includes('\0')) return null;
  let realRoot, realCwd;
  try {
    realRoot = files.realpathSync(root);
    realCwd = files.realpathSync(cwd);
    if (!files.statSync(realRoot).isDirectory() || !files.statSync(realCwd).isDirectory()) return null;
  } catch { return null; }
  const relative = path.relative(realRoot, realCwd);
  if (relative && (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) return null;
  return openTeam(standaloneTeamDirectory(realRoot, { ...options, create }), realCwd, create, { files, platform, uid });
}

// The team in a private directory outside Git; null until its board exists.
function openTeam(directory, cwd, create, { files = fs, platform = process.platform, uid = process.getuid?.() } = {}) {
  const board = path.join(directory, 'board');
  if (create) {
    try { files.mkdirSync(board, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  let stat = files.lstatSync(board, { throwIfNoEntry: false });
  if (!stat) return null;
  const owner = uid ?? files.statSync(directory).uid, forbidden = platform === 'win32' ? 0 : 0o077;
  if (isOwnedDirectory(stat, owner, 0) && !isOwnedDirectory(stat, owner, forbidden)) {
    try { files.chmodSync(board, 0o700); stat = files.lstatSync(board); } catch { /* Refused below. */ }
  }
  if (!isOwnedDirectory(stat, owner, forbidden)) throw new Error(`Unsafe standalone team directory: ${board}`);
  return new Team(directory, cwd);
}

const within = (root, cwd) => {
  try {
    const relative = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(cwd));
    return !relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  } catch { return false; }
};

// Outside Git the members of a local project have their team in the private folder main made for the project (createTeamFolders), with
// their receipts. Those of some lie in the temporary folder, so a run is looked for in both (`apart`; dispatch.cjs privateRuns).
function privateTeam(folder, cwd, create = false) {
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!stat && !create) return null;
  if (!stat || !isOwnedDirectory(stat, process.getuid?.(), process.getuid ? 0o077 : 0)) throw new Error('Unsafe private team directory');
  const team = openTeam(folder, fs.realpathSync(cwd), create);
  // A sandboxed shell can see the folder and still not write in it.
  if (create) fs.rmdirSync(fs.mkdtempSync(path.join(folder, 'open-')));
  return team && Object.assign(team, { apart: true });
}

// The pane's bootstrap names that folder and the project's real one, wherever the pane itself started. It counts only from the data folder
// it lies in itself, where no sandboxed member writes. `closed`: why the folder cannot be used from here.
function paneTeam({ teamFolder, teamRoot }, bootstrap, cwd, create) {
  if (typeof teamFolder !== 'string' || typeof teamRoot !== 'string' || !within(teamRoot, cwd)) return { team: null };
  const dataOf = file => fs.realpathSync.native(path.dirname(path.dirname(file)));
  try { return { team: path.relative(dataOf(bootstrap), dataOf(teamFolder)) ? null : privateTeam(teamFolder, cwd, create) }; }
  catch (error) { return { team: null, closed: error.code || 'unsafe' }; }
}

function paneBootstrap(env) {
  try { return JSON.parse(read(env.AGENTRIX_BOOTSTRAP).replace(/^\uFEFF/, '')); } catch { return null; }
}

// Whether a brokered role ended because the app closed: `said` is what its end says when its channel or its CLI went away, and main,
// which runs both, no longer listens at the address its bootstrap named.
async function endedWithApp(said, bootstrap) {
  if (!bootstrap?.controlAddress || !/^(?:(?:control_)?disconnected|closed|write_failed|process_(?:exited|failed))$/.test(said)) return false;
  const socket = net.connect(bootstrap.controlAddress);
  try { await once(socket, 'connect', { signal: AbortSignal.timeout(1000) }); return false; }
  catch (error) { return error.code === 'ENOENT' || error.code === 'ECONNREFUSED'; }
  finally { socket.on('error', () => {}).destroy(); }
}

// Main's ways to the private folder with a run's receipt, without asking Git: the one the pane's bootstrap names, or by the run's id the one
// main's own list tells (createTeamFolders). A helper has no such list. Null: the receipt, if any, lies in the temporary folder.
const paneReceipts = (env, cwd) => paneTeam(paneBootstrap(env) ?? {}, env.AGENTRIX_BOOTSTRAP, cwd, false).team;
let receiptFolderOf = () => null;
const tellReceiptFolders = find => { receiptFolderOf = find; };
function runReceipts(id) {
  const directory = runId(id) ? receiptFolderOf(id) : null;
  return directory ? { directory, apart: true } : null;
}

// Main's way to the inbox of a local run, in Git or in `folder`, the project's private one. A folder can come into Git while a run of before
// is at work. Without a team `refused` says why: the run works where the project's inbox never reaches ('elsewhere'), a folder cannot be
// read now ('unreadable'), or the run opened no inbox ('no_inbox').
function runTeam(cwd, projectPath, id, folder) {
  const own = projectTeam(cwd), parent = own && projectTeam(projectPath);
  const shared = parent && fs.realpathSync.native(own.directory) === fs.realpathSync.native(parent.directory) ? own : null;
  const opened = team => !!team && fs.existsSync(path.join(team.directory, 'inbox', id + '.jsonl'));
  if (!runId(id)) return { team: null, refused: 'no_inbox' };
  if (opened(shared)) return { team: shared };
  if (!within(projectPath, cwd)) {
    return shared ? { team: shared } : { team: null, refused: [cwd, projectPath].every(place => fs.existsSync(place)) ? 'elsewhere' : 'unreadable' };
  }
  let apart = null;
  try { apart = folder ? privateTeam(folder, cwd) : null; } catch { /* A directory others can open is no team. */ }
  if (opened(apart)) return { team: apart };
  return shared ? { team: shared } : { team: null, refused: own ? 'elsewhere' : 'no_inbox' };
}

function coordinationTeam(cwd, { create = false, env = process.env, ...options } = {}) {
  const common = gitCommonDir(cwd);
  if (common) return { team: teamAt(common, cwd, create), git: true };
  // Main's bootstrap always says which folder, or null for none, and then nothing else in the environment names one. A server's says neither.
  const pane = paneBootstrap(env);
  if (pane?.teamFolder !== undefined) return { ...paneTeam(pane, env.AGENTRIX_BOOTSTRAP, cwd, create), git: false };
  const root = env?.AGENTRIX_STANDALONE_TEAM_ROOT;
  const team = root ? standaloneTeam(root, cwd, create, options) : null;
  return { team, git: false };
}

// The team in Git's common directory `common` (absolute), as found from `cwd`. team-locate.cjs asks Git without blocking.
function teamAt(common, cwd, create = false) {
  // Hosts may confine team writes to explicitly admitted Git directories.
  const roots = process.env.AGENTRIX_TEAM_WRITE_ROOTS;
  if (roots) {
    const real = fs.realpathSync.native(common);
    if (!roots.split(path.delimiter).filter(Boolean).some(root => {
      let admitted; try { admitted = fs.realpathSync.native(root); } catch { return false; }
      const relative = path.relative(admitted, real);
      return !relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    })) return null;
  }
  const directory = path.join(common, 'agentrix');
  if (!create && !fs.existsSync(directory)) return null;
  if (create) fs.mkdirSync(path.join(directory, 'board'), { recursive: true });
  return new Team(directory, cwd);
}

// Legacy 1.6.4 fallback for workers that returned only final text.
function legacyFindings(answer) {
  const at = answer.indexOf(FINDINGS);
  return at < 0 ? '' : answer.slice(at + FINDINGS.length).split(/\n#{1,2} /)[0].trim();
}

function recordFindings({ ledger }, findings, header) {
  if (!ledger) return false;
  const text = Array.isArray(findings) ? findings.filter(item => typeof item === 'string' && item.trim()).map(item => '- ' + item.trim()).join('\n')
    : typeof findings === 'string' ? legacyFindings(findings) : '';
  if (!text) return false;
  const title = String(header).replace(/[\r\n]/g, ' ');
  fs.appendFileSync(ledger, '\n\n' + (title ? '### ' + title + '\n\n' : '') + text + '\n');
  return true;
}

class Team {
  constructor(directory, cwd) {
    this.directory = directory; this.cwd = cwd;
    this.journal = path.join(directory, 'journal.jsonl');
    this.board = path.join(directory, 'board');
  }
  journalHistory() { return readRows(read(this.journal).split(/\r?\n/), 'journal.jsonl'); }
  entries() { return this.journalHistory().entries; }
  queueControl(id, control, notify, record) { return queueControl(this, id, control, notify, record); }
  recordControl(id, _title, control, notify, record) {
    return this.locked(() => recordControl(id, controlOf(control), notify, record));
  }
  async locked(action) {
    const file = path.join(this.directory, 'lock'), owner = `${process.pid}-${randomUUID()}`;
    const temporary = file + '.' + owner, deadline = Date.now() + 15_000;
    fs.mkdirSync(temporary, { mode: 0o700 });
    try {
      fs.closeSync(fs.openSync(path.join(temporary, owner), 'wx'));
      for (;;) {
        // A populated lock directory cannot be replaced. Keep old-style files on the legacy expiry path.
        if (fs.lstatSync(file, { throwIfNoEntry: false })) clearDeadLock(file);
        else {
          try { fs.renameSync(temporary, file); break; }
          catch (error) {
            if (!LOCK_RETRY.has(error.code) || process.platform !== 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
          }
        }
        if (Date.now() > deadline) throw new Error('Team lock is busy');
        await delay(25);
        if (Date.now() > deadline) throw new Error('Team lock is busy');
      }
    } finally {
      if (fs.existsSync(temporary)) {
        fs.rmSync(path.join(temporary, owner), { force: true });
        fs.rmdirSync(temporary);
      }
    }
    try { return await action(); }
    finally {
      fs.unlinkSync(path.join(file, owner));
      try { fs.rmdirSync(file); }
      catch (error) { if (!LOCK_RETRY.has(error.code)) throw error; }
    }
  }
  live() {
    const entries = [];
    for (const name of fs.readdirSync(this.board)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(this.board, name);
      let entry;
      try {
        entry = readBoard(read(file));
      } catch (error) {
        if (error.code?.startsWith('wire.')) throw error;
        continue;
      }
      if (!entry) continue;
      if (processAlive(entry.pid) === false) fs.rmSync(file, { force: true });
      else entries.push(entry);
    }
    return entries;
  }
  // Writes the whole row, as a process takes the run on: once in each. What changes later changes its own fields alone.
  register(options, id) {
    const entry = { id, pid: process.pid, title: options.title, role: options.role, agent: options.agent, model: options.model,
      cwd: options.cwd, allow: options.allow, readOnly: !!options.readOnly || ['调查', '审查'].includes(options.role),
      startedAt: Date.now(), ...(options.seat && { seat: options.seat }) };
    writeBoard(this.board, id, entry);
  }
  // The run may only read after all. Its inbox and a stop under way stay on its row; a run without a row gets none.
  narrow(id) { updateWorker(this, id, { readOnly: true, allow: [] }); }
  release(id) {
    for (const extension of ['.json', '.tmp']) fs.rmSync(path.join(this.board, id + extension), { force: true });
  }
  context(id, before) {
    const workers = this.live().filter(worker => worker.id !== id);
    const working = workers.map(worker => `- ${worker.title} (${worker.agent} ${worker.model}, ${worker.role}): ${worker.allow.length ? worker.allow.join(', ') : 'no file changes'}`).join('\n');
    let status = '', log = '';
    if (before !== undefined) {
      const name = file => /[\s"\\]/.test(file) ? JSON.stringify(file) : file;
      status = before ? before.status.map(entry => `${entry.status} ${entry.source ? name(entry.source) + ' -> ' : ''}${name(entry.file)}`).join('\n') : '(status unavailable)';
    } else {
      try { status = git(this.cwd, ['-c', 'core.quotepath=false', 'status', '--short']).trimEnd(); } catch { status = '(status unavailable)'; }
    }
    try { log = git(this.cwd, ['log', '--oneline', '-5']).trim(); } catch { log = '(history unavailable)'; }
    const lines = status.split(/\r?\n/).filter(Boolean);
    return [`# Working now\n\n${working || '- none'}`,
      `# Repository\n\n${lines.slice(0, 40).join('\n') || '(clean)'}${lines.length > 40 ? `\n… and ${lines.length - 40} more` : ''}\n\n${log || '(no commits)'}`];
  }
  finish(options, { findings, answer, header }) {
    if (!options.ledger) return;
    const ledger = path.relative(this.directory, options.ledger);
    if (/^(?:memory(?:\.legacy)?\.md|(?:journal|memory)\.jsonl(?:\.[^\\/]+\.archive(?:\.pending)?)?)$/i.test(ledger)) return;
    return this.locked(() => recordFindings(options, findings ?? answer, header));
  }
}

function roomToolCatalog(definition, validInput) {
  const string = { type: 'string' };
  const list = [definition('reply_owner', 'Reply using the message_id in the owner @ marker, then continue your current work.',
    { message_id: string, text: { ...string, maxLength: 3800 } }, ['message_id', 'text'])];
  const validate = (name, args) => {
    const schema = list.find(tool => tool.name === name)?.inputSchema;
    if (!schema || !validInput(args, schema) || !validText(args.text) || !runId(args.message_id)) throw new Error('Invalid room tool arguments');
  };
  return {
    createRoomRoleHandler: options => createRoomRoleHandler(options, validate),
    createRoomRoleTools: invoke => ({ list: () => list, tools: Object.fromEntries(list.map(({ name }) => [name, args => {
      validate(name, args);
      return invoke(name, args);
    }])) }),
  };
}

// A role answers only the owner's messages it received; roles do not ask or answer each other.
function createRoomRoleHandler({ team, runId: id, group, seat, emit, record, ownerMessageId, canReply }, validate) {
  const from = { runId: id, seat }, received = new Set();
  if (runId(ownerMessageId)) received.add(ownerMessageId);
  const liveInRoom = worker => worker?.room === group && worker.controls && !worker.closing;
  function observe(control) {
    if (runId(control.room?.ownerMessageId)) received.add(control.room.ownerMessageId);
  }
  async function publish(event) {
    let saved;
    try { saved = await record?.(event); } catch { /* The signed outbox still supplies desktop recovery. */ }
    const recorded = !!saved?.id || saved?.spooled === true;
    if (!emit({ ...event, ...(recorded && { recorded: true }) }) && !recorded) throw new Error('room_event_unavailable');
  }
  async function invoke(name, args) {
    validate(name, args);
    if (canReply && !canReply()) throw new Error('room_unavailable');
    if (team ? !team.live().some(worker => worker.id === id && worker.seat === seat && liveInRoom(worker)) : !ownerMessageId) {
      throw new Error('room_unavailable');
    }
    if (!received.has(args.message_id)) throw new Error('room_message_not_received');
    const event = roomMessageOf({ type: 'room-message', id: randomUUID(), runId: id, at: Date.now(), kind: 'owner-reply', from,
      to: { kind: 'owner' }, replyTo: args.message_id, text: args.text });
    if (!event) throw new Error('Invalid room message');
    await publish(event);
    return { ok: true };
  }
  return { invoke, observe };
}

// Collect events instead of for-await: Node 22 destroys half-open sockets when async iteration ends.
function readRoomFrame(socket) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) { reject(new Error('Socket closed')); return; }
    const chunks = [];
    let bytes = 0, settled = false;
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (error) reject(error);
      else resolve(value);
    };
    const onData = chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if ((bytes += buf.length) > 16384) { done(new Error('Invalid room request')); return; }
      chunks.push(buf);
    };
    const onEnd = () => {
      try { done(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (error) { done(error); }
    };
    const onError = error => done(error);
    const onClose = () => done(new Error('Socket closed'));
    socket.on('data', onData).on('end', onEnd).on('error', onError).on('close', onClose);
    if (socket.readableEnded) onEnd();
  });
}

async function openDispatchRoom({ env, bootstrap, createHandler, earlyInputs, saveBinding, ...options }) {
  const profile = path.dirname(path.dirname(env.AGENTRIX_BOOTSTRAP));
  const group = dispatchKeyId([profile, bootstrap.projectId, bootstrap.leadScope].join('\0'));
  const room = createHandler({ ...options, group });
  const server = await openRoomRoleServer(async (name, input) => {
    await room.ready;
    return room.invoke(name, input);
  });
  try {
    for (const control of earlyInputs.splice(0)) room.observe(control);
    await saveBinding(server.binding);
    return Object.assign(room, server, { group, seat: options.seat });
  } catch (error) { server.close(); throw error; }
}

async function openRoomRoleServer(invoke) {
  const host = '127.0.0.1', token = randomUUID();
  const server = net.createServer({ allowHalfOpen: true }, async socket => {
    socket.setTimeout(17000, () => socket.destroy());
    socket.on('error', () => {});
    let reply;
    try {
      const request = await readRoomFrame(socket);
      if (request.token !== token) throw new Error('room_unavailable');
      reply = { result: await invoke(request.name, request.args) };
    } catch (error) { reply = { error: /^room_\w+$/.test(error.message) ? error.message : 'room_delivery_unavailable' }; }
    if (!socket.destroyed) socket.end(JSON.stringify(reply));
  });
  server.listen(0, host);
  await once(server, 'listening');
  server.unref();
  let closed = false;
  return { binding: { port: server.address().port, token }, close: () => { if (!closed) { closed = true; server.close(); } } };
}

async function callRoomRole(binding, name, args) {
  if (!Number.isInteger(binding?.port) || binding.port < 1 || binding.port > 65535 || !runId(binding.token)) throw new Error('room_unavailable');
  const socket = net.connect(binding.port, '127.0.0.1');
  socket.on('error', () => {});
  socket.setTimeout(17000, () => socket.destroy(new Error('room_unavailable')));
  socket.end(JSON.stringify({ token: binding.token, name, args }));
  const reply = await readRoomFrame(socket).catch(() => { socket.destroy(); throw new Error('room_unavailable'); });
  if (reply.error) throw new Error(reply.error);
  return reply.result;
}

module.exports = {
  projectTeam, standaloneTeam, coordinationTeam, runTeam, paneReceipts, runReceipts, tellReceiptFolders, teamAt, recordFindings, FINDINGS, roleChanges,
  endedWithApp, createRoomRoleHandler, roomToolCatalog, openRoomRoleServer, openDispatchRoom, callRoomRole,
};
