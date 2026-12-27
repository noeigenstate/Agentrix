const process = require('node:process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID, createHmac, createHash, randomBytes } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { homedir, tmpdir, setPriority, constants: { signals, priority } } = require('node:os');
const { setImmediate } = require('node:timers');

// Packaged and SSH helpers carry their runtime modules beside them.
const bundled = module.agentrixRuntimeLayout === 'bundled';
const runtime = path.join(__dirname, bundled || fs.existsSync(path.join(__dirname, 'electron')) ? 'electron' : '../electron');
const isCarriedSshHelper = () => /^[a-f\d]{64}$/.test(path.basename(__dirname)) && (() => {
  try { return path.dirname(__dirname) === fs.realpathSync.native(path.join(homedir(), '.local', 'state', 'agentrix', 'ssh-dispatch')); }
  catch { return false; }
})();
const isSshDispatch = env => env.AGENTRIX_REMOTE_ROLE_TOOLS === '1' || isCarriedSshHelper();
const lstatSafe = file => fs.lstatSync(file, { throwIfNoEntry: false });
const inside = (root, target) => { const r = path.relative(root, target); return !path.isAbsolute(r) && r !== '..' && !r.startsWith('..' + path.sep); };
function compileCacheDir(env = process.env) {
  if (bundled || env.NODE_DISABLE_COMPILE_CACHE === '1' || isSshDispatch(env)) return null;
  if (env.NODE_COMPILE_CACHE) return env.NODE_COMPILE_CACHE;
  const data = env.AGENTRIX_DATA_DIR, boot = env.AGENTRIX_BOOTSTRAP;
  const root = data && path.isAbsolute(data) ? data
    : boot && path.isAbsolute(boot) && /^runtime-[a-z\d]+$/i.test(path.basename(path.dirname(boot))) ? path.dirname(path.dirname(boot)) : null;
  return root ? path.join(root, 'node-compile-cache') : null;
}
// path.relative ignores case on Windows, as its file system does.
const sameFolder = (a, b) => Boolean(a && b) && path.relative(a, b) === '';
function ensureCompileCacheDir(dir) {
  if (!dir) return null;
  try {
    const stat = lstatSafe(dir);
    if (stat) return stat.isDirectory() && !stat.isSymbolicLink() ? dir : null;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch { return null; }
}
if (!bundled && !process.env.NODE_COMPILE_CACHE && process.env.NODE_DISABLE_COMPILE_CACHE !== '1') {
  const dir = ensureCompileCacheDir(compileCacheDir(process.env));
  if (dir) try { require('node:module').enableCompileCache?.(dir); } catch {}
}
const lazy = (load, mod) => new Proxy({}, { get: (_, key) => (mod ??= load())[key] });
const sessions = lazy(() => require(path.join(runtime, 'session-files.cjs')));
const oversized = lazy(() => require(path.join(runtime, 'oversized-record.cjs')));
const bounds = lazy(() => require(path.join(runtime, 'boundaries.cjs')));
const teams = lazy(() => require(path.join(runtime, 'features/team/team.cjs')));
const inboxes = lazy(() => require(path.join(runtime, 'features/team/inbox.cjs')));
const routes = lazy(() => require(path.join(runtime, 'features/dashboard/records-routing.cjs')));
const workers = lazy(() => require(path.join(runtime, 'features/cli-adapters/workers.cjs')));
const events = lazy(() => require(path.join(runtime, 'features/agents/dispatch-events.cjs')));
const seats = lazy(() => require(path.join(runtime, 'features/agents/call-seat.cjs')));
const roleDef = lazy(() => require(path.join(runtime, 'features/agents/role-definition.cjs')));
const ownerMentionCjs = path.join(runtime, 'features/agents/owner-mention.cjs');
const { detectOwnerMention } = require(bundled || fs.existsSync(ownerMentionCjs) ? ownerMentionCjs : path.join(runtime, 'features/agents/owner-mention.mjs'));
const fails = lazy(() => require(path.join(runtime, 'features/agents/start-failure.cjs')));
const outboxFile = path.join(__dirname, !bundled && fs.existsSync(path.join(__dirname, 'dispatch-outbox.cjs')) ? 'dispatch-outbox.cjs' : 'electron/dispatch-outbox.cjs');
const outbox = lazy(() => require(outboxFile));
const liveness = lazy(() => require(path.join(runtime, 'features/team/run-liveness.cjs')));
const shimDirectory = path.join(__dirname, !bundled && fs.existsSync(path.join(__dirname, 'shims/intercept.cjs')) ? 'shims' : 'electron/shims');
const shims = lazy(() => require(path.join(shimDirectory, 'intercept.cjs')));
const runId = value => inboxes.runId(value);
const workerOf = id => workers.workerOf(id);
const diagnosticLine = (...args) => fails.diagnosticLine(...args);
const dispatchCompanions = Object.freeze(['role-tools.cjs', 'role-artifacts.cjs']);
const runtimeFiles = () => require(path.join(runtime, 'features/cli-adapters/ssh-runtime.cjs')).runtimeFiles({ runtime, outboxFile, shims: shims.runtimeFiles() });

const controlFile = path.join(runtime, 'features/agents/dispatch-control.cjs');
const mem = lazy(() => require(path.join(runtime, 'features/agents/dispatch-memory.cjs')));
const openDispatchMemory = (cwd, opts = {}) => isSshDispatch(opts.env ?? process.env) ? { available: false, reason: 'ssh_memory_on_desktop' } : mem.openDispatchMemory(cwd, opts);
const readCodeFingerprint = (cwd, env = process.env, gitRoot, opts) => isSshDispatch(env) ? null : mem.readCodeFingerprint(cwd, gitRoot, opts);
const startMemoryRun = ({ openMemory = openDispatchMemory, fingerprint = readCodeFingerprint, ...input }) => mem.startMemoryRun({ ...input, openMemory, fingerprint });
const createStepTracker = options => mem.createStepTracker(options);

const START_TIMEOUT = 30000, ROOM_TIMEOUT = 600_000, RATE_INTERVAL = 5000, STEP_INTERVAL = 500;
const PINNED_SEATS = Symbol('pinned dispatch seats');
// While a file is watched, one stat a second finds a change whose event was lost; only a changed file is read.
const POLL_INTERVAL = 250, WATCH_FALLBACK_MS = 1000, EXIT_SETTLE = 500;
const HELPER_START_WINDOW = 120_000, PRUNE_INTERVAL = 10 * 60_000;
const CODEX_ACCOUNT_REPORT_WAIT_MS = 2500, LIMIT = 4 * 1024 * 1024;
const prunedAt = new Map();
const roles = new Map([['执行', '执行'], ['调查', '调查'], ['审查', '审查'], ['exec', '执行'], ['investigate', '调查'], ['review', '审查']]);
const USAGE = () => `Usage: node dispatch.cjs <${workers.workerIds().join('|')}> --role <执行|调查|审查|exec|investigate|review>
  --title <task> --model <model> --effort <effort> --cwd <dir> --brief <file> --out <file>
  [--seat <id>[/<specialty>]] the team role for this run, for example --seat x-mobile
                             uses the launch seat for omitted --model, --effort and --fast
  [--allow <glob> ...]    the only files it may change; any other change is reported as out of scope
  [--no-auto-tests]       do not automatically add direct tests of allowed source files to the editable scope
  [--small]              shorten the brief for a lookup or an edit to one or two named files
  [--ledger <file>]       the task's shared context: given to the worker, its findings appended after
  [--shared <file>]       read first by every role of the lead's turn
  [--stagger-ms <0-2000>] a Claude role waits this long before its first request
  [--resume <session>]    continue that worker session (same context) instead of starting a new one
  [--task-id <uuid>]      dispatch an existing project task
  [--parent-task-id <uuid>] [--depends-on <uuid,uuid>] link tasks at admission
  [--kind <${routes.DISPATCH_TASK_KINDS.join('|')}>] task category for long-term evaluation
  [--detach] [--run-id <uuid>] [--reserve-writer] survive the launching shell; collect with wait
  Codex: [--fast] [--image <file> ...] [--read-only]
  Antigravity: [--read-only] (requires a local Agentrix broker)
  Claude: --permission <dontAsk|acceptEdits> (dontAsk is read-only)

  node dispatch.cjs stop <run id> [--reason <text>] [--no-resume] [--cwd <dir>]
  node dispatch.cjs intervene <run id> --cwd <dir> --control-id <uuid> --message-id <uuid> [--json-stdin]
  node dispatch.cjs wait <run id> [<run id> ...] [--timeout <seconds>] [--cwd <dir>]
`;

function watchFile(file, onChange, onError) {
  try {
    const w = fs.watch(process.platform === 'win32' ? fs.realpathSync.native(file) : file, onChange);
    w.on('error', () => { w.close(); onError(); });
    w.unref?.();
    return w;
  } catch { onError(); return null; }
}

function seatChoice(seatMap, seat) {
  if (!seatMap || !events.validSeat(seat)) return null;
  const id = seats.launchSeat(seat, Object.keys(seatMap));
  return id ? seatMap[id] : null;
}

const ROLE_CARD_LIMIT = 262144, SSH_GUIDE_LIMIT = 4194304, PROMPT_CHAR_LIMIT = 262144;

function roleCardSection(guide) {
  const lines = guide.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines.at(-1) === '<!-- /agentrix:role-cards -->') {
    const start = lines.lastIndexOf('<!-- agentrix:role-cards -->');
    if (start >= 0) return lines.slice(start + 1, -1).join('\n');
  }
  let i = lines.length;
  while (i > 0 && /^<!-- agentrix:role:[a-f0-9]{32} [A-Za-z0-9+/=]+ -->$/.test(lines[i - 1])) i--;
  return lines.slice(i).join('\n');
}

function readRoleCard({ card }, roleDir, remote) {
  if (!/^[a-f0-9]{32}$/.test(card)) return null;
  const read = (file, limit) => {
    try {
      const info = fs.lstatSync(file);
      return info.isFile() && info.size <= limit ? fs.readFileSync(file, 'utf8') : '';
    } catch { return ''; }
  };
  const matches = text => createHash('sha256').update(text).digest('hex').startsWith(card);
  if (typeof roleDir === 'string' && path.isAbsolute(roleDir)) {
    const file = path.join(roleDir, card + '.md'), text = read(file, ROLE_CARD_LIMIT);
    if (matches(text)) return { text, path: file };
  }
  if (!remote) return null;
  const dir = path.join(homedir(), '.local', 'state', 'agentrix', 'ssh-routing');
  const marker = new RegExp('^<!-- agentrix:role:' + card + ' ([A-Za-z0-9+/=]+) -->$', 'gm');
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const guidePath = path.join(dir, entry.name, 'model-routing.md');
    const section = roleCardSection(read(guidePath, SSH_GUIDE_LIMIT));
    for (const [, encoded] of section.matchAll(marker)) {
      const text = Buffer.from(encoded, 'base64').toString('utf8');
      if (matches(text)) return { text, path: path.join(dir, entry.name, card + '.md'), guidePath };
    }
  }
  return null;
}

function trimChars(text, max) {
  if (max <= 0) return '';
  let cut = text.slice(0, max);
  if (cut.length && (cut.charCodeAt(cut.length - 1) & 0xfc00) === 0xd800) cut = cut.slice(0, -1);
  return cut;
}

function materializeRoleCard(card, cardPath, guidePath) {
  if (!cardPath || !guidePath) return cardPath || '';
  const same = () => {
    const info = lstatSafe(cardPath);
    return info?.isFile() && info.size === Buffer.byteLength(card) && fs.readFileSync(cardPath, 'utf8') === card;
  };
  try {
    if (same()) return cardPath;
    const temp = cardPath + '.' + randomUUID().slice(0, 8) + '.tmp';
    try {
      fs.writeFileSync(temp, card, { flag: 'wx', mode: 0o600 });
      try { fs.renameSync(temp, cardPath); }
      catch (error) { if (!same()) throw error; }
    } finally { try { fs.unlinkSync(temp); } catch {} }
    return cardPath;
  } catch { return ''; }
}

function shortenRoleCard(card, maxChars, cardPath) {
  if (card.length <= maxChars) return card;
  const note = `[Role card shortened to fit the prompt limit.${cardPath ? ` Read the full text at: ${cardPath}` : ''}]`;
  const permAt = card.lastIndexOf('\n\n## Permissions\n');
  const perms = permAt >= 0 ? card.slice(permAt) : '', head = permAt >= 0 ? card.slice(0, permAt) : card;
  const gap = head.indexOf('\n\n'), title = gap >= 0 ? head.slice(0, gap + 2) : '', body = gap >= 0 ? head.slice(gap + 2) : head;
  const room = maxChars - title.length - note.length - perms.length - 3;
  // Never cut the notice or permissions.
  return room > 0 ? title + trimChars(body, room) + '…\n\n' + note + perms : title + note + perms;
}

// `written`: what the settings hold in place of a value that means nothing.
const seatUnavailable = (seat, { model, effort, unavailable, written }) =>
  `Seat ${seat} cannot start with ${written?.model ?? model} at ${written?.effort ?? effort}: ${oneLine(unavailable)}`;

// A named seat runs exactly as the owner set it, whatever model, depth or speed the caller names beside it.
function applySeatDefaults(options, env, pinnedLive) {
  if (!options.seat) return;
  const live = pinnedLive === undefined ? seats.liveSeatMap(env.AGENTRIX_BOOTSTRAP) : pinnedLive;
  const baseline = seats.parseSeatMap(env.AGENTRIX_SEATS) ?? (pinnedLive === undefined ? seats.launchSeatMap(env.AGENTRIX_BOOTSTRAP) : null);
  const choice = seatChoice(live ?? baseline, options.seat);
  if (!choice) return;
  if (choice.unavailable) throw new Error(seatUnavailable(options.seat, choice));
  // The owner chose the seat's provider too: no model of another one runs in its place.
  const agent = workers.agentOfModel(choice.model);
  if (agent !== options.agent) throw new Error(`[${options.seat}] uses ${agent}. Run the dispatch helper with ${agent}.`);
  const rawAccess = choice.access ?? (choice.tools ? (choice.tools.write === 'scoped' ? 'scoped' : 'read') : undefined);
  if (rawAccess !== undefined) {
    options.roleAccess = rawAccess === 'all' || rawAccess === 'scoped' ? rawAccess : 'read';
    options.freshRole = choice.fresh;
    const card = readRoleCard(choice, (live || baseline)?.orchestrator?.roleDir, isSshDispatch(env));
    if (!card) throw new Error('The accepted role definition is unavailable. Reopen the conductor session and retry.');
    options.roleCard = card.text;
    options.roleCardPath = card.path;
    if (card.guidePath) options.roleCardGuidePath = card.guidePath;
  }
  options.expectedSeat = { model: choice.model, effort: choice.effort, fast: choice.fast ?? false };
  Object.assign(options, options.expectedSeat);
  if (choice.fast !== undefined) options.fastFromSeat = true;
  if (choice.lowered?.fast) options.lowered = choice.lowered.fast;
}

function flagValue(flag, value) {
  if (!value || value.startsWith('--') || !inboxes.validText(value)) throw new Error(`Expected a value for ${flag}`);
  return value;
}

function waitOptions(flags) {
  const options = { agent: 'wait', ids: [], timeout: 540, cwd: process.cwd() }, seen = new Set();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (runId(flag)) { if (options.ids.includes(flag)) throw new Error('Repeated run id'); options.ids.push(flag); continue; }
    if (!['--timeout', '--cwd'].includes(flag) || seen.has(flag)) throw new Error(`Unknown or repeated option ${flag}`);
    seen.add(flag);
    const value = flagValue(flag, flags[++i]);
    if (flag === '--cwd') options.cwd = value;
    else {
      if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)) || Number(value) > 570) throw new Error('--timeout must be between 0 and 570 seconds');
      options.timeout = Number(value);
    }
  }
  if (!options.ids.length) throw new Error('Expected at least one run id for wait');
  options.cwd = path.resolve(options.cwd);
  return options;
}

function stopOptions([id, ...flags]) {
  const options = { agent: 'stop', id, cwd: process.cwd(), noResume: false };
  if (!runId(id)) throw new Error('Expected a run id for stop');
  const seen = new Set();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (!['--reason', '--no-resume', '--cwd'].includes(flag) || seen.has(flag)) throw new Error(`Unknown or repeated option ${flag}`);
    seen.add(flag);
    if (flag === '--no-resume') { options.noResume = true; continue; }
    const value = flagValue(flag, flags[++i]);
    options[flag === '--reason' ? 'reason' : 'cwd'] = value;
  }
  options.cwd = path.resolve(options.cwd);
  return options;
}

function interveneOptions([id, ...flags]) {
  if (!runId(id)) throw new Error('Expected a run id for intervene');
  const options = { agent: 'intervene', id, jsonStdin: false }, seen = new Set();
  const names = { '--cwd': 'cwd', '--control-id': 'controlId', '--message-id': 'messageId' };
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--json-stdin') {
      if (seen.has(flag)) throw new Error(`Unknown or repeated option ${flag}`);
      seen.add(flag); options.jsonStdin = true; continue;
    }
    const key = names[flag], value = flags[++i];
    if (!key || seen.has(flag)) throw new Error(`Unknown or repeated option ${flag}`);
    if (!value || value.startsWith('--') || /[\0\r\n]/.test(value) || !inboxes.validText(value)) throw new Error(`Expected a value for ${flag}`);
    seen.add(flag); options[key] = value;
  }
  for (const [flag, key] of Object.entries(names)) if (!options[key]) throw new Error(`Missing ${flag}`);
  if (!runId(options.controlId) || !runId(options.messageId)) throw new Error('Expected UUIDs for --control-id and --message-id');
  options.cwd = path.resolve(options.cwd);
  if (options.cwd.length > 4096) throw new Error('Path is too long');
  return options;
}

const roundtablesRemoved = 'Roundtables were removed. Run without --meeting, minutes or consolidate.';
const usesRoundtable = ([command, ...flags]) => command === 'minutes' || command === 'consolidate'
  || flags.some(flag => flag === '--meeting' || flag.startsWith('--meeting='));

function validateSmallScope(readOnly, allow) {
  if (readOnly) return;
  if (!Array.isArray(allow) || !allow.length || allow.length > 2 || allow.some(file => typeof file !== 'string' || /[*?\[\]{}]/.test(file))) {
    throw new Error('A small writable role needs one or two named files in allow, without wildcards.');
  }
}

// Older callers may still pass these with a value. It changes nothing.
const RETIRED_FLAGS = ['--skip-meeting', '--effort-cap'];
function argumentsOf(argv, env = process.env, seatSnapshot = env[PINNED_SEATS]) {
  if (usesRoundtable(argv)) throw new Error(roundtablesRemoved);
  const [agent, ...flags] = argv;
  if (agent === 'wait') return waitOptions(flags);
  if (agent === 'stop') return stopOptions(flags);
  if (agent === 'intervene') return interveneOptions(flags);
  const worker = workerOf(agent);
  if (!worker) throw new Error(`Expected one of: ${workers.workerIds().join(', ')}`);
  const options = { agent, images: [], allow: [], fast: false, readOnly: false };
  const keys = ['role', 'title', 'model', 'effort', 'cwd', 'brief', 'shared', 'out', 'permission', 'ledger', 'resume', 'kind', 'seat'];
  const names = new Map(keys.map(key => [`--${key}`, key]));
  names.set('--task-id', 'taskId').set('--parent-task-id', 'parentTaskId').set('--depends-on', 'dependsOn').set('--run-id', 'runId')
    .set('--stagger-ms', 'staggerMs');
  const switches = new Map([['--fast', 'fast'], ['--read-only', 'readOnly'], ['--detach', 'detach'], ['--small', 'small'],
    ['--to-owner', 'toOwner'], ['--no-auto-tests', 'noAutoTests'], ['--reserve-writer', 'reserveWriter']]);
  const seen = new Set();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (switches.has(flag)) {
      if (seen.has(flag)) throw new Error(`Repeated option ${flag}`);
      seen.add(flag); options[switches.get(flag)] = true; continue;
    }
    if (!names.has(flag) && !['--image', '--allow', ...RETIRED_FLAGS].includes(flag)) throw new Error(`Unknown option ${flag}`);
    const value = flags[++i];
    if (!value || value.startsWith('--') || /[\0\r\n]/.test(value)) throw new Error(`Expected one-line value for ${flag}`);
    if (RETIRED_FLAGS.includes(flag)) continue;
    if (flag === '--image') options.images.push(value);
    else if (flag === '--allow') {
      const glob = value.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
      if (/^(?:[A-Za-z]:|[\/~])|(?:^|\/)\.\.(?:\/|$)/.test(glob)) throw new Error('--allow must be relative to --cwd and cannot contain .. path components');
      options.allow.push(glob);
    }
    else {
      if (options[names.get(flag)] !== undefined) throw new Error(`Repeated option ${flag}`);
      options[names.get(flag)] = value;
    }
  }
  applySeatDefaults(options, env, seatSnapshot);
  if (options.staggerMs !== undefined && !/^\d{1,4}$/.test(options.staggerMs)) throw new Error('Expected --stagger-ms 0 to 2000');
  if (options.staggerMs !== undefined) options.staggerMs = Math.min(2000, Number(options.staggerMs));
  for (const key of ['role', 'title', 'model', 'effort', 'cwd', 'brief', 'out']) if (!options[key]) throw new Error('Missing --' + key);
  if (!roles.has(options.role)) throw new Error('Expected --role 执行, 调查, 审查, exec, investigate or review');
  options.role = roles.get(options.role);
  if (options.kind && !routes.DISPATCH_TASK_KINDS.includes(options.kind)) throw new Error(`Expected --kind ${routes.DISPATCH_TASK_KINDS.join(', ')}`);
  if (options.seat != null && !events.validSeat(options.seat)) throw new Error('Expected a lowercase seat id with an optional /specialty for --seat');
  if (options.title.length > 1024 || options.model.length > 160 || options.effort.length > 32) throw new Error('Assignment is too long');
  // Each of these reaches a CLI as an option's value: none may start with a dash and become an option of its own.
  if (!/^[A-Za-z0-9][\w.:@+/[\]-]*$/.test(options.model)) throw new Error('Expected a model name for --model');
  if (!/^[A-Za-z][\w-]*$/.test(options.effort)) throw new Error('Expected an effort level for --effort');
  worker.validate(options);
  if (options.roleAccess === 'read') {
    options.readOnly = true;
    options.allow = [];
    if (options.permission) options.permission = 'dontAsk';
  } else if (options.roleAccess === 'all' && !workers.isReadOnly(options) && !options.allow.length) {
    options.allow = ['**'];
  }
  if (options.roleAccess === 'scoped' && !workers.isReadOnly(options) && options.role === roles.get('exec') && !options.allow.length) {
    throw new Error('This role requires --allow for its editable file scope.');
  }
  for (const key of ['taskId', 'parentTaskId']) if (options[key] !== undefined && !runId(options[key])) throw new Error('Expected a task UUID');
  if (options.runId !== undefined && !runId(options.runId)) throw new Error('Expected a run UUID for --run-id');
  if (options.dependsOn !== undefined) {
    options.dependsOn = options.dependsOn.split(',');
    if (!options.dependsOn.every(runId)) throw new Error('Expected dependency task UUIDs');
  }
  if (options.small) validateSmallScope(options.readOnly, options.allow);
  if (options.resume && !/^[A-Za-z0-9][\w-]{0,159}$/.test(options.resume)) throw new Error('Expected a session id for --resume');
  if (options.freshRole && !runId(env.AGENTRIX_ROOM_OWNER_MESSAGE_ID)) delete options.resume;
  options.cwd = path.resolve(options.cwd);
  for (const key of ['brief', 'shared', 'out', 'ledger']) if (options[key]) options[key] = path.resolve(options.cwd, options[key]);
  options.images = options.images.map(file => path.resolve(options.cwd, file));
  for (const file of [options.cwd, options.brief, options.shared ?? '', options.out, ...options.images]) if (file.length > 4096) throw new Error('Path is too long');
  return options;
}

function commandOf(options, lab = false) {
  const worker = workerOf(options.agent);
  const command = (lab && worker?.labCommand || worker?.command)?.(options) ?? 'native';
  if (command !== 'native') return Array.isArray(command) && options.inputFormat ? [...command, '--input-format', options.inputFormat] : command;
  // The Lab's private home holds no Codex account, and the file store keeps its Codex off the owner's keyring.
  return [...(lab ? ['-c', 'cli_auth_credentials_store="file"'] : []),
    ...(options.roleCard ? ['-c', 'features.multi_agent=false'] : []), 'app-server', '--listen', 'stdio://'];
}

const ROOM_IMAGE_LIMIT = 4, ROOM_IMAGE_BYTES = 4 * 1024 * 1024;
const ROOM_IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const ROOM_IMAGE_CODES = new Set(['image_unsupported', 'image_rejected', 'image_expired', 'too_many_images', 'images_too_large', 'invalid_image_type', 'invalid_images']);

