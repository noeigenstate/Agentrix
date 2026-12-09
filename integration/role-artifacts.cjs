const fs = require('node:fs/promises');
const { existsSync, lstatSync, readFileSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const packaged = existsSync(path.join(__dirname, 'electron'));
const { isOwnedDirectory } = packaged
  ? require('./electron/session-files.cjs') : require('../electron/session-files.cjs');
const { readRoleResult } = packaged
  ? require('./electron/features/agents/dispatch-events.cjs') : require('../electron/features/agents/dispatch-events.cjs');
const { ROLE_MCP_TOOLS } = packaged
  ? require('./electron/features/cli-adapters/workers.cjs') : require('../electron/features/cli-adapters/workers.cjs');

const PREFIX = 'agentrix-role-';
const NAME = /^agentrix-role-[A-Za-z0-9]{6}$/;
const MARKER = '.agentrix-role';
const RUN_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const ROLE_RESULT_SERVER = 'agentrix_role';
const RESULT_FILE = 'result.json';
const BINDING_FILE = '.agentrix-role-binding.json';
const CHECK_STATE_FILE = '.agentrix-role-check-state.json';
const FORMAT = 'agentrix.role-result';
const ANSWER_BYTES = 200 * 1024;
const DAY = 86400000;
const RETENTION = 7 * DAY;
const ORPHAN_RETENTION = 30 * DAY;
const MAX_FOLDERS = 256;
const MAX_SCAN = 16384;
const MAX_REMOVALS = 32;
const RETRY_DELAY = 60000;
const failed = new Map();
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const privateFolder = stat => isOwnedDirectory(stat, process.getuid?.(), process.getuid ? 0o022 : 0);

async function createRoleArtifacts(root = os.tmpdir()) {
  const folder = await fs.mkdtemp(path.join(await fs.realpath(root), PREFIX));
  const token = randomUUID();
  await fs.writeFile(path.join(folder, MARKER), token, { flag: 'wx', mode: 0o600 });
  return { folder, token };
}

async function readStamp(folder, name, limit) {
  const file = path.join(folder, name);
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > limit) return null;
  const handle = await fs.open(file, 'r');
  try {
    if (!sameFile(stat, await handle.stat())) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead === stat.size ? buffer.toString('utf8', 0, bytesRead) : null;
  } finally { await handle.close(); }
}

const string = { type: 'string' };
const list = (items, maxItems) => ({ type: 'array', items, ...(maxItems && { maxItems }) });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
// A dead end as a role states it at handback. The sizes are those of the dead_end memory entry it becomes; this helper is
// carried to SSH without the memory module, so they are written out here and a test holds them equal to the entry shape.
const words = maxLength => ({ ...string, minLength: 1, maxLength });
const deadEnd = object({ tried: words(600), failedBecause: words(600), constraint: words(600),
  paths: { ...list(words(200), 20), minItems: 1 }, check: words(300) }, ['tried', 'failedBecause', 'constraint', 'paths']);
const DEAD_ENDS_REQUIRED = 'Handback refused: finish_role needs deadEnds. List every approach you tried and abandoned as '
  + '{ tried, failedBecause, constraint, paths } (add check, the id or exact command of a check that shows the failure, when there is one), '
  + 'or pass deadEnds: [] to state that there was none. Then call finish_role again.';
const repoRelative = file => !/^(?:[\\/]|[A-Za-z]:)/.test(file) && !file.split(/[\\/]/).includes('..');
const finishRole = {
  name: 'finish_role',
  description: 'Save your concise final handback for the lead (answer, decisions, approvals, findings, verification, dead ends). '
    + 'Report only key info affecting progress, delegation, interface/data changes, or decisions; omit filler, process logs, and irrelevant details. '
    + 'Agentrix checks the handback before it saves it: a missing deadEnds, or a team contract that changed while you worked, is refused with what to do.',
  inputSchema: object({
    answer: { ...string, minLength: 1, maxLength: ANSWER_BYTES,
      get description() { return require('./dispatch.cjs').ROLE_ANSWER_RULE.en; } },
    needsDecision: list(object({ question: string, options: list(object({ label: string, effect: string })), recommendation: string })),
    needsApproval: list(object({ action: string, reason: string })),
    findings: { ...list({ ...string, maxLength: 1000 }, 20),
      description: 'Essential handoff details only for the lead or next role (changed interfaces/data, pitfalls, file:line, commands); '
        + 'omit trivial or unchanged notes. Up to 20 items, 1000 chars each.' },
    verification: object({
      ran: list(object({ command: string, result: { ...string, enum: ['pass', 'fail', 'skipped'] }, note: string })),
      unverified: list(string),
    }),
    deadEnds: { ...list(deadEnd, 10),
      description: 'Required. Every approach you tried and abandoned, so nobody walks the same dead end: what you tried, why it failed, the constraint '
        + 'that follows for the next role, and the repository paths it concerns. [] states that you abandoned none. Each becomes an UNVERIFIED 待核实 '
        + 'team memory draft under your name.' },
  }, ['answer', 'deadEnds']),
};

