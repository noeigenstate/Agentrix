const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createHash, createHmac, randomUUID, timingSafeEqual } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { isOwnedDirectory, physicalDirectory } = require('../../session-files.cjs');
const { readEnvelope, validSeat, roleOutcome, ROLE_OUTCOMES, verifyDispatchFrame } = require('./dispatch-events.cjs');
const { workerOf } = require('../cli-adapters/workers.cjs');
const { runId } = require('../team/inbox.cjs');

const LEAD_RUN_RETENTION = 30 * 60 * 1000;
const LEAD_RUN_FORMAT = 'agentrix.lead-runs';
const LEAD_RUN_LIMIT = 4 * 1024 * 1024;
const RUNS_CACHE_LIMIT = 64;
const SHARING_ERRORS = ['EPERM', 'EBUSY', 'EACCES'];
const TRANSIENT_READ_ERRORS = ['EMFILE', 'ENFILE', 'EIO'];
const changedReadError = () => Object.assign(new Error('Lead runs changed during read'), { changedWhileRead: true });
const retryableReadError = error => error?.changedWhileRead === true || TRANSIENT_READ_ERRORS.includes(error?.code);
const shouldRetryLeadFile = error => retryableReadError(error) || process.platform === 'win32' && SHARING_ERRORS.includes(error?.code);
// The rule of file-retry.cjs, which the dispatch helper does not carry beside this file (ssh-runtime.cjs).
function retryLeadFileSync(action) {
  for (let attempt = 0; ; attempt++) {
    try { return action(); }
    catch (error) {
      if (attempt === 4 || !shouldRetryLeadFile(error)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
    }
  }
}
const runsCache = new Map();
const physicalDirectoryAsync = value => fsp.realpath(value).catch(() => value);
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : undefined;
const paneId = value => typeof value === 'string' && /^[a-z\d_-]{1,100}$/i.test(value);
const leadRunFile = (bootstrap, id) => paneId(id) ? path.join(path.dirname(bootstrap), `lead-runs-${id}.json`) : null;

function checkArtifactStamp(run, suffix = '') {
  const { folder, token } = run.artifacts ?? {};
  if (!runId(token) || typeof folder !== 'string' || !path.isAbsolute(folder) || !/^agentrix-role-[a-z\d]+$/i.test(path.basename(folder))) return 'missing';
  try {
    const ok = isOwnedDirectory(fs.lstatSync(folder), process.getuid?.(), process.getuid ? 0o022 : 0)
      && readPrivateText(path.join(folder, '.agentrix-role' + suffix), 36) === token;
    return ok ? 'present' : 'missing';
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? 'missing' : 'unknown';
  }
}

const hasArtifactStamp = (run, suffix = '') => checkArtifactStamp(run, suffix) === 'present';
const answerRead = run => run.answerRead === true || hasArtifactStamp(run, '-read');
function expired(run, now) {
  return run.end && now - (run.endedAt ?? run.observedEndAt) > LEAD_RUN_RETENTION
    && (run.lost || answerRead(run) || checkArtifactStamp(run) === 'missing');
}

const validPrivateStat = (stat, limit) => stat.isFile() && stat.size <= limit
  && (!process.getuid || stat.uid === process.getuid() && !(stat.mode & 0o077));

function readPrivateText(file, limit) {
  const stat = fs.lstatSync(file);
  if (!validPrivateStat(stat, limit)) return;
  const fd = fs.openSync(file, 'r');
  try {
    if (!sameFile(stat, fs.fstatSync(fd))) return;
    const buffer = Buffer.alloc(stat.size + 1);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes === stat.size) return buffer.toString('utf8', 0, bytes);
  } finally { fs.closeSync(fd); }
}

async function readPrivateTextAsync(file, limit) {
  const stat = await fsp.lstat(file);
  if (!validPrivateStat(stat, limit)) return;
  const handle = await fsp.open(file, 'r');
  try {
    if (!sameFile(stat, await handle.stat())) return;
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === stat.size) return buffer.toString('utf8', 0, bytesRead);
  } finally { await handle.close(); }
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const signer = key => Object.assign(
  body => createHmac('sha256', key).update(JSON.stringify(body)).digest(),
  { keyId: createHash('sha256').update(key).digest('hex') },
);

function parseLeadRunSession(envelope, bootstrap, directory, projectDirectory, roleProjectDirectory) {
  const { projectId, projectPath, sessionKey, leadScope = null } = envelope;
  if (!paneId(projectId) || typeof sessionKey !== 'string' || !sessionKey || leadScope !== null && !runId(leadScope)
    || !path.isAbsolute(projectPath ?? '')) return;
  const relative = path.relative(projectDirectory, directory);
  if (!relative || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return;
  const file = leadRunFile(path.join(directory, path.basename(bootstrap)), projectId);
  return { projectId, projectDirectory, roleProjectDirectory, sessionKey, leadScope, file, sign: signer(sessionKey) };
}

function leadRunSession(bootstrap) {
  try {
    if (!path.isAbsolute(bootstrap ?? '')) return;
    const directory = fs.realpathSync(path.dirname(bootstrap));
    if (!isOwnedDirectory(fs.lstatSync(directory), process.getuid?.(), process.getuid ? 0o077 : 0)) return;
    const text = readPrivateText(bootstrap, 256 * 1024);
    const envelope = readEnvelope(text?.replace(/^\uFEFF/, ''), { format: 'agentrix.bootstrap' }).value;
    const { projectPath, roleProjectPath = projectPath } = envelope;
    if (!path.isAbsolute(projectPath ?? '')) return;
    const projectDirectory = physicalDirectory(projectPath);
    const roleProjectDirectory = roleProjectPath === projectPath ? projectDirectory : physicalDirectory(roleProjectPath);
    return parseLeadRunSession(envelope, bootstrap, directory, projectDirectory, roleProjectDirectory);
  } catch { /* A missing bootstrap leaves the in-memory tools usable. */ }
}

async function leadRunSessionAsync(bootstrap) {
  try {
    if (!path.isAbsolute(bootstrap ?? '')) return;
    const directory = await fsp.realpath(path.dirname(bootstrap));
    if (!isOwnedDirectory(await fsp.lstat(directory), process.getuid?.(), process.getuid ? 0o077 : 0)) return;
    const text = await readPrivateTextAsync(bootstrap, 256 * 1024);
    const envelope = readEnvelope(text?.replace(/^\uFEFF/, ''), { format: 'agentrix.bootstrap' }).value;
    const { projectPath, roleProjectPath = projectPath } = envelope;
    if (!path.isAbsolute(projectPath ?? '')) return;
    const projectDirectory = await physicalDirectoryAsync(projectPath);
    const roleProjectDirectory = roleProjectPath === projectPath ? projectDirectory : await physicalDirectoryAsync(roleProjectPath);
    return parseLeadRunSession(envelope, bootstrap, directory, projectDirectory, roleProjectDirectory);
  } catch { /* A missing bootstrap leaves the in-memory tools usable. */ }
}

// Only the desktop selects the pane's active channel. A thread identifies a resume, but a
// handoff changes the thread without changing the scope and /new can reuse the same thread.
const channelId = value => typeof value === 'string' && /^[a-f\d]{64}$/.test(value);
const activeChannel = (directory, id) => path.join(directory, `active-${id}.json`);
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');

// Only /new reusing an alias needs an override. Closing the pane advances the base for all aliases at once.
function generations(directory, id) {
  const file = activeChannel(directory, id), initialized = file + '.initialized';
  const active = fs.lstatSync(file, { throwIfNoEntry: false }) && JSON.parse(readPrivateText(file, LEAD_RUN_LIMIT));
  if (!active && fs.existsSync(initialized)) throw new Error('Missing role generation');
  if (!active || active.closed === true || channelId(active.id) && channelId(active.identity)) {
    // Pre-generation channels already have the original thread name or a private alias beside them.
    const base = active?.closed === true ? 1 : 0;
    writePrivateJson(file, { base, generation: base, history: {} });
    writePrivateJson(initialized, true);
    return { base, generation: base, history: {} };
  }
  const { base, generation, history } = active;
  if (!Number.isSafeInteger(base) || base < 0 || !Number.isSafeInteger(generation) || generation < base ||
    generation > base && (!history || !Object.values(history).includes(generation))) throw new Error('Invalid role generation');
  return { base, generation, history: generation === base ? {} : history };
}

function retireRoleConversation(profile, id) {
  if (!profile || !paneId(id)) return;
  const directory = path.join(profile, 'role-delivery');
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat || !isOwnedDirectory(stat, process.getuid?.(), process.getuid ? 0o077 : 0)) return;
  const base = generations(directory, id).generation + 1;
  writePrivateJson(activeChannel(directory, id), { base, generation: base, history: {} });
}

