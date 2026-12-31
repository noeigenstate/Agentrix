const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: pause } = require('node:timers/promises');
const { Buffer } = require('node:buffer');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { validModel, EFFORT, allowsUltracode } = require('../routing/seat-rules.mjs');
const { SEAT_BYTES, writeSeatMap } = require('../agents/call-seat.cjs');
const { readEnvelope, writeKeyValue } = require('../agents/dispatch-events.cjs');
const { leadTurnFile } = require('../agents/lead-runs.cjs');
const { processAlive } = require('../team/run-liveness.cjs');
const { tellReceiptFolders } = require('../team/team.cjs');
const { isOwnedDirectory, privateTeamDirectory } = require('../../session-files.cjs');

const BOOTSTRAP_FORMAT = 'agentrix.bootstrap';
const BACKGROUND_FORMAT = 'agentrix.background-policy';

// The file a session's shell integration, shims and the dispatch helper read to reach main: the session's key, the event
// pipe and the control channel. Only its owner can read it.
// Beside it, the session's own copy of the Claude Code start-up hook (claudeEnvFile, the planner's CLAUDE_ENV_FILE): Claude
// Code lets SessionStart hooks append to that file, so it is never the installed one.
const claudeEnvFile = file => file.replace(/\.json$/i, '') + '-claude-env.sh';

function updateBootstrapLead(file, lead) {
  if (lead && (!validModel(lead.model) || typeof lead.effort !== 'string' || !EFFORT.test(lead.effort))) throw new Error('Invalid lead seat.');
  const seats = JSON.stringify(lead?.seatsMap ?? null);
  const bounded = Buffer.byteLength(seats) <= SEAT_BYTES ? seats : 'null';
  const fast = lead?.fast === true ? '1' : '0';
  const ultra = lead?.ultracode === true && allowsUltracode(lead.model, true);
  const next = lead && writeKeyValue({ format: 'agentrix.lead-seat', version: '1', model: lead.model, effort: lead.effort,
    fast, ultracode: ultra ? '1' : '0', seats: bounded });
  const legacy = lead ? [lead.model, lead.effort, fast, bounded, ...(ultra ? ['ultracode'] : []), ''].join('\n') : '';
  if (next && readOptionalText(file + '.lead.env') !== next) writeFileAtomic(file + '.lead.env', next);
  if (readOptionalText(file + '.lead') !== legacy) writeFileAtomic(file + '.lead', legacy);
  if (!next) fs.rmSync(file + '.lead.env', { force: true });
}

function writeSeatSnapshot(file, seats) {
  const snapshot = writeSeatMap(seats);
  const bounded = Buffer.byteLength(snapshot) <= SEAT_BYTES ? snapshot : writeSeatMap(null);
  if (readOptionalText(file) === bounded) return bounded;
  for (let attempt = 0; ; attempt++) {
    try { writeFileAtomic(file, bounded); break; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code) || attempt === 4) throw error;
      // A command hook can briefly hold the old sidecar open on Windows.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * 2 ** attempt);
    }
  }
  return bounded;
}

const updateDispatchSeats = (file, seats) => writeSeatSnapshot(file + '.seats', seats);
const updateDispatchLaunchSeats = (file, seats) => writeSeatSnapshot(file + '.launch-seats', seats);

function writeBootstrap({ file, eventServer, projectId, projectPath, sessionKey, controlAddress, controlCapability, lead, dispatchSeats, conductor = false, ...fields }) {
  updateBootstrapMode(file, conductor);
  // A new session of the file has no turn yet: the owner's words of an earlier session's turn are not its.
  for (const stale of [file + '.background.json', leadTurnFile(file)]) fs.rmSync(stale, { force: true });
  const pipeName = process.platform === 'win32' ? eventServer.name : eventServer.address;
  const packaged = process.resourcesPath && path.join(process.resourcesPath, 'integration');
  const integration = packaged && fs.existsSync(path.join(packaged, 'shims', '.agentrix-shims')) ? packaged : path.resolve(__dirname, '../../../integration');
  const shims = path.join(integration, 'shims'), hook = path.join(shims, 'hooks/claude-env.sh');
  const copy = fs.existsSync(hook) ? claudeEnvFile(file) : undefined;
  if (copy) fs.writeFileSync(copy, fs.readFileSync(hook), { mode: 0o600 });
  fs.writeFileSync(file, JSON.stringify({ projectId, projectPath, sessionKey, controlAddress, controlCapability, pipeName,
    shims, nodePath: process.execPath, claudeEnvFile: copy, ...fields, format: BOOTSTRAP_FORMAT, version: 1 }), { mode: 0o600 });
  if (lead !== undefined) updateBootstrapLead(file, lead);
  else for (const suffix of ['.lead', '.lead.env']) fs.rmSync(file + suffix, { force: true });
  try { fs.rmSync(file + '.launch-seats', { force: true }); } catch {}
  // Seat defaults are optional. A failed write should not leave an older launch's snapshot in use.
  if (dispatchSeats !== undefined) {
    try {
      const bounded = updateDispatchSeats(file, dispatchSeats);
      try { updateDispatchLaunchSeats(file, dispatchSeats); } catch {}
      return bounded;
    } catch {}
  }
  try { fs.rmSync(file + '.seats', { force: true }); } catch {}
}