function validInput(value, schema) {
  if (schema.type === 'string') return typeof value === 'string' && value.length >= (schema.minLength ?? 0)
    && (schema.maxLength === undefined || [...value].length <= schema.maxLength) && (!schema.enum || schema.enum.includes(value));
  if (schema.type === 'array') return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity)
    && value.every(item => validInput(item, schema.items));
  if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= (schema.minimum ?? 0) && value <= (schema.maximum ?? Infinity);
  if (schema.type === 'boolean') return typeof value === 'boolean';
  return value !== null && typeof value === 'object' && !Array.isArray(value) && schema.required.every(key => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, field]) => Object.hasOwn(schema.properties, key) && validInput(field, schema.properties[key]));
}

async function checkResultFolder(folder, runId) {
  if (!RUN_ID.test(runId) || typeof folder !== 'string' || !path.isAbsolute(folder) || !NAME.test(path.basename(folder))
    || !privateFolder(await fs.lstat(folder)) || path.relative(folder, await fs.realpath(folder))
    || !RUN_ID.test(await readStamp(folder, MARKER, 36))) throw new Error('Invalid role result directory or run ID');
}

function roleResultServer(dispatchPath, runId, folder, ssh = false) {
  return { command: process.execPath, args: [dispatchPath, 'mcp-role', runId, folder], toolNames: ROLE_MCP_TOOLS,
    env: { ELECTRON_RUN_AS_NODE: '1', ...(ssh && { AGENTRIX_REMOTE_ROLE_TOOLS: '1' }) } };
}

async function writeRoleBinding(folder, binding) {
  await checkResultFolder(folder, binding.runId);
  await fs.writeFile(path.join(folder, BINDING_FILE), JSON.stringify(binding), { mode: 0o600, flag: 'wx' });
}

// Compatibility, remove in 1.6.13: before 1.6.12-beta.2 the legacy import could claim a run that was still starting, so
// its binding names the run's own legacy task. That one shape still reads; the import no longer produces it.
const misclaimed = binding => binding.taskId === 'legacy:jrn:' + binding.runId;

async function readRoleBinding(folder, runId) {
  await checkResultFolder(folder, runId);
  const text = await readStamp(folder, BINDING_FILE, 24 * 1024);
  if (!text) return null;
  const binding = JSON.parse(text);
  if (binding?.runId !== runId || !RUN_ID.test(binding.taskId) && !misclaimed(binding) || !path.isAbsolute(binding.cwd ?? '') || !path.isAbsolute(binding.dbPath ?? '')) {
    throw new Error('Invalid role memory binding');
  }
  return binding;
}

const verificationHash = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');

async function readRoleCheckState(folder, { runId, at, calls, verification }) {
  if (!folder || !calls) return null;
  await checkResultFolder(folder, runId);
  const value = JSON.parse(await readStamp(folder, CHECK_STATE_FILE, 128 * 1024) ?? 'null');
  if (value?.runId !== runId || value.at !== at || value.calls !== calls || value.verificationHash !== verificationHash(verification?.ran ?? [])) return null;
  return typeof value.fingerprint === 'string' && Array.isArray(value.indexes) ? value : null;
}

async function readRoleResultFile(folder, runId) {
  const file = path.join(folder, RESULT_FILE);
  const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Unreadable role result');
  const handle = await fs.open(file, 'r');
  try {
    if (!sameFile(stat, await handle.stat())) throw new Error('Role result changed while opening');
    const result = readRoleResult(await handle.readFile('utf8'));
    if (result.runId !== runId) throw new Error('Role result belongs to a different run');
    return result;
  } finally { await handle.close(); }
}

async function writeRoleJson(folder, filename, result) {
  const text = JSON.stringify(result) + '\n';
  const temporary = path.join(folder, `.${filename}-${randomUUID()}`);
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(text); } finally { await handle.close(); }
    await fs.rename(temporary, path.join(folder, filename));
  } finally { await fs.rm(temporary, { force: true }); }
}

