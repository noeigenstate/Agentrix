const fs = require('node:fs');
const path = require('node:path');
const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { isOwnedDirectory, physicalDirectory } = require('../../session-files.cjs');
const { readEnvelope, validSeat, roleOutcome, ROLE_OUTCOMES } = require('./dispatch-events.cjs');
const { workerOf } = require('../cli-adapters/workers.cjs');
const { runId } = require('../team/inbox.cjs');

const LEAD_RUN_RETENTION = 30 * 60 * 1000;
const LEAD_RUN_FORMAT = 'agentrix.lead-runs';
const LEAD_RUN_LIMIT = 4 * 1024 * 1024;
const SHARING_ERRORS = ['EPERM', 'EBUSY', 'EACCES'];
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : undefined;
const paneId = value => typeof value === 'string' && /^[a-z\d_-]{1,100}$/i.test(value);
const leadRunFile = (bootstrap, id) => paneId(id) ? path.join(path.dirname(bootstrap), `lead-runs-${id}.json`) : null;

function hasArtifactStamp(run, suffix = '') {
  const { folder, token } = run.artifacts ?? {};
  if (!runId(token) || typeof folder !== 'string' || !path.isAbsolute(folder) || !/^agentrix-role-[a-z\d]+$/i.test(path.basename(folder))) return false;
  try {
    return isOwnedDirectory(fs.lstatSync(folder), process.getuid?.(), process.getuid ? 0o022 : 0)
      && readPrivateText(path.join(folder, '.agentrix-role' + suffix), 36) === token;
  } catch { return false; }
}

const answerRead = run => run.answerRead === true || hasArtifactStamp(run, '-read');
function expired(run, now) {
  return run.end && now - (run.endedAt ?? run.observedEndAt) > LEAD_RUN_RETENTION
    && (run.lost || answerRead(run) || !hasArtifactStamp(run));
}

function readPrivateText(file, limit) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit || process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) return;
  const fd = fs.openSync(file, 'r');
  try {
    if (!sameFile(stat, fs.fstatSync(fd))) return;
    const buffer = Buffer.alloc(stat.size + 1);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes === stat.size) return buffer.toString('utf8', 0, bytes);
  } finally { fs.closeSync(fd); }
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