function imageMagicMime(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function validRoomImagePath(file) {
  return typeof file === 'string' && file.length > 0 && file.length <= 4096 && path.isAbsolute(file)
    && !/[\x00-\x1f\x7f]/.test(file) && !file.split(/[\\/]/).includes('..') && ROOM_IMAGE_EXT.test(file);
}

function readPrivateFile(file, maxBytes, { readBytes = null, platform = process.platform, uid = process.getuid?.(), files = fs } = {}) {
  const fail = code => Object.assign(new Error(code), { code });
  let info;
  try { info = files.lstatSync(file); } catch { throw fail('image_expired'); }
  if (!info.isFile() || info.isSymbolicLink()) throw fail('image_expired');
  const flags = files.constants.O_RDONLY | (files.constants.O_NOFOLLOW || 0);
  let fd;
  try { fd = files.openSync(file, flags); } catch { throw fail('image_expired'); }
  try {
    const stat = files.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) throw fail('image_expired');
    if (stat.size > maxBytes) throw fail('images_too_large');
    if (platform !== 'win32' && (uid !== undefined && stat.uid !== uid || (stat.mode & 0o077))) throw fail('image_expired');
    const length = readBytes === null ? stat.size : Math.min(stat.size, readBytes);
    const buf = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = files.readSync(fd, buf, offset, length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return { stat, buf: buf.subarray(0, offset) };
  } finally { files.closeSync(fd); }
}

const badImages = (code = 'invalid_images') => Object.assign(new Error('Invalid room attachments'), { code });
function checkImageFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > ROOM_IMAGE_LIMIT || !files.every(validRoomImagePath)) {
    throw badImages(Array.isArray(files) && files.length > ROOM_IMAGE_LIMIT ? 'too_many_images' : 'invalid_images');
  }
}

function readSshRoomImages(filename, options = {}) {
  if (!filename) return null;
  if (typeof filename !== 'string' || filename.length > 4096 || !path.isAbsolute(filename) || /[\x00-\x1f\x7f]/.test(filename)) throw badImages();
  const { buf } = readPrivateFile(filename, 64 * 1024, options);
  let parsed;
  try { parsed = JSON.parse(buf.toString('utf8')); } catch { throw badImages(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw badImages();
  const { imageFiles, brokerImageRef } = parsed;
  const hasFiles = imageFiles !== undefined, hasRef = brokerImageRef !== undefined;
  if (hasFiles === hasRef) throw badImages();
  if (hasFiles) { checkImageFiles(imageFiles); return { imageFiles, brokerImageRef: null, manifestFile: filename }; }
  if (!runId(brokerImageRef)) throw badImages();
  return { imageFiles: null, brokerImageRef, manifestFile: filename };
}

function loadRoomImageFiles(files, { asDataUrl = false, platform = process.platform, uid = process.getuid?.(), files: fsApi = fs } = {}) {
  checkImageFiles(files);
  let totalBytes = 0;
  const loaded = [];
  for (const file of files) {
    const { stat, buf } = readPrivateFile(file, ROOM_IMAGE_BYTES - totalBytes, { readBytes: asDataUrl ? null : 12, platform, uid, files: fsApi });
    totalBytes += stat.size;
    if (totalBytes > ROOM_IMAGE_BYTES) throw Object.assign(new Error('远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。'), { code: 'images_too_large' });
    const expected = IMAGE_MIME[ROOM_IMAGE_EXT.exec(file)[1].toLowerCase()];
    if (imageMagicMime(buf) !== expected) throw Object.assign(new Error('只支持发送 PNG、JPEG 或 WebP 格式的图片。'), { code: 'invalid_image_type' });
    loaded.push(asDataUrl ? `data:${expected};base64,${buf.toString('base64')}` : file);
  }
  return loaded;
}

function claudeStreamInput(brief, images) {
  const text = Buffer.isBuffer(brief) ? brief.toString('utf8') : String(brief);
  const content = [
    ...(text.trim() ? [{ type: 'text', text }] : []),
    ...images.map(image => {
      const [, media_type, data] = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(image) || [];
      if (!data) throw new Error('Invalid room attachments');
      return { type: 'image', source: { type: 'base64', media_type, data } };
    }),
  ];
  return JSON.stringify({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content } }) + '\n';
}

// Over SSH the role's end answer rides in the 16 KiB signed frame.
const END_ANSWER_CHARS = 3800, END_ANSWER_BYTES = 6 * 1024;
function endAnswer(text) {
  let answer = String(text ?? '').trim().slice(0, END_ANSWER_CHARS);
  while (Buffer.byteLength(JSON.stringify(answer)) > END_ANSWER_BYTES) answer = answer.slice(0, Math.floor(answer.length * 0.9));
  if ((answer.charCodeAt(answer.length - 1) & 0xfc00) === 0xd800) answer = answer.slice(0, -1);
  return answer ? { answer } : null;
}

function reportChangedFiles(event, changed) {
  if (!changed?.length) return event;
  const filesChanged = [];
  let remaining = 15 * 1024 - Buffer.byteLength(JSON.stringify(event));
  for (const file of changed) {
    if (filesChanged.length === 50) break;
    if (file.length > 4096 || /[\x00-\x1f\x7f]/.test(file)) continue;
    const bytes = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (bytes > remaining) continue;
    filesChanged.push(file);
    remaining -= bytes;
  }
  return { ...event, filesChangedCount: changed.length, filesChanged };
}


// Read a project's base code standard first, followed by the extensions in its skill folders.
function codeStandardFiles(cwd) {
  const roots = ['skills', '.claude/skills', '.codex/skills'], base = 'code-standard';
  const skillIn = (root, name) => {
    const file = root + '/' + name + '/SKILL.md';
    try { return lstatSafe(path.join(cwd, file))?.isFile() ? [file] : []; }
    catch { return []; }
  };
  const extensions = root => {
    try { return fs.readdirSync(path.join(cwd, root)).filter(name => name.startsWith(base + '-')).sort().flatMap(name => skillIn(root, name)); }
    catch { return []; }
  };
  const standards = roots.flatMap(root => skillIn(root, base)).slice(0, 1);
  return [...standards, ...roots.flatMap(extensions)];
}

const STANDARD_LIMIT = 8 * 1024, BOUNDARY_LIMIT = 12 * 1024;
function inlineStandards(options, files) {
  if (options.small || !files[0]?.endsWith('/code-standard/SKILL.md')) return '';
  let remaining = STANDARD_LIMIT;
  try {
    const bodies = files.map(file => {
      const target = path.join(options.cwd, file), stat = fs.lstatSync(target);
      remaining -= stat.size;
      if (!stat.isFile() || remaining < 0) throw new Error('code_standard_unavailable');
      return fs.readFileSync(target, 'utf8').replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/u, '').trim();
    });
    const body = bodies.join('\n\n');
    return bodies.every(Boolean) && Buffer.byteLength(body) <= STANDARD_LIMIT ? body : '';
  } catch { return ''; }
}

function standingRules(options) {
  const files = codeStandardFiles(options.cwd);
  const rules = workerOf(options.agent)?.rules ?? workers.defaultWorkerRules;
  return rules({ ...options, files, inline: inlineStandards(options, files) });
}

function readSshHandoff(filename) {
  if (!filename) return '';
  try {
    const original = fs.lstatSync(filename);
    if (!original.isFile()) return '';
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    const file = fs.openSync(filename, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const stat = fs.fstatSync(file);
      if (!stat.isFile() || stat.dev !== original.dev || stat.ino !== original.ino) return '';
      const buffer = Buffer.alloc(4 * 1024);
      const bytes = fs.readSync(file, buffer, 0, buffer.length, 0);
      const paragraphs = buffer.toString('utf8', 0, bytes).split(/\r?\n[ \t]*\r?\n/);
      if (bytes < stat.size) paragraphs.pop();
      return paragraphs.join('\n\n').trim();
    } finally { fs.closeSync(file); }
  } catch { return ''; }
}

// toOwner names the owner first.
const handingBack = (lead, owner, check) => (owner ? '# Your answer goes to the owner\n\nAnswer the owner, not the lead.\n' : '# Handing back\n\n')
  + 'Call finish_role with answer and deadEnds (required, [] if none' + (lead ? '; repo-relative paths, e.g. src/api/**, or the affected '
  + 'repo path for a temp script' : '') + '). Once it saves, send nothing more, not even a short confirmation; without the tool, send final text.'
  + (lead ? '\nAnswer in one or two sentences; details go in the fields.'
    + '\nHand back once your part\'s tests pass (a fix\'s failed first); no exhaustive scripts or format-only edits after that.'
    + (check ? '' : '\nA part another role has not written yet: do not wait or rewrite it; fake it in a few lines of your own tests and list what could not run as unverified.')
    + '\nKeep one-off checks short; put a long check in a test file you may change.'
    + '\nNo progress messages.'
    + '\nfinish_role.findings: only facts that affect progress, follow-up work, interfaces, data or decisions (file paths; '
    + 'line numbers only for a defect or blocker); '
    + 'they join the shared context.' : '');
const HANDING_BACK_SECTION = handingBack(true);

const TASK_HANDBACK = '\n\n---\nHand this back with finish_role: the reply the task asks for is its answer.';
const ownerWords = text => String(text ?? '')
  .replace(/(?:^|\r?\n\r?\n)Go on with the current task\.$/, '').replace(/(^|\r?\n\r?\n)The owner says: /g, '$1');
const reportLanguage = (brief, roleCard) => roleDef.briefLanguage(ownerWords(brief)) ?? roleDef.briefLanguage(roleCard) ?? 'en';

const SNAPSHOT_FILE_BYTES = 2048, SNAPSHOT_BYTES = 8192;
// Inline explicitly named scope files at launch.
function allowedSnapshots(cwd, allow) {
  let left = SNAPSHOT_BYTES;
  const sections = [];
  for (const file of allow) {
    if (/[*?[\]{}!]/.test(file)) continue;
    try {
      const filename = path.join(cwd, file), stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.size > Math.min(SNAPSHOT_FILE_BYTES, left)) continue;
      const relative = path.relative(fs.realpathSync(cwd), fs.realpathSync(filename));
      if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') continue;
      const text = fs.readFileSync(filename, 'utf8');
      if (!text.trim() || /[\0\uFFFD]/.test(text)) continue;
      const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map(run => run.length + 1)));
      sections.push(`## ${file}\n\n${fence}\n${text.replace(/\r?\n$/, '')}\n${fence}`);
      left -= stat.size;
    } catch { /* A file that cannot be read is left for the role to open. */ }
  }
  return sections.length ? `# Allowed file snapshots\n\nAs at launch; read one again only after it changes.\n\n${sections.join('\n\n')}` : '';
}

// Shared batch prefix comes first for prompt caching; role-specific body ends with the task.
function briefSections(options, brief, team, { id, repo, before, memoryContext, env = process.env, git = true } = {}) {
  const handsBack = !!(options.ledger || team || options.small || options.toOwner);
  let shared;
  try { if (options.shared) shared = fs.readFileSync(options.shared, 'utf8').trim(); } catch {}
  const lang = options.language ?? reportLanguage(brief, options.roleCard);
  const fixed = [standingRules(options), handingBack(handsBack && !options.toOwner && !options.small, options.toOwner, options.role === '审查'),
    ...(id && !isSshDispatch(env) ? ['Before a command likely to exceed 5 minutes, register with long_wait (no id), run it in the background, then call it again with the returned id and doneFile.\n'
      + 'Include risks in finish_role as [{kind, where, why}] for your own changes even if tested, or [] for no risk or no edits; '
      + 'a check: only the risks its brief names, in its words, that it left unchecked or found still broken.'] : [])];
  const rulesAt = fixed.push(roleDef.reportRules(lang, options.roleCard, shared)) - 1;
  if (shared !== undefined) fixed.push(shared);
  const cardIndex = options.roleCard ? fixed.push(options.roleCard) - 1 : -1;
  const parts = [];
  const contextBudget = Math.max(0, (options.small ? 1536 : 4096) - Buffer.byteLength(options.roleCard || ''));
  const smallReadOnly = options.small && workers.isReadOnly(options);
  if (options.ledger) {
    let ledger = '';
    try { ledger = fs.readFileSync(options.ledger, 'utf8').trim(); } catch {}
    if (ledger) parts.push(`# Shared context for this task\n\n${ledger}`);
  }
  if (memoryContext) {
    const locked = memoryContext.startsWith(mem.LOCKED_CONTEXT);
    if (!options.roleCard || locked || Buffer.byteLength(memoryContext) <= contextBudget) parts.push(memoryContext);
  }
  else {
    const handoff = !options.small && isSshDispatch(env) && readSshHandoff(env.AGENTRIX_SSH_HANDOFF_FILE);
    if (handoff && (!options.roleCard || Buffer.byteLength(handoff) <= contextBudget)) parts.push(`# Project background (from desktop handoff)\n\n${handoff}`);
    if (team && git && !smallReadOnly) parts.push(...team.context(id, before));
  }
  if (smallReadOnly) parts.push('# Files you may change\n\nNone.');
  else if (options.allow.length) {
    const list = bounds.boundariesFor(options.cwd, options.declaredAllow ?? options.allow, repo);
    const inline = !options.small && list.reduce((sum, { text }) => sum + Buffer.byteLength(text.trim()), 0) <= BOUNDARY_LIMIT;
    for (const boundary of list) {
      const text = inline ? boundary.text.trim() : 'Read this file from the repository root before editing.';
      parts.push(`# Module boundary: ${boundary.file}\n\n${text}`);
    }
    parts.push(`# Files you may change\n\n${options.allow.map(glob => `- \`${glob}\``).join('\n')}\n\nChange nothing else; other changes are rejected. `
      + 'If you need another file, stop and say which and why.');
    if (options.autoAllowedTests?.length) {
      parts.push('# Auto-allowed direct tests\n\n'
        + 'These direct test files were automatically added to your editable scope because they reference your allowed source files:\n\n'
        + options.autoAllowedTests.map(file => `- \`${file}\``).join('\n'));
    }
    const snapshots = allowedSnapshots(options.cwd, options.allow);
    if (snapshots) parts.push(snapshots);
  }
  if (workers.isReadOnly(options) && (options.roleCard || options.role === roles.get('review'))) parts.push(teams.roleChanges(options));
  if (options.role === roles.get('review')) parts.push('Limit each command running your own script to 60 seconds.');
  const body = Buffer.concat([Buffer.from((parts.length ? parts.join('\n\n') + '\n\n' : '') + '# Task\n\n'), brief,
    Buffer.from(handsBack ? TASK_HANDBACK : '')]);
  let prefix = fixed.join('\n\n');
  if (cardIndex >= 0) {
    const over = prefix.length + 2 + body.toString('utf8').length - PROMPT_CHAR_LIMIT;
    if (over > 0) {
      const cardPath = materializeRoleCard(options.roleCard, options.roleCardPath, options.roleCardGuidePath);
      const shorten = cut => shortenRoleCard(options.roleCard, Math.max(0, options.roleCard.length - cut), cardPath);
      fixed[cardIndex] = shorten(over);
      const rules = roleDef.reportRules(lang, fixed[cardIndex], shared);
      if (rules !== fixed[rulesAt]) {
        fixed[cardIndex] = shorten(over + rules.length - fixed[rulesAt].length);
        fixed[rulesAt] = rules;
      }
      prefix = fixed.join('\n\n');
    }
  }
  return { prefix, body };
}

const joinBrief = ({ prefix, body }) => Buffer.concat([Buffer.from(prefix + '\n\n'), body]);
const briefOf = (...args) => joinBrief(briefSections(...args));

const oneLine = message => String(message).replace(/[\r\n]+/g, ' ');
const quoted = text => JSON.stringify(text).slice(1, -1);
const dispatchEvent = (type, id, fields = {}) => ({ v: 1, type: 'dispatch.' + type, id, at: Date.now(), ...fields });
const fastLabel = fast => fast === 'ultrafast' ? fast : fast === null ? 'unreported' : fast ? 'on' : 'off';
const loweredText = ({ from, to }) => `fast lowered from ${fastLabel(from)} to ${fastLabel(to)}`;
const routeText = ({ agent, model, effort, fast }) =>
  `${agent} model ${model} effort ${effort || 'unreported'} fast ${fastLabel(fast)}`;

// A setting no reply has shown yet is judged by what the program confirmed for it.
function routeVerdict(actual, effective, declared, options) {
  const route = { model: actual.model ?? effective?.model ?? null, effort: actual.effort ?? effective?.effort ?? null, fast: actual.fast };
  // 'default' names no depth, so any reported one is right.
  const anyDepth = declared.effort === 'default';
  const judge = value => workerOf(workers.agentOfModel(declared.model)).routingVerdict(value, anyDepth ? { ...declared, effort: value.effort } : declared, options);
  if (judge(route) === 'mismatch') return 'mismatch';
  const verdict = judge(actual);
  return verdict === 'ok' && actual.effort === null && !anyDepth ? 'unverified' : verdict;
}

// Claude's depth is set at launch: until its session reports one, the start line shows it as asked for.
const startEffort = ({ agent, effort, routing }) => effort
  || (workerOf(agent)?.pinEffort && routing?.declared?.effort ? routing.declared.effort + ' (requested)' : 'unreported');

function startRouteText(event) {
  if (event.modelSource === 'configured' && event.effective?.model) {
    const effort = event.effort || event.effective.effort || startEffort(event);
    const fast = event.fast ?? event.effective.fast ?? null;
    return `${event.agent} model ${event.effective.model} (configured, awaiting response) effort ${effort} fast ${fastLabel(fast)}`;
  }
  if (event.modelSource === 'pending' && event.routing?.declared?.model) {
    return `${event.agent} model ${event.routing.declared.model} (requested, awaiting first reply) effort ${startEffort(event)} fast ${fastLabel(event.fast)}`;
  }
  return routeText({ ...event, effort: startEffort(event) });
}

function renderDispatchStart(event) {
  const { routing: { verdict: rawVerdict, declared, fallback, unverified, lowered }, pid, session } = event;
  const verdict = rawVerdict === 'unverified' && event.modelSource === 'configured' && declared?.model
    ? routeVerdict({ model: null, effort: null, fast: null }, event.effective, declared) : rawVerdict;
  const route = verdict === 'mismatch' ? `MISMATCH (declared ${declared.model} ${declared.effort} fast ${fastLabel(declared.fast)})` : verdict;
  const notes = unverified.length ? ` (${unverified.join(', ')}${verdict === 'unverified' ? '' : ' unverified'})` : '';
  const routedFallback = (fallback && verdict === 'ok' ? ' · fallback' : '')
    + (lowered ? ' · ' + loweredText(lowered) : '');
  return `${startRouteText(event)} · routing ${route}${routedFallback}${notes} · pid ${pid} session ${session}${fallbackText(event.fallback)}`;
}

function fallbackText(fallback) {
  if (!fallback) return '';
  const reason = fallback.reason === 'remote_sandbox_unavailable' ? '因为远端 Codex 或其 Linux 沙箱不可用。' : '因为这台电脑尚未完成 Codex 沙箱设置。';
  return ` · ${fallback.from} → ${fallback.to}，${reason}`;
}

// The end line names at most the first files of a list, then how many more there are.
const listed = (files, count) => files.join(', ') + (count > files.length ? ` and ${count - files.length} more` : '');
const auditText = ({ changed, added, addedCount, deleted, overSmall, unnamed, unnamedCount }) =>
  ` · changed ${changed}, added ${addedCount}${addedCount ? ` (${listed(added, addedCount)})` : ''}, deleted ${deleted}`
  + (overSmall ? ` · CHECK: small task changed ${changed} files (limit 3)` : '')
  + (unnamed ? ` · CHECK: new files not named in allow: ${listed(unnamed, unnamedCount)}` : '');

function scopeText({ state, count, files, unavailable }) {
  switch (state) {
    case 'off': return '';
    case 'unchecked': return ` · scope unchecked (${unavailable === 'working-tree' ? 'working tree unavailable' : 'not a git working tree'})`;
    case 'changed': return ` · files changed during run: ${count} (author unknown)`;
    case 'out-of-scope': return ` · OUT OF SCOPE: ${listed(files, count)}`;
    case 'ok': return ' · scope ok';
  }
}

