const fs = require('node:fs/promises');
const { existsSync, lstatSync, readFileSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createHash, randomUUID } = require('node:crypto');
const packaged = existsSync(path.join(__dirname, 'electron'));
const { isOwnedDirectory } = packaged
  ? require('./electron/session-files.cjs') : require('../electron/session-files.cjs');
const { readRoleResult } = packaged
  ? require('./electron/features/agents/dispatch-events.cjs') : require('../electron/features/agents/dispatch-events.cjs');
const { ROLE_MCP_TOOLS, roleWaitLimit } = packaged
  ? require('./electron/features/cli-adapters/workers.cjs') : require('../electron/features/cli-adapters/workers.cjs');

const PREFIX = 'agentrix-role-';
const NAME = /^agentrix-role-[A-Za-z0-9]{6}$/;
const MARKER = '.agentrix-role';
const OWNER_STAMP = MARKER + '-owner';
const RUN_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const ROLE_RESULT_SERVER = 'agentrix_role';
const RESULT_FILE = 'result.json';
const WAITS_FILE = '.agentrix-waits.json';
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
const abs = value => typeof value === 'string' && path.isAbsolute(value);
const privateFolder = stat => isOwnedDirectory(stat, process.getuid?.(), process.getuid ? 0o022 : 0);
const privateFile = stat => stat?.isFile() && stat.nlink === 1 && (!process.getuid || stat.uid === process.getuid() && !(stat.mode & 0o077));
const sameDir = (stored, value) => abs(value) ? fs.realpath(value).then(real => !path.relative(stored, real), () => false) : false;

async function createRoleArtifacts(root = os.tmpdir()) {
  const folder = await fs.mkdtemp(path.join(await fs.realpath(root), PREFIX));
  const token = randomUUID();
  await fs.writeFile(path.join(folder, MARKER), token, { flag: 'wx', mode: 0o600 });
  return { folder, token };
}