function selectChannel(directory, session, identity, inheritedId) {
  const { projectId, roleProjectDirectory, leadScope } = session;
  const state = generations(directory, projectId);
  const generation = state.history[identity] ?? state.base;
  if (!Number.isSafeInteger(generation) || generation < state.base || generation > state.generation) return;
  const name = generation ? digest([identity, generation]) : identity;
  const alias = path.join(directory, name + '.json');
  const id = inheritedId ?? (fs.existsSync(alias) ? JSON.parse(readPrivateText(alias, 128)) : name);
  if (!channelId(id)) return;
  const file = path.join(directory, id, 'endpoint.json');
  if (id === name && !fs.existsSync(file)) return { id, leadScope, generation };
  const prior = JSON.parse(readPrivateText(file, 8192));
  if (prior.id !== id || prior.projectId !== projectId || prior.projectPath !== roleProjectDirectory
    || (prior.generation ?? 0) < state.base || prior.leadScope != null && !runId(prior.leadScope)) return;
  if (leadScope && prior.leadScope !== leadScope) {
    state.history[identity] = ++state.generation;
    writePrivateJson(activeChannel(directory, projectId), state);
    return { id: digest([identity, state.generation]), leadScope, generation: state.generation };
  }
  if (inheritedId && id !== name) writePrivateJson(alias, id);
  return { id, leadScope: prior.leadScope ?? null, generation: prior.generation };
}

function bindRoleConversation(file, agent, thread, inheritedId) {
  if (!file || !wordId(thread) || !workerOf(agent)) return;
  const session = leadRunSession(file);
  if (!session || !/^runtime-[a-z\d]+$/i.test(path.basename(path.dirname(file)))) return;
  const directory = path.join(path.dirname(path.dirname(file)), 'role-delivery');
  const identity = digest([session.projectId, session.roleProjectDirectory, agent, thread]);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!isOwnedDirectory(fs.lstatSync(directory), process.getuid?.(), process.getuid ? 0o077 : 0)) throw new Error('Unsafe role delivery directory');
  let selected;
  try { selected = selectChannel(directory, session, identity, inheritedId); }
  catch { /* A damaged pointer cannot establish ownership. Leave it and the outbox intact. */ }
  if (!selected) return { leadScopePending: true };
  const { id, leadScope, generation } = selected;
  const root = path.join(directory, id);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!isOwnedDirectory(fs.lstatSync(root), process.getuid?.(), process.getuid ? 0o077 : 0)) throw new Error('Unsafe role conversation directory');
  const keyFile = path.join(root, 'key');
  try { fs.writeFileSync(keyFile, randomUUID(), { mode: 0o600, flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const key = readPrivateText(keyFile, 36);
  if (!runId(key)) throw new Error('Unreadable role delivery key');
  const endpoint = JSON.parse(readPrivateText(file, 256 * 1024));
  const info = { id, leadScope, generation, projectId: session.projectId, projectPath: session.roleProjectDirectory, key, file,
    pipeName: endpoint.pipeName, sessionKey: endpoint.sessionKey, controlAddress: endpoint.controlAddress, controlCapability: endpoint.controlCapability };
  writePrivateJson(path.join(root, 'endpoint.json'), info);
  writePrivateJson(file + '.role-delivery', { id, sessionKey: session.sessionKey, leadScope: session.leadScope });
  return { ...info, root };
}

const wordId = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value);
function writePrivateJson(file, value, { flush = true } = {}) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush });
    retryLeadFileSync(() => fs.renameSync(temporary, file));
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
}

function readRoleConversation(file, cwd, session) {
  if (!session) return null;
  try {
    const resolved = cwd === session.projectDirectory ? cwd : physicalDirectory(cwd);
    const relative = path.relative(session.roleProjectDirectory, resolved);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    const { id, sessionKey, leadScope = null } = JSON.parse(readPrivateText(file + '.role-delivery', 512));
    if (!channelId(id) || session.sessionKey !== sessionKey || session.leadScope !== leadScope) return null;
    const root = path.join(path.dirname(path.dirname(file)), 'role-delivery', id);
    const info = JSON.parse(readPrivateText(path.join(root, 'endpoint.json'), 8192));
    if (info.id !== id || info.projectId !== session.projectId || info.projectPath !== session.roleProjectDirectory
      || info.sessionKey !== sessionKey || !runId(info.key)) return null;
    return { ...info, root };
  } catch { return null; }
}

async function readRoleConversationAsync(file, cwd, session) {
  if (!session) return null;
  try {
    const resolved = cwd === session.projectDirectory ? cwd : await physicalDirectoryAsync(cwd);
    const relative = path.relative(session.roleProjectDirectory, resolved);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    const { id, sessionKey, leadScope = null } = JSON.parse(await readPrivateTextAsync(file + '.role-delivery', 512));
    if (!channelId(id) || session.sessionKey !== sessionKey || session.leadScope !== leadScope) return null;
    const root = path.join(path.dirname(path.dirname(file)), 'role-delivery', id);
    const info = JSON.parse(await readPrivateTextAsync(path.join(root, 'endpoint.json'), 8192));
    if (info.id !== id || info.projectId !== session.projectId || info.projectPath !== session.roleProjectDirectory
      || info.sessionKey !== sessionKey || !runId(info.key)) return null;
    return { ...info, root };
  } catch { return null; }
}

function roleConversation(file, cwd) {
  return readRoleConversation(file, cwd, leadRunSession(file));
}

function cachedLeadRuns(file, stat, projectId, keyId) {
  const entry = runsCache.get(file);
  if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size
    || entry.ino !== stat.ino || entry.dev !== stat.dev
    || entry.projectId !== projectId || entry.keyId !== keyId) return null;
  return structuredClone(entry.runs);
}

function rememberLeadRuns(file, stat, projectId, keyId, runs) {
  if (!runsCache.has(file) && runsCache.size >= RUNS_CACHE_LIMIT) runsCache.delete(runsCache.keys().next().value);
  runsCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, dev: stat.dev, projectId, keyId, runs: structuredClone(runs) });
}

function verifyLeadRuns(text, projectId, sign) {
  const { value } = readEnvelope(text, { format: LEAD_RUN_FORMAT, legacy: false });
  const { mac, ...body } = value;
  if (body.projectId !== projectId || !Array.isArray(body.runs) || typeof mac !== 'string' || !/^[a-f\d]{64}$/.test(mac)
    || !timingSafeEqual(Buffer.from(mac, 'hex'), sign(body))) return null;
  return body.runs.filter(run => runId(run?.id) && timestamp(run.updatedAt) !== undefined);
}