function gitState(cwd, gitRoot) {
  const read = args => {
    try { return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim(); }
    catch { return null; }
  };
  const raw = read(['for-each-ref', '--sort=refname', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads', 'refs/tags', 'refs/remotes']);
  const refs = raw === null ? null : new Map(raw.split(/\r?\n/).filter(Boolean).map(l => { const [n, o, t] = l.split('\0'); return [n, t || o]; }));
  let head = null;
  if (refs && !process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_CEILING_DIRECTORIES) {
    try {
      let dir = gitRoot || fs.realpathSync.native(cwd);
      while (!gitRoot && !lstatSafe(path.join(dir, '.git'))) { const p = path.dirname(dir); if (p === dir) { dir = null; break; } dir = p; }
      const dot = dir && path.join(dir, '.git'), st = dot && fs.lstatSync(dot);
      const ref = st?.isFile() && /^gitdir:\s*([^\r\n]+)/.exec(fs.readFileSync(dot, 'utf8'));
      const gd = st?.isDirectory() ? dot : ref ? path.resolve(dir, ref[1].trim()) : null;
      const text = gd ? fs.readFileSync(path.join(gd, 'HEAD'), 'utf8').trim() : '', sym = /^ref: refs\/heads\/([^\r\n]+)$/.exec(text);
      if (sym && sym[1] !== '.invalid') {
        // Where file names ignore case, HEAD may spell its branch differently from the listed ref: then Git resolves it.
        const t = refs.get('refs/heads/' + sym[1]);
        head = { branch: sym[1], commit: t && !t.startsWith('refs/') ? t : read(['rev-parse', '--verify', 'HEAD']) };
      } else if (/^[a-f\d]{40,64}$/i.test(text)) head = { branch: null, commit: text };
    } catch {}
  }
  if (!head) {
    const branch = read(['symbolic-ref', '--quiet', '--short', 'HEAD']), commit = read(['rev-parse', '--verify', 'HEAD']);
    head = branch || commit ? { branch, commit } : null;
  }
  return { head, refs };
}

function compareGit(start, end) {
  const before = start.head, after = end.head, refs = [];
  const headChanged = before?.branch !== after?.branch || before?.commit !== after?.commit;
  const refsUnavailable = (!start.refs || !end.refs) && Boolean(start.refs || end.refs || before || after);
  let refCount = 0;
  if (start.refs && end.refs) {
    for (const name of new Set([...start.refs.keys(), ...end.refs.keys()])) {
      const before = start.refs.get(name) ?? null, after = end.refs.get(name) ?? null;
      if (before === after) continue;
      refCount++;
      if (refs.length < 50) refs.push({ name, before, after });
    }
  }
  return headChanged || refCount || refsUnavailable ? { before, after, ...(refCount && { refCount, refs }), ...(refsUnavailable && { refsUnavailable }) } : null;
}

function gitChangeText({ before, after, refs = [], refCount = 0, refsUnavailable }) {
  const describe = state => state ? `${state.branch || '(detached HEAD)'} @ ${state.commit?.slice(0, 12) || '(no commit)'}` : '(unavailable)';
  const head = before?.branch !== after?.branch || before?.commit !== after?.commit
    ? ` · Git HEAD changed during run (author unknown): ${describe(before)} → ${describe(after)}` : '';
  const names = refs.slice(0, 5).map(ref => ref.name).join(', ');
  return head + (refCount ? ` · Git refs changed during run (author unknown): ${names}${refCount > 5 ? ` and ${refCount - 5} more` : ''}` : '')
    + (refsUnavailable ? ' · Git ref comparison unavailable' : '');
}

function renderDispatchEnd(event) {
  const { id, agent, exitCode, reason, rate, scope, refused, needsDecision, result, routing, fallback,
    warnings = [], interventions, stops, stoppedBy, treeStopFailure, gitChange, audit } = event;
  if (!agent) {
    const label = result.source === 'lab' ? (reason === 'killed' ? 'stopped' : reason) : 'error';
    const failure = warnings.find(value => value.code === 'lab_dispatch_failed');
    const detail = failure ? ' · ' + (failure.event ? renderDispatchLine(failure.event).slice(0, 1000) : failure.detail)
      : reason === 'lost' || warnings.some(value => value.code === 'helper_lost') ? ' (helper exited without a final receipt)' : '';
    return `ended ${id} · exit ${exitCode} reason ${label}${detail}`;
  }
  const speed = rate ? `${Math.round(rate.outputTokens * 1000 / rate.activeMs)} token/s (${rate.outputTokens.toLocaleString('en-US')} output tokens in ${Math.round(rate.activeMs / 1000)} s)`
    : 'token/s unreported';
  const warning = code => warnings.find(value => value.code === code)?.detail;
  const restore = warning('scope_left_live') ? ' · out-of-scope changes left live (shared checkout or worktree; author unknown)' : '';
  const restored = warnings.find(value => value.code === 'scope_restored');
  const restoredText = restored ? ` · restored ${restored.count} out-of-scope paths${restored.quarantine ? ' · quarantined scope changes: ' + restored.quarantine : ''}` : '';
  const bookkeeping = warning('team_bookkeeping_failed');
  return `ended ${id} ${routeText(event)} · ${speed} · exit ${exitCode} reason ${reason}${scopeText(scope)}`
    + (gitChange ? gitChangeText(gitChange) : '')
    + (refused.count ? ` · refused ${refused.count}${refused.first ? ': ' + refused.first.action : ''}` : '') + restore + restoredText
    + (bookkeeping ? ' · WARNING: team bookkeeping failed: ' + bookkeeping : '')
    + (interventions ? ` · owner intervened ${interventions}` : '')
    + (stops ? ` · ${stoppedBy || 'owner'} stopped ${stops}` : '')
    + (treeStopFailure ? ' · tree stop failed: ' + treeStopFailure : '')
    + (reason === 'no-result' ? ' · not handed back (finish_role not called)' : '')
    + ` · out ${result.out}${fallbackText(fallback)}${routing ? ' · routing ' + routing : ''}${needsDecision ? ' · needs decision' : ''}`
    + (audit ? auditText(audit) : '');
}

function renderNotice({ id, code, detail }) {
  switch (code) {
    case 'events_undelivered': return `events not delivered to Agentrix (${detail})`;
    case 'codex_control_unavailable': return `transport ${id} app-server: ${detail}`;
    case 'receipt_unavailable': return `receipt unavailable ${id}: ${detail}`;
    case 'role_result_unavailable': return `role result unavailable ${id} (${detail}); using final-text`;
    case 'room_unavailable': return `room tools unavailable ${id}`;
    case 'process_guard_off': return `no process-name stop hook ${id}: ${detail}`;
    case 'memory_write_spooled': return `memory_write_spooled ${id} (${detail})`;
    case 'memory_write_unavailable': return `memory_write_unavailable ${id} (${detail})`;
    case 'stop_queued': return `stop queued ${id}`;
    case 'stop_closed': return `stop not sent ${id}: ${detail}`;
    case 'stop_requested': return `stop requested ${id}${detail.reason ? ': ' + quoted(detail.reason) : ''}${detail.noResume ? ' · no resume' : ''}`;
    case 'intervened': return `intervened ${id}: ${quoted(detail)}`;
    case 'scope_restore_unavailable': return `scope restore unavailable for pre-existing file: ${detail}`;
    case 'scope_restore_failed': return `scope restore failed: ${detail}`;
    case 'runtime_failed': return `runtime failed ${id}: ${detail}`;
    case 'finalization_failed': return `finalization failed: ${detail}`;
    case 'deferred_control_unavailable': return 'deferred control receipts unavailable';
    case 'fast_downgraded': return typeof detail === 'object' && detail
      ? `ultrafast unavailable for ${detail.model}; running ${detail.fast ? 'fast' : 'standard'} tier`
      : `fast mode unavailable for ${detail}; running standard tier`;
  }
}

function renderRequest({ id, requestId, resolution }) {
  const { state, kind, preview, timeout, message } = resolution;
  const text = state === 'opened' ? `${kind} opened${preview ? ': ' + quoted(preview) : ''}`
    : state === 'declining' ? `${timeout === null ? 'requires owner approval' : `unanswered for ${timeout} s`}; declining`
      : state === 'decline-failed' ? `not declined: ${message}` : message;
  return `request ${id} ${requestId} ${text}`;
}

const lineRenderers = {
  'dispatch.started': event => `started ${event.id} ${renderDispatchStart(event)}`,
  'dispatch.ended': renderDispatchEnd,
  'dispatch.waiting': event => `waiting ${event.id}: ${event.message}`,
  'dispatch.start-failed': event => `failed to start ${event.id}: ${event.message}`,
  'dispatch.running': ({ id, seconds, lastActivityAt, waiting }) => `still running ${id} · `
    + (lastActivityAt === null ? 'receipt temporarily unavailable' : `${seconds} s · last activity ${new Date(lastActivityAt).toISOString()}${waiting ? ' · ' + waiting.message : ''}`),
  'dispatch.detached': event => `detached ${event.id} · session follows in wait`,
  'dispatch.unknown-run': event => `unknown run ${event.id}`,
  'dispatch.intervention': ({ id, messageId, status, reason }) => `intervention ${id} ${messageId} ${status}${reason ? ': ' + reason : ''}`,
  'dispatch.transport': ({ id, path, reason }) => `transport ${id} ${path}: ${reason}`,
  'dispatch.request': renderRequest,
  'dispatch.resume': ({ id, state, message }) => `${state === 'resuming' ? 'resuming' : 'resume failed'} ${id}: ${message}`,
  'dispatch.notice': renderNotice,
  'dispatch.blocked': ({ id, blockedBy }) => `blocked ${id}: ${blockedBy.seat || blockedBy.id} (${blockedBy.title})`,
  'dispatch.failed': event => `failed: ${event.message}`,
};
function renderDispatchLine(event, { compactFailure = false } = {}) {
  if (event.type === 'dispatch.waiting' && event.kind !== 'sandbox') return event.message;
  if (event.type === 'dispatch.failed' && compactFailure) return '[dispatch] ' + event.message;
  if (event.type === 'dispatch.notice' && event.code === 'usage') return event.detail.trimEnd();
  return '[dispatch] ' + lineRenderers[event.type](event);
}

function dispatchOutput({ onEvent, jsonl = false, stdout = onEvent && !jsonl ? null : process.stdout, compactFailure } = {}) {
  return (event, legacyLine) => {
    onEvent?.(event);
    stdout?.write((jsonl ? JSON.stringify(event) : legacyLine ?? renderDispatchLine(event, { compactFailure })) + '\n');
  };
}

function dispatchArguments(argv) {
  let jsonl = false;
  const args = [...argv];
  for (let index = 1; index < args.length; index++) {
    if (args[index] !== '--events') continue;
    if (jsonl || args[index + 1] !== 'jsonl') return { args, jsonl: true, error: 'Expected one --events jsonl option' };
    jsonl = true;
    args.splice(index--, 2);
  }
  return { args, jsonl };
}

// What a writing run changed, by the tree's own status rather than the role's words: new and deleted files, and what the lead
// should stop: a small task over 3 files, or a new file its allow does not name.
function changeAudit(before, after, changed, { allow, small }) {
  const status = new Map(after.status.map(item => [item.file, item.status]));
  const added = changed.filter(file => !before.files.has(file) && /^(?:\?\?|A)/.test(status.get(file) ?? ''));
  const unnamed = added.filter(file => !allow.includes(file));
  return { changed: changed.length, added: added.slice(0, 10), addedCount: added.length,
    deleted: changed.filter(file => after.files.get(file) === 'deleted').length,
    ...(small && changed.length > 3 && { overSmall: true }), ...(unnamed.length && { unnamed: unnamed.slice(0, 10), unnamedCount: unnamed.length }) };
}

function scopeReport(checking, changed, outOfScope, attributable, inGit) {
  if (!checking) return { state: 'off', count: 0, files: [] };
  if (changed === null) return { state: 'unchecked', count: 0, files: [], unavailable: inGit ? 'working-tree' : 'git' };
  const files = attributable ? outOfScope : changed;
  const state = !files.length ? 'ok' : attributable ? 'out-of-scope' : 'changed';
  return { state, count: files.length, files: files.slice(0, 10) };
}

function findTeamForRun(cwd, id, env, { includeDetached = false } = {}) {
  const { team, git } = teams.coordinationTeam(cwd, { create: false, env });
  const has = candidate => Boolean(candidate && (candidate.live().some(entry => entry.id === id)
    || includeDetached && fs.existsSync(path.join(candidate.directory, 'detached', id + '.json'))));
  if (has(team)) return { team, git };
  if (git && env?.AGENTRIX_STANDALONE_TEAM_ROOT) {
    const fallback = teams.standaloneTeam(env.AGENTRIX_STANDALONE_TEAM_ROOT, cwd, false);
    if (has(fallback)) return { team: fallback, git: false };
  }
  return { team, git };
}

async function stopWorker(argv, emit, { env, labMeter }) {
  try {
    const options = argumentsOf(argv), { team } = findTeamForRun(options.cwd, options.id, env, { includeDetached: true });
    if (!team) throw new Error('Team commands require a git repository');
    const store = detachedRuns(options.cwd, false, team);
    const read = receiptReader(store, emit);
    const ended = async () => {
      const entry = await reconcileDetachedRun(store, read(options.id), { read, env, emit });
      if (!entry || !store.isEnded(entry)) return false;
      reportReceiptEnd(entry, emit);
      return true;
    };
    if (await ended()) return 0;
    const notice = (code, detail) => emit(dispatchEvent('notice', options.id, { code, detail }));
    const record = labMeter || isSshDispatch(env) ? undefined : fact => mem.recordDetachedControl(options.cwd, env, notice, fact);
    try {
      await team.queueControl(options.id, { id: randomUUID(), type: 'stop', at: Date.now(),
        ...(options.reason ? { reason: options.reason } : {}), ...(options.noResume ? { noResume: true } : {}) }, undefined, record);
    } catch (error) {
      if (error.code !== 'worker_unavailable') throw error;
      if (await ended()) return 0;
      if (!error.closing) throw error;
      notice('stop_closed', 'The worker inbox is closed and no stop was sent.');
      return 0;
    }
    emit(dispatchEvent('notice', options.id, { code: 'stop_queued' }));
    return 0;
  } catch (error) {
    emit(dispatchEvent('failed', null, { message: oneLine(error.message) })); return 1;
  }
}

async function readStdinText(stream = process.stdin, limit = 32768) {
  if (typeof stream === 'string' || Buffer.isBuffer(stream)) return Buffer.byteLength(stream) > limit ? null : String(stream);
  const chunks = []; let bytes = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((bytes += buf.length) > limit) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseIntervenePayload(raw, jsonStdin) {
  if (!jsonStdin) return raw !== null && inboxes.validText(raw) ? { text: raw } : { error: 'invalid_text' };
  if (raw === null) return { error: 'invalid_text' };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { error: 'invalid_json' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'invalid_json' };
  if (Object.keys(parsed).some(key => !['text', 'imageFiles', 'brokerImageRef'].includes(key))) return { error: 'invalid_request' };
  if (!inboxes.validText(parsed.text)) return { error: 'invalid_text' };
  const imageFiles = parsed.imageFiles === null ? undefined : parsed.imageFiles;
  const brokerImageRef = parsed.brokerImageRef === null ? undefined : parsed.brokerImageRef;
  return { text: parsed.text, imageFiles, brokerImageRef };
}

function insideStandaloneRoot(root, cwd) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) return false;
  try { return inside(fs.realpathSync(root), fs.realpathSync(cwd)); } catch { return false; }
}

async function interveneWorker(argv, emit, { env = process.env, stdin = process.stdin } = {}) {
  const send = (id, messageId, status, reason) => {
    emit(dispatchEvent('intervention', id, { messageId, status, ...(reason && { reason: oneLine(reason).slice(0, 160) }) }));
    return status === 'queued' ? 0 : 1;
  };
  let options, raw;
  try { options = argumentsOf(argv); } catch (error) {
    const i = argv.indexOf('--control-id');
    return send(runId(argv[1]) ? argv[1] : null, i > 0 && runId(argv[i + 1]) ? argv[i + 1] : null, 'rejected', error.message);
  }
  const { id, controlId, messageId, cwd, jsonStdin } = options;
  const reject = reason => send(id, controlId, 'rejected', reason), queued = () => send(id, controlId, 'queued');
  try { raw = await readStdinText(stdin); } catch (error) { return reject(error.message); }
  const payload = parseIntervenePayload(raw, jsonStdin);
  if (payload.error) return reject(payload.error);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return reject('invalid_cwd');
  let found;
  try { found = findTeamForRun(cwd, id, env); } catch (error) { return reject(error.message); }
  const { team, git } = found;
  if (!team) return reject(git || insideStandaloneRoot(env?.AGENTRIX_STANDALONE_TEAM_ROOT, cwd) ? 'worker_unavailable' : 'not_a_git_repository');
  const dup = Symbol('dup');
  const has = () => {
    let active = false;
    for (const line of fs.readFileSync(path.join(fs.realpathSync(team.directory), 'inbox', id + '.jsonl'), 'utf8').split('\n')) {
      if (line) try { const r = JSON.parse(line); if (r?.id === controlId) active = r.type !== 'withdrawn'; } catch {}
    }
    return active;
  };
  const room = {
    ownerMessageId: messageId,
    ...(payload.imageFiles !== undefined && { imageFiles: payload.imageFiles }),
    ...(payload.brokerImageRef !== undefined && { brokerImageRef: payload.brokerImageRef }),
  };
  try {
    await team.queueControl(id, { id: controlId, at: Date.now(), text: payload.text, room }, () => { if (has()) throw dup; });
    return queued();
  } catch (error) {
    if (error === dup) return queued();
    if (error?.code === 'worker_unavailable') return reject(error.closing ? 'inbox_closed' : 'worker_unavailable');
    if (/收件箱已满/.test(error?.message)) { try { if (has()) return queued(); } catch {} return reject('inbox_full'); }
    return reject(error?.message || 'intervene_failed');
  }
}

// Settings come from worker records alone; missing values stay unreported, never the launch setting.
class WorkerOutput {
  constructor(agent, changed = () => {}) {
    this.agent = agent; this.worker = workerOf(agent); this.changed = changed; this._meter = null;
    this.model = null; this.effort = null; this.fast = null; this.sessionId = null; this.effective = null;
    this.outputTokens = null; this.activeMs = null; this.failed = false; this.capacity = false; this.confirmed = false;
    this.stdoutUsage = null; this.rolloutUsage = null; this.reportedCostUsd = null;
    this.baseline = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
    this.resumed = false; this.lastCounters = {}; this.invalidCounters = new Set();
  }
  get meter() { return this._meter ??= new (require(path.join(runtime, 'features/agents/token-rate.cjs')).TokenRates)(this.agent); }
  settings(value) {
    const model = workers.word(value.model);
    if (model && model !== '<synthetic>') this.model = model;
    const effort = workers.word(value.perTurnEffort ?? value.reasoning_effort ?? value.reasoningEffort ?? value.effort ?? value.reasoning?.effort);
    this.effort = effort || this.effort;
    const tier = value.service_tier ?? value.serviceTier ?? value.speed ?? value.usage?.speed;
    if (typeof value.fast === 'boolean' || value.fast === 'ultrafast') this.fast = value.fast;
    else if (typeof value.fast_mode === 'boolean') this.fast = value.fast_mode;
    else if (['on', 'off'].includes(value.fast_mode_state)) this.fast = value.fast_mode_state === 'on';
    else if (tier != null) this.fast = require(path.join(runtime, 'features/codex-app-server/codex-rpc.cjs')).fastFromTier(tier) ?? this.fast;
  }
  nativeRouting({ observed, effective }) {
    if (effective && typeof effective === 'object') {
      const model = workers.word(effective.model), effort = workers.word(effective.effort);
      const fast = typeof effective.fast === 'boolean' || effective.fast === 'ultrafast' ? effective.fast : null;
      const validModel = model && model !== '<synthetic>' ? model : null;
      this.effective = validModel || effort || fast !== null ? { model: validModel, effort, fast } : null;
    } else if (effective === null) {
      this.effective = null;
    }
    const { observedRouting, pinEffort } = this.worker;
    if (observedRouting) this.model = this.effort = this.fast = null;
    // Until a Claude reply names its model, `effective` is only what was asked for.
    this.settings(observedRouting || pinEffort ? observed ?? {} : { model: observed?.model ?? effective?.model,
      effort: observed?.effort ?? effective?.effort, fast: observed?.fast ?? effective?.fast });
  }
  modelSource() { return this.model ? 'observed' : this.effective?.model ? 'configured' : 'pending'; }
  measure(record) {
    this.meter.apply(record);
    const rates = [...this.meter.rates.values()];
    if (!rates.length) return;
    if (!rates.some(rate => rate.samples)) { this.outputTokens = null; this.activeMs = null; return; }
    this.outputTokens = rates.reduce((sum, rate) => sum + rate.outputTokens, 0);
    this.activeMs = rates.reduce((sum, rate) => sum + rate.activeMs, 0);
  }
  rollout(record) {
    const payload = record.payload || {};
    Object.assign(this, require(path.join(runtime, 'features/agents/agent-settings.cjs')).agentSettings({ model: this.model, effort: this.effort, fast: this.fast }, 'codex', record));
    if (record.type === 'session_meta' || record.type === 'turn_context') this.settings(payload);
    if (record.type === 'turn_context') this.confirmed = true;
    const totals = this.counters(record);
    if (totals) {
      const delta = key => {
        const current = workers.count(totals[key]), baseline = workers.count(this.baseline?.[key]);
        if (current !== null) {
          if (current < Math.max(this.lastCounters[key] ?? 0, baseline ?? 0)) this.invalidCounters.add(key);
          this.lastCounters[key] = current;
        }
        return current !== null && baseline !== null && !this.invalidCounters.has(key) ? current - baseline : null;
      };
      const input = delta('input_tokens'), cached = delta('cached_input_tokens');
      this.rolloutUsage = { inputTokens: input !== null && cached !== null && input >= cached ? input - cached : null,
        cachedTokens: cached, outputTokens: delta('output_tokens') };
    }
    this.measure(record);
  }
  counters(record) {
    if (record.type === 'event_msg' && record.payload?.type === 'token_count') return record.payload.info?.total_token_usage || null;
    if (record.type === 'token_usage_record' || record.type === 'event_msg' && record.payload?.type === 'token_usage_record') return record.payload?.thread_token_usage || null;
    return null;
  }
  usage() {
    const total = this.rolloutUsage || (!this.resumed ? this.stdoutUsage : null);
    return { inputTokens: total?.inputTokens ?? null, cachedTokens: total?.cachedTokens ?? null,
      outputTokens: this.outputTokens, totalOutputTokens: total?.outputTokens ?? null,
      activeMs: this.activeMs, reportedCostUsd: this.reportedCostUsd };
  }
  nativeUsage(value, resumed) {
    // Native usage is cumulative. A resumed query cannot report its history as new cost.
    if (resumed) return;
    const { usage, cost } = this.worker.nativeUsage(value);
    this.stdoutUsage = usage;
    if (cost !== null && (this.reportedCostUsd === null || cost >= this.reportedCostUsd)) this.reportedCostUsd = cost;
  }
  line(line, options) { for (const event of this.worker.output(line, options)) this.applyOutput(event); }
  record(record) { for (const event of this.worker.records(record)) this.applyOutput(event); }
  applyOutput({ settings, measure, inputId, failure, capacity, confirmSession, resetFailure, silent, ...fields }) {
    if (inputId != null) this.onInput?.(inputId);
    if (failure) this.failed = true;
    if (failure?.capacity || capacity) this.capacity = true;
    Object.assign(this, fields);
    if (confirmSession) this.confirmed ||= !!this.sessionId;
    if (settings) for (const value of settings) this.settings(value);
    if (measure) this.measure(measure);
    if (resetFailure) { this.failed = false; this.capacity = false; }
    if (!silent) this.changed();
  }
  routing() { return { model: this.model || 'unreported', effort: this.effort, fast: this.fast }; }
}

class CodexRollout {
  constructor(home, output) {
    this.directory = path.join(home, 'sessions'); this.output = output;
    this.stamp = this.watcher = this.timer = this.boundId = null; this.watching = this.again = this.force = false; this.fullScanAt = 0;
  }
  read(options) {
    if (options?.force) this.force = true;
    // A forced read is one that began after the call: the read under way may have passed the last lines already.
    if (this.pending) { this.again = true; return options?.force ? this.pending.then(() => this.pending) : this.pending; }
    const opts = { ...options, force: Boolean(options?.force || this.force) };
    this.force = false;
    return this.pending = this.update(opts).catch(() => {}).finally(() => {
      this.pending = null;
      if (this.again) { this.again = false; void this.read(); }
    });
  }
  close() { this.watching = false; this.watcher?.close(); this.watcher = null; clearInterval(this.timer); this.timer = null; }
  poll(ms) { clearInterval(this.timer); this.timer = setInterval(() => void this.read({ periodic: true }), ms); this.timer.unref?.(); }
  watch() {
    this.watching = true;
    if (!this.tail) { this.poll(POLL_INTERVAL); return; }
    if (this.watcher) return;
    this.watcher = watchFile(this.tail.filename, () => void this.read(), () => { this.watcher = null; });
    this.poll(WATCH_FALLBACK_MS);
  }
  async fileStamp() {
    if (!this.tail || this.tail.historyPending) return null;
    const s = await fs.promises.stat(this.tail.filename, { bigint: true }).catch(() => null);
    return s && this.tail.offset === Number(s.size) ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs ?? s.mtimeMs}` : null;
  }
  async prepare(id) {
    // Capture the old file boundary before launch. Old turns never prove this invocation started.
    this.preparedId = this.boundId = id;
    this.output.resumed = true; this.output.baseline = null;
    for (const filename of await this.files(id)) {
      if ((await sessions.sessionMeta(filename))?.id !== id) continue;
      this.tail = this.reader(filename);
      await this.tail.read(record => { const totals = this.output.counters(record); if (totals) this.output.baseline = totals; });
      this.stamp = await this.fileStamp();
      this.output.lastCounters = { ...this.output.baseline };
      this.output.meter.reset(true);
      this.output.meter.counter = workers.count(this.output.baseline?.output_tokens);
      return;
    }
  }
  reader(filename) {
    return new (require(path.join(runtime, 'transcript-tail.cjs')).TranscriptTail)(filename, { oversizedLine: oversized.OversizedLine, onReset: partial => {
      this.output.meter.reset(partial); this.output.outputTokens = null; this.output.activeMs = null;
    } });
  }
  async update({ force = false, periodic = false } = {}) {
    const id = this.output.sessionId;
    if (!id) return;
    if (this.preparedId && id !== this.preparedId || this.boundId && id !== this.boundId) {
      this.watcher?.close(); this.watcher = this.tail = this.stamp = this.boundId = null;
      if (this.preparedId && id !== this.preparedId) {
        this.preparedId = null;
        this.output.baseline = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
        this.output.resumed = false; this.output.lastCounters = {}; this.output.invalidCounters.clear();
        this.output.rolloutUsage = null; this.output.stdoutUsage = null; this.output.outputTokens = null; this.output.activeMs = null;
        this.output.model = null; this.output.effort = null; this.output.fast = null; this.output.effective = null; this.output.confirmed = false;
        this.output.meter.reset();
      }
      if (this.watching) this.poll(POLL_INTERVAL);
    }
    if (!this.tail) {
      for (const filename of await this.files(id, periodic)) {
        if ((await sessions.sessionMeta(filename))?.id !== id) continue;
        this.tail = this.reader(filename); this.boundId = id;
        if (this.watching) this.watch();
        break;
      }
    }
    if (!this.tail) { if (!periodic) this.output.changed(); return; }
    if (!force && this.stamp && this.stamp === await this.fileStamp()) return;
    let records = 0;
    await this.tail.read(record => { records++; this.output.rollout(record); });
    this.stamp = await this.fileStamp();
    if (records || force || !periodic) this.output.changed();
  }
  // Check today's and yesterday's rollout folders first, then fall back to the full listing.
  async files(id, periodic = false) {
    const suffix = `-${id}.jsonl`, found = [];
    for (const at of [Date.now(), Date.now() - 86400000]) {
      const day = new Date(at), pad = value => String(value).padStart(2, '0');
      const folder = path.join(this.directory, String(day.getFullYear()), pad(day.getMonth() + 1), pad(day.getDate()));
      try { for (const name of await fs.promises.readdir(folder)) if (name.startsWith('rollout-') && name.endsWith(suffix)) found.push(path.join(folder, name)); } catch {}
    }
    if (found.length) return found;
    if (periodic && Date.now() - this.fullScanAt < 5000) return [];
    this.fullScanAt = Date.now();
    return (await sessions.rolloutFiles(this.directory)).filter(file => file.name.endsWith(suffix)).map(file => file.filename);
  }
}

let helperLocator, helperClaudeLocator;
const locateCodex = (env, locator) => {
  const found = locator ?? (helperLocator ??= require(path.join(runtime, 'features/codex-runtime/locator.cjs')).createCodexLocator({ probe: (_f, _a, _o, done) => done(null, '') }));
  return found.locate({ env, prefer: Object.entries(env).find(([k]) => k.toUpperCase() === 'AGENTRIX_CODEX_EXECUTABLE')?.[1] || undefined }).then(r => r.file);
};
const locateClaude = async env => (await (helperClaudeLocator ??= require(path.join(runtime, 'features/claude-runtime/locator.cjs')).createLocator()).locate({ env })).terminal?.file || null;
// Never resolve a bare Claude against the worker's shim-prefixed PATH.
function executable(agent, args, _env, file) { return { file: file || agent, args }; }
const notFound = name => Object.assign(new Error(`${name} was not found outside the Agentrix shim folder`), { code: 'ENOENT' });

function readWorkerOutput(child, log, output, onStderr = () => {}) {
  const tails = [];
  for (const stream of [child.stdout, child.stderr]) {
    const decoder = new StringDecoder('utf8');
    let buffer = '', skipping = false, json = '';
    const parseLine = line => {
      // Claude's JSON result can be a pretty-printed array, or older builds can emit JSON lines.
      if (stream !== child.stdout || !output.worker.multilineOutput || !json && !/^\s*[\[{]\s*$/.test(line)) {
        output.line(line, { stderr: stream === child.stderr }); return;
      }
      json += line + '\n';
      if (json.length > LIMIT) { json = ''; return; }
      try { const record = JSON.parse(json, oversized.imageMetadata); json = ''; output.record(record); } catch {}
    };
    const accept = data => {
      buffer += data;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (!skipping && line.length <= LIMIT) parseLine(line);
        skipping = false;
      }
      if (buffer.length > LIMIT) { buffer = ''; skipping = true; }
    };
    stream.on('data', chunk => {
      log.write(chunk);
      const text = decoder.write(chunk);
      if (stream === child.stderr) onStderr(text);
      accept(text);
    });
    tails.push(() => { accept(decoder.end()); if (!skipping && buffer.trim()) parseLine(buffer); });
  }
  return () => { for (const tail of tails) tail(); };
}

function waitForWorkerClose(child) {
  return new Promise(resolve => {
    let settleTimer;
    child.once('exit', (code, killedBy) => {
      settleTimer = setTimeout(() => {
        // An inherited pipe can outlive the worker. Keep its exit status and stop waiting for that pipe.
        if (process.platform !== 'win32' && child.pid) {
          try { process.kill(-child.pid, 'SIGTERM'); } catch { /* The process group may already be gone. */ }
        }
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ code, killedBy });
      }, EXIT_SETTLE);
    });
    child.once('close', (code, killedBy) => { clearTimeout(settleTimer); resolve({ code, killedBy }); });
  });
}

// Associate a provider echo with the input channel that supplied its identifier. Content never selects an origin.
function workerInput(event, controls, resumeIds, resumeInputId, nonOwnerControls) {
  if (event.type !== 'item.upsert' || event.payload?.kind !== 'user-message' || event.replay || typeof event.itemId !== 'string') return null;
  const inputId = event.payload.content?.clientMessageId;
  const direct = controls.has(inputId) && !nonOwnerControls?.has(inputId);
  const ownerMessageIds = direct ? [inputId] : inputId === resumeInputId ? resumeIds.filter(id => !nonOwnerControls?.has(id)) : [];
  return { entryId: `u:${event.itemId}`, inputId, origin: direct ? 'owner' : 'planner', ownerMessageIds };
}

function detachedRuns(cwd, create = false, team = teams.coordinationTeam(cwd, { create }).team) {
  if (team) return new outbox.DetachedRuns(path.join(team.directory, 'detached'), { board: team.board });
  // Standalone, non-Git helpers still need receipts that a later invocation can locate.
  return new outbox.DetachedRuns(sessions.standaloneReceiptDirectory(cwd, { create, temporary: tmpdir(), files: fs, platform: process.platform, uid: process.getuid?.() }));
}

function reportDetachedTiming(onTiming, { id, startedAt, confirmedAt, settled, endedAt, waiting, refused, needsDecision, routing }) {
  onTiming?.({ id, startedAt, confirmedAt, endedAt: settled ? endedAt : undefined, ...(waiting && { waiting }), ...(refused && { refused }),
    ...(settled && needsDecision === true && { needsDecision }), ...(routing && { routing }) });
}

const receiptLines = { started: 'startedLine', waiting: 'waitingLine', startFailed: 'failedLine', ended: 'endedLine' };
const receiptEvent = (key, event) => ({ [key]: event, [receiptLines[key]]: event && renderDispatchLine(event).trimEnd() });
const legacyLine = (entry, key) => entry?.legacy ? entry[receiptLines[key]] : null;
const startFailed = (id, code, message) => dispatchEvent('start-failed', id, { code, message: oneLine(message) });

function detachedEnd(id, { exitCode = 1, reason = 'error', out = null, source = 'detached', warnings, detail } = {}) {
  return dispatchEvent('ended', id, { agent: null, model: null, effort: null, fast: null, exitCode, reason, rate: null,
    scope: { state: 'off', count: 0, files: [] }, refused: { count: 0 }, needsDecision: null, routing: null,
    result: { source, out }, ...(warnings?.length && { warnings }), ...(detail && { detail }) });
}

function reportReceiptStart(entry, emit) {
  if (entry.started) { emit(entry.started); return; }
  const line = legacyLine(entry, 'started');
  if (!line) return;
  emit(dispatchEvent('started', entry.id, { agent: entry.argv?.[0] ?? null, model: 'unreported', effort: null, fast: null,
    routing: { verdict: 'unverified', unverified: ['model', 'effort', 'fast'], fallback: false }, pid: entry.helperPid ?? 'broker', session: null }), line);
}

function reportReceiptEnd(entry, emit) {
  const reason = entry.legacy ? 'unknown' : entry.startFailed?.code === 'timeout' ? 'unconfirmed' : 'error';
  emit(entry.ended ?? detachedEnd(entry.id, { exitCode: entry.exitCode, out: entry.out,
    source: entry.legacy ? 'legacy' : 'detached', reason, detail: entry.startFailed?.message }), !entry.ended ? legacyLine(entry, 'ended') : null);
}

function settleDetachedMemory(entry, reason, env, emit) {
  if (typeof entry?.cwd !== 'string' || !path.isAbsolute(entry.cwd) || entry.ended || legacyLine(entry, 'ended') || isSshDispatch(env)) return;
  mem.settleDetachedMemory(entry, reason, env, (code, detail) => emit(dispatchEvent('notice', entry.id, { code, detail })));
}

function detachedLaunchState(current, emit, onTiming, store, continued) {
  if (current?.started || legacyLine(current, 'started')) {
    reportDetachedTiming(onTiming, current);
    if (store.claimStart(current.id) || continued && onTiming) reportReceiptStart(current, emit);
    return 0;
  }
  // Stopped while it waited for system resources: it never started, and nothing failed.
  if (current.ended?.reason === 'killed' && !current.startFailed) { reportReceiptEnd(current, emit); return 1; }
  const failure = current?.startFailed ?? startFailed(current.id, 'helper-exit', 'helper ended before confirmation');
  emit(failure, !current.startFailed ? legacyLine(current, 'startFailed') : null);
  if (current.ended || legacyLine(current, 'ended')) reportReceiptEnd(current, emit);
  return 1;
}

function receiptReader(store, emit) {
  const reported = new Set();
  return (id, options) => {
    try { return store.read(id, options); }
    catch (error) {
      if (!reported.has(id)) emit(dispatchEvent('notice', id, { code: 'receipt_unavailable', detail: error.code || 'invalid_receipt' }));
      reported.add(id);
      return undefined;
    }
  };
}

async function reconcileDetachedRun(store, entry, { read, env, emit, alive = helperAlive, observing = () => true, requireSettlement = false }) {
  if (!entry || entry.settled || !requireSettlement && store.isEnded(entry)) return entry;
  const { id, helperPid } = entry;
  const registered = entry.admitted || entry.started || legacyLine(entry, 'started');
  const hasHelper = Number.isSafeInteger(helperPid) && helperPid > 0;
  let liveState = store.board ? liveness.runLiveness(store.board, id, { missing: registered ? false : null })
    : hasHelper ? await alive(helperPid, entry) : null;
  if (liveState === null && !registered && hasHelper && store.board) liveState = await alive(helperPid, entry);
  // An unbegun run ends when its helper dies or the start window expires (only fenced helpers stop on settled).
  const late = Date.now() - entry.createdAt > HELPER_START_WINDOW && (entry.fenced === true || !hasHelper);
  const unbegun = !registered && (liveState === false || late);
  if (!unbegun && liveState !== false || !observing()) return entry;
  const latest = read(id, { fresh: true });
  if (!latest) return entry;
  if (store.isEnded(latest)) return { ...latest, legacy: latest.legacy, settled: true };
  if (latest.helperPid !== helperPid || !registered && (latest.admitted || latest.started)) return latest;
  const endedAt = Date.now();
  const currentRuntime = env?.AGENTRIX_BOOTSTRAP && path.basename(path.dirname(env.AGENTRIX_BOOTSTRAP));
  const restarted = latest.launchRuntime && currentRuntime && currentRuntime !== latest.launchRuntime;
  const exit = liveState === false && !restarted && !(latest.started || legacyLine(latest, 'started') || latest.startFailed)
    && helperExit('helper ended before confirmation', null, latest, store, env);
  const lostStart = exit && { ...exit.receipt, ...receiptEvent('startFailed', { ...startFailed(id, 'helper-exit', exit.message), ...exit.fields }) };
  if (unbegun && store.decide(id, 'settled')) {
    const failure = lostStart?.startFailed ?? startFailed(id, liveState === false ? 'helper-exit' : 'timeout', liveState === false
      ? 'helper ended before confirmation' : `run not begun within ${HELPER_START_WINDOW / 1000} s`);
    const settled = await store.update(id, { settled: true, exitCode: 1, endedAt, ...lostStart, ...receiptEvent('startFailed', failure) }, { unlessEnded: true });
    // Its memory run ends as the launcher's own settlement ends it (startDetached).
    if (settled?.startFailed === failure) settleDetachedMemory(latest, liveState === false ? 'lost' : 'unconfirmed', env, emit);
    return settled ?? latest;
  }
  if (liveState !== false) return entry;
  const reason = restarted ? 'restart-interrupted' : 'lost';
  const ended = detachedEnd(id, { reason, out: latest.out, detail: restarted ? '应用重启时中断' : 'The registered worker is gone.',
    warnings: [{ code: 'helper_lost' }] });
  const recovered = await store.update(id, { ...receiptEvent('ended', ended), endedAt, activityAt: endedAt, exitCode: 1, settled: true,
    ...receiptEvent('waiting', null), ...lostStart }, { unlessEnded: true });
  if (recovered?.ended === ended) settleDetachedMemory(latest, reason, env, emit);
  return recovered ?? latest;
}

function readDetachedRun(store, id, { env = process.env, emit = () => {} } = {}) {
  const read = receiptReader(store, emit);
  return reconcileDetachedRun(store, read(id), { read, env, emit });
}

function hasHeading(answer, title) {
  let fence = '';
  for (const [, marker, rest] of answer.matchAll(/^ {0,3}(#{2}(?=[ \t])|`{3,}|~{3,})([^\r\n]*)/gm)) {
    if (fence) {
      if (marker.startsWith(fence) && !rest.trim()) fence = '';
    } else if (marker === '##') {
      if (rest.trim().replace(/[ \t]+#+$/, '') === title) return true;
    } else if (marker[0] !== '`' || !rest.includes('`')) fence = marker;
  }
  return false;
}
const hasDecisionHeading = answer => hasHeading(answer, 'Needs decision');
const hasApprovalHeading = answer => hasHeading(answer, 'Needs approval');

// handedBack is false when the role had finish_role and did not call it, which is a failure.
function endReason({ unconfirmed, stopped, spawnError, capacity, failed, code, outOfScope, refused, hasResult, approvalBlocked, handedBack }) {
  if (unconfirmed) return 'unconfirmed';
  if (stopped) return 'killed';
  if (spawnError) return 'error';
  if (capacity) return 'capacity';
  if (failed || code !== 0) return refused && !hasResult ? 'permission' : 'error';
  if (outOfScope) return 'scope';
  if (refused && (!hasResult || approvalBlocked)) return 'permission';
  return handedBack === false ? 'no-result' : 'exit';
}

// A role's last words as one scrubbed line within the receipt's detail limit: why a run without a handback failed.
function lastWords(answer) {
  const text = answer.replace(/^(?:[ \t]*>)+/gm, '').replace(/^[ \t]*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/gm, '');
  return fails.stderrTail(text, { limit: 300 }) || 'no final text';
}

async function reserveWriter(team, options, id) {
  let blockedBy = null;
  await team.locked(() => {
    const w = team.live().find(r => r.id !== id && (r.readOnly === false || r.readOnly === undefined && !['调查', '审查'].includes(r.role)));
    if (w) blockedBy = { id: w.id, seat: w.seat ?? null, title: w.title }; else team.register(options, id);
  });
  return blockedBy;
}
const releaseWriter = (team, id) => team?.locked(() => {
  if (team.live().some(r => r.id === id && r.pid === process.pid)) team.release(id);
}).catch(() => {});

// Scrubbed pre-admission helper exit message (<=300 chars) plus structured log fields.
function helperExit(message, exit, entry, store, env) {
  const tail = fails.readHelperLogTail(entry?.helperLog ?? store.file(entry.id) + '.log', { env });
  const code = Number.isInteger(exit?.code) ? exit.code : null, signal = typeof exit?.signal === 'string' ? exit.signal : null;
  const how = signal ? ` (signal ${signal})` : code !== null ? ` (exit ${code})` : '';
  const last = tail.at(-1);
  const receipt = { ...(signal && { exitSignal: signal }), ...(tail.length && { helperLogTail: tail }) };
  return { message: oneLine(message + how + (last ? ' · helper.log: ' + last : '')).slice(0, 300), receipt,
    fields: { ...(code !== null && { exitCode: code }), ...receipt } };
}

// A helper that died before its run began sent nothing; a caller gone at launch has its start and end sent here.
function reportSilentStart(env, id, o, reason, exitCode) {
  if (!env.AGENTRIX_BOOTSTRAP) return;
  const send = outbox.eventSink(env.AGENTRIX_BOOTSTRAP, () => {}, outbox.PIPE_WAKE_TIMEOUT_MS, !isSshDispatch(env)), at = Date.now(), none = { model: 'unreported', effort: null, fast: null };
  send({ type: 'dispatch-start', id, helperPid: process.pid, agent: o.agent, role: o.role, title: o.title, kind: routes.taskKind(o), seat: o.seat ?? null, cwd: o.cwd,
    brief: o.brief, out: o.out, log: o.out + '.log', requestedModel: o.model, sessionId: null, startedAt: at, ...none, unconfirmed: true,
    declared: { model: o.model, effort: o.effort, fast: o.fast }, ...(o.taskId && { taskId: o.taskId }) });
  send({ type: 'dispatch-end', id, ...none, exitCode, reason: 'unconfirmed', detail: oneLine(reason).slice(0, 300), inputTokens: null, cachedTokens: null,
    reportedCostUsd: null, outputTokens: null, totalOutputTokens: null, activeMs: null, verdict: 'unverified', endedAt: at });
}

// Writes a launcher's failed start unless a settler already ended the run.
async function settleUnbegun(store, read, id, changes) {
  const written = await store.update(id, changes, { unlessEnded: true }).catch(() => null), current = written || read(id, { fresh: true });
  return { current, tell: written ? written.startFailed === changes.startFailed : !current?.settled };
}

async function startDetached(argv, { env = process.env, launch = spawn, store, timeout, source = 'dispatch', onTiming, signal,
  roleArtifacts, beforeLaunch, onLaunched, stdout, onEvent, jsonl, emit = dispatchOutput({ stdout, onEvent, jsonl }) } = {}) {
  const hasSeat = argv.includes('--seat');
  const seatSnapshot = hasSeat ? seats.liveSeatMap(env.AGENTRIX_BOOTSTRAP) : null;
  const launchSnapshot = hasSeat ? seats.parseSeatMap(env.AGENTRIX_SEATS) ?? seats.launchSeatMap(env.AGENTRIX_BOOTSTRAP) : null;
  const cacheDir = !env.NODE_COMPILE_CACHE && ensureCompileCacheDir(compileCacheDir(env));
  env = { ...env, ...(cacheDir && { NODE_COMPILE_CACHE: cacheDir }),
    AGENTRIX_DISPATCH_PINNED_SEATS: JSON.stringify(seatSnapshot), AGENTRIX_SEATS: JSON.stringify(launchSnapshot) };
  const stampEnded = () => roleArtifacts && require('./role-artifacts.cjs').stampRoleArtifacts(roleArtifacts, 'ended');
  const dropReceipt = () => { fs.rmSync(file, { force: true }); store.cache?.delete(id); };
  let id, options, file, helperLog, descriptor, team = null, reserved = false, created = false;
  try {
    options = argumentsOf(argv, env, seatSnapshot);
    id = options.runId || randomUUID();
    timeout ??= 60000;
    const coord = teams.coordinationTeam(options.cwd, { create: true, env });
    if (options.reserveWriter && !(workers.isReadOnly(options) || ['审查', '调查'].includes(options.role))) team = coord.team;
    store ||= detachedRuns(options.cwd, true, coord.team);
    file = store.file(id);
    const saved = argv.filter((arg, i) => arg !== '--detach' && arg !== '--reserve-writer' && arg !== '--run-id' && argv[i - 1] !== '--run-id');
    saved[saved.indexOf('--cwd') + 1] = options.cwd;
    const launchRuntime = !isSshDispatch(env) && env.AGENTRIX_BOOTSTRAP && path.basename(path.dirname(env.AGENTRIX_BOOTSTRAP));
    // The helper's own output goes beside the role's files, or beside the receipt without them.
    helperLog = roleArtifacts?.folder ? path.join(roleArtifacts.folder, 'helper.log') : file + '.log';
    try {
      // `fenced`: the helper this launches (this same file) keeps the run's fate (DetachedRuns.decide).
      store.create({ id, argv: saved, source, cwd: options.cwd, out: options.out, createdAt: Date.now(), activity: {}, roleArtifacts, fenced: true,
        helperLog, ...(/^runtime-[a-z\d]+$/i.test(launchRuntime) && { launchRuntime }) });
    } catch (e) { throw e.code === 'EEXIST' ? Object.assign(new Error(`Run id already exists: ${id}`), { code: 'EEXIST' }) : e; }
    created = true;
    if (team) {
      const blockedBy = await reserveWriter(team, options, id);
      if (blockedBy) {
        dropReceipt();
        await stampEnded();
        emit(dispatchEvent('blocked', id, { blockedBy })); return 1;
      }
      reserved = true;
    }
    await beforeLaunch?.(id, options);
    const now = Date.now();
    if (now - (prunedAt.get(store.directory) ?? 0) >= PRUNE_INTERVAL) {
      prunedAt.set(store.directory, now);
      try { store.prune(); } catch { /* Old receipt cleanup never prevents a new launch. */ }
    }
    descriptor = fs.openSync(helperLog, 'ax', 0o600);
  } catch (error) {
    if (reserved) await releaseWriter(team, id);
    // No helper will ever settle a receipt for a run that never launched.
    if (created) dropReceipt();
    await stampEnded();
    throw error;
  }
  const done = async code => { if (code !== 0 && reserved) await releaseWriter(team, id); return code; };
  let child, exit;
  const exited = new Promise(resolve => { exit = resolve; }), controller = new AbortController();
  try {
    // The child registers the run before launching the model.
    child = launch(process.execPath, ['-e', `require(${JSON.stringify(controlFile)}).runHelper(() => require(process.argv[1]), process.argv[1], process.argv[2])`, __filename, file], {
      cwd: options.cwd, env, detached: true, windowsHide: true, stdio: ['ignore', descriptor, descriptor],
    });
    child.once('exit', (code, signal) => exit({ code, signal }));
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
  } catch (error) {
    await stampEnded();
    const failure = startFailed(id, 'spawn', error.message);
    await store.update(id, { settled: true, exitCode: 1, endedAt: Date.now(), ...receiptEvent('startFailed', failure) }).catch(() => {});
    emit(failure);
    return done(1);
  } finally { fs.closeSync(descriptor); }
  onLaunched?.(id);
  let announcedWait;
  const read = receiptReader(store, emit);
  const observed = store.observe(() => {
    const current = read(id);
    const waiting = current?.waiting, line = waiting ? null : legacyLine(current, 'waiting');
    const message = waiting?.message ?? line;
    if (message && message !== announcedWait) {
      announcedWait = message;
      const event = waiting ?? dispatchEvent('waiting', id, { kind: 'sandbox', message: 'waiting for sandbox permissions' });
      reportDetachedTiming(onTiming, { ...current, waiting: event });
      emit(event, line);
    }
    return current?.started || legacyLine(current, 'started') || current?.settled ? current : undefined;
  }, timeout, { signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, files: new Set([id + '.json']), pollInterval: 0 });
  let failure, entry;
  try {
    entry = await Promise.race([observed, exited.then(result => { failure = result; return null; })]);
  } finally { controller.abort(); }
  let current = entry || read(id);
  const settleFailed = async (failed, exit, exitCode, reason) => {
    const settled = await settleUnbegun(store, read, id, { settled: true, exitCode, endedAt: Date.now(), ...exit.receipt, ...receiptEvent('startFailed', failed) });
    current = settled.current || current;
    settleDetachedMemory(current ?? { id, cwd: options.cwd }, reason, env, emit);
    return settled.tell;
  };
  if (failure && !current?.settled) {
    // Use a fresh receipt before settling an exited helper.
    const exit = helperExit('helper ended before confirmation', failure, { id, helperLog }, store, env);
    const crash = { ...startFailed(id, 'helper-exit', exit.message), ...exit.fields }, mine = !!onLaunched && store.decide(id, 'settled');
    const tell = await settleFailed(crash, exit, failure.code || 1, 'lost');
    // A helper that began but died before admission told the app nothing either: its exit is the evidence.
    if ((mine || onLaunched && !current?.admitted) && tell) reportSilentStart(env, id, options, crash.message, failure.code ?? null);
  }
  if (current?.started || legacyLine(current, 'started') || current?.settled || failure) {
    return done(detachedLaunchState(current ?? { id }, emit, onTiming, store, announcedWait));
  }
  // A caller that stopped waiting leaves the launched helper running.
  if (current && !current.admitted && !signal?.aborted) {
    child.kill();
    let settleTimer;
    const stopped = await Promise.race([exited, new Promise(resolve => { settleTimer = setTimeout(resolve, EXIT_SETTLE); })]);
    clearTimeout(settleTimer);
    const exit = helperExit(`admission not confirmed within ${timeout / 1000} s`, stopped, { id, helperLog }, store, env);
    const failure = { ...startFailed(id, 'timeout', exit.message), ...exit.fields };
    // A caller gone at launch ends a run its helper has not begun, stopped or not: that helper can no longer begin it.
    const mine = !!onLaunched && store.decide(id, 'settled');
    if (stopped || mine) {
      const tell = await settleFailed(failure, exit, 1, 'unconfirmed');
      // A stopped helper that had begun told the app nothing: the write that settled the run sends its end, once.
      if (onLaunched && tell) reportSilentStart(env, id, options, failure.message, null);
      if (current?.started || current?.ended || legacyLine(current, 'started')) return done(detachedLaunchState(current, emit, onTiming, store, announcedWait));
    } else {
      // Without evidence of exit the caller must retain the worker's worktree.
      emit(dispatchEvent('detached', id));
      return 0;
    }
    emit(failure);
    return done(1);
  }
  emit(dispatchEvent('detached', id));
  return 0;
}

// One startup stage as a helper.log line: the time, ms since the process began, scrubbed key=value fields.
function stageLine(name, fields = {}) {
  const pairs = Object.entries(fields).filter(([, value]) => value != null && value !== '').map(([key, value]) => {
    const text = typeof value === 'boolean' ? (value ? 'yes' : 'no') : typeof value === 'number' ? String(Math.round(value)) : diagnosticLine(String(value));
    return `${key}=${/[\s"]/.test(text) ? JSON.stringify(text) : text}`;
  });
  return `[dispatch-stage] ${new Date().toISOString()} +${Math.round(performance.now())}ms ${[name, ...pairs].join(' ')}\n`;
}

async function runDetached(file, deps = {}) {
  startFewFileThreads();
  // The helper's stderr is its helper.log: a start that hangs or fails shows the last stage it reached.
  const stage = (name, fields) => { try { (deps.helperLog ?? process.stderr).write(stageLine(name, fields)); } catch {} };
  const store = new outbox.DetachedRuns(path.dirname(file)), id = path.basename(file, '.json'), entry = await store.readNow(id);
  stage('start', { agent: entry?.argv?.[0] });
  if (!entry || entry.helperPid || entry.settled || !Array.isArray(entry.argv) || entry.argv.includes('--detach')) throw new Error('Invalid detached launch');
  const env = { ...(deps.env || process.env) };
  if (deps.pinnedSeats) Object.defineProperty(env, PINNED_SEATS, { value: seats.parseSeatMap(env.AGENTRIX_DISPATCH_PINNED_SEATS) });
  delete env.AGENTRIX_DISPATCH_PINNED_SEATS;
  const { roleArtifacts } = entry;
  const artifacts = roleArtifacts && require('./role-artifacts.cjs');
  let processExitUnconfirmed = false;
  if (artifacts) artifacts.trackRoleProcess(roleArtifacts, process.pid);
  // A per-run socket answers with a nonce: PID existence alone cannot distinguish a reused PID.
  const token = randomUUID(), server = net.createServer(socket => {
    socket.on('error', () => {}); socket.setTimeout(1000, () => socket.destroy()); socket.end(token);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  let pending = Promise.resolve(), warned = false, begun;
  const receipt = changes => {
    if (begun === false) return pending;
    // Until the helper begins its run a settler may end it: no write of the helper's replaces that end.
    const guard = { unlessEnded: !begun };
    pending = Promise.resolve().then(() => store.update(id, changes, guard)).catch(error => {
      if (warned) return;
      warned = true;
      const event = dispatchEvent('notice', id, { code: 'receipt_unavailable', detail: error.code || 'write_error' });
      try { dispatchOutput({ stdout: process.stderr, onEvent: deps.onEvent })(event); } catch {}
    });
    return pending;
  };
  await receipt({ activity: {}, helperPid: process.pid, helperStartedAt: Date.now() - Math.floor(process.uptime() * 1000),
    lease: { port: server.address().port, token } });
  let startTiming, waited = false;
  const output = dispatchOutput(deps);
  const onEvent = event => {
    const changes = { activityAt: event.at };
    if (event.type === 'dispatch.waiting') { waited = true; Object.assign(changes, receiptEvent('waiting', event)); }
    if (event.type === 'dispatch.started') Object.assign(changes, startTiming, receiptEvent('started', event), receiptEvent('waiting', null));
    if (event.type === 'dispatch.start-failed') Object.assign(changes, receiptEvent('startFailed', event), receiptEvent('waiting', null));
    if (event.type === 'dispatch.ended') Object.assign(changes, receiptEvent('ended', event), { endedAt: event.at });
    void receipt(changes);
    try { output(event); } catch { /* Planner output cannot interrupt signed events or worker cleanup. */ }
  };
  let needsDecision = false, activityTimer, executionExited = false;
  let activity = {};
  const flushActivity = () => {
    clearTimeout(activityTimer); activityTimer = null;
    return receipt({ activity });
  };
  // The run is the helper's only once its 'begun' fate is on disk. A settler that decided first (reconcileDetachedRun) writes the
  // receipt alone; a fate that stays unreadable is no claim either.
  const claim = () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const fate = store.decide(id, 'begun');
      if (fate !== null) return fate;
      if (attempt < 3) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
    }
    return false;
  };
  const detached = { id, stage, begin: () => (begun ??= claim()),
    admitted: memoryAdmitted => receipt({ admitted: true, ...(memoryAdmitted && { memoryAdmitted }) }),
    activity: (evidence, reset = false) => {
      const changed = Object.entries(evidence).some(([key, value]) => key !== 'lastMessageAt' && activity[key] !== value);
      activity = { ...(reset ? {} : activity), ...evidence };
      if (evidence.turnStartedAt != null) { delete activity.turnEndedAt; delete activity.turnOutcome; }
      if (changed || reset) void flushActivity();
      // A message alone only moves lastMessageAt: it is written with the next change or within 2.5 s.
      else activityTimer ??= setTimeout(flushActivity, 2500);
    },
    waited: () => { if (waited) void receipt(receiptEvent('waiting', null)); waited = false; },
    executionExited: () => { executionExited = true; },
    refusals: refused => receipt({ refused: [...refused] }),
    routing: routing => receipt({ routing }),
    needsDecision: () => { needsDecision = true; },
    trackProcess: pid => artifacts?.trackRoleProcess(roleArtifacts, pid),
    deferArtifactSettlement: () => { processExitUnconfirmed = true; },
    confirmed: (startedAt, confirmedAt, routing) => { startTiming = { startedAt, confirmedAt, ...(routing && { routing }) }; } };
  let code = 1;
  try {
    code = await run(entry.argv, { ...deps, env, stdout: null, onEvent, source: entry.source, detached,
      startTimeout: 60000, roleArtifacts });
    return code;
  } finally {
    const endedAt = Date.now();
    try {
      if (activityTimer) await flushActivity();
      if (artifacts && !processExitUnconfirmed) await artifacts.stampRoleArtifacts(roleArtifacts, 'ended', endedAt);
      await receipt({ settled: true, exitCode: code, endedAt, activityAt: endedAt, ...receiptEvent('waiting', null),
        executionExited: executionExited && !processExitUnconfirmed,
        ...(needsDecision && { needsDecision }) });
    } finally {
      try { detached.releaseTeam?.(); } finally { await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }); }
    }
  }
}