// Writes the session's mode for its shims and role tools. True when it replaced the other mode: the owner switched.
function updateBootstrapMode(file, conductor) {
  const mode = conductor ? 'conductor' : 'native', legacy = mode + '\n';
  const next = writeKeyValue({ format: 'agentrix.session-mode', version: '1', mode });
  const previous = readOptionalText(file + '.mode');
  if (readOptionalText(file + '.mode.env') !== next) writeFileAtomic(file + '.mode.env', next);
  if (previous !== legacy) writeFileAtomic(file + '.mode', legacy);
  return previous !== undefined && previous !== legacy;
}

function readOptionalText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; }
}

// Removes a session's bootstrap file and the files written with it.
function removeBootstrap(file) {
  const suffixes = ['', '.background.json', '.lead', '.lead.env', '.seats', '.launch-seats', '.mode', '.mode.env'];
  for (const suffix of suffixes) fs.rmSync(file + suffix, { force: true });
  for (const beside of [claudeEnvFile(file), leadTurnFile(file)]) fs.rmSync(beside, { force: true });
}

const readBootstrap = file => readEnvelope(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), { format: BOOTSTRAP_FORMAT }).value;

async function replaceBackground(file, data, check, { rename, delay }) {
  const temporary = file + '.' + randomUUID() + '.background.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        check();
        rename(temporary, file); break;
      }
      catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 4) throw error;
        await delay(25 * 2 ** attempt);
      }
    }
  } finally { fs.rmSync(temporary, { force: true }); }
}

const backgroundWrites = new Map();