function writeRoleResult(folder, result) {
  readRoleResult(result);
  return writeRoleJson(folder, RESULT_FILE, result);
}

// checkHandback is the program's gate on a handback: it answers the text of a refusal the role can act on, or nothing.
function createRoleResultTools({ folder, runId, now = Date.now, memoryTools, roomTools, checkEvidence, saveHandback, checkHandback }) {
  let tail = Promise.resolve();
  function finish_role(input) {
    const request = tail.then(async () => {
      if (input && typeof input === 'object' && !Array.isArray(input.deadEnds)) throw new Error(DEAD_ENDS_REQUIRED);
      if (!validInput(input, finishRole.inputSchema) || !input.answer.trim() || Buffer.byteLength(input.answer) > ANSWER_BYTES) {
        throw new Error('Invalid finish_role arguments: provide an answer up to 200 KiB in UTF-8 and use the listed field shapes and limits.');
      }
      const outside = input.deadEnds.flatMap(item => item.paths).find(file => !repoRelative(file));
      if (outside !== undefined) throw new Error(`Handback refused: deadEnds paths are repository-relative paths or globs, not "${outside}".`);
      await checkResultFolder(folder, runId);
      const refusal = await checkHandback?.(input);
      if (refusal) throw new Error(refusal);
      const previous = await readRoleResultFile(folder, runId);
      const calls = (previous?.calls ?? 0) + 1, at = now();
      const reported = input.verification?.ran ?? [];
      // The code state is read at every handback: what the program observed is judged against it, reported checks or not.
      if (checkEvidence) {
        try {
          const state = await checkEvidence(reported);
          if (state) await writeRoleJson(folder, CHECK_STATE_FILE, { runId, at, calls, ...state, verificationHash: verificationHash(reported) });
        } catch { /* The existing finish receipt remains usable when the code state cannot be captured. */ }
      }
      const result = { format: FORMAT, version: 1, runId, source: 'finish-role',
        needsDecision: [], needsApproval: [], findings: [], ...input, calls, at };
      await writeRoleResult(folder, result);
      await saveHandback?.(result);
      return { saved: true, calls };
    });
    tail = request.catch(() => {});
    return request;
  }
  return { list: () => [finishRole, ...(memoryTools?.list() ?? []), ...(roomTools?.list() ?? [])],
    tools: { finish_role, ...memoryTools?.tools, ...roomTools?.tools } };
}

const writeRoleRoomBinding = (folder, binding) => writeRoleJson(folder, '.agentrix-room.json', binding);
async function readRoleRoomBinding(folder, runId) {
  await checkResultFolder(folder, runId);
  return JSON.parse(await readStamp(folder, '.agentrix-room.json', 512) ?? 'null');
}

async function settleRoleResult({ folder, runId, answer, legacyDecision, warnings = [], now = Date.now }) {
  let saved;
  if (folder) {
    await checkResultFolder(folder, runId);
    saved = await readRoleResultFile(folder, runId);
  }
  if (saved?.source === 'finish-role' && !warnings.length) return saved;
  const result = saved?.source === 'finish-role' ? saved : { format: FORMAT, version: 1, runId, source: legacyDecision?.(answer) ? 'legacy-heading' : 'final-text',
    answer, needsDecision: null, needsApproval: [], findings: [], calls: 0, at: now() };
  if (warnings.length) result.warnings = warnings;
  if (folder) await writeRoleResult(folder, result);
  return result;
}

const roleNeedsDecision = ({ source, needsDecision }) => source === 'legacy-heading' ? true : needsDecision === null ? null : needsDecision.length > 0;

// The checks a role reported through finish_role, counted by result, for the dashboard; null when it reported none.
function roleChecks({ source, verification }) {
  if (source !== 'finish-role' || !Array.isArray(verification?.ran) || !verification.ran.length) return null;
  const count = result => verification.ran.filter(check => check?.result === result).length;
  return { passed: count('pass'), failed: count('fail'), skipped: count('skipped') };
}

function roleResultFields({ format, version, runId, ...result }) {
  return { ...result, ...(result.source !== 'finish-role' && { notice: '未调用 finish_role' }),
    ...(result.source === 'legacy-heading' && { legacyNeedsDecision: true }) };
}

async function stampRoleArtifacts({ folder, token }, state, now = Date.now()) {
  try {
    if (!NAME.test(path.basename(folder)) || !privateFolder(await fs.lstat(folder)) || await readStamp(folder, MARKER, 36) !== token) return;
    const value = state === 'ended' ? `${token}:${now}` : token;
    await fs.writeFile(path.join(folder, `${MARKER}-${state}`), value, { flag: 'wx', mode: 0o600 });
  } catch { /* Artifact bookkeeping must not change a role's result. */ }
}