function helperAlive(pid, entry) {
  if (!entry.lease) return liveness.processAlive(pid);
  if (!Number.isInteger(entry.lease.port) || entry.lease.port < 1 || entry.lease.port > 65535 || !runId(entry.lease.token)) return false;
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port: entry.lease.port }); let text = '';
    const finish = alive => { socket.destroy(); resolve(alive); };
    socket.setTimeout(750, () => finish(null));
    socket.on('error', error => finish(error.code === 'ECONNREFUSED' || error.code === 'ENOENT' ? false : null));
    socket.on('data', chunk => { text += chunk; if (text.length >= entry.lease.token.length) finish(text === entry.lease.token); });
    socket.on('end', () => finish(text === entry.lease.token));
  });
}

async function waitDetached(options, { env = process.env, store = detachedRuns(options.cwd, false, teams.coordinationTeam(options.cwd, { env }).team), observe, onTiming,
  alive = helperAlive, untilAny = false, signal, stdout, onEvent, jsonl, emit = dispatchOutput({ stdout, onEvent, jsonl }) } = {}) {
  const pending = new Set(options.ids); let unknown = false;
  let completed = false, observing = true;
  const done = () => !pending.size || (untilAny && (completed || unknown));
  const read = receiptReader(store, emit);
  const finish = (id, entry) => {
    if (entry.startFailed?.code === 'timeout') settleDetachedMemory(entry, 'unconfirmed', env, emit);
    reportDetachedTiming(onTiming, entry);
    const line = legacyLine(entry, 'startFailed');
    if (!(entry.started || legacyLine(entry, 'started')) && (entry.startFailed || line)) {
      emit(entry.startFailed ?? startFailed(id, 'unconfirmed', 'helper ended before confirmation'), !entry.startFailed ? line : null);
    }
    reportReceiptEnd(entry, emit);
    pending.delete(id);
    completed = true;
  };
  const check = async () => {
    const entries = [...pending].map(id => [id, read(id)]);
    const hasResult = untilAny && entries.some(([, entry]) => entry === null || entry?.settled);
    await Promise.all(entries.map(async ([id, entry]) => {
      if (entry === null) { emit(dispatchEvent('unknown-run', id)); pending.delete(id); unknown = true; }
      if (!entry) return;
      if ((entry.started || legacyLine(entry, 'started')) && store.claimStart(id)) reportReceiptStart(entry, emit);
      if (entry.settled) { finish(id, entry); return; }
      if (hasResult || signal?.aborted) return;
      const latest = await reconcileDetachedRun(store, entry,
        { read, env, emit, alive, observing: () => observing && !signal?.aborted, requireSettlement: true });
      if (latest.settled) finish(id, latest);
    }));
    return done() || hasResult ? true : undefined;
  };
  const ready = await check();
  if (!ready && !signal?.aborted && options.timeout > 0) {
    await (observe || store.observe.bind(store))(check, options.timeout * 1000, { signal, files: new Set([...pending].map(id => id + '.json')), pollInterval: 2000 });
  }
  observing = false;
  for (const id of pending) {
    const entry = read(id);
    if (!entry) { emit(dispatchEvent('running', id, { seconds: null, lastActivityAt: null })); continue; }
    if (entry.settled) { finish(id, entry); continue; }
    reportDetachedTiming(onTiming, entry);
    let activity = entry.activityAt || entry.createdAt;
    try { activity = Math.max(activity, fs.statSync(entry.out + '.log').mtimeMs); } catch {}
    const waiting = entry.waiting ?? (legacyLine(entry, 'waiting')
      ? dispatchEvent('waiting', id, { kind: 'sandbox', message: 'waiting for sandbox permissions' }) : null);
    emit(dispatchEvent('running', id, { seconds: Math.floor((Date.now() - entry.createdAt) / 1000), lastActivityAt: activity, ...(waiting && { waiting }) }));
  }
  return done() ? (unknown ? 1 : 0) : 75;
}