async function readStamp(folder, name, limit, stat) {
  const file = path.join(folder, name);
  stat ??= await fs.lstat(file).catch(() => null);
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
// Dead-end handback schema; kept equal to dead_end entry shape by test (SSH omits memory module).
const words = maxLength => ({ ...string, minLength: 1, maxLength });
// Where a note can be seen in the code: a file and the exact line, in the sizes of the file anchor it is stored as (placeAnchor).
const PLACE = object({ file: words(300), line_text: words(300) });
const deadEnd = object({ tried: words(600), failedBecause: words(600), constraint: words(600),
  paths: { ...list(words(200), 20), minItems: 1 }, check: words(300), place: PLACE }, ['tried', 'failedBecause', 'constraint', 'paths']);
const DEAD_ENDS_REQUIRED = 'Handback refused: finish_role needs deadEnds. List every approach you abandoned that a later task on these files would repeat as '
  + '{ tried, failedBecause, constraint, paths } (add check, the id or exact command of a check that shows the failure, when there is one), '
  + 'or pass deadEnds: [] to state that there was none. Then call finish_role again.';
const repoRelative = file => {
  const p = file.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  return Boolean(p) && !/^\/|^[a-z]:/i.test(p) && !p.split('/').some(part => !part || part === '..' || part === '.');
};
const finishRole = {
  name: 'finish_role',
  description: 'Save your concise final handback: only key info affecting progress, delegation, interface/data changes, or decisions; omit filler, process logs, and irrelevant details. '
    + 'It is checked first: a missing deadEnds, or a team contract that changed while you worked, is refused with what to do. '
    + 'Once saved, send nothing more, not even a short confirmation: Agentrix uses what finish_role saved.',
  inputSchema: object({
    // The brief carries these rules once, in the task's language.
    answer: { ...string, minLength: 1, maxLength: ANSWER_BYTES, description: 'Results for a person, written by the "Plain replies" rules of your brief.' },
    needsDecision: list(object({ question: string, options: list(object({ label: string, effect: string })), recommendation: string })),
    needsApproval: list(object({ action: string, reason: string })),
    findings: { ...list({ ...string, maxLength: 1000 }, 20),
      description: 'Essential handoff details only for the lead or next role (changed interfaces/data, pitfalls, file paths, commands; '
        + 'line numbers only for a defect or blocker); omit trivial or unchanged notes.' },
    verification: object({
      ran: list(object({ command: string, result: { ...string, enum: ['pass', 'fail', 'skipped'] }, note: string })),
      unverified: list(string),
    }),
    deadEnds: { ...list(deadEnd, 10),
      description: 'Required. Every approach you tried and abandoned that a later task on these files would repeat, no refused commands or typos. '
        + 'place: the exact line that shows it. paths: repo-relative paths or globs, '
        + 'e.g. "src/api/**"; for a failed external/temp script, the affected repo path. '
        + '[] states that you abandoned none. Each becomes a memory draft.' },
  }, ['answer', 'deadEnds']),
};

const nonblank = { ...string, minLength: 1, pattern: '\\S' };
const risks = {
  ...list(object({ kind: { ...string, enum: ['access', 'data-loss', 'outward', 'concurrency', 'crash-recovery'] }, where: nonblank, why: nonblank })),
  description: 'Required. Your own changes, even if tested: login, permissions or security (access), irreversible deletion or migration (data-loss), '
    + 'sending, publishing or payments (outward), concurrency, locks or atomic writes (concurrency), and crash recovery. [] for no risk or no edits.',
};
const localFinishRole = { ...finishRole, inputSchema: object({ ...finishRole.inputSchema.properties, risks }, ['answer', 'deadEnds', 'risks']) };
const RISKS_REQUIRED = 'Handback refused: finish_role needs risks. List your own high-risk changes as { kind, where, why } even if tested, '
  + 'or pass risks: [] for no risks or no edits. Then call finish_role again.';

const longWait = {
  name: 'long_wait',
  description: 'First call: only what, minutes and done. It registers the wait and returns its id at once; never make up an id. '
    + 'Then start the command in the background yourself and call again with that id, the same what, minutes and done, and doneFile or pid to wait. '
    + 'One call blocks for up to 2 minutes: give any tool that wraps it at least that long, and make one call at a time. '
    + 'Prefer a fresh UTF-8 doneFile containing the exit code, especially on Windows where Git Bash $! is not a Windows PID. '
    + 'Alternatively give the OS pid. Use local absolute or project-relative paths for log and doneFile. Keep doneFile in the project, role folder or system temp folder.',
  inputSchema: object({
    id: nonblank, what: nonblank, minutes: { type: 'number', exclusiveMinimum: 0 }, done: nonblank,
    pid: { type: 'integer', minimum: 1, maximum: 2147483647 }, doneFile: nonblank, log: nonblank,
  }, ['what', 'minutes', 'done']),
};

function validInput(value, schema) {
  if (schema.type === 'string') return typeof value === 'string' && value.length >= (schema.minLength ?? 0)
    && (!schema.pattern || new RegExp(schema.pattern).test(value))
    && (schema.maxLength === undefined || [...value].length <= schema.maxLength) && (!schema.enum || schema.enum.includes(value));
  if (schema.type === 'array') return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity)
    && value.every(item => validInput(item, schema.items));
  if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= (schema.minimum ?? 0) && value <= (schema.maximum ?? Infinity);
  if (schema.type === 'number') return Number.isFinite(value) && value > (schema.exclusiveMinimum ?? -Infinity);
  if (schema.type === 'boolean') return typeof value === 'boolean';
  return value !== null && typeof value === 'object' && !Array.isArray(value) && schema.required.every(key => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, field]) => Object.hasOwn(schema.properties, key) && validInput(field, schema.properties[key]));
}

async function readRoleOwner(folder, token) {
  const stat = await fs.lstat(path.join(folder, OWNER_STAMP)).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
  if (!stat) return null;
  let owner;
  try { owner = JSON.parse(privateFile(stat) ? await readStamp(folder, OWNER_STAMP, 8192, stat) : ''); } catch {}
  if (!owner || owner.token !== token || !RUN_ID.test(owner.runId) || !abs(owner.project) || !abs(owner.cwd)) throw new Error('Invalid role artifact binding');
  return owner;
}