function trackRoleProcess({ folder, token }, pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return;
  if (!NAME.test(path.basename(folder)) || !privateFolder(lstatSync(folder))) throw new Error('Unsafe role artifact directory');
  const marker = path.join(folder, MARKER), stat = lstatSync(marker);
  if (!stat.isFile() || stat.size !== 36 || readFileSync(marker, 'utf8') !== token) throw new Error('Invalid role artifact marker');
  try { writeFileSync(path.join(folder, `${MARKER}-pid-${pid}`), token, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}

async function orphaned(folder, token, now) {
  const marker = await fs.lstat(path.join(folder, MARKER));
  if (now - marker.mtimeMs < ORPHAN_RETENTION) return false;
  for await (const entry of await fs.opendir(folder)) {
    const pid = Number(/^\.agentrix-role-pid-([1-9]\d*)$/.exec(entry.name)?.[1]);
    if (!Number.isSafeInteger(pid) || await readStamp(folder, entry.name, 36) !== token) continue;
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code !== 'ESRCH') return false; }
  }
  return true;
}

async function inspectRole(folder, now) {
  const identity = await fs.lstat(folder);
  if (!privateFolder(identity) || await fs.realpath(folder) !== folder) return null;
  const token = await readStamp(folder, MARKER, 36);
  if (!token || !RUN_ID.test(token)) return null;
  const stamp = await readStamp(folder, MARKER + '-ended', 53);
  const ended = stamp?.startsWith(token + ':') ? Number(stamp.slice(37)) : null;
  const settled = Number.isSafeInteger(ended) && ended > 0 && ended <= now;
  const read = settled && await readStamp(folder, MARKER + '-read', 36) === token;
  return { folder, identity, ended: settled ? ended : null, read, orphan: !settled && await orphaned(folder, token, now) };
}

async function sweepRoleArtifacts(root, { now = Date.now(), maxFolders = MAX_FOLDERS, remove = fs.rm, onRemoved = () => {} } = {}) {
  try {
    for (const [folder, retryAt] of failed) if (retryAt <= now) failed.delete(folder);
    const parent = await fs.realpath(root);
    const roles = [];
    let scanned = 0;
    for await (const entry of await fs.opendir(parent)) {
      if (++scanned > MAX_SCAN) break;
      if (!entry.isDirectory() || !NAME.test(entry.name)) continue;
      const role = await inspectRole(path.join(parent, entry.name), now).catch(() => null);
      if (role) roles.push(role);
    }
    let excess = roles.length - maxFolders, removed = 0;
    roles.sort((a, b) => (a.ended ?? Infinity) - (b.ended ?? Infinity));
    for (const { folder, identity, ended, read, orphan } of roles) {
      if (removed >= MAX_REMOVALS) break;
      const days = orphan ? 30 : ended !== null && now - ended >= RETENTION ? 7 : null;
      if (failed.has(folder) || !(days || read && excess > 0)) continue;
      try {
        if (await fs.realpath(folder) !== folder) continue;
        const names = await fs.readdir(folder);
        if (orphan && !(await inspectRole(folder, now))?.orphan) continue;
        const current = await fs.lstat(folder);
        if (!privateFolder(current) || !sameFile(identity, current)) continue;
        // Retain the ownership and settlement stamps if deleting a locked artifact fails.
        for (const name of names) {
          if (name === MARKER || name.startsWith(MARKER + '-')) continue;
          await remove(path.join(folder, name), { recursive: true, force: true });
        }
        const final = await fs.lstat(folder);
        if (!privateFolder(final) || !sameFile(identity, final)) continue;
        await fs.rm(folder, { recursive: true });
        excess--;
        removed++;
        onRemoved(folder, days);
      } catch { failed.set(folder, now + RETRY_DELAY); }
    }
  } catch { /* A missing or unreadable temp root does not block MCP. */ }
}

module.exports = { createRoleArtifacts, stampRoleArtifacts, trackRoleProcess, sweepRoleArtifacts, RETENTION, ORPHAN_RETENTION,
  ROLE_RESULT_SERVER, roleResultServer, createRoleResultTools, readRoleResultFile, settleRoleResult, roleNeedsDecision, roleChecks, roleResultFields,
  readRoleBinding, writeRoleBinding, readRoleCheckState, validInput, writeRoleRoomBinding, readRoleRoomBinding };