function readLeadRunsOnce(file, projectId, sign) {
  try {
    const stat = fs.lstatSync(file);
    if (!validPrivateStat(stat, LEAD_RUN_LIMIT)) { runsCache.delete(file); return []; }
    const hit = cachedLeadRuns(file, stat, projectId, sign.keyId);
    if (hit) return hit;
    const fd = fs.openSync(file, 'r');
    let text;
    try {
      if (!sameFile(stat, fs.fstatSync(fd))) throw changedReadError();
      const buffer = Buffer.alloc(stat.size + 1);
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (bytes !== stat.size) throw changedReadError();
      text = buffer.toString('utf8', 0, bytes);
    } finally { fs.closeSync(fd); }
    const runs = verifyLeadRuns(text, projectId, sign);
    if (!runs) { runsCache.delete(file); return []; }
    rememberLeadRuns(file, stat, projectId, sign.keyId, runs);
    return runs;
  } catch (error) {
    if (SHARING_ERRORS.includes(error?.code) || retryableReadError(error)) throw error;
    runsCache.delete(file);
    return [];
  }
}

function readLeadRuns(file, projectId, sign) {
  for (let attempt = 0; ; attempt++) {
    try { return readLeadRunsOnce(file, projectId, sign); }
    catch (error) {
      if (attempt === 4 || !error?.changedWhileRead) throw error;
    }
  }
}

async function readLeadRunsAsync(file, projectId, sign) {
  try {
    const stat = await fsp.lstat(file);
    if (!validPrivateStat(stat, LEAD_RUN_LIMIT)) { runsCache.delete(file); return []; }
    const hit = cachedLeadRuns(file, stat, projectId, sign.keyId);
    if (hit) return hit;
    const handle = await fsp.open(file, 'r');
    let text;
    try {
      if (!sameFile(stat, await handle.stat())) throw changedReadError();
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== stat.size) throw changedReadError();
      text = buffer.toString('utf8', 0, bytesRead);
    } finally { await handle.close(); }
    const runs = verifyLeadRuns(text, projectId, sign);
    if (!runs) { runsCache.delete(file); return []; }
    rememberLeadRuns(file, stat, projectId, sign.keyId, runs);
    return runs;
  } catch (error) {
    if (SHARING_ERRORS.includes(error?.code) || retryableReadError(error)) throw error;
    runsCache.delete(file);
    return [];
  }
}

// The signed manifest ties a run to this conversation; the private folder and its marker tie the folder to the run. The
// role's memory binding is not consulted: a malformed one must not hide a result that is on disk.
function validLeadRun(run, tempRoot) {
  const { artifacts, out, cwd, seat, title, agent, allow, readOnly, calledAt, observedStartAt, observedEndAt, endedAt, end } = run;
  const folder = artifacts?.folder;
  // Role folders are made under the temp root's real path; the root may be a junction, a link or a short name.
  if (typeof folder !== 'string' || path.relative(physicalDirectory(tempRoot), path.dirname(folder)) || out !== path.join(folder, 'answer.md') || !runId(artifacts.token)
    || typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0') || !validSeat(seat) || typeof title !== 'string'
    || !workerOf(agent) || !Array.isArray(allow) || !allow.every(glob => typeof glob === 'string') || typeof readOnly !== 'boolean'
    || [calledAt, observedStartAt].some(at => timestamp(at) === undefined) || endedAt !== undefined && timestamp(endedAt) === undefined
    || end !== undefined && (typeof end !== 'string' || timestamp(observedEndAt) === undefined)) return false;
  try { return !path.relative(folder, fs.realpathSync(folder)) && hasArtifactStamp(run); } catch { return false; }
}

// A lock left behind names this live process, so nobody would ever clear it.
function removeLeadLock(lock, owner) {
  try { retryLeadFileSync(() => fs.unlinkSync(path.join(lock, owner))); } catch {}
  try { fs.rmdirSync(lock); } catch {}
}

function clearAbandonedLeadLock(lock) {
  try {
    if (!fs.lstatSync(lock).isDirectory()) return;
    const [owner, ...other] = fs.readdirSync(lock);
    if (!owner) { fs.rmdirSync(lock); return; }
    const match = /^(\d+)-[a-f\d-]{36}$/.exec(owner);
    if (other.length || !match) return;
    try { process.kill(Number(match[1]), 0); }
    catch (error) { if (error.code === 'ESRCH') removeLeadLock(lock, owner); }
  } catch { /* The lock holder can finish before the next attempt. */ }
}

async function withLeadLock(file, action) {
  const lock = file + '.lock', owner = `${process.pid}-${randomUUID()}`, candidate = `${lock}.${owner}`;
  fs.mkdirSync(candidate, { mode: 0o700 });
  try {
    // Publish the owner and lock together. Rename cannot replace a populated directory.
    fs.writeFileSync(path.join(candidate, owner), '', { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(candidate, lock); break; }
      catch (error) {
        if (attempt === 40 || !['EEXIST', 'ENOTEMPTY', ...SHARING_ERRORS].includes(error.code)) throw error;
        clearAbandonedLeadLock(lock);
        await delay(25);
      }
    }
    try { await action(); } finally { removeLeadLock(lock, owner); }
  } finally { removeLeadLock(candidate, owner); }
}

async function retryLeadFile(action) {
  for (let attempt = 0; ; attempt++) {
    try { return await action(); }
    catch (error) {
      if (attempt === 4 || !shouldRetryLeadFile(error)) throw error;
      await delay(10 * 2 ** attempt);
    }
  }
}

async function writeLeadRuns(file, value, stillCurrent, durable = false) {
  const text = JSON.stringify(value), temporary = `${file}.${randomUUID()}.tmp`;
  if (Buffer.byteLength(text) > LEAD_RUN_LIMIT) return;
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    await retryLeadFile(() => {
      if (!stillCurrent()) return;
      const written = fs.lstatSync(temporary);
      fs.renameSync(temporary, file);
      runsCache.delete(file);
      if (!durable) {
        const current = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stillCurrent() && current && sameFile(written, current)) { fs.rmSync(file, { force: true }); runsCache.delete(file); }
      }
    });
  } finally { try { fs.unlinkSync(temporary); } catch {} }
}

function latestLeadRun(old, next) {
  if (!old) return next;
  if (!!old.end !== !!next.end) return next.end ? next : old;
  if (old.end && !!old.lost !== !!next.lost) return next.lost ? old : next;
  return next.updatedAt >= (old.updatedAt ?? 0) ? next : old;
}

// A turn's batch member list, once written, stays: a copy of a run made before the list (its start, a reload, another tool
// process) may be saved after it, and may win as the later or the ended copy. A start saved after its turn's list was written
// without it joins no batch: its end wakes the lead on its own. The list of the members a closing app cut off (listCutOffBatch) takes
// the place of their turns' lists, so such a copy does not bring those back. The copy on disk goes first in `copies`.
function keepBatchMembers(chosen, copies) {
  const cutOff = copies.find(run => run?.id === chosen.id && run.batch?.cutOff)?.batch;
  if (cutOff) return { ...chosen, batch: cutOff };
  const id = chosen.batch?.id;
  if (!id || Array.isArray(chosen.batch.members)) return chosen;
  const sealed = copies.find(run => run?.batch?.id === id && Array.isArray(run.batch.members))?.batch;
  if (!sealed) return chosen;
  if (sealed.members.includes(chosen.id)) return { ...chosen, batch: sealed };
  const { batch, ...alone } = chosen;
  return alone;
}

// A start joins its turn's batch only while that turn runs. One first saved after its turn ended (the router clears the turn file
// before the list is written) joins none: sealLeadBatch may have looked already and found nothing, so it would wait SEAL_MS
// unlisted (role-batches.cjs); alone, its end wakes the lead at once.
function joinLiveTurn(run, prior, bootstrap) {
  const id = run.batch?.id;
  if (!id || Array.isArray(run.batch.members) || prior?.batch?.id === id || readLeadTurn(bootstrap)?.id === id) return run;
  const { batch, ...alone } = run;
  return alone;
}