function leadRunSession(bootstrap) {
  try {
    if (!path.isAbsolute(bootstrap ?? '')) return;
    const directory = fs.realpathSync(path.dirname(bootstrap));
    if (!isOwnedDirectory(fs.lstatSync(directory), process.getuid?.(), process.getuid ? 0o077 : 0)) return;
    const text = readPrivateText(bootstrap, 256 * 1024);
    const { projectId, projectPath, sessionKey, leadScope = null } = readEnvelope(text?.replace(/^\uFEFF/, ''), { format: 'agentrix.bootstrap' }).value;
    if (!paneId(projectId) || typeof sessionKey !== 'string' || !sessionKey || leadScope !== null && !runId(leadScope)
      || !path.isAbsolute(projectPath ?? '')) return;
    const relative = path.relative(physicalDirectory(projectPath), directory);
    if (!relative || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return;
    const file = leadRunFile(path.join(directory, path.basename(bootstrap)), projectId);
    const sign = body => createHmac('sha256', sessionKey).update(JSON.stringify(body)).digest();
    return { projectId, projectDirectory: physicalDirectory(projectPath), sessionKey, leadScope, file, sign };
  } catch { /* A missing bootstrap leaves the in-memory tools usable. */ }
}

function leadMemorySession(bootstrap, cwd) {
  const session = leadRunSession(bootstrap);
  if (!session) return null;
  try {
    const fromProject = path.relative(session.projectDirectory, physicalDirectory(cwd));
    if (fromProject === '..' || fromProject.startsWith('..' + path.sep) || path.isAbsolute(fromProject)) return null;
    return session.leadScope ?? session.sign('memory-conversation').toString('hex');
  } catch { return null; }
}

function readLeadRuns(file, projectId, sign) {
  try {
    const { value } = readEnvelope(readPrivateText(file, LEAD_RUN_LIMIT), { format: LEAD_RUN_FORMAT, legacy: false });
    const { mac, ...body } = value;
    if (body.projectId !== projectId || !Array.isArray(body.runs) || typeof mac !== 'string' || !/^[a-f\d]{64}$/.test(mac)
      || !timingSafeEqual(Buffer.from(mac, 'hex'), sign(body))) return [];
    return body.runs.filter(run => runId(run?.id) && timestamp(run.updatedAt) !== undefined);
  } catch (error) {
    if (SHARING_ERRORS.includes(error.code)) throw error;
    return [];
  }
}

// The signed manifest ties a run to this conversation; the private folder and its marker tie the folder to the run. The
// role's memory binding is not consulted: a malformed one must not hide a result that is on disk.
function validLeadRun(run, tempRoot) {
  const { artifacts, out, cwd, seat, title, agent, allow, readOnly, calledAt, observedStartAt, observedEndAt, endedAt, end } = run;
  const folder = artifacts?.folder;
  if (typeof folder !== 'string' || path.relative(tempRoot, path.dirname(folder)) || out !== path.join(folder, 'answer.md') || !runId(artifacts.token)
    || typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0') || !validSeat(seat) || typeof title !== 'string'
    || !workerOf(agent) || !Array.isArray(allow) || !allow.every(glob => typeof glob === 'string') || typeof readOnly !== 'boolean'
    || [calledAt, observedStartAt].some(at => timestamp(at) === undefined) || endedAt !== undefined && timestamp(endedAt) === undefined
    || end !== undefined && (typeof end !== 'string' || timestamp(observedEndAt) === undefined)) return false;
  try { return !path.relative(folder, fs.realpathSync(folder)) && hasArtifactStamp(run); } catch { return false; }
}

function removeLeadLock(lock, owner) {
  try { fs.unlinkSync(path.join(lock, owner)); } catch {}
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
    try { return action(); }
    catch (error) {
      if (attempt === 4 || process.platform !== 'win32' || !SHARING_ERRORS.includes(error.code)) throw error;
      await delay(10 * 2 ** attempt);
    }
  }
}

async function writeLeadRuns(file, value, stillCurrent) {
  const text = JSON.stringify(value), temporary = `${file}.${randomUUID()}.tmp`;
  if (Buffer.byteLength(text) > LEAD_RUN_LIMIT) return;
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    await retryLeadFile(() => {
      if (!stillCurrent()) return;
      const written = fs.lstatSync(temporary);
      fs.renameSync(temporary, file);
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stillCurrent() && current && sameFile(written, current)) fs.rmSync(file, { force: true });
    });
  } finally { try { fs.unlinkSync(temporary); } catch {} }
}

function latestLeadRun(old, next) {
  if (!old) return next;
  if (!!old.end !== !!next.end) return next.end ? next : old;
  if (old.end && !!old.lost !== !!next.lost) return next.lost ? old : next;
  const previousWait = old.ownerWaitSequence ?? 0, nextWait = next.ownerWaitSequence ?? 0;
  if (!next.end && previousWait !== nextWait) return nextWait > previousWait ? next : old;
  if (!next.end && nextWait && !!old.ownerWait !== !!next.ownerWait) return next.ownerWait ? old : next;
  return next.updatedAt >= (old.updatedAt ?? 0) ? next : old;
}