async function checkResultFolder(folder, runId, expected) {
  const token = RUN_ID.test(runId) && abs(folder) && NAME.test(path.basename(folder))
    && privateFolder(await fs.lstat(folder)) && !path.relative(folder, await fs.realpath(folder)) && await readStamp(folder, MARKER, 36);
  if (!RUN_ID.test(token)) throw new Error('Invalid role result directory or run ID');
  if (expected && token !== expected.token) throw new Error('Invalid role artifact marker');
  const owner = await readRoleOwner(folder, token);
  if (!owner) {
    if (expected) throw new Error('Role artifact directory has no run/project binding');
    return token;
  }
  if (owner.runId !== runId) throw new Error('Role artifact directory belongs to a different run');
  if (expected && !(await sameDir(owner.project, expected.project) && await sameDir(owner.cwd, expected.cwd))) {
    throw new Error('Role artifact directory belongs to a different project');
  }
  return token;
}

async function bindRoleArtifacts({ folder, token }, { runId, project, cwd }) {
  if (!RUN_ID.test(token) || !abs(project) || !abs(cwd)) throw new Error('Invalid role artifact binding');
  if (await checkResultFolder(folder, runId) !== token) throw new Error('Invalid role artifact marker');
  const payload = JSON.stringify({ token, runId, project: await fs.realpath(project), cwd: await fs.realpath(cwd) });
  try { await fs.writeFile(path.join(folder, OWNER_STAMP), payload, { flag: 'wx', mode: 0o600 }); }
  catch (e) { if (e.code !== 'EEXIST') throw e; await checkResultFolder(folder, runId, { token, project, cwd }); }
}

function roleResultServer(dispatchPath, runId, folder, ssh = false) {
  const toolNames = ssh ? ROLE_MCP_TOOLS.filter(name => name !== longWait.name) : ROLE_MCP_TOOLS;
  return { command: process.execPath, args: [dispatchPath, 'mcp-role', runId, folder], toolNames,
    env: { ELECTRON_RUN_AS_NODE: '1', ...(ssh && { AGENTRIX_REMOTE_ROLE_TOOLS: '1' }) } };
}

async function writeRoleBinding(folder, binding) {
  await checkResultFolder(folder, binding.runId);
  await fs.writeFile(path.join(folder, BINDING_FILE), JSON.stringify(binding), { mode: 0o600, flag: 'wx' });
}

// Compat (remove 1.6.13): legacy import binding with run's own legacy task.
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