// Edits a lead's run list on disk, one edit at a time, each under the list's lock. An edit that returns false writes nothing.
function leadRunWriter(bootstrap, { projectId, file, sessionKey, leadScope, sign, durable = false }, now) {
  const stillCurrent = () => {
    const current = manifestSession(bootstrap);
    return current?.file === file && current.sessionKey === sessionKey && current.leadScope === leadScope;
  };
  const read = () => readLeadRuns(file, projectId, sign);
  const readAsync = () => readLeadRunsAsync(file, projectId, sign);
  let queued = Promise.resolve();
  const update = edit => {
    queued = queued.then(() => withLeadLock(file, async () => {
      if (!stillCurrent()) return;
      const known = new Map((await retryLeadFile(read)).map(run => [run.id, run]));
      if (edit(known) === false) return;
      const retained = [...known.values()].filter(run => !expired(run, now()));
      const body = { format: LEAD_RUN_FORMAT, version: 1, projectId, runs: retained };
      await writeLeadRuns(file, { ...body, mac: sign(body).toString('hex') }, stillCurrent, durable);
    })).catch(() => {});
    return queued;
  };
  return { stillCurrent, read, readAsync, update };
}

function leadRunRegistry(bootstrap, tempRoot, runs, now) {
  const session = leadRunSession(bootstrap);
  if (!session) return;
  const manifest = manifestSession(bootstrap, session), { leadScope } = manifest, root = physicalDirectory(tempRoot);
  const { stillCurrent, readAsync, update } = leadRunWriter(bootstrap, manifest, now);
  const belongs = run => (run.leadScope ?? null) === leadScope;
  const validate = run => validLeadRun(run, root);
  function save(changed, removed) {
    const edits = changed.filter(run => runId(run.id)).map(run => {
      run.updatedAt = Math.max(now(), (run.updatedAt ?? 0) + 1);
      return { ...run, cwd: path.resolve(run.cwd), ...(leadScope && { leadScope }) };
    });
    return update(known => {
      for (const run of edits) {
        const prior = known.get(run.id);
        if (!prior || belongs(prior)) {
          known.set(run.id, { ...joinLiveTurn(keepBatchMembers(latestLeadRun(prior, run), [prior, run, ...known.values()]), prior, bootstrap),
            ...(prior?.answerRead || run.answerRead ? { answerRead: true } : {}) });
        }
      }
      if (removed && known.has(removed) && belongs(known.get(removed))) known.delete(removed);
    });
  }
  async function load() {
    if (!stillCurrent()) return;
    let saved;
    try { saved = await retryLeadFile(readAsync); } catch { return; }
    for (const entry of saved) {
      if (!belongs(entry) || expired(entry, now())) continue;
      if (!runs.has(entry.id) && !await validate(entry)) continue;
      const current = runs.get(entry.id);
      if (!current) runs.set(entry.id, entry);
      else if (current.out === entry.out && current.artifacts.token === entry.artifacts?.token && latestLeadRun(current, entry) === entry) {
        Object.assign(current, keepBatchMembers(entry, [entry, current]), { lost: entry.lost });
      }
    }
    if (saved.some(run => expired(run, now()))) await save([]);
  }
  const ready = load();
  return { save, load: () => ready.then(load), validate };
}

// Seals the batch of a local lead's turn once the turn has ended (native-session/host.cjs leadTurnEnded): the runs the turn
// started as its batch (role-tools.cjs start_role), in the order the lead called them, are listed by the turn's id in each of
// them. A list already written stays.
function sealLeadBatch(bootstrap, id, now = Date.now) {
  const session = manifestSession(bootstrap);
  if (!session || !runId(id)) return Promise.resolve();
  return leadRunWriter(bootstrap, session, now).update(known => {
    const runs = [...known.values()].filter(run => (run.leadScope ?? null) === session.leadScope && run.batch?.id === id);
    if (!runs.length || runs.some(run => Array.isArray(run.batch.members))) return false;
    const batch = { id, members: runs.sort((a, b) => a.calledAt - b.calledAt).map(run => run.id) };
    for (const run of runs) known.set(run.id, { ...run, batch });
  });
}

// Lists the runs `ids`, in the lead's order, as one batch: the members the closing app cut off, whichever turns started them, and what
// ended beside them untold (dispatch-intake.cjs joinCutOff). Each has ended, so their ends are read together, as a discussion's are.
function listCutOffBatch(bootstrap, ids, now = Date.now) {
  const session = manifestSession(bootstrap);
  if (!session) return Promise.resolve();
  return leadRunWriter(bootstrap, session, now).update(known => {
    const members = ids.filter(id => known.has(id)), batch = { id: randomUUID(), members, cutOff: true };
    for (const id of members) known.set(id, { ...known.get(id), batch });
  });
}

function manifestSession(bootstrap, session = leadRunSession(bootstrap)) {
  if (!session) return;
  const channel = readRoleConversation(bootstrap, session.projectDirectory, session);
  return channel ? { ...session, leadScope: channel.leadScope ?? null, file: path.join(channel.root, 'runs.json'), sign: signer(channel.key), durable: true } : session;
}

async function manifestSessionAsync(bootstrap, session) {
  const resolved = session ?? await leadRunSessionAsync(bootstrap);
  if (!resolved) return;
  const channel = await readRoleConversationAsync(bootstrap, resolved.projectDirectory, resolved);
  return channel ? { ...resolved, leadScope: channel.leadScope ?? null, file: path.join(channel.root, 'runs.json'), sign: signer(channel.key), durable: true } : resolved;
}

const watchedLeadRunFile = (bootstrap, id) => manifestSession(bootstrap)?.file ?? leadRunFile(bootstrap, id);

function readLeadRolesSync(bootstrap, { terminalId, sessionKey, projectPath, recovery = false } = {}) {
  const session = manifestSession(bootstrap);
  if (!session || session.projectId !== terminalId || !recovery && session.sessionKey !== sessionKey) return [];
  if (projectPath && path.relative(session.roleProjectDirectory, physicalDirectory(projectPath))) return [];
  const { file, projectId, sign, leadScope } = session;
  return readLeadRuns(file, projectId, sign).filter(run => (run.leadScope ?? null) === leadScope);
}

async function readLeadRolesAsync(bootstrap, { terminalId, sessionKey, projectPath, recovery = false } = {}) {
  const session = await manifestSessionAsync(bootstrap);
  if (!session || session.projectId !== terminalId || !recovery && session.sessionKey !== sessionKey) return [];
  if (projectPath && path.relative(session.roleProjectDirectory, await physicalDirectoryAsync(projectPath))) return [];
  const { file, projectId, sign, leadScope } = session;
  return (await readLeadRunsAsync(file, projectId, sign)).filter(run => (run.leadScope ?? null) === leadScope);
}

function readLeadRoles(bootstrap, binding) {
  return retryLeadFile(() => readLeadRolesAsync(bootstrap, binding)).catch(() => []);
}

async function leadRunSnapshot(bootstrap, { calls, readReceipt, ...binding } = {}) {
  const now = binding.now ?? Date.now();
  const current = (await readLeadRoles(bootstrap, binding)).filter(run => !expired(run, now));
  const rows = await Promise.all(current.map(async run => {
    const call = calls?.get(run.id);
    let receipt;
    if (!call) {
      try { receipt = await readReceipt?.(run.cwd, run.id); } catch { /* The signed manifest may still know its status. */ }
    }
    const done = call?.done || run.end || receipt?.settled;
    if (done && answerRead(run)) return null;
    return { run_id: run.id, seat: run.seat, title: call?.title || run.title, status: done ? 'ended' : call || receipt ? 'running' : 'unknown' };
  }));
  return rows.filter(Boolean);
}