function leadRunRegistry(bootstrap, tempRoot, runs, now) {
  const session = leadRunSession(bootstrap);
  if (!session) return;
  const { projectId, file, sessionKey, leadScope, sign } = session, root = physicalDirectory(tempRoot);
  const belongs = run => (run.leadScope ?? null) === leadScope;
  const validate = run => validLeadRun(run, root);
  const stillCurrent = () => {
    const current = leadRunSession(bootstrap);
    return current?.file === file && current.sessionKey === sessionKey && current.leadScope === leadScope;
  };
  const read = () => readLeadRuns(file, projectId, sign);
  let queued = Promise.resolve();
  function save(changed, removed) {
    const edits = changed.filter(run => runId(run.id)).map(run => {
      run.updatedAt = Math.max(now(), (run.updatedAt ?? 0) + 1);
      return { ...run, cwd: path.resolve(run.cwd), ...(leadScope && { leadScope }) };
    });
    queued = queued.then(() => withLeadLock(file, async () => {
      if (!stillCurrent()) return;
      const known = new Map((await retryLeadFile(read)).map(run => [run.id, run]));
      for (const run of edits) {
        const prior = known.get(run.id);
        if (!prior || belongs(prior)) known.set(run.id, { ...latestLeadRun(prior, run), ...(prior?.answerRead || run.answerRead ? { answerRead: true } : {}) });
      }
      if (removed && known.has(removed) && belongs(known.get(removed))) known.delete(removed);
      const retained = [...known.values()].filter(run => !expired(run, now()));
      const body = { format: LEAD_RUN_FORMAT, version: 1, projectId, runs: retained };
      await writeLeadRuns(file, { ...body, mac: sign(body).toString('hex') }, stillCurrent);
    })).catch(() => {});
    return queued;
  }
  async function load() {
    if (!stillCurrent()) return;
    let saved;
    try { saved = read(); } catch { return; }
    for (const entry of saved) {
      if (!belongs(entry) || expired(entry, now())) continue;
      if (!runs.has(entry.id) && !await validate(entry)) continue;
      const current = runs.get(entry.id);
      if (!current) runs.set(entry.id, entry);
      else if (current.out === entry.out && current.artifacts.token === entry.artifacts?.token && latestLeadRun(current, entry) === entry) {
        Object.assign(current, entry, { ownerWait: entry.ownerWait, menu: entry.menu, lost: entry.lost });
      }
    }
    if (saved.some(run => expired(run, now()))) await save([]);
  }
  const ready = load();
  return { save, load: () => ready.then(load), validate };
}

// A restart of the pane's conversation signs a new manifest, while the conversation it resumes still has roles it was
// told about under the old one. Main signs those entries (as the old manifest held them) into the current manifest before
// the lead is told, so its role_result reads every run it was told about. An entry already there is left as it is.
async function adoptLeadRuns(bootstrap, entries, now = Date.now) {
  const session = leadRunSession(bootstrap);
  const adopted = entries.filter(run => runId(run?.id));
  if (!session || !adopted.length) return;
  const { projectId, file, sessionKey, leadScope, sign } = session;
  const stillCurrent = () => {
    const current = leadRunSession(bootstrap);
    return current?.file === file && current.sessionKey === sessionKey && current.leadScope === leadScope;
  };
  await withLeadLock(file, async () => {
    if (!stillCurrent()) return;
    const known = new Map((await retryLeadFile(() => readLeadRuns(file, projectId, sign))).map(run => [run.id, run]));
    const added = adopted.filter(run => !known.has(run.id));
    if (!added.length) return;
    for (const { leadScope: _previous, ...run } of added) {
      known.set(run.id, { ...run, cwd: path.resolve(run.cwd), updatedAt: now(), ...(leadScope && { leadScope }) });
    }
    const retained = [...known.values()].filter(run => !expired(run, now()));
    const body = { format: LEAD_RUN_FORMAT, version: 1, projectId, runs: retained };
    await writeLeadRuns(file, { ...body, mac: sign(body).toString('hex') }, stillCurrent);
  });
}

function readLeadRolesSync(bootstrap, { terminalId, sessionKey, recovery = false } = {}) {
  const session = leadRunSession(bootstrap);
  if (!session || session.projectId !== terminalId || !recovery && session.sessionKey !== sessionKey) return [];
  const { file, projectId, sign, leadScope } = session;
  return readLeadRuns(file, projectId, sign).filter(run => (run.leadScope ?? null) === leadScope);
}

function readLeadRoles(bootstrap, binding) {
  return retryLeadFile(() => readLeadRolesSync(bootstrap, binding)).catch(() => []);
}

async function leadRunSnapshot(bootstrap, { calls, readReceipt, ...binding } = {}) {
  const now = binding.now ?? Date.now();
  const current = (await readLeadRoles(bootstrap, binding)).filter(run => !expired(run, now));
  const rows = await Promise.all(current.map(async run => {
    const call = calls?.get(run.id);
    let receipt;
    if (!call || call.awaiting || run.ownerWait) {
      try { receipt = await readReceipt?.(run.cwd, run.id); } catch { /* The signed manifest may still know its status. */ }
    }
    const done = call?.done || run.end || receipt?.settled;
    if (done && answerRead(run)) return null;
    const waiting = !done && (call?.awaiting || receipt?.ownerWait || run.ownerWait);
    return { run_id: run.id, seat: run.seat, title: call?.title || run.title,
      status: done ? 'ended' : waiting ? 'waiting' : 'running',
      ...(waiting && { question: receipt?.menu?.title || run.menu?.title || receipt?.ownerWait || run.ownerWait }) };
  }));
  return rows.filter(Boolean);
}