// Windows sets 8 MB aside for each file thread at first use: a tool server or a role's helper starts two of the four, its children all.
function startFewFileThreads(env = process.env) {
  if (process.platform !== 'win32' || env.UV_THREADPOOL_SIZE) return;
  env.UV_THREADPOOL_SIZE = '2';
  fs.stat(__filename, () => {});
  delete env.UV_THREADPOOL_SIZE;
}
async function run(argv, deps = {}) {
  const { env = process.env, stdout = process.stdout, source = 'dispatch', launch = spawn, onTiming, untilAny, signal, roleArtifacts } = deps;
  if (argv[0] === 'mcp' || argv[0] === 'mcp-role') startFewFileThreads();
  if (argv[0] === 'intercept') return shims.intercept(argv.slice(1), { env });
  if (argv[0] === 'guard-command') return require(path.join(runtime, 'features/codex-app-server/process-guard.cjs')).runGuard(deps);
  if (argv[0] === 'mcp') {
    const { serve, createRoleTools } = require('./role-tools.cjs');
    return serve({ roles: createRoleTools({ env, ssh: isSshDispatch(env), engine: run, cleanup: true }) }).then(() => 0);
  }
  if (argv[0] === 'mcp-role') {
    const [, runId, folder] = argv;
    const { createRoleResultTools, readRoleBinding, readRoleRoomBinding, ROLE_RESULT_SERVER } = require('./role-artifacts.cjs');
    const { serve, createRoleMemoryTools, createRoomRoleTools, callRoomRole } = require('./role-tools.cjs');
    const ssh = isSshDispatch(env);
    const binding = ssh ? null : await readRoleBinding(folder, runId).catch(() => null);
    const unavailable = ssh ? null : mem.roleMemoryUnavailable(env);
    const memoryTools = createRoleMemoryTools({ binding, env, ssh, unavailable });
    const roomBinding = await readRoleRoomBinding(folder, runId).catch(() => null);
    const roomTools = createRoomRoleTools((name, input) => callRoomRole(roomBinding, name, input));
    const roles = createRoleResultTools({ runId, folder, memoryTools, roomTools, ssh, agent: binding?.agent, cwd: binding?.cwd,
      saveHandback: binding && (result => mem.saveRoleHandback(binding, env, result)),
      checkHandback: binding && (() => mem.checkRoleHandback(binding, env)),
      checkEvidence: binding && (checks => ssh ? null : mem.checkEvidenceAtHandback(binding, checks)) });
    return serve({ name: ROLE_RESULT_SERVER, roles }).then(() => 0);
  }
  const { args, jsonl, error } = dispatchArguments(argv);
  const roundtable = usesRoundtable(args);
  const help = args.at(-1) === '--help' && (args.length === 1 || args.length === 2 && (workerOf(args[0]) || ['stop', 'wait', 'intervene'].includes(args[0])));
  const emit = dispatchOutput({ ...deps, jsonl: jsonl || args[0] === 'intervene' && !help, compactFailure: !error && (roundtable || args[0] === 'stop') });
  const fail = message => { emit(dispatchEvent('failed', null, { message: oneLine(message) })); return 1; };
  if (error) return fail(error);
  argv = args;
  if (roundtable) return fail(roundtablesRemoved);
  if (help) {
    const usage = USAGE();
    if (jsonl) emit(dispatchEvent('notice', randomUUID(), { code: 'usage', detail: usage }));
    else stdout?.write(usage);
    return 0;
  }
  if (argv[0] === 'stop') return stopWorker(argv, emit, { env, labMeter: deps.labMeter });
  if (argv[0] === 'intervene') return interveneWorker(argv, emit, { env, stdin: deps.stdin });
  if (argv[0] === 'wait' || argv.includes('--detach')) {
    try {
      if (argv[0] === 'wait') return await waitDetached(argumentsOf(argv), { env, emit, onTiming, untilAny, signal });
      // A role outlives the conversation that starts it.
      const outside = launch === spawn && require(controlFile).outsideLauncher(env, __dirname);
      try { return await startDetached(argv, { env, emit, launch: outside.launch ?? launch, source, onTiming, signal, roleArtifacts, beforeLaunch: deps.beforeLaunch, onLaunched: deps.onLaunched }); }
      finally { outside.release?.(); }
    } catch (error) { return fail(error.message); }
  }
  return runWorker(argv, deps, emit);
}

function codexActivity(report, currentTurn) {
  const commands = new Set();
  let turnId;
  return ({ method, params, result }, requestMethod) => {
    const at = Date.now(), evidence = { lastMessageAt: at };
    const item = params?.item;
    const started = method === 'turn/started' ? params?.turn?.id : requestMethod === 'turn/start' ? result?.turn?.id : null;
    if (typeof started === 'string' && started !== turnId) {
      turnId = started;
      commands.clear();
      Object.assign(evidence, { confirmedAt: at, turnStartedAt: at, commandRunning: false });
    } else if (method === 'turn/completed' && params?.turn?.id && params.turn.id === currentTurn()) {
      commands.clear();
      const status = params.turn.status;
      Object.assign(evidence, { turnEndedAt: at, turnOutcome: ['completed', 'failed', 'interrupted'].includes(status) ? status : 'unknown', commandRunning: false });
    } else if (params?.turnId && params.turnId === currentTurn() && item?.type === 'commandExecution' && typeof item.id === 'string') {
      if (method === 'item/started' && item.status === 'inProgress') commands.add(item.id);
      else if (method === 'item/completed') commands.delete(item.id);
      evidence.commandRunning = commands.size > 0;
    }
    report(evidence);
  };
}

function expandAutoTests(options, team, id, repo, readOnly) {
  const declaredAllow = [...options.allow];
  options.declaredAllow = declaredAllow;
  if (!declaredAllow.length || options.noAutoTests) {
    options.autoAllowedTests = [];
    return { autoAllowedTests: [], autoTestsSkipped: null };
  }
  let peers = [];
  if (team) try { peers = team.live().filter(worker => worker.id !== id); } catch { peers = []; }
  const { tests, skipped } = bounds.directTestsFor(options.cwd, declaredAllow, repo, { readOnly, peers, exactCount: false });
  options.autoAllowedTests = tests;
  options.allow = [...new Set([...declaredAllow, ...tests])];
  return { autoAllowedTests: tests, autoTestsSkipped: skipped };
}