async function findLeadRun(bootstrap, id, session) {
  const manifest = await manifestSessionAsync(bootstrap, session);
  if (!manifest) return;
  const { file, projectId, sign, leadScope } = manifest;
  const runs = await retryLeadFile(() => readLeadRunsAsync(file, projectId, sign)).catch(() => []);
  return runs.find(run => run.id === id && (run.leadScope ?? null) === leadScope);
}
const isLeadRun = async (bootstrap, id) => !!await findLeadRun(bootstrap, id);

// What a run said last whose helper went before it saved a result: its answer file, taken as that helper would have
// (integration/role-artifacts.cjs settleRoleResult). Null when it said nothing.
async function lastWords(folder) {
  try {
    const answer = await readPrivateTextAsync(path.join(folder, 'answer.md'), LEAD_RUN_LIMIT);
    if (answer === undefined) throw new Error('Unreadable role answer');
    return answer.trim() ? { source: 'final-text', answer } : null;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// `unreadable`: a file of the run could not be read, also when tried again. The end is told all the same, and says so.
async function readLeadHandback(s, project, id, { readStored, readArtifact }) {
  if (!s?.bootstrapFile || !project || project.kind === 'ssh' || !runId(id)) return null;
  const session = await leadRunSessionAsync(s.bootstrapFile);
  const channel = await readRoleConversationAsync(s.bootstrapFile, project.path, session);
  const entry = await findLeadRun(s.bootstrapFile, id, session);
  // Which model answered is told of a run that had one of its own.
  const ran = entry?.route && { route: { ...entry.route, ...(entry.routing?.observed?.model && { model: entry.routing.observed.model }) } };
  const stored = channel && await readStored(project, { id, leadId: channel.id }, entry?.cwd ?? project.path);
  const saved = stored?.state === 'ended' || stored?.source === 'finish-role' ? { ...stored, ...ran } : null;
  if (!entry) return saved;
  const stamp = checkArtifactStamp(entry), folder = entry.artifacts?.folder;
  let unreadable = stamp === 'unknown';
  const read = action => stamp === 'present' ? retryLeadFile(action).catch(() => { unreadable = true; }) : null;
  // Memory owns the saved answer, but only the run's own result file holds its risk declaration.
  const result = await read(() => readArtifact(folder, id));
  if (saved?.answer != null) return Array.isArray(result?.risks) ? { ...saved, risks: result.risks } : saved;
  return { ...saved, ...(result ?? await read(() => lastWords(folder))), seat: entry.seat, title: entry.title, ...ran, ...(unreadable && { unreadable }) };
}
// The lead already took this role's result with role_result: its end notice has nothing left to tell.
const isLeadRunRead = async (bootstrap, id) => { const run = await findLeadRun(bootstrap, id); return !!run && answerRead(run); };

// A conversation's delivered end survives eviction from the pane's bounded notice journal.
function deliveredExit(channel, id) {
  try {
    const frame = JSON.parse(readPrivateText(path.join(channel.root, 'events', id, 'delivered.json'), 16384));
    return frame?.type === 'dispatch-end' && frame.id === id && frame.projectId === channel.projectId && frame.reason === 'exit'
      && verifyDispatchFrame(frame, channel.key);
  } catch { return false; }
}

const cleanExit = run => run?.reason === 'exit' && (run.exitCode == null || run.exitCode === 0);
const handedBack = result => result?.state === 'ended' && cleanExit(result) && result.source === 'finish-role';
const startOf = run => timestamp(run.startedAt ?? run.observedStartAt ?? run.calledAt);

// A later attempt counts only inside this lead's signed list, or when both results belong to its durable conversation.
// Missing evidence leaves the failure for the lead to see.
async function supersededLeadFailure(s, project, event, result, deps) {
  if (project.kind === 'ssh' || !event.reason || ['exit', 'killed'].includes(event.reason) || result?.reason === 'exit') return false;
  const { terminalId, sessionKey, roleDeliveryId } = s;
  const session = roleDeliveryId ? await leadRunSessionAsync(s.bootstrapFile) : null;
  const channel = roleDeliveryId && await readRoleConversationAsync(s.bootstrapFile, project.path, session);
  if (roleDeliveryId && (channel?.id !== roleDeliveryId || channel.projectId !== terminalId || channel.sessionKey !== sessionKey)) return false;
  const runs = await readLeadRoles(s.bootstrapFile, { terminalId, sessionKey, projectPath: project.path });
  const byId = new Map(runs.map(run => [run.id, run])), original = byId.get(event.id);
  const received = id => deps.hasRoleNotice?.(terminalId, { id, kind: 'finished' }) || byId.has(id) && answerRead(byId.get(id)) || channel && deliveredExit(channel, id);
  const sameBatch = id => original?.batch?.id && original.batch.id === byId.get(id)?.batch?.id;
  if (runId(original?.taskId)) {
    for (const run of runs) {
      if (run.taskId !== original.taskId || sameBatch(run.id) || !(startOf(run) > startOf(original)) || !received(run.id)) continue;
      if (cleanExit(run) || !run.reason && handedBack(await deps.readLeadHandback?.(s, project, run.id))) return true;
    }
  }
  // Read results age out of the manifest. Follow the project record's next run of this task, including intervening failures.
  if (!channel || result?.state !== 'ended' || !deps.readRoleTask) return false;
  const cwd = original?.cwd ?? project.path;
  const task = await deps.readRoleTask(project, event.id, cwd);
  if (!runId(task?.taskId) || !runId(task.next?.runId) || original?.taskId && original.taskId !== task.taskId) return false;
  const start = timestamp((await deps.readRunView(project, event.id, cwd))?.view?.startedAt);
  if (start === undefined) return false;
  const seen = new Set([event.id]);
  let id = task.next.runId;
  while (runId(id) && !seen.has(id)) {
    seen.add(id);
    const retry = await deps.readRoleTask(project, id, cwd);
    if (retry?.taskId !== task.taskId) return false;
    if (!sameBatch(id) && handedBack(await deps.readLeadHandback(s, project, id)) && timestamp((await deps.readRunView(project, id, cwd))?.view?.startedAt) > start) {
      if (received(id)) return true;
      const facts = await deps.runFacts?.read(terminalId, cwd, { runId: id, types: ['role-result-read'] });
      if (facts?.some(fact => fact.id === id && fact.found === true)) return true;
    }
    id = retry.next?.runId;
  }
  return false;
}

// The batch of a lead's run, the turn that started it (role-tools.cjs start_role): its id, and once that turn has ended its
// members in the lead's order, each with its folder, whether the lead read it, whether the list still holds it (`gone`) and whether
// the lead's tools found its receipt lost (`lost`). Null when the run has no batch or the list cannot be read: its end then wakes
// the lead on its own. The researchers of a discussion are a batch apart from the turn's others: its id is the discussion's, `turn` the
// turn's, and `discussion` its members known so far, also before the list, with the runs that carry one of them on. The members a closing
// app cut off (listCutOffBatch) are told together in the same way, those of a discussion among them.
async function leadBatch(bootstrap, id) {
  const session = await manifestSessionAsync(bootstrap);
  if (!session) return null;
  const { file, projectId, sign, leadScope } = session;
  const runs = (await retryLeadFile(() => readLeadRunsAsync(file, projectId, sign)).catch(() => [])).filter(run => (run.leadScope ?? null) === leadScope);
  const own = runs.find(run => run.id === id), batch = own?.batch, discussion = !batch?.cutOff && leadDiscussion(own);
  const member = (id, run) => ({ id, cwd: run?.cwd ?? null, gone: !run, read: !!run && answerRead(run), lost: run?.lost === true });
  if (discussion) {
    const group = runs.filter(run => leadDiscussion(run) === discussion).sort((a, b) => a.calledAt - b.calledAt);
    const known = group.map(run => member(run.id, run)), started = group.filter(run => run.batch);
    const listed = !started.length || started.some(run => Array.isArray(run.batch.members));
    return { id: discussion, turn: started[0]?.batch.id, members: listed ? known : null, discussion: known };
  }
  if (!runId(batch?.id)) return null;
  const listed = Array.isArray(batch.members) && batch.members.length <= 64 && batch.members.every(runId) ? batch.members : null;
  const entry = member => runs.find(run => run.id === member && run.batch?.id === batch.id);
  if (batch.cutOff && listed) {
    const members = listed.map(id => member(id, entry(id)));
    return { id: batch.id, members, discussion: members };
  }
  return { id: batch.id, members: listed?.filter(id => !leadDiscussion(entry(id))).map(id => member(id, entry(id))) ?? null };
}

// The id of the discussion a run of the lead's is a researcher of. A run the owner started has its end told to the owner, not the lead.
const leadDiscussion = run => run?.origin !== 'owner' && runId(run?.route?.discussion?.id) ? run.route.discussion.id : undefined;

// Why a run that failed mid-work ended, in fixed words by what its end's detail says; the first match wins. A detail no row knows
// is left out and never quoted: it may hold the member's own text. The details are the codes and sentences of the three runtimes,
// also in English where main translated them. A member the closing app cut off is known by its end's reason alone.
const FAILURES = [
  [/用量(?:已达上限|限制)|花费上限|预算已用完|余额|\bspend_limit\b|\bcredits_exhausted\b|\b(?:usage|spend(?:ing)?) limit|hit your limit|credit balance/i, 'the usage or spending limit was reached.'],
  [/限流|速率限制|请求(?:过于|太)频繁|\brate_limited\b|\brate.limit|too frequent/i, 'the provider refused it for too many requests.'],
  [/登录|身份验证|密钥无效|\bauth_required\b|not (?:logged|signed) in|authentication failed/i, "the CLI's sign-in was refused."],
  [/上下文长度|context window|prompt is too long/i, 'the input was longer than the context the model takes.'],
  [/找不到请求的模型|用不了所选的模型|所选模型.*不可用|model.*not (?:found|available)/i, 'the chosen model is not available.'],
  [/策略(?:检查)?阻止|\brefusal\b|拒绝了(?:本轮|这次)请求/i, 'the provider or a policy refused the request.'],
  [/服务繁忙|服务(?:内部|暂时)出错|service is busy|\boverloaded\b/i, "the provider's service was busy or had an error."],
  [/无法连接|连接不上|连不上|回复连接|回复重试|cannot reach|\bE(?:CONN(?:REFUSED|RESET)|NOTFOUND|TIMEDOUT)\b/i, 'the provider could not be reached over the network.'],
  [/最大执行次数|执行次数上限|\bmax_turn/i, 'it reached the most steps one turn may take.'],
  [/^(?:disconnected|closed|write_failed|process_(?:exited|failed)|worker_ended|signal SIG[A-Z]+)$|意外退出|连接(?:已)?断开|worker is gone/i, "the member's program ended unexpectedly."],
];
const failureReason = ({ reason, detail }) => reason === 'restart-interrupted' ? 'the app was closed while it worked.' : reason === 'error' && detail ? FAILURES.find(([said]) => said.test(detail))?.[1] : undefined;

// A member the closing app cut off did not fail: the notice says stopped, and its reason why.
const noticeOutcome = end => end.reason === 'restart-interrupted' ? 'stopped' : roleOutcome(end);

// The outcome follows the instruction, so the notice still starts as terminal leads already match it.
const roleEndNotice = ({ id, reason, exitCode, stoppedBy, answer, detail }) => reason === 'lost'
  ? `[Agentrix] Role run ${id} has lost its receipt. Check it with role_result and report to the owner.`
  : `[Agentrix] Role run ${id} has ended (${reason}${exitCode == null ? '' : `, exit ${exitCode}`}). Read it with role_result and report to the owner.`
    + ` Outcome: ${noticeOutcome({ reason, stoppedBy, answer })}.`
    // Only a start that failed gives its detail, one scrubbed line (dispatch.cjs helperExit).
    + (reason === 'unconfirmed' && detail ? ` Reason: ${detail.replaceAll('[Agentrix]', 'Agentrix')}`
      : failureReason({ reason, detail }) ? ` Reason: ${failureReason({ reason, detail })}` : '');

// What one role's findings and unverified items may add to a notice. All of them fitted whole in each of the 91 handbacks measured
// to choose it.
const NOTES_LIMIT = 2000;
const noteLines = items => (Array.isArray(items) ? items : []).filter(item => typeof item === 'string').map(oneLine).filter(Boolean);

// The findings, then the unverified items, one line each in the role's order. What does not fit is counted, never left out unsaid.
function roleNotes(id, result, limit = NOTES_LIMIT) {
  const lines = [], hidden = [];
  let room = limit;
  for (const [title, name, items] of [['Findings:', 'findings', noteLines(result.findings)],
    ['Unverified:', 'unverified', noteLines(result.verification?.unverified)]]) {
    let shown = 0;
    while (shown < items.length && items[shown].length + 3 <= room) room -= items[shown++].length + 3;
    if (shown) lines.push(title, ...items.slice(0, shown).map(item => '- ' + item));
    if (shown < items.length) hidden.push(`${items.length - shown} ${name}`);
  }
  if (hidden.length) lines.push(`(Not shown: ${hidden.join(', ')}. Read them with role_result, run ${id}.)`);
  return lines.join('\n');
}

// Whether a researcher of a discussion ended with a question or an approval: its end waits for the others', so the notice must tell it
// from those that answered.
const researcherAsks = ({ route, needsDecision, needsApproval }) => !!route?.discussion && [needsDecision, needsApproval].some(list => list?.length > 0);

// A cut-off member is named with its task and its last words, or said to have left none; so is one whose answer cannot be read.
function roleEndText(event, result, limit = Infinity) {
  const said = typeof result?.answer === 'string' && !!result.answer.trim(), cutOff = event.reason === 'restart-interrupted';
  if (!said && !(result && (cutOff || result.unreadable))) return roleEndNotice(event);
  const parts = [`[Agentrix] ${result.seat || 'Role'} (${event.id}) · ${noticeOutcome({ ...result, reason: event.reason, stoppedBy: event.stoppedBy })}`];
  if (cutOff && result.title) parts.push(`Task: ${oneLine(result.title).replaceAll('[Agentrix]', 'Agentrix')}`);
  if (failureReason(event)) parts.push(`Reason: ${failureReason(event)}`);
  if (result.route) parts.push(`Model: ${event.model && event.model !== 'unreported' ? event.model : result.route.model} · ${event.effort ?? result.route.effort}`);
  if (researcherAsks(result)) parts.push('Asked: this researcher ended with a question or an approval, so its words below may be no answer to the discussion.');
  if (said) parts.push(result.answer);
  else if (!result.unreadable) parts.push('It left no last words.');
  if (result.unreadable) parts.push(`A file with its answer could not be read. Try again with role_result, run ${event.id}.`);
  for (const item of Array.isArray(result.needsDecision) ? result.needsDecision : []) {
    parts.push([`Decision: ${item.question}`, ...(item.options ?? []).map(option => `- ${option.label}: ${option.effect}`),
      `Recommendation: ${item.recommendation}`].join('\n'));
  }
  for (const item of result.needsApproval ?? []) parts.push(`Approval: ${item.action}\n${item.reason}`);
  // Control sequences in pasted worker text must never become terminal keystrokes.
  const notes = roleNotes(event.id, result), join = extra => [...parts, extra].filter(Boolean).join('\n\n');
  if (!Number.isFinite(limit)) return join(notes);
  const clean = extra => join(extra).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  const text = clean('');
  if (notes) {
    // The limit is a third of the batch's share in bytes (native-session/host.cjs endsText). Within that share the answer, decisions
    // and approvals stay whole: the notes give way, first to their count and, where even that has no room, altogether.
    const fits = [clean(notes), clean(roleNotes(event.id, result, 0)), text].find(whole => Buffer.byteLength(whole) <= limit * 3);
    if (fits) return fits;
  }
  if (text.length <= limit) return text;
  const tail = `\n… 其余用 role_result 读取（${event.id}）。`, room = limit - tail.length;
  let prefix = '';
  for (const line of text.split('\n')) {
    const separator = prefix ? '\n' : '';
    if (prefix.length + separator.length + line.length <= room) { prefix += separator + line; continue; }
    if (!line.includes('|')) {
      prefix += separator;
      for (const { segment } of new Intl.Segmenter().segment(line)) {
        if (prefix.length + segment.length > room) break;
        prefix += segment;
      }
    }
    break;
  }
  return prefix.trimEnd() + tail;
}

// A notice batch typed into a terminal starts with the id of its durable record, so the CLI's echo is known by that id
// whatever the CLI wraps around the text or cuts from its end.
const noticeTag = id => `[Agentrix notice ${id}]`;

// Records saved before senders were kept and provider history replayed without Agentrix's flag carry no sender.
// There, and only there, a text made wholly of complete notices (one or a batch, optionally tagged, optionally inside
// Claude Code's paste block), or one whose notices end in a handback or the batch's closing lines, is read as Agentrix's.
// Every reader of such old text uses this one rule.
const UUID = '[a-f\\d]{8}(?:-[a-f\\d]{4}){3}-[a-f\\d]{12}';
const OUTCOMES = ROLE_OUTCOMES.map(text => text.replace(/[()]/g, '\\$&')).join('|');
const NOTICE = [`\\[Agentrix\\] Role run ${UUID} has lost its receipt\\. Check it with role_result and report to the owner\\.`,
  `\\[Agentrix\\] (?:Role wait|Risk check) ${UUID}: (?:(?!\\[Agentrix\\])[^\\r\\n])+?\\.`,
  `\\[Agentrix\\] Role run ${UUID} has ended \\([^\\r\\n()]+\\)\\. Read it with role_result and report to the owner\\.`
    + `(?: Outcome: (?:${OUTCOMES})\\.(?: Reason: (?:(?!\\[Agentrix\\])[^\\r\\n])+)?)?`,
  // The retired role-wait notice: only older transcripts hold it, and it still reads as Agentrix's own there.
  `\\[Agentrix\\] Role run ${UUID} is waiting for an answer\\. Check roles_status and answer its menu with answer_role if available\\.`,
  '\\[Agentrix\\] CI watch (?:[a-f\\d]{4,40}|unknown) [^\\r\\n:]{1,40}: [^\\r\\n]+?\\. Check it with sync_ci and report to the owner\\.',
  '\\[Agentrix\\] (?:Kapelo was updated from [\\w.+-]+ to [\\w.+-]+ and reopened|An update of Kapelo was not installed, so it reopened as [\\w.+-]+'
    + '|Kapelo closed unexpectedly and is open again(?:\\. Roles cut off: [^\\r\\n.[\\]]+)?)\\. '
    + 'Go on with the unfinished work (?:(?!\\[Agentrix\\])[^\\r\\n])+? '
    + 'say so in one line\\.'].join('|');
// A handback notice (roleEndText) is its head line, its seat (validSeat, or Role), run and outcome, then the role's own words:
// everything after the head, later members of its batch included, is the batch's.
const HANDBACK = `\\[Agentrix\\] (?:Role|[a-z][a-z\\d-]{0,31}(?:/[a-z][a-z\\d-]{0,23})?(?:#[2-9])?) \\(${UUID}\\) · (?:${OUTCOMES})(?:\\r?\\n[\\s\\S]*)?`;
// The lines a batch notice ends with (role-batches.cjs runningNote, checkLine): the check's output tail is free text.
const RUNNING = `${UUID}(?: \\(stuck: [^\\r\\n]*?\\))?`;
const AUTO_CHECK = '\\[Agentrix\\] Auto-check \\([^\\r\\n]+?, \\d+ms\\): exit (?:-?\\d+|none \\(stopped\\))(?:\\r?\\n[\\s\\S]*)?';
const NOTE = `\\[Agentrix\\] Still running in this batch: ${RUNNING}(?:, ${RUNNING})*\\. Their ends come in a later notice\\.(?:\\s+${AUTO_CHECK})?`
  + `|${AUTO_CHECK}`;
// A letter between the two positions (native-session/letters.cjs noticeText): its head line, then the words of its writer and of the owner.
const LETTER = '\\[Agentrix\\] From the (?:Researcher · (?:(?:(?:change to |word on )?task \\d+ "[^\\r\\n]*")|word)'
  + '|Engineering Manager · (?:task \\d+|earlier work) (?:done|failed|question|objection))(?:\\r?\\n[\\s\\S]*)?';
// What came due of a conversation's scheduled jobs (schedules/index.cjs noticeText): its head line, then the text of each job.
const SCHEDULED = '\\[Agentrix\\] Scheduled jobs due: \\d+\\.[\\s\\S]*';
const NOTICE_BATCH = new RegExp(`^(?:\\[Agentrix notice ${UUID}\\] )?(?:(?:${NOTICE})\\s+)*`
  + `(?:${HANDBACK}|${LETTER}|${SCHEDULED}|(?:${NOTICE})(?:\\s+(?:${NOTE}))?)$`, 'i');
const PASTED = /^\s*<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content\b[^>]*>\s*$/;
// The text a terminal CLI's echo holds once its paste block is taken off.
const noticeBody = text => typeof text === 'string' ? (PASTED.exec(text)?.[1] ?? text).trim() : '';
const isNoticeText = text => NOTICE_BATCH.test(noticeBody(text));
// The one notice that carries pictures: the owner's, with a letter.
const LETTER_NOTICE = new RegExp(`^${LETTER}$`, 'i');
const isLetterText = text => LETTER_NOTICE.test(noticeBody(text));

// The router writes the local lead's turn beside its bootstrap for start_role and removes the file when the turn ends.
// Only the latest owner message the CLI took stays in the session for later automatic turns. It never joins a new owner turn.
// `state` is owner, automatic (Agentrix's own input or a notice started the turn) or unknown (a resumed turn, or input this app
// did not send). `session` names the bootstrap's session, so a file another session left behind is read as no turn.
const LEAD_TURN_FORMAT = 'agentrix.lead-turn';
const LEAD_TURN_LIMIT = 64 * 1024 * 1024;
const OWNER_INPUT_LIMIT = 16;
const SESSION_ENDS = ['stopped', 'failed', 'disconnected'];
const leadTurnFile = bootstrap => bootstrap + '.turn.json';
// The router also seals a batch on cancellation or disconnect. Only a real completion has an owner-facing stream.
const completions = new WeakMap();
function completedLeadTurn(spec, id) {
  const turn = completions.get(spec);
  if (turn?.id !== id) return;
  completions.delete(spec);
  return turn;
}
const turnSession = sessionKey => createHash('sha256').update(`agentrix.lead-turn:${sessionKey}`).digest('hex');

// The owner's input of a lead session, kept until a turn takes it: `message` is what the owner sent, text and images.
// The oldest waiting ones go beyond the limit; those the running turn took stay until it ends.
function rememberOwnerInput(record, { clientMessageId, text, images }) {
  const inputs = record.ownerInputs ||= new Map();
  inputs.set(clientMessageId, { text, images: Array.isArray(images) ? images : [] });
  const kept = [clientMessageId, ...record.leadTurn?.inputs ?? []];
  for (const id of inputs.keys()) {
    if (inputs.size <= OWNER_INPUT_LIMIT) break;
    if (!kept.includes(id)) inputs.delete(id);
  }
}

// Follows the session's events into record.leadTurn and says whether it changed. Owner input joins the running turn only once the
// provider says that turn took it: `consumed`, or `delivered` where a send is steered into the running turn (`steered`, Codex).
// Input only written while a turn runs may wait for the next one, which it then joins. A turn keeps its inputs in the order sent.
// The turn ends with its completion or with the session (stopped, failed or disconnected, which send no completion).
function trackLeadTurn(record, event, { steered = false } = {}) {
  const owner = record.ownerInputs, id = event.payload?.clientMessageId, turn = record.leadTurn;
  if (event.type === 'turn.completed' || event.type === 'session.state' && SESSION_ENDS.includes(event.payload.state)) {
    if (event.type === 'session.state') record.lastOwnerInput = null;
    if (!turn) return false;
    if (record.spec && event.type === 'turn.completed' && event.payload.status === 'completed') {
      completions.set(record.spec, { id: turn.id, ownerRound: record.ownerRound, stream: record.stream });
    }
    for (const input of turn.inputs) owner.delete(input);
    record.leadTurn = null;
    return true;
  }
  if (event.type === 'turn.started') {
    const state = owner?.has(id) ? 'owner' : event.payload.origin === 'automatic' ? 'automatic' : 'unknown';
    record.leadTurn = { id: randomUUID(), state, inputs: state === 'owner' ? [id] : [] };
  } else {
    const taken = event.payload?.status === 'consumed' || steered && event.payload?.status === 'delivered';
    if (event.type !== 'input.receipt' || !taken || !turn || turn.state === 'unknown' || !owner?.has(id) || turn.inputs.includes(id)) return false;
    const sent = [...owner.keys()];
    record.leadTurn = { ...turn, state: 'owner', inputs: [...turn.inputs, id].sort((a, b) => sent.indexOf(a) - sent.indexOf(b)) };
  }
  if (record.leadTurn.state === 'owner') {
    record.ownerRound = record.leadTurn.id;
    record.lastOwnerInput = owner.get(record.leadTurn.inputs.at(-1));
  }
  return true;
}

// Which position a pane's conversation holds, for its tool server: it lists that position's tools. Main writes it before the CLI starts and
// decides itself on every request. It is the pane's, so a conversation made ready beside the open one (its own bootstrap) reads it too.
const leadPositionFile = (bootstrap, pane) => path.join(path.dirname(bootstrap), `position-${pane}.json`);
function writeLeadPosition(bootstrap, { terminalId, sessionKey, position } = {}) {
  if (!paneId(terminalId)) return;
  const file = leadPositionFile(bootstrap, terminalId);
  if (!position) return fs.rmSync(file, { force: true });
  const value = { session: turnSession(sessionKey), position };
  try { if (readPrivateText(file, 512) === JSON.stringify(value)) return; } catch { /* Written below. */ }
  // A conversation that would open with the wrong tools does not open. One whose folder is gone has ended.
  try { writePrivateJson(file, value, { flush: false }); } catch (error) { if (fs.existsSync(path.dirname(file))) throw error; }
}
function readLeadPosition(bootstrap) {
  let pane, sessionKey, text;
  try { ({ projectId: pane, sessionKey } = readEnvelope(readPrivateText(bootstrap, 256 * 1024)?.replace(/^\uFEFF/, ''), { format: 'agentrix.bootstrap' }).value); }
  catch { return null; }
  if (!paneId(pane) || !fs.lstatSync(leadPositionFile(bootstrap, pane), { throwIfNoEntry: false })) return null;
  try { text = JSON.parse(readPrivateText(leadPositionFile(bootstrap, pane), 512)); } catch { /* Refused below. */ }
  if (text?.session !== turnSession(sessionKey) || !['researcher', 'manager'].includes(text.position)) throw new Error('The position of this conversation cannot be read.');
  return text.position;
}

// `record.spec.sessionKey` is the session's key in its bootstrap; without one no turn is written.
// The note lives only for this app session (readLeadTurn rejects any other sessionKey), so it stays atomic without fsync.
function writeLeadTurn(bootstrap, record) {
  const turn = record.leadTurn, file = leadTurnFile(bootstrap), sessionKey = record.spec?.sessionKey;
  writeLeadPosition(bootstrap, record.spec);
  try {
    if (!turn || typeof sessionKey !== 'string' || !sessionKey) fs.rmSync(file, { force: true });
    else writePrivateJson(file, {
      format: LEAD_TURN_FORMAT, version: 1, session: turnSession(sessionKey), turn: turn.id, state: turn.state,
      ownerRound: record.ownerRound,
      inputs: turn.state === 'automatic' && record.lastOwnerInput ? [record.lastOwnerInput] : turn.inputs.map(id => record.ownerInputs.get(id)),
    }, { flush: false });
  } catch { try { fs.rmSync(file, { force: true }); } catch { /* A reader then finds no turn and asks for a brief. */ } }
}

// The current turn as the router last wrote it, or null when there is none, it cannot be read or another session wrote it
// (the bootstrap now holds another key: a terminal lead, or the app started again).
function readLeadTurn(bootstrap) {
  try {
    const { sessionKey } = readEnvelope(readPrivateText(bootstrap, 256 * 1024)?.replace(/^﻿/, ''), { format: 'agentrix.bootstrap' }).value;
    const value = JSON.parse(readPrivateText(leadTurnFile(bootstrap), LEAD_TURN_LIMIT));
    const valid = typeof sessionKey === 'string' && !!sessionKey && value?.session === turnSession(sessionKey)
      && value.format === LEAD_TURN_FORMAT && runId(value.turn) && ['owner', 'automatic', 'unknown'].includes(value.state)
      && Array.isArray(value.inputs) && value.inputs.every(input => typeof input?.text === 'string' && Array.isArray(input.images)
        && input.images.every(image => typeof image === 'string'));
    return valid ? { id: value.turn, state: value.state, inputs: value.inputs, ...(runId(value.ownerRound) && { ownerRound: value.ownerRound }) } : null;
  } catch { return null; }
}

const CI_NOTICE_LIMIT = 999;
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();

// One line, under 1000 characters, so both terminal and native leads receive it as a single input.
function ciWatchEndText({ commit, state, passed = 0, failed = 0, skipped = 0, running = 0, runs = [], reason } = {}) {
  const short = typeof commit === 'string' && commit ? commit.slice(0, 7) : 'unknown';
  const failures = (Array.isArray(runs) ? runs : []).filter(run => run?.status === 'fail' || run?.status === 'error')
    .map(run => oneLine(run.workflow) + (run.failedJobs?.length ? ` (${run.failedJobs.map(oneLine).join(', ')})` : ''));
  const detail = [`passed ${passed}, failed ${failed}, skipped ${skipped}${running ? `, running ${running}` : ''}`,
    failures.length ? 'failed: ' + failures.join('; ') : '', reason ? 'reason: ' + oneLine(reason) : ''].filter(Boolean).join('; ');
  const head = `[Agentrix] CI watch ${short} ${oneLine(state).slice(0, 40) || 'ended'}: `, tail = '. Check it with sync_ci and report to the owner.';
  const room = CI_NOTICE_LIMIT - head.length - tail.length;
  return head + (detail.length > room ? detail.slice(0, room - 1) + '…' : detail) + tail;
}

module.exports = { bindRoleConversation, retireRoleConversation, roleConversation, readLeadHandback, leadRunFile, leadRunRegistry, leadRunSnapshot,
  isLeadRun, isLeadRunRead, supersededLeadFailure, leadBatch, leadDiscussion, sealLeadBatch, listCutOffBatch, readLeadRoles, readLeadRolesSync, watchedLeadRunFile, roleEndText,
  ciWatchEndText, noticeTag, noticeBody, isNoticeText, isLetterText, roleAnswerRead: answerRead,
  rememberOwnerInput, trackLeadTurn, completedLeadTurn, writeLeadTurn, readLeadTurn, leadTurnFile, writeLeadPosition, readLeadPosition };