async function readRoleJson(folder, name) {
  const file = path.join(folder, name);
  const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Unreadable role result');
  const handle = await fs.open(file, 'r');
  try {
    if (!sameFile(stat, await handle.stat())) throw new Error('Role result changed while opening');
    return JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
}

async function readRoleResultFile(folder, runId) {
  const data = await readRoleJson(folder, RESULT_FILE);
  if (data === undefined) return null;
  const result = readRoleResult(data);
  if (result.runId !== runId) throw new Error('Role result belongs to a different run');
  if (data.risks !== undefined && !validInput(data.risks, risks)) throw new Error('Invalid role risks');
  if (result.source === 'finish-role') result.risks = data.risks ?? [];
  return result;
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

// Only tool arguments have a base for relative paths. Never resolve away a share or device prefix.
function waitPath(value, base) {
  if (typeof value !== 'string' || !value || /^[\\/]{2}|[\x00-\x1f\x7f-\x9f]/.test(value)) return null;
  if (!path.isAbsolute(value)) {
    if (!base || !waitPath(base) || /^[a-z]:/i.test(value)) return null;
    value = path.resolve(base, value);
  }
  if (path.sep === '\\' && !/^[a-z]:[\\/][^:]*$/i.test(value)) return null;
  return path.resolve(value);
}

async function waitDirectory(dir, links = 0) {
  if (!dir || links > 40) return null;
  try {
    // On Windows realpath itself can contact a share. Inspect junctions before following them.
    if (path.sep === '\\') {
      let parent = path.parse(dir).root;
      for (const name of dir.slice(parent.length).split(path.sep)) {
        const child = path.join(parent, name);
        if ((await fs.lstat(child)).isSymbolicLink()) {
          const target = waitPath(await fs.readlink(child), parent);
          return target && waitDirectory(path.join(target, path.relative(child, dir)), links + 1);
        }
        parent = child;
      }
    }
    return waitPath(await fs.realpath(dir));
  } catch { return null; }
}

const waitRoots = (cwd, folder) => Promise.all([cwd, folder, os.tmpdir()].map(dir => waitDirectory(waitPath(dir))));
function contains(root, dir) {
  if (!root) return false;
  const relative = path.relative(root, dir);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function waitFile(file, roots) {
  if (!file) return null;
  const dir = await waitDirectory(path.dirname(file));
  if (!dir || roots && !roots.some(root => contains(root, dir))) return null;
  const target = path.join(dir, path.basename(file));
  try {
    const stat = await fs.lstat(target);
    return stat.isFile() && (!roots || stat.nlink === 1) ? { target, stat } : null;
  } catch (error) { return error.code === 'ENOENT' ? { target } : null; }
}

async function roleLogSize(file) {
  return (await waitFile(waitPath(file)))?.stat?.size ?? null;
}

async function validWaitPaths(row, roots, base) {
  for (const key of ['doneFile', 'log']) {
    if (row[key] == null) continue;
    const file = waitPath(row[key], base);
    if (!file) return false;
    row[key] = file;
  }
  return !row.doneFile || !!await waitFile(row.doneFile, roots);
}

function validWait(row) {
  if (!row?.id || !Number.isSafeInteger(row.startedAt) || row.startedAt < 0) return false;
  const { startedAt, endedAt, outcome, ...input } = row;
  for (const key of ['pid', 'doneFile', 'log']) {
    if (input[key] === undefined) return false;
    if (input[key] === null) delete input[key];
  }
  return validInput(input, longWait.inputSchema) && (endedAt === null ? outcome === null
    : Number.isSafeInteger(endedAt) && endedAt >= startedAt && ['done', 'failed', 'exited'].includes(outcome));
}

async function readRoleWaits(folder, runId, cwd) {
  if (!waitPath(folder)) throw new Error('Invalid role waits');
  await checkResultFolder(folder, runId);
  const data = await readRoleJson(folder, WAITS_FILE);
  if (data === undefined) return [];
  if (data?.v !== 1 || data.runId !== runId || !Array.isArray(data.waits) || !data.waits.every(validWait)) throw new Error('Invalid role waits');
  const roots = data.waits.some(row => row.doneFile) && await waitRoots(cwd, folder);
  for (const row of data.waits) if (!await validWaitPaths(row, roots)) throw new Error('Invalid role waits');
  return data.waits;
}

function pidPresent(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'ESRCH' ? false : null; }
}

async function waitOutcome({ pid, doneFile }, isAlive, roots) {
  const gone = pid && isAlive(pid) === false;
  // A process may write its exit code just before it disappears. Check the file last.
  if (doneFile) {
    // A parent can be replaced while a command is running. Recheck it on each poll and read via its real path.
    const file = await waitFile(doneFile, roots);
    if (!file) throw new Error('Invalid long_wait file path.');
    const code = file.stat && (await readStamp(path.dirname(file.target), path.basename(file.target), 64, file.stat).catch(() => null))?.trim();
    if (/^-?\d+$/.test(code)) return Number(code) === 0 ? 'done' : 'failed';
  }
  return gone ? 'exited' : null;
}

function createLongWait({ runId, folder, agent, cwd = process.cwd(), now = Date.now, sleep = delay, isAlive = pidPresent }) {
  let tail = Promise.resolve(), roots;
  // Serialize just the file updates. An unrelated wait or handback never queues behind a timer.
  function save(input, outcome) {
    const request = tail.then(async () => {
      if (input.id || input.doneFile) roots ??= await waitRoots(cwd, folder);
      if (!outcome && !await validWaitPaths(input, roots, cwd)) throw new Error('Invalid long_wait file path.');
      const waits = await readRoleWaits(folder, runId, cwd);
      let wait;
      if (input.id) {
        wait = waits.find(row => row.id === input.id);
        if (!wait) throw new Error('Unknown long_wait id for this run.');
        const changed = Object.keys(input).filter(key => input[key] !== wait[key]);
        if (changed.some(key => wait[key] !== null)) throw new Error('Resume long_wait with the original arguments.');
        if (wait.endedAt !== null || !outcome && !changed.length) return wait;
        Object.assign(wait, input);
        if (outcome) { wait.endedAt = Math.max(wait.startedAt, now()); wait.outcome = outcome; }
      } else {
        wait = { id: randomUUID(), ...input, startedAt: now(), pid: input.pid ?? null, doneFile: input.doneFile ?? null,
          log: input.log ?? null, endedAt: null, outcome: null };
        waits.push(wait);
      }
      await writeRoleJson(folder, WAITS_FILE, { v: 1, runId, waits });
      return wait;
    });
    tail = request.catch(() => {});
    return request;
  }
  return async (args, signal) => {
    const deadline = now() + roleWaitLimit(agent);
    if (!validInput(args, longWait.inputSchema)) throw new Error('Invalid long_wait arguments. Provide what, positive minutes and done, and use the listed fields.');
    const wait = await save({ ...args }), { id } = wait;
    if (wait.outcome) return { id, outcome: wait.outcome };
    if (!wait.pid && !wait.doneFile) return { id, status: 'registered' };
    for (;;) {
      const outcome = await waitOutcome(wait, isAlive, roots);
      if (outcome) return { id, outcome: (await save({ id }, outcome)).outcome };
      const left = deadline - now();
      if (left <= 0) return { id, status: 'running', message: 'Still running. Call long_wait again with the same id, what, minutes and done.' };
      await sleep(Math.min(1000, left), undefined, { signal });
    }
  };
}

// checkHandback returns a refusal message or nothing.
function createRoleResultTools(options) {
  const { folder, runId, now = Date.now, memoryTools, roomTools, checkEvidence, saveHandback, checkHandback, ssh = false } = options;
  const finish = ssh ? finishRole : localFinishRole;
  let tail = Promise.resolve();
  function finish_role(input) {
    const request = tail.then(async () => {
      if (input && typeof input === 'object' && !Array.isArray(input.deadEnds)) throw new Error(DEAD_ENDS_REQUIRED);
      if (!ssh && input && typeof input === 'object' && !Array.isArray(input.risks)) throw new Error(RISKS_REQUIRED);
      if (!validInput(input, finish.inputSchema) || !input.answer.trim() || Buffer.byteLength(input.answer) > ANSWER_BYTES) {
        throw new Error('Invalid finish_role arguments: provide an answer up to 200 KiB in UTF-8 and use the listed field shapes and limits.');
      }
      const outside = input.deadEnds.flatMap(item => item.place ? [...item.paths, item.place.file] : item.paths).find(file => !repoRelative(file));
      if (outside !== undefined) throw new Error('Handback refused: deadEnds paths are repository-relative paths or globs '
        + `(no leading /, drive, ., .., or trailing /; e.g. "src/api/**", or the affected repo path for an external/temp script), not "${outside}".`);
      await checkResultFolder(folder, runId);
      const refusal = await checkHandback?.(input);
      if (refusal) throw new Error(refusal);
      const previous = await readRoleResultFile(folder, runId);
      const calls = (previous?.calls ?? 0) + 1, at = now();
      const reported = input.verification?.ran ?? [];
      // Read code state on every handback for observed checks.
      if (checkEvidence) {
        try {
          const state = await checkEvidence(reported);
          if (state) await writeRoleJson(folder, CHECK_STATE_FILE, { runId, at, calls, ...state, verificationHash: verificationHash(reported) });
        } catch { /* Keep receipt usable without code state. */ }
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
  return { list: () => [finish, ...(ssh ? [] : [longWait]), ...(memoryTools?.list() ?? []), ...(roomTools?.list() ?? [])],
    tools: { finish_role, ...(!ssh && { long_wait: createLongWait(options) }), ...memoryTools?.tools, ...roomTools?.tools } };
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

// Count finish_role reported checks by result, or null.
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
  } catch { /* Bookkeeping is best-effort. */ }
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
    if (pidPresent(pid) !== false) return false;
  }
  return true;
}

async function inspectRole(folder, now) {
  const identity = await fs.lstat(folder);
  if (!privateFolder(identity) || await fs.realpath(folder) !== folder) return null;
  const token = await readStamp(folder, MARKER, 36);
  if (!RUN_ID.test(token)) return null;
  const stamp = await readStamp(folder, MARKER + '-ended', 53);
  const ended = stamp?.startsWith(token + ':') ? Number(stamp.slice(37)) : null;
  const settled = Number.isSafeInteger(ended) && ended > 0 && ended <= now;
  const read = settled && await readStamp(folder, MARKER + '-read', 36) === token;
  return { folder, identity, ended: settled ? ended : null, read, orphan: !settled && await orphaned(folder, token, now) };
}

async function sweepRoleArtifacts(root, { now = Date.now(), maxFolders = MAX_FOLDERS, remove = fs.rm, onRemoved } = {}) {
  try {
    for (const [folder, retryAt] of failed) if (retryAt <= now) failed.delete(folder);
    const parent = await fs.realpath(root), roles = [];
    let scanned = 0;
    for await (const entry of await fs.opendir(parent)) {
      if (!entry.name.startsWith(PREFIX)) continue;
      if (++scanned > MAX_SCAN) break;
      const role = NAME.test(entry.name) && entry.isDirectory() && await inspectRole(path.join(parent, entry.name), now).catch(() => null);
      if (role) roles.push(role);
    }
    let excess = roles.length - maxFolders, removed = 0;
    roles.sort((a, b) => (a.ended ?? Infinity) - (b.ended ?? Infinity));
    const sameRole = async (folder, id) => { const s = await fs.lstat(folder); return privateFolder(s) && sameFile(id, s); };
    for (const { folder, identity, ended, read, orphan } of roles) {
      if (removed >= MAX_REMOVALS) break;
      const days = orphan ? 30 : ended !== null && now - ended >= RETENTION ? 7 : null;
      if (failed.has(folder) || !(days || read && excess > 0)) continue;
      try {
        if (await fs.realpath(folder) !== folder) continue;
        const names = await fs.readdir(folder);
        if (orphan && !(await inspectRole(folder, now))?.orphan || !await sameRole(folder, identity)) continue;
        // Keep stamps if deleting a locked file fails.
        for (const name of names) {
          if (name !== MARKER && !name.startsWith(MARKER + '-')) await remove(path.join(folder, name), { recursive: true, force: true });
        }
        if (!await sameRole(folder, identity)) continue;
        await fs.rm(folder, { recursive: true });
        excess--;
        removed++;
        onRemoved?.(folder, days);
      } catch { failed.set(folder, now + RETRY_DELAY); }
    }
    return removed >= MAX_REMOVALS;
  } catch { return false; }
}

module.exports = { createRoleArtifacts, bindRoleArtifacts, checkResultFolder, stampRoleArtifacts, trackRoleProcess, sweepRoleArtifacts, RETENTION, ORPHAN_RETENTION,
  ROLE_RESULT_SERVER, roleResultServer, createRoleResultTools, readRoleResultFile, settleRoleResult, roleNeedsDecision, roleChecks, roleResultFields,
  readRoleBinding, writeRoleBinding, readRoleCheckState, validInput, words, PLACE, sameFile, contains, writeRoleRoomBinding, readRoleRoomBinding, readRoleWaits, roleLogSize };