async function findLeadRun(bootstrap, id) {
  const session = leadRunSession(bootstrap);
  if (!session) return;
  const { file, projectId, sign, leadScope } = session;
  const runs = await retryLeadFile(() => readLeadRuns(file, projectId, sign)).catch(() => []);
  return runs.find(run => run.id === id && (run.leadScope ?? null) === leadScope);
}
const isLeadRun = async (bootstrap, id) => !!await findLeadRun(bootstrap, id);
// The lead already took this role's result with role_result: its end notice has nothing left to tell.
const isLeadRunRead = async (bootstrap, id) => { const run = await findLeadRun(bootstrap, id); return !!run && answerRead(run); };

// The outcome follows the instruction, so the notice still starts as terminal leads already match it.
const roleEndText = ({ id, reason, exitCode, stoppedBy }) => reason === 'lost'
  ? `[Agentrix] Role run ${id} has lost its receipt. Check it with role_result and report to the owner.`
  : `[Agentrix] Role run ${id} has ended (${reason}${exitCode == null ? '' : `, exit ${exitCode}`}). Read it with role_result and report to the owner.`
    + ` Outcome: ${roleOutcome({ reason, stoppedBy })}.`;

const roleWaitText = ({ id }) =>
  `[Agentrix] Role run ${id} is waiting for an answer. Check roles_status and answer its menu with answer_role if available.`;

// A notice batch typed into a terminal starts with the id of its durable record, so the CLI's echo is known by that id
// whatever the CLI wraps around the text or cuts from its end.
const noticeTag = id => `[Agentrix notice ${id}]`;

// Records saved before senders were kept and provider history replayed without Agentrix's flag carry no sender.
// There, and only there, a text made wholly of complete notices (one or a batch, optionally tagged, optionally inside
// Claude Code's paste block) is read as Agentrix's. Every reader of such old text uses this one rule.
const UUID = '[a-f\\d]{8}(?:-[a-f\\d]{4}){3}-[a-f\\d]{12}';
const NOTICE = [`\\[Agentrix\\] Role run ${UUID} has lost its receipt\\. Check it with role_result and report to the owner\\.`,
  `\\[Agentrix\\] Role run ${UUID} has ended \\([^\\r\\n()]+\\)\\. Read it with role_result and report to the owner\\.`
    + `(?: Outcome: (?:${ROLE_OUTCOMES.map(text => text.replace(/[()]/g, '\\$&')).join('|')})\\.)?`,
  `\\[Agentrix\\] Role run ${UUID} is waiting for an answer\\. Check roles_status and answer its menu with answer_role if available\\.`,
  '\\[Agentrix\\] CI watch (?:[a-f\\d]{4,40}|unknown) [^\\r\\n:]{1,40}: [^\\r\\n]+?\\. Check it with sync_ci and report to the owner\\.'].join('|');
const NOTICE_BATCH = new RegExp(`^(?:\\[Agentrix notice ${UUID}\\] )?(?:${NOTICE})(?:\\s+(?:${NOTICE}))*$`, 'i');
const PASTED = /^\s*<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content\b[^>]*>\s*$/;
// The text a terminal CLI's echo holds once its paste block is taken off.
const noticeBody = text => typeof text === 'string' ? (PASTED.exec(text)?.[1] ?? text).trim() : '';
const isNoticeText = text => NOTICE_BATCH.test(noticeBody(text));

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

module.exports = { leadMemorySession, leadRunFile, leadRunRegistry, leadRunSnapshot, adoptLeadRuns, isLeadRun, isLeadRunRead, readLeadRoles, readLeadRolesSync, roleEndText,
  roleWaitText, ciWatchEndText, noticeTag, noticeBody, isNoticeText, roleAnswerRead: answerRead };