// Launchers re-read the independent policy even if the bounded bootstrap refresh fails.
async function updateBootstrapBackground(file, allow, { rename = fs.renameSync,
  delay = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const sessionKey = readBootstrap(file).sessionKey;
  const policy = { format: BACKGROUND_FORMAT, version: 1, claudeBackgroundTasks: allow === true };
  const check = () => {
    const current = readBootstrap(file);
    if (current.sessionKey !== sessionKey) throw Object.assign(new Error('The bootstrap session changed.'), { code: 'ESTALE' });
    return current;
  };
  const update = (backgroundWrites.get(file) || Promise.resolve()).catch(() => {}).then(async () => {
    await replaceBackground(file + '.background.json', policy, check, { rename, delay });
    await replaceBackground(file, { ...check(), claudeBackgroundTasks: policy.claudeBackgroundTasks }, check, { rename, delay });
  });
  backgroundWrites.set(file, update);
  try { await update; }
  finally { if (backgroundWrites.get(file) === update) backgroundWrites.delete(file); }
}

const TEAM_FOLDER = /^([a-f\d]{32})(\.removed-[a-f\d-]{36})?$/;
const SWEEP_DELAY_MS = 30_000, MOVE_TRIES = 20, MOVE_WAIT_MS = 500;

const holds = (parent, child) => {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
};

function privateFolder(folder) {
  try { fs.mkdirSync(folder, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!isOwnedDirectory(fs.lstatSync(folder), process.getuid?.(), process.getuid ? 0o077 : 0)) throw new Error(`Unsafe team folder: ${folder}`);
}

// Outside Git the members of a local project have their board, inboxes and receipts, with the owner's words and pictures, in one private folder
// per project in the app's own data folder, which the pane's bootstrap names (team.cjs coordinationTeam reads it). Removing the project deletes it.
// `ended(project)` settles once all the project ran has ended; `loaded`: whether the workspace could be read, without which none counts as removed.
function createTeamFolders({ dataDir, projects, projectOf, ended, loaded = () => true, stopped = () => false, report = () => {}, temporary = tmpdir() }) {
  const root = path.join(dataDir, 'role-inbox'), busy = new Set(), leaving = new Map();
  const at = name => path.join(root, name), nameOf = ({ id }) => path.basename(privateTeamDirectory(dataDir, id));
  const inStore = name => projects().some(project => nameOf(project) === name);

  // The bootstrap's fields. No folder (null) where a member could write it: data kept in the temporary folder, or inside the project itself.
  function open(project) {
    if (project.kind === 'ssh') return {};
    try {
      const teamRoot = fs.realpathSync.native(project.path), data = fs.realpathSync.native(dataDir);
      if ([teamRoot, fs.realpathSync.native(temporary)].some(place => holds(place, data))) return { teamFolder: null };
      const teamFolder = at(nameOf(project));
      for (const folder of [root, teamFolder]) privateFolder(folder);
      return { teamFolder, teamRoot };
    } catch (error) { report(error); return { teamFolder: null }; }
  }

  function folderOf({ project, terminalId, runId }) {
    project ??= terminalId ? projectOf(terminalId) : holderOf(path.join('inbox', runId + '.jsonl'));
    return project && project.kind !== 'ssh' ? at(nameOf(project)) : null;
  }
  const holderOf = file => projects().find(item => fs.existsSync(path.join(at(nameOf(item)), file)));
  tellReceiptFolders(runId => {
    const project = holderOf(path.join('detached', runId + '.json'));
    return project ? at(nameOf(project)) : null;
  });

  // Moved aside first, so the project added again meanwhile starts with a folder of its own.
  async function clear(name) {
    for (let attempt = 1; ; attempt++) {
      if (stopped() || inStore(name)) return;
      const moved = at(`${name}.removed-${randomUUID()}`);
      try { fs.renameSync(at(name), moved); return await erase(moved); }
      catch (error) {
        if (error.code === 'ENOENT') return;
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === MOVE_TRIES) throw error;
        await pause(MOVE_WAIT_MS);
      }
    }
  }
  const erase = folder => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

  // Before the panes go, while they still tell what runs in them. Nothing is deleted unless `remove` follows.
  function leave(project) {
    if (project.kind === 'ssh' || !fs.existsSync(at(nameOf(project)))) return;
    const gone = ended(project);
    gone.catch(() => {});
    leaving.set(project.id, gone);
  }

  // Once the project is out of the store. What fails here goes at a later start.
  async function remove(project) {
    const gone = leaving.get(project.id), name = nameOf(project);
    leaving.delete(project.id);
    if (!gone) return;
    busy.add(name);
    // A member no pane told of keeps its folder until a later start finds it ended.
    try { await gone; if (!atWork(name)) await clear(name); }
    catch (error) { if (!stopped()) report(error); }
    finally { busy.delete(name); }
  }

  // Whether a member is still at work, also one of an earlier run of the app. A board that cannot be read counts.
  function atWork(name) {
    try {
      const board = path.join(at(name), 'board');
      return fs.readdirSync(board).some(file => processAlive(JSON.parse(fs.readFileSync(path.join(board, file), 'utf8')).pid) !== false);
    } catch (error) { return error.code !== 'ENOENT'; }
  }
  async function sweep() {
    if (!loaded() || !fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const [, name, removed] = TEAM_FOLDER.exec(entry.name) ?? [];
      if (stopped()) return;
      if (!name || !entry.isDirectory() || busy.has(name)) continue;
      try { if (removed) await erase(at(entry.name)); else if (!inStore(name) && !atWork(name)) await clear(name); }
      catch (error) { report(error); }
    }
  }
  const startSweep = () => { setTimeout(() => sweep().catch(report), SWEEP_DELAY_MS).unref(); };

  return { open, folderOf, leave, remove, sweep, startSweep };
}

module.exports = { createTeamFolders, writeBootstrap, readBootstrap, removeBootstrap, updateBootstrapBackground, updateBootstrapLead, updateBootstrapMode,
  updateDispatchSeats, updateDispatchLaunchSeats };