async function runWorker(argv, { env = process.env, source = 'dispatch', launch = spawn, resolveExecutable = executable,
  locate = locateCodex, locateClaude: findClaude = locateClaude, startTimeout = START_TIMEOUT, roomTimeout = ROOM_TIMEOUT, rateInterval = RATE_INTERVAL,
  stepInterval = STEP_INTERVAL, pipeWakeTimeout = outbox.PIPE_WAKE_TIMEOUT_MS, detached = null, roleArtifacts, launchTreeStop, labMeter,
  openMemory = openDispatchMemory, onMemoryTiming, accountReportTimers = globalThis }, emit) {
  const id = detached?.id || randomUUID(), ssh = isSshDispatch(env);
  const signal = (type, fields) => emit(dispatchEvent(type, id, fields));
  const notice = (code, detail) => signal('notice', { code, ...(detail !== undefined && { detail }) });
  const stage = (name, fields) => detached?.stage?.(name, fields);
  const send = labMeter ?? outbox.eventSink(env.AGENTRIX_BOOTSTRAP, notice, pipeWakeTimeout, !ssh);
  // Keep reporting authority in the helper: the worker runs without it, and without the host's keys and tokens.
  let workerEnv = require(path.join(runtime, 'features/agent-projection/env.cjs')).roleEnvironment(env);
  if (workerEnv.NODE_COMPILE_CACHE && sameFolder(workerEnv.NODE_COMPILE_CACHE, compileCacheDir({ ...env, NODE_COMPILE_CACHE: '' }))) delete workerEnv.NODE_COMPILE_CACHE;
  let finalize, options, worker, usesAppServer, child, log, startTimer, forceTimer, rateTimer, rateOrigin = 0, lastRate, sentRoute, endSent = false;
  let finalizing = false, endSignaled = false, logFailed = null;
  let started = false, unconfirmed = false, killed = false, exited = false, spawnError = null, before = null, drain, failedDetail;
  let workerStartedAt, gitRoot = null;
  let team = null, registered = false, teamFinished = false, autoAllowedTests = [], autoTestsSkipped = null;
  let inbox = null, inboxTimer, inboxWatch, inboxRetry, inboxQueued = false, inboxRead = Promise.resolve(), messages = [], noResume = false, segmentStopped = false, stoppedBy = null;
  let interventions = 0, stops = 0, completedUsage = null, resumeSession = null, segmentConfirmed = false;
  let treeStop = Promise.resolve(), stoppingChild, stoppingRuntime, treeStopError, workerProcess, nativeStopUnconfirmed, brokerExited;
  let artifacts, localArtifacts, roleFolder, roleServer, roleConfig, roomRole;
  let memory, taskId, memoryRun, memorySeat, startCodeState, codeDigests, writeMemory = () => null, memorySettled = false, beforeGit;
  let recordRunFact = () => {}, stepTracker = null, checkObserver = null, controlRetry = null;
  const stoppedOnRequest = () => killed || segmentStopped || noResume;
  // Why a run ended that nobody stopped: its SSH channel (remote-worker.py hang_up) or Agentrix went away.
  let hungUp = null, askRoom = null;
  const recordTreeStopFailure = error => { treeStopError ||= error; spawnError ||= error; };
  const stopFailureFor = reason => reason === 'killed' && treeStopError ? diagnosticLine(treeStopError.message) || 'Unknown error' : null;
  function trackWorker(process) {
    workerProcess = process;
    // Role CLIs give way to the owner's programs; a test's stand-in has no process of its own.
    if (launch === spawn && !ssh) try { setPriority(process.pid, priority.PRIORITY_BELOW_NORMAL); } catch {}
    detached?.activity?.({ workerPid: process.pid });
    process.once('exit', () => {
      if (workerProcess === process) detached?.activity?.({ processExitedAt: Date.now() });
      if (launch === spawn) require(controlFile).endLeftGroup(process.pid);
    });
    try {
      detached?.trackProcess?.(process.pid);
      if (localArtifacts) artifacts.trackRoleProcess(localArtifacts, process.pid);
    }
    catch (error) { spawnError ||= error; }
    return process;
  }
  let controlClient = null, activeRuntime = null, nativeTurn = null, settleNative, nativeRunning = false, nativeStartupFailure;
  let brokerDone = false, nativeState = null, wakeNative = null, nativeStartupCode = null, handedBackEarly = false;
  let continuedDeniedTurn = false;
  let bootstrap, controlOpening = false, ending = false;
  let controlFailure = 'bootstrap/missing_environment', lastControlFailure, lastControlNotice;
  let nativeBilling = null, sshRuntime, roleDenial, nativeTerminalReason, nativeFail = null;
  const noteFail = v => {
    const t = diagnosticLine(v, { limit: 300 });
    if (t && !/^(?:end_turn|cancelled|missing_stop_reason)$/.test(t)) nativeFail ??= t;
    return t || undefined;
  };
  let boardWatch, scopeRestoreBlocked = false, scopeRestoreReport;
  const roleReadOnly = () => options.readOnly || ['审查', '调查'].includes(options.role);
  const controlReceipts = new Map(), pendingRequests = new Set();
  const refused = [], refusedItems = new Set();
  const roleWarnings = new Set();
  function recordRefusal(refusal, itemId) {
    if (refused.length >= events.REFUSAL_LIMIT || !events.validRefusal(refusal)) return;
    if (refusal.reason === 'provider_declined' && itemId && refusedItems.has(itemId)) return;
    if (itemId) refusedItems.add(itemId);
    refused.push({ action: refusal.action, reason: refusal.reason });
    detached?.refusals?.(refused);
  }
  const controlInputs = new Map(), retriedControls = new Set(), unreadControls = new Set();
  const nonOwnerControls = new Set(), internalControls = new Set(), controlImages = new Map(), controlImageRefs = new Map(), earlyRoomInputs = [];
  const stagedImageFiles = new Set(), stagedImageDirs = new Set();
  const deferredControlIds = [];
  let resumeControlIds = [], resumeInputId, resumeImages, resumeImageRefs;
  const imageLimit = () => ssh ? ROOM_IMAGE_LIMIT : 8;
  const queuedImages = () => deferredControlIds.reduce((sum, cid) => sum + (controlImages.get(cid)?.length || 0), 0);
  const queuedImageRefs = () => deferredControlIds.reduce((sum, cid) => sum + (controlImageRefs.has(cid) ? 1 : 0), 0);
  const canQueueAttachments = cid => !(controlImages.get(cid)?.length && queuedImages() + controlImages.get(cid).length > imageLimit())
    && !(controlImageRefs.has(cid) && queuedImageRefs() + 1 > ROOM_IMAGE_LIMIT);
  const trackStagedImages = (files, parent) => {
    for (const file of files || []) {
      stagedImageFiles.add(file);
      const dir = path.dirname(file);
      if (parent === 'images' ? path.basename(dir) === 'images' : path.basename(path.dirname(dir)) === parent) stagedImageDirs.add(dir);
    }
  };
  const cleanupStagedImages = () => {
    for (const file of stagedImageFiles) try { fs.unlinkSync(file); } catch {}
    for (const dir of stagedImageDirs) try { fs.rmdirSync(dir); } catch {}
  };
  const inputFacts = new Map();
  function recordInput(entryId, inputId, origin, ownerMessageIds = []) {
    if (!output.sessionId || typeof entryId !== 'string' || entryId.length > 200 || inputFacts.size >= 2000) return;
    const key = `${output.sessionId}:${entryId}`;
    if (inputFacts.has(key)) return;
    const fact = { type: 'dispatch-input', id, sessionId: output.sessionId, entryId, inputId: inputId || null, origin, ownerMessageIds: ownerMessageIds.slice(0, 32), at: Date.now() };
    inputFacts.set(key, fact);
    if (started) send(fact);
    recordRunFact(fact);
  }
  const cliInput = uuid => recordInput(`u:${uuid}`, uuid, 'planner', resumeControlIds.filter(id => !nonOwnerControls.has(id)));
  function recordReceipt(messageId, status, reason) {
    if (!['queued', 'delivered', 'consumed', 'rejected', 'unknown'].includes(status)) status = 'unknown';
    const previous = controlReceipts.get(messageId)?.status;
    if (previous === status || previous === 'consumed' || previous === 'delivered' && status === 'queued') return;
    const detail = diagnosticLine(reason);
    controlReceipts.set(messageId, { status, ...(status === 'rejected' && detail && { reason: detail }) });
    if (['queued', 'delivered'].includes(status)) unreadControls.add(messageId);
    if (['consumed', 'rejected'].includes(status)) unreadControls.delete(messageId);
    if (nonOwnerControls.has(messageId) && status !== 'rejected') return;
    const receipt = { id, messageId, status, at: Date.now(), ...(detail && { reason: detail }) };
    emit(dispatchEvent('intervention', id, receipt));
    send({ type: 'dispatch-receipt', ...receipt });
    recordRunFact({ type: 'control-receipt', ...receipt });
  }
  function rejectDeferredControls() {
    for (const messageId of controlInputs.keys()) {
      if (['queued', 'delivered'].includes(controlReceipts.get(messageId)?.status)) recordReceipt(messageId, 'rejected', 'worker_ended_without_resume');
    }
  }
  function queueUnreadControls() {
    for (const [messageId, text] of controlInputs) {
      if (!unreadControls.has(messageId) || deferredControlIds.includes(messageId)) continue;
      if (!canQueueAttachments(messageId)) {
        recordReceipt(messageId, 'rejected', 'worker_attachments_unavailable'); continue;
      }
      if (retriedControls.has(messageId)) { recordReceipt(messageId, 'rejected', 'worker_ended_before_read'); continue; }
      messages.push(text); deferredControlIds.push(messageId);
    }
  }
  const billing = () => nativeBilling ? { billingPath: nativeBilling, usageRecordId: `dispatch:${id}`, costCompleteness: output.reportedCostUsd === null ? 'unknown' : 'estimated' } : {};
  const usage = (live = false) => {
    const current = output.usage();
    if (!completedUsage) return current;
    const total = Object.fromEntries(Object.keys(current).map(key => [key,
      completedUsage[key] === null || current[key] === null ? null : completedUsage[key] + current[key]]));
    // A rate is a measured pair. An untimed reply cannot add tokens while borrowing the previous segment's time.
    if (live && (current.outputTokens === null || !(current.activeMs > 0))) {
      total.outputTokens = completedUsage.outputTokens; total.activeMs = completedUsage.activeMs;
    }
    return total;
  };
  const recordTeam = async report => {
    if (!registered || teamFinished) return null;
    teamFinished = true;
    try {
      await team.finish(options, report);
      return null;
    } catch (error) {
      return { code: 'team_bookkeeping_failed', detail: oneLine(error.message || error) };
    }
  };
  let drained = new Promise(resolve => { drain = resolve; });
  const declared = () => ({ model: options.model, effort: options.effort, fast: options.fast });
  const knownTaskId = () => taskId ?? options?.taskId ?? null;
  const assignment = () => {
    const currentTaskId = knownTaskId();
    return { type: 'dispatch-start', id, helperPid: process.pid, agent: options.agent, role: options.role, title: options.title,
      ...billing(),
      kind: routes.taskKind(options),
      seat: options.seat ?? null, cwd: options.cwd, brief: options.brief, out: options.out, log: options.out + '.log',
      requestedModel: options.model, sessionId: output.sessionId, startedAt: Date.now(),
      ...(currentTaskId && { taskId: currentTaskId }) };
  };
  const failed = (reason, exitCode = null, code = 'unconfirmed') => {
    if (unconfirmed || started) return;
    unconfirmed = true;
    // Whose run it is comes first: a run a settler ended keeps the receipt the settler writes.
    const lost = options && detached?.begin && !detached.begin();
    emit(startFailed(id, code, reason));
    const detail = failedDetail = oneLine(reason).slice(0, 300);
    if (!options) return;
    if (lost) { endSent = true; return; }
    // Even without a session, the pane needs a declared row before it can retain the failure.
    send({ ...assignment(), model: 'unreported', effort: null, fast: null, declared: declared(), unconfirmed: true });
    // A real timed-out process is stopped next and reports its end after it exits.
    if (child?.pid && !exited && child.exitCode === null) return;
    send({ type: 'dispatch-end', id, model: 'unreported', effort: null, fast: null, exitCode, reason: 'unconfirmed', ...(detail && { detail }),
      inputTokens: null, cachedTokens: null, reportedCostUsd: null, outputTokens: null, totalOutputTokens: null, activeMs: null, verdict: 'unverified', endedAt: Date.now() });
    endSent = true;
  };
  const reported = () => ({ agent: options.agent, ...(unconfirmed ? declared() : output.routing()) });
  const ended = ({ exitCode, reason, rate = null, scope = scopeReport(false), bookkeeping, restore,
    resultSource = 'final-text', needsDecision = null, routing = null, treeStopFailure, stoppedBy, detail, audit, afterGit }) => {
    if (endSignaled) return;
    const warnings = [restore, bookkeeping].filter(Boolean);
    const result = { source: resultSource, out: options.out };
    const gitChange = beforeGit && compareGit(beforeGit, afterGit ?? gitState(options.cwd, gitRoot));
    endSignaled = true;
    signal('ended', { ...reported(), exitCode, reason, rate, scope, needsDecision, routing, result,
      refused: { count: refused.length, ...(refused.length && { first: refused[0] }) }, interventions, stops,
      ...(gitChange && { gitChange }), ...(treeStopFailure && { treeStopFailure }),
      ...(stoppedBy && { stoppedBy }), ...(detail && { detail }), ...(audit && { audit }),
      ...(warnings.length && { warnings }) });
  };
  let fastDowngradeNoticed = false;
  const fastDowngradeAllowed = () => Boolean(worker?.allowFastDowngrade);
  const routeCheck = () => routeVerdict(output, output.effective, declared(), { allowFastDowngrade: fastDowngradeAllowed() });
  const noticeFastDowngrade = (decision = routeCheck()) => {
    if (fastDowngradeNoticed || decision === 'mismatch' || output.model === null || !fastDowngradeAllowed() || !routes.fastDowngraded(output, declared())) return false;
    fastDowngradeNoticed = true;
    const model = output.model || options.model;
    notice('fast_downgraded', options.fast === 'ultrafast' ? { model, fast: output.fast } : model);
    return true;
  };
  const roleRouting = () => worker.observedRouting || output.model !== null
    ? { ...output.routing(), verdict: routeCheck() } : null;
  // Start is confirmed only by the worker's own records (session + Codex turn context); final checks after exit.
  const confirm = (final = false) => {
    if (segmentConfirmed || unconfirmed || spawnError || !child?.pid || !output.sessionId || !final && (exited || child.exitCode !== null)) return;
    if (resumeSession && output.sessionId !== resumeSession) { spawnError = new Error('Resumed worker reported a different session'); stop('SIGTERM', false); return; }
    if (!output.confirmed) { if (!final && usesAppServer) void rollout.read(); return; }
    segmentConfirmed = true; clearTimeout(startTimer);
    if (!activeRuntime) for (const messageId of resumeControlIds) recordReceipt(messageId, 'delivered');
    const actual = output.routing(), requested = declared(), modelSource = output.modelSource(), effective = output.effective;
    const unverified = Object.keys(requested).filter(key => output[key] === null);
    const decision = routeCheck(), mismatch = decision === 'mismatch';
    const downgraded = !mismatch && output.model !== null && fastDowngradeAllowed() && routes.fastDowngraded(output, requested);
    // A Claude role whose session has told no depth yet shows the one asked for beside it.
    const asked = (mismatch || worker.pinEffort && decision === 'unverified' && actual.effort === null) && { declared: requested };
    const routing = { verdict: decision, unverified, fallback: downgraded, ...(asked || modelSource !== 'observed' && { declared: requested }) };
    if (!started) {
      started = true;
      const confirmedAt = rateOrigin = Date.now(), currentTaskId = knownTaskId();
      stage('session_confirmed', { ms: confirmedAt - (workerStartedAt ?? confirmedAt) });
      recordMemoryConfirmation(confirmedAt);
      detached?.confirmed?.(workerStartedAt, confirmedAt, roleRouting());
      sentRoute = actual; send({ ...assignment(), ...actual, ...asked });
      if (roomRole && !final) roomRole.ready = inbox?.readyRoom(roomRole.group, roomRole.seat).catch(() => notice('room_unavailable'));
      signal('started', { ...reported(), routing: { ...routing, ...(options.lowered && { lowered: options.lowered }) }, pid: child.pid, session: output.sessionId,
        ...(effective && { effective }), modelSource,
        ...(currentTaskId && { taskId: currentTaskId }),
        ...(autoAllowedTests.length && { autoAllowedTests }),
        ...(autoTestsSkipped && { autoTestsSkipped }) });
      if (downgraded) noticeFastDowngrade(decision);
      for (const fact of inputFacts.values()) send(fact);
      if (heldLimits !== undefined) { reportAccount(heldLimits); heldLimits = undefined; }
    }
    if (final) return;
    scheduleRate();
  };
  const nextRate = () => {
    const r = usage(true);
    return r.outputTokens !== null && r.activeMs > 0 && (lastRate?.outputTokens !== r.outputTokens || lastRate?.activeMs !== r.activeMs)
      ? { outputTokens: r.outputTokens, activeMs: r.activeMs } : null;
  };
  const scheduleRate = () => {
    if (!started || endSent || rateTimer || !nextRate()) return;
    const wait = rateInterval - ((Date.now() - rateOrigin) % rateInterval);
    rateTimer = setTimeout(() => {
      rateTimer = null;
      const next = !endSent && nextRate();
      if (!next) return;
      lastRate = next;
      send({ type: 'dispatch-rate', id, ...lastRate, ...(labMeter && output.usage()) });
    }, wait || rateInterval);
    rateTimer.unref?.();
  };
  // Forward post-start model updates (app-server reroutes or late session model).
  const reroute = () => {
    if (!started || endSent || memorySettled) return;
    if (segmentConfirmed) recordMemoryConfirmation();
    noticeFastDowngrade();
    if (output.model === null && !worker.observedRouting) return;
    const route = output.routing();
    if (['model', 'effort', 'fast'].every(key => route[key] === sentRoute[key])) return;
    sentRoute = route; send({ type: 'dispatch-routing', id, ...route });
    const routing = roleRouting();
    if (routing) detached?.routing?.(routing);
  };
  let memoryRoute, memoryConfirmedAt;
  function recordMemoryConfirmation(confirmedAt, final = false) {
    if (!memoryRun || memorySettled) return;
    memoryConfirmedAt ??= confirmedAt;
    const { model, effort, fast } = output.routing();
    // Keep the early dispatch receipt for adapters that confirm before reporting their first model.
    if (worker.confirmMemoryWithFirstModel && (memoryRoute || model === 'unreported' && !final)) return;
    const evidence = { provider_session_id: output.sessionId, observed_model: model, effort, fast, routing_verdict: routeCheck() };
    const serialized = JSON.stringify(evidence);
    if (!confirmedAt && memoryRoute === serialized) return;
    memoryRoute = serialized;
    writeMemory('confirmRun', id, { ...evidence, confirmed_at: memoryConfirmedAt });
  }
  function finishMemory(report, codeState, change, exitCode) {
    if (!memoryRun || memorySettled) return;
    if (started && !memoryRoute) recordMemoryConfirmation(undefined, true);
    memorySettled = true;
    const at = performance.now();
    const payload = mem.memoryFinalInput(id, taskId, { ...report, codeState, startCodeState, change, exitCode, measured: usage(),
      route: output.routing(), verdict: routeCheck(), sessionId: output.sessionId, refused, confirmed: started,
      observed: checkObserver?.checks() });
    writeMemory('finalizeRun', payload);
    onMemoryTiming?.({ phase: 'finalize', ms: performance.now() - at });
  }
  // Worker app-server account/quota reports for panes without a native Codex session (named locally via codexAccountKey).
  let codexAccountKey = null, heldLimits, pendingLimits, pendingAccount, finishingCodex;
  function reportAccount(limits) {
    const codex = activeRuntime;
    if (!codex || endSent) return;
    if (!started) { heldLimits = limits; return; }
    const named = !!codexAccountKey;
    const report = codex.readAccount().then(connection => {
      if (pendingAccount !== report || activeRuntime !== codex || endSent) return;
      send({ type: 'dispatch-account', id, limits, connection: { kind: connection.kind, observedAt: connection.observedAt ?? null,
        ...(named && connection.scopeId ? { scopeId: connection.scopeId } : {}) } });
    }).finally(() => {
      if (pendingAccount === report) pendingAccount = null;
    });
    pendingAccount = report;
  }
  async function waitForAccountReport() {
    if (!pendingLimits && !pendingAccount) return;
    const codex = activeRuntime;
    const report = async () => {
      await pendingLimits;
      while (activeRuntime === codex && pendingAccount) await pendingAccount;
    };
    let timer;
    try {
      await Promise.race([report(), new Promise(resolve => { timer = accountReportTimers.setTimeout(resolve, CODEX_ACCOUNT_REPORT_WAIT_MS); })]);
    } finally {
      accountReportTimers.clearTimeout(timer);
      pendingLimits = pendingAccount = null;
    }
  }
  const changed = () => { confirm(); reroute(); scheduleRate(); };
  const workerOutput = () => {
    const segment = new WorkerOutput(options.agent, changed);
    segment.onInput = cliInput;
    return segment;
  };
  let output, rollout;
  const stop = (kind, requested = true) => {
    if (requested) killed = true;
    wakeNative?.();
    if (activeRuntime) {
      const runtime = activeRuntime;
      if (stoppingRuntime === runtime) return;
      stoppingRuntime = runtime;
      treeStop = Promise.resolve().then(() => runtime.interrupt()).catch(error => {
        if (worker.brokerMethod) {
          nativeStopUnconfirmed = true;
          recordTreeStopFailure(error);
        }
      }).then(() => runtime.close()).catch(error => {
        nativeStopUnconfirmed = true;
        recordTreeStopFailure(error);
      }).finally(() => {
        nativeRunning = false; settleNative?.({ code: 1, killedBy: kind });
      });
      return;
    }
    if (exited || !child?.pid || child.exitCode !== null) return;
    const victim = child;
    if (stoppingChild === victim) return;
    stoppingChild = victim;
    if (process.platform === 'win32') {
      treeStop = new Promise(resolve => {
        const failed = error => {
          recordTreeStopFailure(error);
          try { victim.kill(); } catch { /* Keep the original tree stop diagnostic. */ }
          resolve();
        };
        try {
          const killer = launchTreeStop ? launchTreeStop(victim.pid)
            : spawn('taskkill.exe', ['/pid', String(victim.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
          killer.once('error', failed);
          killer.once('close', (code, signal) => {
            if (code !== 0 && (victim.exitCode == null && victim.signalCode == null || stoppedOnRequest())) {
              failed(new Error(`taskkill ${signal ? `ended with ${signal}` : `exited with code ${code}`}`));
            } else resolve();
          });
        } catch (error) { failed(error); }
      });
    } else {
      try { process.kill(-victim.pid, kind); }
      catch (error) {
        if (error.code !== 'ESRCH') recordTreeStopFailure(error);
        try { victim.kill(kind); } catch (failure) { recordTreeStopFailure(failure); }
      }
      treeStop = new Promise(resolve => {
        const finish = () => { clearTimeout(forceTimer); victim.off?.('exit', gone); resolve(); };
        // The group's leader exiting is not enough: a child it leaves keeps the group until the SIGKILL.
        const gone = () => { try { process.kill(-victim.pid, 0); } catch (error) { if (error.code === 'ESRCH') finish(); } };
        forceTimer = setTimeout(() => {
          try { process.kill(-victim.pid, 'SIGKILL'); }
          catch (error) { if (error.code !== 'ESRCH') recordTreeStopFailure(error); }
          finish();
        }, 1000);
        if (victim.exitCode != null || victim.signalCode != null) gone(); else victim.once?.('exit', gone);
      });
    }
  };
  const canReply = () => !ending && !killed && !noResume && !segmentStopped && !exited && !brokerExited
    && (activeRuntime ? !brokerDone && stoppingRuntime !== activeRuntime
      && !['stopped', 'stopping', 'failed', 'disconnected'].includes(nativeState)
      && !(workerProcess && (workerProcess.exitCode !== null || workerProcess.signalCode !== null))
      : Boolean(child?.pid && child.exitCode === null && child.signalCode === null && stoppingChild !== child));
  const brokerActive = () => Boolean(controlClient && worker.brokerMethod && !brokerDone && !segmentStopped && !killed);
  const canCloseInbox = () => {
    if (ending || killed || noResume) return true;
    if (messages.length > 0 || unreadControls.size > 0 || nativeRunning) return false;
    return !(brokerActive() && ['running', 'waiting'].includes(nativeState));
  };
  const readInbox = (finish = false, peek = false) => {
    if (!inbox) return Promise.resolve();
    if (peek && inboxQueued) return inboxRead;
    if (peek) inboxQueued = true;
    const task = inboxRead.then(async () => {
      if (peek) inboxQueued = false;
      let controls;
      const shouldClose = finish && canCloseInbox() ? canCloseInbox : false;
      if (peek && !shouldClose && inbox.file) {
        try {
          const s = fs.lstatSync(inbox.file, { bigint: true });
          if (`${s.dev}:${s.ino}` === inbox.identity && Number(s.size) === inbox.offset) return;
        } catch {}
      }
      try { controls = await inbox.take(shouldClose); }
      catch (error) {
        // Polling failures must not interrupt the worker. Only an unreadable final empty check prevents closure.
        if (shouldClose) throw error;
        if (!ending && !inboxRetry) { inboxRetry = setTimeout(() => { inboxRetry = null; void readInbox(false, true).catch(() => {}); }, POLL_INTERVAL); inboxRetry.unref?.(); }
        return;
      }
      for (const control of controls) {
        const internal = !ssh && control.text?.startsWith('[Agentrix] ');
        if (internal) internalControls.add(control.id);
        if (control.room || internal) nonOwnerControls.add(control.id);
        if (ending) {
          if (control.type !== 'stop') {
            if (control.room?.imageFiles?.length) trackStagedImages(control.room.imageFiles, 'room-images');
            recordReceipt(control.id, 'rejected', 'worker_ended_without_resume');
          }
          continue;
        }
        if (control.type === 'stop') {
          stops++; segmentStopped = true; noResume ||= !!control.noResume;
          if (control.reason === 'lead' || control.reason === 'owner') stoppedBy ??= control.reason;
          notice('stop_requested', { reason: control.reason, noResume: control.noResume });
          const direct = !!activeRuntime;
          stop('SIGTERM', false);
          if (direct) {
            let status = 'delivered';
            await treeStop;
            if (nativeStopUnconfirmed) status = 'unknown';
            recordReceipt(control.id, status);
          }
        } else {
          if (control.room && !roomRole) earlyRoomInputs.push(control);
          if (!nonOwnerControls.has(control.id)) interventions++;
          roomRole?.observe(control);
          controlInputs.set(control.id, control.text);
          let images = control.room?.images, imageRef;
          if (control.room?.imageFiles?.length) {
            trackStagedImages(control.room.imageFiles, 'room-images');
            if (!usesAppServer && !sshRuntime) { recordReceipt(control.id, 'rejected', 'invalid_images'); continue; }
            try { images = loadRoomImageFiles(control.room.imageFiles, { asDataUrl: Boolean(sshRuntime) }); }
            catch (error) { recordReceipt(control.id, 'rejected', error.code || 'image_expired'); continue; }
          } else if (control.room?.brokerImageRef) {
            if (worker.brokerMethod !== 'claude-sdk.run') { recordReceipt(control.id, 'rejected', 'invalid_images'); continue; }
            imageRef = control.room.brokerImageRef;
          }
          if (images?.length) controlImages.set(control.id, images);
          if (imageRef) controlImageRefs.set(control.id, imageRef);
          const canQueueImages = canQueueAttachments(control.id);
          if (activeRuntime && activeRuntime !== finishingCodex) {
            controlReceipts.set(control.id, null);
            let receipt;
            try {
              receipt = await activeRuntime.send({ clientMessageId: control.id, text: control.text, ...(internal && { internal }),
                ...(images?.length && { images }), ...(imageRef && { imageRef }) });
            }
            catch (error) { receipt = { status: error.message === 'control_unavailable' ? 'rejected' : 'unknown', reason: error.message }; }
            if (canQueueImages && receipt?.status === 'rejected' && ['worker_ended', 'control_unavailable'].includes(receipt.reason)) {
              messages.push(control.text); deferredControlIds.push(control.id); receipt.status = 'queued';
              if (!nonOwnerControls.has(control.id)) notice('intervened', control.text);
            }
            recordReceipt(control.id, receipt?.status, receipt?.reason);
          } else if (!canQueueImages) {
            recordReceipt(control.id, 'rejected', 'worker_attachments_unavailable');
          } else {
            messages.push(control.text); deferredControlIds.push(control.id);
            if (!nonOwnerControls.has(control.id)) notice('intervened', control.text);
            recordReceipt(control.id, 'queued');
          }
        }
      }
    });
    inboxRead = task.catch(() => {});
    return task;
  };
  const onInterrupt = () => stop('SIGINT'), onTerminate = () => stop('SIGTERM');
  const onHangup = () => {
    if (ssh) { hungUp ??= 'SSH 连接已断开，角色已在远端结束。'; stoppedBy ??= 'connection'; }
    stop('SIGHUP');
  };
  try {
    const parsed = argumentsOf(argv, env, env[PINNED_SEATS]);
    if (!detached && (parsed.runId || parsed.reserveWriter)) throw new Error('--run-id and --reserve-writer require --detach');
    options = parsed;
    worker = workerOf(options.agent);
    // Only the Lab still runs Claude Code itself: its sandbox has no control channel to main's SDK broker.
    const launchPath = (labMeter && worker.labCommand || worker.command)(options);
    sshRuntime = worker.sshRuntime && env.AGENTRIX_REMOTE_ROLE_TOOLS === '1' && isCarriedSshHelper();
    const needsBroker = launchPath === 'broker' && !sshRuntime;
    usesAppServer = launchPath === 'native';
    if (usesAppServer || needsBroker || sshRuntime) options.readOnly = roleReadOnly();
    output = workerOutput();
    rollout = usesAppServer ? new CodexRollout(env.CODEX_HOME || path.join(homedir(), '.codex'), output) : null;
    if (needsBroker && ssh && !worker.sshBroker) throw new Error('This role cannot run in an SSH project: its model runs only through Agentrix on this computer.');
    if (!['dispatch', 'intercepted'].includes(source)) throw new Error('Unknown dispatch source');
    process.on('SIGINT', onInterrupt); process.on('SIGTERM', onTerminate); process.on('SIGHUP', onHangup);
    const coord = teams.coordinationTeam(options.cwd, { create: true, env });
    team = coord.team;
    const teamIsGit = coord.git;
    const scoped = options.allow.length > 0;
    const repo = teamIsGit && scoped ? bounds.repoFiles(options.cwd) : undefined;
    gitRoot = repo?.root ?? null;
    const restoreRoot = team && teamIsGit && scoped && !options.readOnly
      ? require(path.join(runtime, 'features/cli-adapters/worker-git.cjs')).isolatedRoot(options.cwd, gitRoot) : null;
    const blockScope = () => { scopeRestoreBlocked = true; boardWatch?.close(); boardWatch = null; };
    const checkPeer = name => {
      if (scopeRestoreBlocked || name === id + '.json' || name === id + '.tmp') return;
      try {
        const entry = inboxes.readBoard(fs.readFileSync(path.join(team.board, name), 'utf8'));
        if (typeof entry?.cwd !== 'string') throw new Error('invalid_board');
        try { process.kill(entry.pid, 0); } catch (error) { if (error.code === 'ESRCH') return; if (error.code !== 'EPERM') throw error; }
        // Native canonicalization expands Windows 8.3 names as well as junctions.
        if (inside(restoreRoot, fs.realpathSync.native(entry.cwd))) blockScope();
      } catch { blockScope(); }
    };
    const checkBoard = () => {
      if (!restoreRoot || scopeRestoreBlocked) return;
      try { for (const name of fs.readdirSync(team.board)) checkPeer(name); }
      catch { blockScope(); }
    };
    // Watch before registration so a short-lived peer still disables restoration in a linked worktree.
    if (restoreRoot) {
      try {
        const board = fs.realpathSync.native(team.board), identity = fs.statSync(board, { bigint: true });
        boardWatch = fs.watch(board, (_event, name) => {
          if (!name) { blockScope(); return; }
          if (String(name) === path.basename(board)) {
            try {
              const current = fs.statSync(board, { bigint: true });
              if (current.dev !== identity.dev || current.ino !== identity.ino) blockScope();
              else checkBoard();
            } catch { blockScope(); }
          } else checkPeer(String(name));
        });
        boardWatch.on('error', blockScope);
        checkBoard();
      } catch { blockScope(); }
    }
    ({ autoAllowedTests, autoTestsSkipped } = expandAutoTests(options, team, id, repo, roleReadOnly()));
    if (team) {
      await team.locked(() => team.register(options, id));
      registered = true;
    }
    if (detached?.begin && !detached.begin()) throw new Error('The run was ended, or its fate unreadable, before its helper began it.');
    send({ type: 'dispatch-declared', id, helperPid: process.pid, agent: options.agent, role: options.role, title: options.title,
      seat: options.seat ?? null, cwd: options.cwd, worktree: options.cwd, requested: declared(), source, parentId: null, resumed: !!options.resume,
      ...(options.expectedSeat && { expected: options.expectedSeat }),
      kind: routes.taskKind(options), at: Date.now(),
      // Over SSH, declare scope digest and toOwner for main's broker checks.
      ...(ssh && { readOnly: roleReadOnly(), allowDigest: createHash('sha256').update(JSON.stringify(options.allow)).digest('hex'),
        ...(options.toOwner && { toOwner: true }) }) });
    workerEnv = shims.withShims(workerEnv, { depth: 1 + (Number(env.AGENTRIX_DISPATCH_DEPTH) || 0), runId: id,
      proof: createHmac('sha256', send.bootstrap?.sessionKey || randomBytes(32)).update(`agentrix-run:${id}`).digest('hex') });
    if (team) {
      inbox = new inboxes.RunInbox(team, id); await inbox.open();
      inboxWatch = watchFile(inbox.file, () => void readInbox(false, true).catch(() => {}), () => { inboxWatch = null; });
      inboxTimer = setInterval(() => void readInbox(false, true).catch(() => {}), WATCH_FALLBACK_MS); inboxTimer.unref?.();
    }
    if (killed) throw new Error('Dispatch interrupted before launch');
    beforeGit = teamIsGit ? gitState(options.cwd, gitRoot) : null;
    const taskBrief = fs.readFileSync(options.brief);
    let memoryContext;
    if (!labMeter && !ssh) {
      const at = performance.now();
      let spooled = false;
      const admitted = startMemoryRun({ options, brief: taskBrief, head: beforeGit?.head, env, id, openMemory, leadId: send.conversation, repo,
        notice: (code, detail) => { spooled ||= code === 'memory_write_spooled'; notice(code, detail); } });
      ({ memory, writeMemory, recordRunFact, memoryRun, taskId, memoryContext, memorySeat, codeState: startCodeState, codeDigests } = admitted);
      stage('createRun_done', { ms: performance.now() - at, spooled, codeState: Boolean(startCodeState) });
      if (memoryRun) onMemoryTiming?.({ phase: 'start', bytes: Buffer.byteLength(memoryContext), ms: performance.now() - at });
      // What the helper sees of the role's checks is recorded apart from what the role reports.
      if (memoryRun && memory?.reader) checkObserver = mem.createCheckObserver({
        fingerprint: () => readCodeFingerprint(options.cwd, env, memory.gitRoot), watched: command => memory.reader.isConstraintCheck(command) });
    }
    if (!ssh) {
      const stepRepo = repo ?? (teamIsGit ? () => bounds.repoFiles(options.cwd) : undefined);
      stepTracker = createStepTracker({ id, cwd: options.cwd, repo: stepRepo, env, send: frame => { if (!endSent) send(frame); }, interval: stepInterval });
    }
    // The working tree before the worker, to check its own changes against --allow afterwards.
    const snapshotAt = performance.now();
    const headOf = g => g?.refs ? g.head?.commit ?? null : undefined;
    if (teamIsGit && (scoped || options.readOnly)) {
      before = bounds.snapshot(options.cwd, repo ?? (gitRoot || memory?.gitRoot ? { root: gitRoot ?? memory.gitRoot } : undefined), { head: headOf(beforeGit), digests: codeDigests });
      gitRoot ??= before?.root ?? null;
    }
    const checking = scoped || Boolean(before);
    const exclusiveScope = () => Boolean(restoreRoot && !scopeRestoreBlocked);
    const dirtyBytes = new Map();
    let capturedBytes = 0;
    if (exclusiveScope()) for (const { file } of before?.status ?? []) {
      try {
        const filename = path.join(before.root, file), stat = fs.lstatSync(filename);
        if (inside(fs.realpathSync(before.root), fs.realpathSync(path.dirname(filename)))
          && stat.isFile() && stat.nlink === 1 && !stat.isSymbolicLink() && capturedBytes + stat.size <= 32 * 1024 * 1024) {
          dirtyBytes.set(file, fs.readFileSync(filename)); capturedBytes += stat.size;
        }
      } catch { /* A missing original is captured as absent by the scope snapshot. */ }
    }
    const snapshotMs = performance.now() - snapshotAt;
    function restoreScope(files) {
      if (!files?.length) return;
      let restored = 0, quarantine;
      const restoredNote = () => { scopeRestoreReport = { code: 'scope_restored', count: restored, quarantine }; };
      const preserveCurrent = (filename, file) => {
        if (!lstatSafe(filename)) return;
        quarantine ||= path.join(team.directory, 'scope-quarantine', id);
        const destination = path.join(quarantine, file);
        if (lstatSafe(destination)) throw new Error('scope_backup_exists');
        fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.renameSync(filename, destination);
        restoredNote();
      };
      for (const file of files) {
        const filename = path.resolve(before.root, file), relative = path.relative(before.root, filename);
        if (!inside(before.root, filename) || relative.split(path.sep).includes('.git')) throw new Error('scope_restore_path');
        if (!inside(fs.realpathSync(before.root), fs.realpathSync(path.dirname(filename)))) throw new Error('scope_restore_path');
        const replace = contents => {
          const temporary = path.join(path.dirname(filename), `.dispatch-restore-${randomUUID()}`);
          try {
            fs.writeFileSync(temporary, contents, { flag: 'wx' });
            // Preserve the current leaf (including symlinks) without following it or guessing its author.
            // If preservation fails, leave it live instead of overwriting bytes without a recovery copy.
            preserveCurrent(filename, file);
            fs.renameSync(temporary, filename);
          }
          finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
        };
        if (dirtyBytes.has(file)) replace(dirtyBytes.get(file));
        else if (before.files.has(file)) {
          if (before.files.get(file) === 'deleted') preserveCurrent(filename, file);
          else if (before.files.get(file) !== 'deleted') { notice('scope_restore_unavailable', file); continue; }
        }
        else {
          let contents;
          try { contents = execFileSync('git', ['show', `${before.head}:${file.split(path.sep).join('/')}`], { cwd: before.root, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, windowsHide: true }); } catch {}
          if (contents) replace(contents);
          else if (repo?.files.includes(file)) throw new Error('scope_restore_unavailable');
          else preserveCurrent(filename, file);
        }
        restored++;
        restoredNote();
      }
    }
    const inspectScope = head => {
      const after = teamIsGit && checking ? bounds.snapshot(options.cwd, before, { head, digests: codeDigests, safeOnly: true }) : null;
      const own = after ? new Set([options.out, `${options.out}.log`, ...(options.readOnly ? [] : [options.ledger])].filter(Boolean)
        .map(file => path.relative(after.root, file).split(path.sep).join('/'))) : null;
      const outboxDir = after && send.directory && path.relative(after.root, send.directory).split(path.sep).join('/');
      const changed = (after && bounds.changedBetween(before, after)?.filter(file => !own.has(file) && !(outboxDir && file.startsWith(outboxDir + '/')))) ?? null;
      return { after, changed, outOfScope: changed && changed.filter(file => !options.readOnly && !bounds.matches(options.allow, file)) };
    };
    if (labMeter) options.lab = true;
    options.language = roleDef.briefLanguage(ownerWords(taskBrief));
    let sections = briefSections(options, taskBrief, team, { id, repo, before: checking ? before : undefined, memoryContext, env, git: teamIsGit });
    let brief = joinBrief(sections);
    stage('prompt_built', { snapshotMs, dirty: before?.status?.length ?? 0, briefBytes: Buffer.byteLength(brief) });
    // The answer and its log are the owner's only.
    log = fs.createWriteStream(options.out + '.log', { mode: 0o600 });
    await new Promise((resolve, reject) => { log.once('open', resolve); log.once('error', reject); });
    // A failed log write is noted, not thrown as a stream error that ends the helper.
    log.on('error', error => { if (!logFailed) notice('runtime_failed', 'log: ' + oneLine((logFailed = error).message)); });
    await detached?.admitted(Boolean(taskId));
    stage('admitted', { ok: true, memory: Boolean(taskId) });
    const retryControl = () => {
      if (!usesAppServer || ending || controlRetry || controlClient?.connected !== false) return;
      controlRetry = setTimeout(() => { controlRetry = null; if (!ending && controlClient?.connected === false) void openControl(); }, 1000);
      controlRetry.unref?.();
    };
    async function openControl() {
      if (controlOpening || ending) return;
      controlOpening = true;
      try {
        if (!env.AGENTRIX_BOOTSTRAP) { controlFailure = 'bootstrap/missing_environment'; return; }
        send.refreshEndpoint?.();
        if (!send.conversation && fs.statSync(env.AGENTRIX_BOOTSTRAP).size > outbox.BOOTSTRAP_LIMIT) { controlFailure = 'bootstrap/size_limit'; return; }
        bootstrap = send.bootstrap || JSON.parse(fs.readFileSync(env.AGENTRIX_BOOTSTRAP, 'utf8').replace(/^\uFEFF/, ''));
        // Over SSH only broker-backed models use main's control socket.
        if (!bootstrap?.controlAddress || ssh && !needsBroker) { controlFailure = 'bootstrap/missing_address'; return; }
        if (!bootstrap.controlCapability) { controlFailure = 'bootstrap/missing_capability'; return; }
        if (!bootstrap.sessionKey) { controlFailure = 'bootstrap/missing_session_key'; return; }
        const client = await require(path.join(runtime, 'features/agents/dispatch-control.cjs')).connectDispatchControl({
        address: bootstrap.controlAddress, runId: id,
        projectId: bootstrap.projectId, sessionKey: bootstrap.sessionKey, capability: bootstrap.controlCapability,
        cwd: options.cwd, agent: options.agent, allow: options.allow,
        readOnly: options.readOnly,
        timeout: ssh ? 10000 : 5000,
        onControl: async messageId => { await readInbox(); return controlReceipts.get(messageId) || inbox?.receipt(messageId) || 'queued'; },
        onEvent: event => acceptNative(event),
        onDisconnect: retryControl });
        if (ending) client.close(); else { controlClient = client; controlFailure = null; void askRoom?.(); }
      } catch (error) {
        // Never print exception messages: they contain the bootstrap path.
        controlFailure = error.message === 'control_unavailable' ? `${error.stage}/${error.category}`
          : `bootstrap/${error instanceof SyntaxError ? 'invalid_json' : ['ENOENT', 'EACCES', 'EPERM'].includes(error.code) ? error.code : 'read_failed'}`;
      }
      finally {
        controlOpening = false;
        const controlNotice = controlClient ? null : controlFailure;
        if (lastControlNotice !== controlNotice) {
          lastControlNotice = controlNotice;
          send({ type: 'dispatch-notice', id, controlFailure: controlNotice, at: Date.now() });
        }
        if (usesAppServer && !controlClient && lastControlFailure !== controlFailure) {
          lastControlFailure = controlFailure;
          notice('codex_control_unavailable', `Agentrix control unavailable (${controlFailure || 'control/disconnected'})`);
        } else if (controlClient) lastControlFailure = null;
        retryControl();
      }
    }
    if (sshRuntime) bootstrap = send.bootstrap;
    else await openControl();
    stage('control_ready', { ok: Boolean(controlClient || sshRuntime), failure: controlFailure });
    // Busy seats refuse new runs, including local Codex.
    if (!controlClient && (needsBroker || controlFailure === 'control_register/dispatch.seat_busy')) throw new Error(`Agentrix control is unavailable (${controlFailure}), so the role was not started.`);
    // The in-memory Lab helper cannot spawn its own MCP script.
    if (fs.existsSync(__filename)) {
      artifacts = require('./role-artifacts.cjs');
      if (!roleArtifacts) localArtifacts = await artifacts.createRoleArtifacts();
      roleFolder = (roleArtifacts ?? localArtifacts).folder;
      roleServer = artifacts.roleResultServer(__filename, id, roleFolder, ssh);
      if (taskId && memory.dbPath) {
        const binding = { runId: id, taskId, agent: options.agent, seat: memorySeat ?? null, dbPath: memory.dbPath, cwd: options.cwd, gitRoot: memory.gitRoot };
        try { await artifacts.writeRoleBinding(roleFolder, binding); }
        catch { notice('memory_write_unavailable', 'role_binding'); }
      }
      const seat = options.seat ?? memorySeat;
      const ownerMessageId = env.AGENTRIX_ROOM_OWNER_MESSAGE_ID;
      if ((inbox || runId(ownerMessageId)) && send.directory && events.validSeat(seat)) {
        const def = (name, description, properties, required = []) => ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });
        const { createRoomRoleHandler } = teams.roomToolCatalog(def, artifacts.validInput);
        const record = ssh ? null : event => mem.recordRoomMessage(memory, event,
          { agent: options.agent, model: output.model }, notice);
        try {
          roomRole = await teams.openDispatchRoom({ env, bootstrap, team, runId: id, seat, emit: send, record, ownerMessageId, canReply,
            createHandler: createRoomRoleHandler, earlyInputs: earlyRoomInputs, saveBinding: binding => artifacts.writeRoleRoomBinding(roleFolder, binding) });
        } catch { notice('room_unavailable'); }
      }
    }
    function answerWorkerApproval(requestId, kind, itemId) {
      const runtime = activeRuntime;
      let reason = 'approval_required';
      try {
        const intent = runtime.workerIntent(requestId);
        if (intent) reason = options.readOnly ? 'read_only' : workers.workerRefusal(options, intent);
        if (reason) {
          const action = fails.deniedAction({ toolName: kind === 'command' ? 'Command' : 'File-change',
            command: intent?.summary, paths: intent?.paths }, workerEnv);
          recordRefusal({ action, reason }, itemId);
        }
      } finally {
        runtime.answer(requestId, { decision: reason ? 'deny' : 'allow' });
      }
    }

    function requestOpened({ itemId, payload: { requestId, kind, preview, questions } }) {
      const approval = kind === 'command' || kind === 'file-change';
      const text = detached ? '' : approval ? (kind === 'command' && preview ? require(path.join(runtime, 'command-phrase.cjs')).commandPhrase(preview).phrase : '')
        : (preview || questions?.[0]?.question || '').slice(0, 160);
      signal('request', { requestId, resolution: { state: 'opened', kind, preview: text } });
      if (!approval) recordRefusal({ action: kind + ' request', reason: 'approval_required' }, itemId);
      pendingRequests.add(requestId);
      queueMicrotask(() => {
        if (!pendingRequests.has(requestId)) return;
        try {
          if (approval) answerWorkerApproval(requestId, kind, itemId);
          else {
            signal('request', { requestId, resolution: { state: 'declining', timeout: null } });
            activeRuntime?.cancel(requestId);
          }
        }
        catch (error) { signal('request', { requestId, resolution: { state: 'decline-failed', message: error.message } }); }
      });
    }

    function observePermission(event) {
      if (event.replay) return;
      const { type, payload, itemId } = event;
      if (type === 'worker.refused' && worker.brokerMethod) {
        recordRefusal(payload);
        if (worker.recoversDeniedTurn) roleDenial ??= payload;
      }
      else if (sshRuntime && type === 'request.resolved' && payload.resolution === 'denied' && payload.reason) {
        const refusal = { action: payload.action || 'Tool request', reason: payload.reason };
        recordRefusal(refusal, itemId);
        roleDenial ??= refusal;
      }
      else if (usesAppServer && type === 'request.opened') requestOpened(event);
      else if (usesAppServer && type === 'item.upsert' && payload.providerStatus === 'declined') {
        const detail = payload.kind === 'command' ? payload.content?.phrase : payload.content?.tool;
        const action = diagnosticLine(detail ? payload.kind + ': ' + detail : payload.kind);
        recordRefusal({ action, reason: 'provider_declined' }, itemId);
      }
    }
    function acceptNative(event) {
      if (endSent || memorySettled) return;
      if (event.type === 'resources.waiting') { clearTimeout(startTimer); startTimer = null; signal('waiting', { kind: 'resources', ...event.payload }); return; }
      if (event.type === 'worker.activity') {
        if (event.payload.executionExited === true) brokerExited = true;
        else detached?.activity?.(event.payload);
        return;
      }
      stepTracker?.accept(event);
      checkObserver?.accept(event);
      observePermission(event);
      if (event.providerSessionId) output.sessionId = event.providerSessionId;
      if (event.type === 'worker.notice' && !event.replay) {
        const warning = diagnosticLine(event.payload.text);
        if (warning && roleWarnings.size < 4) roleWarnings.add(warning.slice(0, 240));
      } else if (event.type === 'turn.started') {
        roleDenial = null; nativeTerminalReason = undefined; nativeFail = null; handedBackEarly = false;
        nativeTurn = event.turnId; nativeRunning = true; output.confirmed = true;
        wakeNative?.();
        if (usesAppServer) void rollout.read().then(() => confirm()); else confirm();
        if (resumeControlIds.length && !resumeInputId) resumeInputId = event.payload.clientMessageId;
      } else if (event.type === 'item.upsert' && event.payload.kind === 'user-message' && !event.replay) {
        const fact = workerInput(event, controlInputs, resumeControlIds, resumeInputId, nonOwnerControls);
        if (fact) recordInput(fact.entryId, fact.inputId, fact.origin, fact.ownerMessageIds);
      } else if (event.type === 'routing.updated') {
        // Provider settings can arrive after the start was confirmed.
        output.nativeRouting(event.payload); reroute();
      }
      else if (event.type === 'input.receipt') {
        const { clientMessageId, status, reason } = event.payload;
        if (controlReceipts.has(clientMessageId)) recordReceipt(clientMessageId, status, reason);
        else if (clientMessageId === resumeInputId) for (const id of resumeControlIds) recordReceipt(id, status, reason);
      }
      else if (event.type === 'usage.updated' && !event.replay) output.nativeUsage(event.payload, !!(options.resume || resumeSession));
      else if (event.type === 'limits.updated' && !event.replay && usesAppServer) reportAccount(event.payload);
      else if (event.type === 'error' && !event.replay) {
        noteFail(event.payload.code || event.payload.message);
        if (event.payload.code === 'billing_identity_mismatch' || event.payload.stage === 'startup'
          && ['sdk_initialization_timeout', 'sdk_startup_failed', 'native_cli_required', 'native_cli_outdated'].includes(event.payload.code)) {
          signal('transport', { path: 'claude-sdk', reason: event.payload.message });
        } else if (event.payload.stage === 'startup') nativeStartupFailure ||= diagnosticLine(event.payload.message);
      }
      else if (event.type === 'item.upsert' && event.payload.kind === 'agent-message' && event.payload.status === 'completed') {
        const content = event.payload.content;
        if (typeof content?.text === 'string' && (!content.phase || content.phase === 'final_answer')) output.result = content.text;
      } else if (event.type === 'role.handed_back' && usesAppServer && !event.replay && event.turnId === nativeTurn) {
        void handBackEarly(event.turnId);
      } else if (event.type === 'turn.completed' && event.turnId === nativeTurn && !handedBackEarly) {
        nativeTerminalReason = event.replay ? undefined : event.payload.terminalReason;
        if (event.payload.status !== 'completed') noteFail(event.payload.error || event.payload.terminalReason);
        output.failed ||= event.payload.status === 'failed' && !worker.recoversDeniedTurn;
        output.capacity ||= ['serverOverloaded', 'policyCapacityUnavailable', 'flexUnavailable'].includes(event.payload.terminalReason);
        nativeRunning = false; wakeNative?.();
        const { status } = event.payload;
        settleNative?.({ code: status === 'completed' ? 0 : 1, outcome: status, killedBy: status === 'interrupted' && stoppedOnRequest() ? 'SIGTERM' : null });
      } else if (event.type === 'session.state') {
        nativeState = event.payload.state; wakeNative?.();
        if (['disconnected', 'failed'].includes(event.payload.state)) {
          noteFail(event.payload.reason || (event.payload.state === 'disconnected' ? 'disconnected' : null));
          nativeRunning = false; settleNative?.({ code: 1, killedBy: null });
        }
      } else if (event.type === 'path.changed' && ['api', 'subscription'].includes(event.payload.selected)) {
        // Main's broker says how this role is billed: the saved API key, or the CLI's own sign-in.
        nativeBilling = event.payload.selected;
      } else if (event.type === 'request.resolved' && pendingRequests.delete(event.payload.requestId)) {
        signal('request', { requestId: event.payload.requestId, resolution: { state: 'reported', message: event.payload.resolution } });
      }
      if (event.providerSessionId && output.confirmed && !usesAppServer) confirm();
      log.write(JSON.stringify(event) + '\n');
    }
    // A Codex role's saved handback settles the run at once, through the same finalize; its turn is interrupted, not awaited.
    async function handBackEarly(turnId) {
      const saved = await artifacts?.readRoleResultFile(roleFolder, id).catch(() => null);
      if (saved?.source !== 'finish-role' || !nativeRunning || nativeTurn !== turnId || endSent || killed) return;
      // Owner input now waits for a resumed segment, not a turn nobody awaits.
      handedBackEarly = true; nativeRunning = false; finishingCodex = activeRuntime;
      const runtime = activeRuntime;
      void Promise.resolve().then(() => runtime?.interrupt()).catch(() => {});
      wakeNative?.();
      settleNative?.({ code: 0, outcome: 'completed', killedBy: null });
    }
    finalize = async result => {
      finalizing = true;
      const afterGit = beforeGit && gitState(options.cwd, gitRoot);
      const { after, changed, outOfScope: observedOutOfScope } = inspectScope(headOf(afterGit));
      const change = memoryRun && exclusiveScope()
        ? mem.memoryChange(before, after, dirtyBytes, changed, options.allow, observedOutOfScope) : null;
      let attributable = false;
      const restore = () => {
        checkBoard();
        // A tree snapshot cannot identify the author of edits in a shared checkout or during a read-only role.
        attributable = exclusiveScope();
        if (attributable) restoreScope(observedOutOfScope);
      };
      // Drain board notifications before taking the lock for the final exclusive check.
      await new Promise(resolve => setImmediate(resolve));
      try { if (team && teamIsGit) await team.locked(restore); else restore(); }
      catch (error) { notice('scope_restore_failed', oneLine(error.message)); }
      const outOfScope = attributable ? observedOutOfScope : null;
      rejectDeferredControls();
      const route = output.routing();
      let answer = '';
      try { answer = fs.readFileSync(options.out, 'utf8'); } catch {}
      let roleResult;
      try {
        roleResult = await artifacts?.settleRoleResult({ folder: roleFolder, runId: id, answer,
          legacyDecision: send.conversation ? undefined : hasDecisionHeading, warnings: [...roleWarnings] });
        if (roleResult?.source === 'finish-role') fs.writeFileSync(options.out, roleResult.answer, { mode: 0o600 });
      } catch (error) {
        notice('role_result_unavailable', oneLine(error.code || 'write_error'));
      }
      const finalAnswer = roleResult?.source === 'finish-role' ? roleResult.answer : answer;
      const hasResult = roleResult?.source === 'finish-role' || Boolean(finalAnswer.trim());
      // A normal end_turn alone has no verdict. A saved handback independently confirms the role finished.
      if (result.outcome === 'unknown' && nativeTerminalReason === 'end_turn' && roleResult?.source === 'finish-role'
          && !unconfirmed && !stoppedOnRequest() && !spawnError && !output.failed && !output.capacity && !result.killedBy) result.code = 0;
      const approvalBlocked = roleResult?.source === 'finish-role'
        ? roleResult.needsApproval.length > 0 : !send.conversation && hasApprovalHeading(finalAnswer);
      const reason = endReason({
        unconfirmed, stopped: stoppedOnRequest(), spawnError, capacity: output.capacity, killedBy: result.killedBy,
        failed: output.failed, code: result.code, outOfScope: Boolean(outOfScope?.length), refused: refused.length > 0,
        hasResult, approvalBlocked, handedBack: artifacts ? roleResult?.source === 'finish-role' : undefined,
      });
      const detail = hungUp ?? (reason === 'no-result' ? lastWords(finalAnswer) : reason === 'unconfirmed' ? failedDetail : reason !== 'error' ? undefined
        : nativeFail ?? result.detail ?? (result.killedBy ? `signal ${result.killedBy}`
          : result.outcome === 'unknown' ? 'The provider ended the turn without confirming its outcome.'
            : result.outcome === 'interrupted' ? 'The provider interrupted the turn without a stop request.' : undefined));
      const legacyDecision = !send.conversation && !roleResult && hasDecisionHeading(finalAnswer);
      const needsDecision = roleResult ? artifacts.roleNeedsDecision(roleResult) : legacyDecision || null;
      let codeState = null;
      if (memoryRun && roleResult?.source === 'finish-role') {
        try { codeState = (await artifacts.readRoleCheckState(roleFolder, roleResult))?.fingerprint ?? null; } catch { /* Missing evidence remains unknown. */ }
      }
      const resultSource = roleResult?.source ?? (legacyDecision ? 'legacy-heading' : 'final-text');
      if (needsDecision) detached?.needsDecision?.();
      const findings = resultSource === 'finish-role' ? roleResult.findings : undefined;
      const checks = roleResult ? artifacts.roleChecks(roleResult) : null;
      const header = `${new Date().toISOString().slice(0, 16).replace('T', ' ')} · ${options.title} · ${options.agent} ${route.model} · session ${resumeSession || output.sessionId || 'unreported'}`;
      const bookkeeping = await recordTeam({ answer: finalAnswer, findings, header });
      if (!team) { try { teams.recordFindings(options, findings ?? finalAnswer, header); } catch {} }
      const scope = scopeReport(checking, changed, outOfScope, attributable, teamIsGit);
      const audit = changed && !options.readOnly ? changeAudit(before, after, changed, options) : null;
      const exitCode = Number.isInteger(result.code) ? (result.code === 0 && unconfirmed ? 1 : result.code) : result.killedBy ? 128 + (signals[result.killedBy] || 1) : 1;
      finishMemory({ result: roleResult, answer: finalAnswer, reason, needsDecision, detail, stoppedBy, changed }, codeState, attributable ? change : null, exitCode);
      const measured = usage(), { outputTokens, activeMs } = measured;
      const rate = outputTokens !== null && activeMs > 0 ? { outputTokens, activeMs } : null;
      const stopFailure = stopFailureFor(reason);
      const endStoppedBy = reason === 'killed' && stoppedBy ? stoppedBy : undefined;
      const ownerMention = detectOwnerMention(finalAnswer);
      const refusal = reason === 'permission' ? refused[0]?.reason : undefined;
      const endedAt = Date.now();
      stepTracker?.flush(endedAt);
      if (!endSent) send(reportChangedFiles({ type: 'dispatch-end', id, ...route, ...billing(), exitCode, reason, ...measured,
        ...(stopFailure && { treeStopFailure: stopFailure }),
        ...(endStoppedBy && { stoppedBy: endStoppedBy }), ...(detail && { detail }),
        verdict: routeCheck(), ...(needsDecision && { needsDecision: true }),
        ...(ownerMention && { mentionsOwner: true, ownerMentionExcerpt: ownerMention.excerpt }),
        ...(ssh && endAnswer(finalAnswer)),
        ...(outOfScope && !options.readOnly ? { outOfScopeCount: outOfScope.length } : {}),
        ...(outOfScope?.length ? { outOfScope: outOfScope.slice(0, 50) } : {}),
        ...(refused.length && { refused }), ...(refusal && { refusal }), ...(checks && reason !== 'permission' && { checks }),
        endedAt },
      attributable ? null : changed));
      endSent = true;
      ended({ exitCode, reason, rate, scope, bookkeeping, restore: scopeRestoreReport, needsDecision, resultSource,
        routing: worker.brokerMethod && !unconfirmed ? routeCheck() : null, treeStopFailure: stopFailure, stoppedBy: endStoppedBy, detail, audit, afterGit });
      await new Promise((resolve, reject) => {
        if (log.closed) return resolve();
        log.once('close', resolve); log.once('error', reject); log.end();
      });
      return exitCode;
    };
    const sshRoomImages = ssh && env.AGENTRIX_ROOM_IMAGES_FILE ? readSshRoomImages(env.AGENTRIX_ROOM_IMAGES_FILE) : null;
    if (sshRoomImages) {
      stagedImageFiles.add(sshRoomImages.manifestFile);
      trackStagedImages(sshRoomImages.imageFiles, 'images');
    }
    const roomImages = roleFolder && runId(env.AGENTRIX_ROOM_OWNER_MESSAGE_ID) && !ssh
      ? await mem.roomImages(roleFolder) : undefined;
    let initialRoomImages = roomImages, initialImageRefs;
    if (sshRoomImages?.imageFiles) {
      if (!usesAppServer && !sshRuntime) throw Object.assign(new Error('Invalid room attachments'), { code: 'invalid_images' });
      initialRoomImages = loadRoomImageFiles(sshRoomImages.imageFiles, { asDataUrl: Boolean(sshRuntime) });
    } else if (sshRoomImages?.brokerImageRef) {
      if (worker.brokerMethod !== 'claude-sdk.run') throw Object.assign(new Error('Invalid room attachments'), { code: 'invalid_images' });
      initialImageRefs = [sshRoomImages.brokerImageRef];
    }
    let result;
    for (;;) {
      detached?.activity?.({}, true);
      workerProcess = null; brokerExited = false; brokerDone = false; nativeTurn = null; nativeState = null; wakeNative = null;
      nativeTerminalReason = undefined; nativeFail = null; nativeStartupCode = null;
      handedBackEarly = false;
      const effective = { ...options, ...(resumeSession && { resume: resumeSession }) };
      if (resumeSession) {
        const nextOutput = workerOutput();
        const nextRollout = usesAppServer ? new CodexRollout(env.CODEX_HOME || path.join(homedir(), '.codex'), nextOutput) : null;
        if (usesAppServer) await nextRollout.prepare(resumeSession);
        await readInbox();
        if (noResume || killed || spawnError) break;
        completedUsage = usage(); output = nextOutput; rollout?.close(); rollout = nextRollout;
        resumeControlIds = deferredControlIds.splice(0); resumeInputId = null;
        const pendingImages = resumeControlIds.flatMap(cid => controlImages.get(cid) || []);
        const pendingRefs = resumeControlIds.map(cid => controlImageRefs.get(cid)).filter(Boolean);
        resumeImages = pendingImages.length ? pendingImages : undefined;
        resumeImageRefs = pendingRefs.length ? pendingRefs : undefined;
        for (const id of resumeControlIds) retriedControls.add(id);
        segmentConfirmed = false; segmentStopped = false; stoppedBy = null; exited = false;
        drained = new Promise(resolve => { drain = resolve; });
        const codeState = memory?.reader ? readCodeFingerprint(options.cwd, env, memory.gitRoot) : null;
        const memoryContext = taskId && memory?.reader
          ? mem.dispatchMemoryContext(memory, id, taskId, options, taskBrief, notice, codeState, recordRunFact) : '';
        const queued = messages.splice(0), ownerText = queued.filter((_, i) => !internalControls.has(resumeControlIds[i])).join('\n\n');
        const additions = queued.map((text, i) => nonOwnerControls.has(resumeControlIds[i]) ? text : `The owner says: ${text}`).join('\n\n');
        const resumed = options.language ? options : { ...options, language: reportLanguage(ownerText, options.roleCard) };
        sections = briefSections(resumed, Buffer.from(additions + '\n\nGo on with the current task.'), team,
          { id, repo, before: checking ? before : undefined, memoryContext, env, git: teamIsGit });
        brief = joinBrief(sections);
      }
      const claude = worker.brokerMethod === 'claude-sdk.run';
      if (controlClient || usesAppServer || sshRuntime) {
        // Only main's answer starts the role (features/resources/role-starts.cjs); an older main refuses the request, which is one too.
        // A Codex role whose main went away asks again once it is back; startTimer runs until main says that the role waits.
        if (controlClient && !ssh && !stoppedOnRequest()) {
          const since = Date.now();
          await new Promise(resolve => {
            wakeNative = resolve;
            const limit = () => {
              clearTimeout(startTimer);
              startTimer = setTimeout(() => {
                hungUp = `Agentrix ${controlClient.connected ? 'did not answer' : 'was closed'} before there was room, so this role was not started.`;
                segmentStopped = true; resolve();
              }, roomTimeout);
            };
            askRoom = async () => {
              limit();
              try { await controlClient.request('resources.hold', { since }); }
              catch (error) {
                if (!askRoom) return;
                if (usesAppServer && error.message === 'control_disconnected') {
                  if (startTimer) signal('waiting', { kind: 'resources', reason: 'memory',
                    message: 'waiting for Agentrix. The role starts by itself when there is room; do not start it again.' });
                  return limit();
                }
              }
              resolve();
            };
            void askRoom();
          });
          clearTimeout(startTimer); askRoom = wakeNative = null; detached?.waited?.();
          if (stoppedOnRequest()) { result = { code: 1, killedBy: 'SIGTERM' }; break; }
        }
        // Stagger later Claude roles in a batch so the first writes the shared prompt cache.
        if (claude && !resumeSession && options.staggerMs > 0 && !stoppedOnRequest()) await new Promise(resolve => {
          const timer = setTimeout(wakeNative = () => { clearTimeout(timer); wakeNative = null; resolve(); }, options.staggerMs);
        });
        if (stoppedOnRequest()) throw new Error('Dispatch interrupted before launch');
        if (!started) stage('spawn_agent', { mode: usesAppServer ? 'native' : sshRuntime ? 'ssh' : 'broker', agent: options.agent });
        const readOnly = roleReadOnly();
        const spec = { owner: 'dispatch', projectId: bootstrap?.projectId || id, terminalId: bootstrap?.projectId || id, runtimeSessionId: id, runId: id,
          cwd: options.cwd, worktree: options.cwd, model: options.model, effort: options.effort, fast: options.fast,
          readOnly, allow: options.allow, env: workerEnv, roleServer,
          providerSessionId: effective.resume || null };
        const completion = new Promise(resolve => { settleNative = resolve; });
        if (usesAppServer) {
          spec.observeProtocol = codexActivity(evidence => detached?.activity?.(evidence), () => nativeTurn);
          codexAccountKey = controlClient?.accountKey || null;
          // Runtime launches synchronously; tests injecting only `launch` pass `locate`.
          const codex = resolveExecutable === executable ? await locate(env) : null;
          // A bare `codex` would find the shim folder again: no Codex outside it is a start failure.
          const missing = resolveExecutable === executable && !codex && notFound('Codex');
          const found = async () => { if (missing) throw missing; return 'codex'; };
          activeRuntime = require(path.join(runtime, 'features/codex-app-server/index.cjs')).createCodexRuntime({
            accountKey: codexAccountKey || undefined, resolveExecutable: found, appServerArgs: commandOf(effective, Boolean(labMeter)),
            onTreeStopFailure: error => { if (stoppedOnRequest()) recordTreeStopFailure(error); },
            // The hook a role's thread runs before each command (process-guard.cjs); a read-only role asks no approval.
            ...(!bundled && { processGuard: { command: process.execPath, args: [__filename, 'guard-command'] } }),
            onGuardUnavailable: reason => notice('process_guard_off', reason),
            spawnProcess: (_file, args, spawnOptions) => {
              const command = resolveExecutable('codex', args, env, codex);
              if (!started) workerStartedAt = Date.now();
              return trackWorker(launch(command.file, command.args, spawnOptions));
            },
          }).create(spec, acceptNative);
          if (effective.resume) await rollout.prepare(effective.resume);
          try { if (effective.resume) await activeRuntime.resume(); else await activeRuntime.start(); }
          catch (error) {
            await activeRuntime.close(); activeRuntime = null; controlClient?.close(); controlClient = null;
            const stage = ['resolve_executable', 'spawn', 'initialize', 'capability_probe', 'thread_start', 'thread_resume']
              .includes(error.stage) ? error.stage : 'startup';
            const category = error.category && /^(?:rpc_-\d+|request_failed|unexpected_success)$/.test(error.category) ? error.category
              : Number.isInteger(error.code) ? `rpc_${error.code}`
              : ['ENOENT', 'EACCES', 'EPERM', 'EINVAL', 'codex_cli_required', 'rpc_timeout', 'process_failed', 'process_exited', 'disconnected',
                'frame_limit', 'write_failed', 'invalid_response', 'invalid_json', 'invalid_frame', 'invalid_payload', 'truncated_frame', 'sandbox_mismatch',
                'approval_policy_mismatch', 'invalid_thread', 'thread_in_use', 'unsupported_codex_capabilities',
                'unsupported_codex_version'].includes(error.code || error.message) ? error.code || error.message : 'runtime_failed';
            const detail = missing || ['sandbox_mismatch', 'approval_policy_mismatch'].includes(category) ? `：${(missing || error).message}` : '';
            throw new Error(`Codex app-server startup failed (${stage}/${category})${detail}`);
          }
          child = { pid: activeRuntime.pid, exitCode: null };
          const read = activeRuntime.readLimits().catch(error => {
            if (pendingLimits === read && error.message !== 'account_changed') reportAccount(null);
          }).finally(() => {
            if (pendingLimits === read) pendingLimits = null;
          });
          pendingLimits = read;
          rollout.watch();
          const receipt = await activeRuntime.send({ clientMessageId: randomUUID(), text: brief.toString('utf8'),
            images: resumeSession ? (resumeImages ?? options.images) : initialRoomImages ?? options.images });
          if (receipt.status !== 'delivered') throw new Error('native_input_' + receipt.status);
          result = await completion;
        } else if (sshRuntime) {
          // The SSH installer puts each helper digest under the private ssh-dispatch state directory.
          const dataDir = path.dirname(__dirname);
          const { notes, roleTools } = shims.terminalFacets()[options.agent];
          activeRuntime = require(path.join(runtime, 'features/agy-acp/index.cjs')).createAgyRuntime({ dataDir, onTreeStopFailure: recordTreeStopFailure,
            ...(resolveExecutable !== executable && { resolveExecutable: () => options.agent }),
            spawnProcess: (file, args, spawnOptions) => {
              const command = resolveExecutable(options.agent, args, spawnOptions.env, file);
              workerStartedAt ??= Date.now();
              return trackWorker(launch(command.file, command.args, spawnOptions));
            },
          // As the server's lead does, on the server's agy sign-in in agy's own data folder.
          }).create({ ...spec, decidePermission: () => null, serverDataFolder: true,
            ...notes.startup('Follow the role brief and use the Agentrix role tools to report your result.').config,
            ...(roleServer && roleTools.config(roleServer)) }, acceptNative);
          nativeBilling = 'subscription';
          // A failed start says the sentence the server's lead would.
          try { await activeRuntime[effective.resume ? 'resume' : 'start'](); }
          catch (error) {
            await activeRuntime.close(); activeRuntime = null;
            throw Object.assign(new Error(require(path.join(runtime, 'features/agy-acp/messages.cjs')).startupMessage(error,
              { kind: 'ssh', providerSessionId: effective.resume || null })), { code: error.code });
          }
          child = { pid: activeRuntime.pid, exitCode: null };
          const segmentImages = resumeSession ? resumeImages : initialRoomImages;
          const receipt = await activeRuntime.send({ clientMessageId: randomUUID(), text: brief.toString('utf8'),
            ...(segmentImages?.length && { images: segmentImages }) });
          if (receipt.status === 'rejected') {
            if (segmentImages?.length) {
              const code = receipt.reason?.includes('没有提供图片输入') ? 'image_unsupported' : 'image_rejected';
              throw Object.assign(new Error(receipt.reason || '这个角色收不了图片：当前会话拒绝了附件。'), { code });
            }
            throw new Error('native_input_rejected');
          }
          result = await completion;
        } else {
          nativeBilling = 'api';
          activeRuntime = { send: async input => {
            const receipt = await controlClient.request('control.deliver', { messageId: input.clientMessageId, type: 'intervene', text: input.text,
              ...(input.internal === true && { internal: true }),
              ...(input.images?.length && { images: input.images }), ...(input.imageRef && { imageRef: input.imageRef }) });
            return typeof receipt === 'string' ? { status: receipt } : receipt;
          },
            interrupt: () => controlClient.request('control.deliver', { messageId: randomUUID(), type: 'stop' }), close() {} };
          child = { pid: 'broker', exitCode: null };
          if (!started) workerStartedAt = Date.now();
          if (!started) startTimer = setTimeout(() => {
            failed(`session not reported within ${startTimeout / 1000} s`, null, 'timeout');
            stop('SIGTERM', false);
            const client = controlClient;
            setTimeout(() => client?.close(), EXIT_SETTLE).unref?.();
          }, startTimeout);
          const segmentImages = resumeSession ? resumeImages : initialRoomImages;
          const segmentImageRefs = resumeSession ? resumeImageRefs : initialImageRefs;
          const prompt = claude ? sections.body : brief;
          const remote = controlClient.request(worker.brokerMethod, { prompt: prompt.toString('utf8'), model: options.model, effort: options.effort,
            ...(claude && { systemPrefix: sections.prefix }),
            fast: options.fast, resume: effective.resume || null, out: options.out, permission: options.permission,
            ...(segmentImages?.length && { images: segmentImages }),
            ...(segmentImageRefs?.length && { imageRefs: segmentImageRefs }),
            ...(roleFolder && { roleResultFolder: roleFolder }) }).then(value => {
            brokerDone = true;
            nativeRunning = false;
            wakeNative?.();
            if (!started && value?.status !== 'completed') stage('broker_error', { status: value?.status || 'none' });
            const detail = value?.status === 'completed' ? undefined : noteFail(value?.detail || value?.reason);
            const result = { code: value?.status === 'completed' ? 0 : 1, outcome: value?.status || 'failed',
              killedBy: value?.status === 'interrupted' && stoppedOnRequest() ? 'SIGTERM' : null, ...(detail && { detail }) };
            settleNative?.(result); return result;
          }).catch(error => {
            brokerDone = true; nativeRunning = false; wakeNative?.();
            stage('broker_error', { code: error?.code, message: error?.message });
            if (!started) {
              if (!nativeStartupCode && ROOM_IMAGE_CODES.has(error?.code)) nativeStartupCode = error.code;
              const message = ROOM_IMAGE_CODES.has(error?.code) ? error.reason || error.message : error?.message;
              if (!nativeStartupFailure && message) nativeStartupFailure = diagnosticLine(message);
            }
            const raw = error?.code === 'run_failed' && error?.reason ? error.reason
              : typeof error?.code === 'string' && error.code ? error.code : error?.reason || error?.message;
            const detail = noteFail(raw);
            const failed = { code: 1, killedBy: stoppedOnRequest() ? 'SIGTERM' : null, ...(detail && { detail }) };
            settleNative?.(failed); return failed;
          });
          void remote.then(() => clearTimeout(startTimer));
          result = await Promise.race([completion, remote]);
          activeRuntime.finished = remote;
        }
        const waitForNativeIdle = () => new Promise(resolve => {
          if (nativeRunning || !brokerActive() || !['running', 'waiting'].includes(nativeState)) { resolve(); return; }
          let done = false;
          const wake = () => { if (!done) { done = true; wakeNative = null; resolve(); } };
          wakeNative = wake;
          settleNative = value => { result = value; wake(); };
          void activeRuntime.finished.then(wake, wake);
        });
        const finishBroker = async allow => {
          const next = new Promise(resolve => { settleNative = resolve; });
          const receipt = await controlClient.request('control.finish', allow ? {} : { allowContinuation: false })
            .catch(() => ({ status: 'unknown' }));
          continuedDeniedTurn ||= receipt?.continued === true;
          // A queued finish may settle at idle or leave another turn to acknowledge.
          if (receipt?.status !== 'queued' && !nativeRunning) return false;
          const following = await Promise.race([next, activeRuntime.finished]);
          if (brokerDone) return false;
          result = following;
          return true;
        };
        for (;;) {
          if (nativeRunning) {
            result = await new Promise(resolve => { settleNative = resolve; });
            continue;
          }
          const allowContinuation = !continuedDeniedTurn && (result.code === 0 || worker.recoversDeniedTurn && nativeTurn && !result.killedBy);
          if (sshRuntime && roleDenial && roleFolder && !segmentStopped && !killed && allowContinuation) {
            await readInbox(false); await inboxRead;
            if (!nativeRunning && !segmentStopped && !killed) {
              const saved = await artifacts.readRoleResultFile(roleFolder, id).catch(() => true);
              if (saved?.source !== 'finish-role' && saved !== true && !nativeRunning && !segmentStopped && !killed) {
                continuedDeniedTurn = true;
                const denied = roleDenial, next = new Promise(resolve => { settleNative = resolve; });
                const text = `Agentrix denied this operation: ${denied.action} (${denied.reason}). ${workers.refusalHint(denied.reason)}Skip it and call finish_role with your result.`;
                const receipt = await activeRuntime.send({ clientMessageId: randomUUID(), text });
                if (receipt.status !== 'rejected') { result = await next; continue; }
              }
            }
          }
          if (brokerActive() && ['running', 'waiting'].includes(nativeState)) {
            await readInbox(false);
            if (nativeRunning) continue;
            if (brokerActive() && ['running', 'waiting'].includes(nativeState)) { await waitForNativeIdle(); continue; }
          }
          let finishSent = false;
          if (brokerActive() && worker.recoversDeniedTurn && roleDenial && roleFolder && allowContinuation) {
            await readInbox(false);
            if (nativeRunning) continue;
            if (brokerActive() && roleDenial && allowContinuation) {
              if (await finishBroker(true)) continue;
              finishSent = true;
            }
          }
          await readInbox(true); await inboxRead;
          if (nativeRunning || brokerActive() && ['running', 'waiting'].includes(nativeState)) continue;
          if (!finishSent && brokerActive() && await finishBroker(allowContinuation)) continue;
          break;
        }
        if (usesAppServer) { await rollout.pending; await rollout.read({ force: true }); }
        confirm(true);
        if (typeof output.result === 'string') fs.writeFileSync(options.out, output.result, { mode: 0o600 });
        const remoteResult = await activeRuntime.finished;
        if (remoteResult?.code) result = remoteResult;
        const early = handedBackEarly && stoppingRuntime !== activeRuntime;
        if (usesAppServer && started && stoppingRuntime !== activeRuntime && !early) {
          finishingCodex = activeRuntime;
          // A short turn can end while the quota reply or its account read is still in flight.
          await waitForAccountReport();
          await inboxRead;
        }
        if ((result.code === 0 || segmentStopped) && !killed && !noResume) queueUnreadControls();
        // The end goes out first; the run's finally closes the interrupted Codex before the helper exits.
        if (early && !messages.length && !killed) { finishingCodex = activeRuntime; child.exitCode = 0; rollout?.close(); break; }
        await activeRuntime.close(); activeRuntime = null; child.exitCode = result.code; rollout?.close();
        finishingCodex = null;
        if (!started) failed(nativeStartupFailure || 'worker ended without execution evidence', 1, nativeStartupCode || 'unconfirmed');
        if (messages.length && (result.code === 0 || segmentStopped) && !killed && !noResume && !spawnError && output.sessionId) {
          const { changed, outOfScope } = inspectScope();
          if (teamIsGit && checking && (changed === null || outOfScope.length && exclusiveScope())) break;
          resumeSession = output.sessionId; controlClient?.close(); controlClient = null;
          // The rejected correction is known not to have executed; resume only that input, on the same billing path.
          if (!sshRuntime) {
            await new Promise(resolve => setTimeout(resolve, 20)); await openControl();
            if (!controlClient && !usesAppServer) throw new Error('native_resume_control_unavailable');
          }
          signal('resume', { state: 'resuming', message: 'native worker ended before correction' });
          continue;
        }
        break;
      }
      const segmentImages = resumeSession ? resumeImages : roomImages;
      const stdinPayload = segmentImages?.length ? claudeStreamInput(brief, segmentImages) : brief;
      if (segmentImages?.length) effective.inputFormat = 'stream-json';
      if (!resumeSession) signal('transport', { path: 'claude-cli', reason: `Agentrix control unavailable (${controlFailure || 'control/disconnected'})` });
      const claudeFile = resolveExecutable === executable ? await findClaude(env) : null;
      if (resolveExecutable === executable && !claudeFile) throw notFound('Claude Code');
      if (roleServer && !roleConfig) {
        roleConfig = path.join(roleFolder, 'role-mcp.json');
        await fs.promises.writeFile(roleConfig, JSON.stringify(worker.resultServer(roleServer)), { flag: 'wx', mode: 0o600 });
      }
      const command = resolveExecutable(options.agent, commandOf({ ...effective, roleConfig, roleToolNames: roleServer?.toolNames }, true), env, claudeFile);

      if (killed) throw new Error('Dispatch interrupted before launch');
      if (!started) { workerStartedAt = Date.now(); stage('spawn_agent', { mode: 'cli', agent: options.agent, bin: path.basename(command.file) }); }
      workerEnv = worker.cliEnvironment(workerEnv);
      child = trackWorker(launch(command.file, command.args, { cwd: options.cwd, env: workerEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        detached: process.platform !== 'win32' }));
      if (killed) stop('SIGTERM');
      if (!resumeSession) log.on('error', error => { spawnError = error; stop('SIGTERM', false); });
      startTimer = setTimeout(() => {
        if (started) spawnError = new Error('Resumed session not reported within 30 s');
        else failed('session not reported within 30 s', null, 'timeout');
        stop('SIGTERM', false);
      }, startTimeout);
      const segmentOutput = output, segmentDrain = drained, stderr = fails.stderrCollector();
      // A CLI that ends before its session leaves only its exit status and last stderr lines.
      const unconfirmedExit = (exitCode, signal) => output.capacity ? 'at capacity'
        : fails.startupDetail({ message: 'worker exited without a confirmed session' }, { stderr: stderr.text(), exitCode, signal });
      child.once('exit', (code, signal) => {
        exited = true; clearTimeout(startTimer); rollout?.close();
        if (segmentConfirmed) return;
        // Drain remaining pipe output briefly before deciding unconfirmed exit.
        void Promise.race([segmentDrain, new Promise(resolve => setTimeout(resolve, EXIT_SETTLE))]).then(async () => {
          if (output !== segmentOutput || segmentConfirmed || unconfirmed) return;
          confirm(true);
          if (!started) failed(unconfirmedExit(code, signal), code === 0 ? 1 : code);
        });
      });
      const flushOutput = readWorkerOutput(child, log, output, stderr.push);
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') spawnError = error; });
      child.stdin.end(stdinPayload);
      child.once('error', error => { spawnError = error; });
      result = await waitForWorkerClose(child);
      flushOutput();
      rollout?.close();
      confirm(true); drain();
      clearTimeout(startTimer); await treeStop;
      if (!started) {
        const why = spawnError?.message || unconfirmedExit(result.code, result.killedBy);
        stage('cli_error', { exit: result.code, message: why });
        failed(why, result.code === 0 ? 1 : result.code, spawnError ? 'spawn' : 'unconfirmed');
      }
      if (resumeSession && !segmentConfirmed) { spawnError ||= new Error('Resumed worker exited without a confirmed session'); result.code = result.code || 1; }
      if (resumeSession && spawnError) signal('resume', { state: 'failed', message: oneLine(spawnError.message) });
      if (output.result !== null && output.result !== undefined) fs.writeFileSync(options.out, output.result, { mode: 0o600 });
      // Only a successful continuation has consumed its brief; a confirmed launch is delivery alone.
      if (result.code === 0 && segmentConfirmed && (output.completed || typeof output.result === 'string' && output.result.trim())) {
        for (const id of resumeControlIds) recordReceipt(id, 'consumed');
      }
      await readInbox(!messages.length);
      if (!messages.length || killed || noResume || unconfirmed || spawnError) break;
      if (teamIsGit && checking) {
        const { changed, outOfScope } = inspectScope();
        if (changed === null || outOfScope.length && exclusiveScope()) break;
      }
      resumeSession = output.sessionId;
    }
    ending = true;
    roomRole?.close();
    if (inbox) { await inbox.close(); await readInbox(); }
    inboxWatch?.close(); clearInterval(inboxTimer); clearTimeout(inboxRetry); clearTimeout(rateTimer); clearTimeout(controlRetry);
    return await finalize(result);
  } catch (error) {
    const refusal = !ssh && mem.MEMORY_ADMISSION_FAILURES.get(error.code);
    if (refusal) {
      failed(refusal, 1, error.code);
      return 1;
    }
    const failCode = ROOM_IMAGE_CODES.has(error?.code) ? error.code : null;
    if (finalize && child) {
      ending = true;
      roomRole?.close();
      spawnError ||= error;
      notice('runtime_failed', oneLine(error.message));
      try { stop('SIGTERM', false); await treeStop; await activeRuntime?.finished; } catch {}
      if (inbox) try { await inbox.close(); await readInbox(); } catch {}
      if (!started) failed(error.message, 1, failCode || 'runtime');
      // A finalization that itself failed is not run again: its writes and its end are made once.
      if (finalizing) notice('finalization_failed', oneLine(error.message));
      else try { return await finalize({ code: 1, killedBy: killed || segmentStopped ? 'SIGTERM' : null }); }
      catch (failure) { notice('finalization_failed', oneLine(failure.message)); }
    }
    failed(error.message, 1, failCode || (options ? 'runtime' : 'admission'));
    if (child?.pid) stop('SIGTERM', false);
    if (options) {
      const reason = unconfirmed ? 'unconfirmed' : stoppedOnRequest() ? 'killed' : 'error';
      const stopFailure = stopFailureFor(reason);
      const endStoppedBy = reason === 'killed' && stoppedBy ? stoppedBy : undefined;
      const bookkeeping = await recordTeam({ answer: '', header: '' });
      const detail = hungUp ?? oneLine(error?.message).slice(0, 300);
      finishMemory({ answer: '', reason, detail, stoppedBy: endStoppedBy }, null, null, 1);
      const endedAt = Date.now();
      stepTracker?.flush(endedAt);
      if (!endSent) send({ type: 'dispatch-end', id, ...output.routing(), exitCode: 1, reason, ...(detail && { detail }), ...usage(),
        ...(stopFailure && { treeStopFailure: stopFailure }),
        ...(endStoppedBy && { stoppedBy: endStoppedBy }),
        verdict: routeCheck(), ...(refused.length && { refused }), endedAt });
      endSent = true;
      ended({ exitCode: 1, reason, bookkeeping, treeStopFailure: stopFailure, stoppedBy: endStoppedBy, detail });
    }
    return 1;
  } finally {
    ending = true;
    stepTracker?.dispose();
    roomRole?.close();
    boardWatch?.close();
    inboxWatch?.close();
    rollout?.close();
    clearTimeout(startTimer); clearTimeout(inboxRetry); clearTimeout(rateTimer); clearTimeout(controlRetry);
    clearInterval(inboxTimer);
    await inboxRead; await treeStop;
    try { rejectDeferredControls(); } catch { notice('deferred_control_unavailable'); }
    clearTimeout(forceTimer);
    await rollout?.pending;
    // A runtime that fails to close still has the run's seat released and its listeners removed below.
    try { await activeRuntime?.close(); } catch (error) { notice('runtime_failed', oneLine(error?.message)); }
    finally {
      const exitUnconfirmed = (workerProcess?.pid && workerProcess.exitCode == null && workerProcess.signalCode == null && !exited)
        || (!workerProcess && treeStopError);
      if (exitUnconfirmed) detached?.deferArtifactSettlement?.();
      else if (localArtifacts) await fs.promises.rm(localArtifacts.folder, { recursive: true, force: true }).catch(() => {});
      controlClient?.close();
      cleanupStagedImages();
      if (!treeStopError && !nativeStopUnconfirmed && !exitUnconfirmed && (workerProcess?.pid || brokerExited || !child)) detached?.executionExited?.();
      try { memory?.close?.(); } catch { notice('memory_write_unavailable', 'close'); }
    }
    if (detached && team) detached.releaseTeam = () => team.release(id);
    else team?.release(id);
    process.removeListener('SIGINT', onInterrupt); process.removeListener('SIGTERM', onTerminate); process.removeListener('SIGHUP', onHangup);
    log?.destroy();
  }
}

module.exports = { get PLAIN_REPLIES() { return roleDef.reportRules('en'); }, HANDING_BACK_SECTION, TASK_HANDBACK, argumentsOf, commandOf, claudeStreamInput, briefOf, briefSections,
  recordFindings: (...args) => teams.recordFindings(...args), WorkerOutput, CodexRollout, workerInput,
  runtimeFiles, dispatchCompanions, readSshRoomImages, loadRoomImageFiles,
  dispatchEvent, detachedEnd, endReason, renderDispatchLine, renderDispatchStart, loweredText,
  run, startDetached, runDetached, waitDetached, detachedRuns, readDetachedRun, locateCodex, locateClaude, executable, validateSmallScope, seatUnavailable, RATE_INTERVAL,
  openDispatchMemory, readCodeFingerprint, startMemoryRun, createStepTracker, compileCacheDir };
if (require.main === module) {
  run(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    console.error('[dispatch] ' + oneLine(error.message));
    process.exitCode = 1;
  });
}
