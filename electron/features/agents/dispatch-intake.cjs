const { acceptDispatch, admitDispatch, dispatchDirectory, dispatchKeyId, roomMessageOf, readEnvelope, WIRE_FIELDS } = require('./dispatch-events.cjs');
const { DispatchInbox } = require('./dispatch-inbox.cjs');
const { ownerDecisionsOf } = require('../../app/owner-decisions.cjs');
const { processAlive, runLiveness } = require('../team/run-liveness.cjs');
const { runReceipts } = require('../team/team.cjs');
const { workerOf } = require('../cli-adapters/workers.cjs');
const { leadDiscussion, listCutOffBatch, readLeadRoles, readLeadRolesSync, roleAnswerRead } = require('./lead-runs.cjs');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const DISPATCH_EVENTS = ['dispatch-declared', 'dispatch-notice', 'dispatch-start', 'dispatch-routing', 'dispatch-rate', 'dispatch-steps', 'dispatch-end',
  'dispatch-receipt', 'dispatch-input', 'room-message'];
const SCHEDULED_CALL_EVENTS = new Set(['dispatch-rate', 'dispatch-receipt', 'dispatch-input', 'dispatch-notice']);
const RECEIPT_FORMAT = 'agentrix.detached-run';
const RECEIPT_TYPES = { started: 'dispatch.started', waiting: 'dispatch.waiting', startFailed: 'dispatch.start-failed', ended: 'dispatch.ended' };
const RECEIPT_CACHE_LIMIT = 128;
const receiptCache = new Map();
const ROLE_NOTICE_TIMEOUT = 30000;
// What a run's end says when its SSH channel went away: the words the server's helper records for the same end (integration/dispatch.cjs onHangup).
const CONNECTION_GONE = 'SSH 连接已断开，角色已在远端结束。';
// When this start of the app began: a role's failure that ended before it is no longer its member's state (agent-calls.cjs `earlier`).
const APP_STARTED_AT = Date.now() - process.uptime() * 1000;
const UUID_RE = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const needsRoomCheck = event => event?.needsDecision === true || event?.filesChangedCount > 0;
const SSH_MAX_IMAGES = 4;
const SSH_MAX_RAW_BYTES = 4 * 1024 * 1024;
const SSH_MAX_DATA_URL_BYTES = 5_600_000;
const SSH_IMAGE_CHUNK_BYTES = 256 * 1024;
const SSH_IMAGE_PREFIX = /^data:image\/(png|jpeg|webp);base64,/;
const SSH_IMAGE_EXT = Object.freeze({ png: 'png', jpeg: 'jpg', webp: 'webp' });
const BROKER_MAX_ENTRIES = 32;
const BROKER_MAX_BYTES = 32 * 1024 * 1024;
const BROKER_LAUNCH_TTL_MS = 120_000;
const BROKER_INTERVENE_TTL_MS = 10 * 60_000;

const codedError = (code, message) => Object.assign(new Error(message), { code });
// Windows paths differ only in case for the same folder (c:\repo and C:\repo).
const samePath = (a, b) => process.platform === 'win32'
  ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

function imageMagicMatches(subtype, data) {
  if (subtype === 'png') {
    return data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
      && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a;
  }
  if (subtype === 'jpeg') return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (subtype === 'webp') return data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}

function parseSshImages(images) {
  if (!Array.isArray(images) || !images.length) return [];
  if (images.length > SSH_MAX_IMAGES) throw codedError('too_many_images', '远程项目的角色每次最多发送 4 张图片。');
  let totalUrlBytes = 0, totalRawBytes = 0;
  const parsed = [];
  for (const image of images) {
    if (typeof image !== 'string') throw codedError('unsupported_image_type', '只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    const head = SSH_IMAGE_PREFIX.exec(image);
    if (!head) throw codedError('unsupported_image_type', '只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    totalUrlBytes += image.length;
    if (totalUrlBytes > SSH_MAX_DATA_URL_BYTES) throw codedError('images_too_large', '远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。');
    const body = image.slice(head[0].length);
    if (!body || !/^[A-Za-z0-9+/=]+$/.test(body)) throw codedError('unsupported_image_type', '只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    const data = Buffer.from(body, 'base64');
    if (!data.length || !imageMagicMatches(head[1], data)) throw codedError('unsupported_image_type', '只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    totalRawBytes += data.length;
    if (totalRawBytes > SSH_MAX_RAW_BYTES) throw codedError('images_too_large', '远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。');
    parsed.push({ dataUrl: image, extension: SSH_IMAGE_EXT[head[1]], data });
  }
  return parsed;
}

// Bounded local stash for SSH Claude role images: keyed strictly by (terminalId, runId, refId) so the local SDK broker
// reads them directly and sends them once over claude-input without round-tripping through the SSH worker's temp folder.
function createBrokerImageStash(now = Date.now) {
  const panes = new Map();
  const keyOf = (runId, refId) => `${runId}:${refId}`;
  function sweep(terminalId) {
    const pane = panes.get(terminalId);
    if (!pane) return null;
    const current = now();
    for (const [key, item] of pane) if (item.expiresAt <= current) pane.delete(key);
    if (!pane.size) { panes.delete(terminalId); return null; }
    return pane;
  }
  function stash(terminalId, runId, refId, images, { kind = 'launch' } = {}) {
    if (typeof terminalId !== 'string' || !terminalId || !UUID_RE.test(runId) || !UUID_RE.test(refId)) {
      throw codedError('invalid_broker_image_ref', '图片附件已过期或不可用，请重新发送。');
    }
    const parsed = parseSshImages(images);
    if (!parsed.length) return false;
    const pane = sweep(terminalId) ?? new Map();
    const key = keyOf(runId, refId), bytes = parsed.reduce((sum, item) => sum + item.dataUrl.length, 0);
    let count = 0, used = 0;
    for (const [existingKey, item] of pane) {
      if (existingKey === key) continue;
      count++; used += item.bytes;
    }
    if (count + 1 > BROKER_MAX_ENTRIES || used + bytes > BROKER_MAX_BYTES) {
      throw codedError('broker_quota_exceeded', '图片暂存已达上限，请稍后再试。');
    }
    const ttl = kind === 'intervene' ? BROKER_INTERVENE_TTL_MS : BROKER_LAUNCH_TTL_MS;
    pane.set(key, { runId, refId, images: parsed.map(item => item.dataUrl), bytes, expiresAt: now() + ttl });
    panes.set(terminalId, pane);
    return true;
  }
  function resolve(run, refs) {
    const terminalId = typeof run?.projectId === 'string' && run.projectId ? run.projectId : run?.terminalId;
    const runId = run?.runId;
    const list = Array.isArray(refs) ? refs : typeof refs === 'string' ? [refs] : null;
    if (typeof terminalId !== 'string' || !terminalId || !UUID_RE.test(runId) || !list?.length || list.length > SSH_MAX_IMAGES) return null;
    const pane = sweep(terminalId);
    if (!pane) return null;
    const images = [], entries = [];
    for (const refId of list) {
      if (typeof refId !== 'string' || !UUID_RE.test(refId)) return null;
      const key = keyOf(runId, refId), item = pane.get(key);
      if (!item || item.runId !== runId || item.refId !== refId) return null;
      entries.push([key, item]);
      images.push(...item.images);
    }
    try { parseSshImages(images); } catch { return null; }
    let consumed = false;
    const consume = () => {
      if (consumed) return;
      consumed = true;
      const current = panes.get(terminalId);
      if (!current) return;
      for (const [key, item] of entries) if (current.get(key) === item) current.delete(key);
      if (!current.size) panes.delete(terminalId);
    };
    return { images, consume };
  }
  function clear(terminalId, runId, refId) {
    if (terminalId === undefined) { panes.clear(); return; }
    const pane = panes.get(terminalId);
    if (!pane) return;
    if (runId && refId) pane.delete(keyOf(runId, refId));
    else if (runId) { for (const [key, item] of pane) if (item.runId === runId) pane.delete(key); }
    else { panes.delete(terminalId); return; }
    if (!pane.size) panes.delete(terminalId);
  }
  return { stash, resolve, clear };
}

function classifyUploadError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = typeof error?.message === 'string' ? error.message : '';
  if (code === 'ssh_worker_outdated') return Object.assign(codedError(code, '服务器上的 Kapelo 组件版本过旧，请重新连接 SSH 后再试。'), { cause: error });
  if (code === 'remote_image_quota_exceeded' || code === 'broker_quota_exceeded' || /暂存空间已满|暂存已达上限|quota/i.test(message)) {
    return Object.assign(codedError('remote_image_quota_exceeded', '远程图片暂存空间已满，请稍后再试。'), { cause: error });
  }
  if (['unsupported_image_type', 'invalid_image_type', 'invalid_image_format'].includes(code)
    || /PNG、JPEG 或 WebP|格式的图片|unsupported_image_type|invalid_image_type/i.test(message)) {
    return Object.assign(codedError('unsupported_image_type', '只支持发送 PNG、JPEG 或 WebP 格式的图片。'), { cause: error });
  }
  if (['images_too_large', 'image_too_large'].includes(code) || /不得超过 4 MB|image_too_large|images_too_large/i.test(message)) {
    return Object.assign(codedError('images_too_large', '远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。'), { cause: error });
  }
  return Object.assign(codedError('upload_interrupted', '图片上传中断，消息未发出，请重连后再试。'), { cause: error });
}

async function uploadSshImages(remote, images) {
  const parsed = parseSshImages(images);
  if (!parsed.length) return { status: 'ok', imageIds: [] };
  if (!remote || remote.closed || !remote.connected) return { status: 'offline', reason: 'ssh' };
  const imageIds = [];
  for (const { extension, data } of parsed) {
    let transfer;
    try {
      transfer = await remote.request('room-image-start', { extension, size: data.length }, { timeout: 15000 });
    } catch (error) {
      throw classifyUploadError(error);
    }
    if (!transfer?.id) throw codedError('upload_interrupted', '图片上传中断，消息未发出，请重连后再试。');
    try {
      for (let offset = 0; offset < data.length; offset += SSH_IMAGE_CHUNK_BYTES) {
        const chunk = data.subarray(offset, offset + SSH_IMAGE_CHUNK_BYTES).toString('base64');
        await remote.request('upload-chunk', { transfer: transfer.id, offset, data: chunk }, { timeout: 15000 });
      }
      const finished = await remote.request('upload-finish', { transfer: transfer.id }, { timeout: 15000 });
      if (typeof finished?.imageId !== 'string' || !UUID_RE.test(finished.imageId)) {
        throw codedError('upload_interrupted', '图片上传中断，消息未发出，请重连后再试。');
      }
      imageIds.push(finished.imageId);
    } catch (error) {
      await remote.request('upload-cancel', { transfer: transfer.id }, { timeout: 5000 }).catch(() => {});
      throw classifyUploadError(error);
    }
  }
  return { status: 'ok', imageIds };
}

function cloneReceipt(entry, legacy) {
  const copy = structuredClone(entry);
  Object.defineProperty(copy, 'legacy', { value: legacy, enumerable: false });
  return copy;
}

function parseDetachedReceipt(text, id) {
  const { value: entry, legacy } = readEnvelope(text, { format: RECEIPT_FORMAT });
  if (entry.id !== id) throw new Error('Invalid detached run');
  for (const [key, type] of Object.entries(RECEIPT_TYPES)) {
    if (entry[key] == null) continue;
    const event = entry[key];
    readEnvelope(event, { channel: `${RECEIPT_FORMAT}.${key}`, legacy: false });
    if (typeof event !== 'object' || event.type !== type || event.id !== id
      || !WIRE_FIELDS.dispatch[type].required.every(field => Object.hasOwn(event, field))) {
      throw new Error(`Invalid detached run event ${key}`);
    }
  }
  return { entry, legacy };
}

async function readDetachedReceiptAsync(runs, id) {
  if (typeof runs?.file !== 'function') return runs.read(id);
  const file = runs.file(id);
  try {
    const stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('Unreadable detached run');
    const cached = receiptCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino && cached.dev === stat.dev) {
      return cloneReceipt(cached.entry, cached.legacy);
    }
    const { entry, legacy } = parseDetachedReceipt(await fsp.readFile(file, 'utf8'), id);
    if (!receiptCache.has(file) && receiptCache.size >= RECEIPT_CACHE_LIMIT) receiptCache.delete(receiptCache.keys().next().value);
    receiptCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, dev: stat.dev, entry: structuredClone(entry), legacy });
    const result = cloneReceipt(entry, legacy);
    runs.cache?.set?.(id, result);
    return result;
  } catch (error) {
    if (error instanceof SyntaxError || ['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
      if (error instanceof SyntaxError || error.code === 'ENOENT') receiptCache.delete(file);
      if (error.code === 'ENOENT') {
        const hasLog = await fsp.access(file + '.log').then(() => true, () => false);
        return hasLog ? undefined : null;
      }
      return runs.cache?.get?.(id) || undefined;
    }
    throw error;
  }
}

async function readBoardLivenessAsync(board, id, callCwd, isAlive) {
  if (!board || typeof id !== 'string' || !/^[\w.-]{1,160}$/.test(id)) return null;
  try {
    const file = path.join(board, `${id}.json`), stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.size > 65536) return null;
    const entry = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (entry?.id !== id || typeof entry.cwd !== 'string' || !samePath(entry.cwd, callCwd)) return null;
    return isAlive(entry.pid);
  } catch (error) {
    return error.code === 'ENOENT' ? false : null;
  }
}

// The discussion a local run belongs to, by the lead's own signed record of the run: the page draws the runs of one as a group.
function discussionOf(session, id) {
  try { return readLeadRolesSync(session.bootstrapFile, session).find(run => run.id === id)?.route?.discussion; } catch { /* Without its group the run is still shown. */ }
}

// Main's read of a role run's receipt (integration/dispatch.cjs DetachedRuns) in its project's team. Given the pane's bootstrap it
// also judges a run its helper may have left (dispatch.cjs reconcileDetachedRun): one launched by an earlier app runtime, and one its
// helper has not begun, which ends as a failed start once that helper is gone or the helper's start window has passed. So a batch
// member whose helper died before it began ends from main's own look (native-session/role-batches.cjs), whoever reported it or not.
// deps: locateTeam(cwd, { details }) (team-locate.cjs) and dispatch (the helper module).
async function readRoleReceipt({ locateTeam, dispatch }, cwd, id, bootstrap) {
  const location = await locateTeam(cwd, { details: true });
  if (location.status !== 'found' && location.status !== 'outside_git') return;
  const runs = dispatch.detachedRuns(cwd, false, location.team ?? runReceipts(id)), receipt = await readDetachedReceiptAsync(runs, id);
  if (!bootstrap || !receipt || runs.isEnded(receipt)) return receipt;
  const elsewhere = receipt.launchRuntime && receipt.launchRuntime !== path.basename(path.dirname(bootstrap));
  // An admitted run stays the app's to follow while its helper lives; once that helper is gone before the run began, the
  // reconciliation's end is read back.
  if (!elsewhere && (receipt.started || receipt.admitted && processAlive(receipt.helperPid) !== false)) return receipt;
  if (typeof runs.file === 'function') receiptCache.delete(runs.file(id));
  return dispatch.readDetachedRun(runs, id, { env: { ...process.env, AGENTRIX_BOOTSTRAP: bootstrap } });
}

// Main's intake for the dispatch-* events a session's event pipe carries, and the Codex account reports dispatched
// workers send. `deps` is the app shell (main.cjs), read on every call so its late values are current; these
// functions are among its members and reach each other through it too.
function createDispatchIntake(deps) {
  // Per local project, the newest account and quota a dispatched Codex worker's own app-server reported, as a limits
  // payload; it outlives the worker. SSH workers' accounts belong to their host's channel. Only this module writes it.
  const dispatchAccounts = new Map();
  const inboxes = new Map();
  // The call board survives /new. A run keeps the conversation that declared it, including through a late start or a lost channel.
  const owners = new WeakMap();
  const originOf = s => ({ sessionKey: s.sessionKey, scope: s.nativeSpec?.leadScope, pending: s.nativeSpec?.leadScopePending,
    delivery: s.roleDeliveryId, projectId: s.projectId ?? s.nativeSpec?.projectId });
  function belongsToLead(s, project, owner) {
    if (!owner) return true;
    if (owner.projectId && owner.projectId !== project.id) return false;
    if (owner.pending && !s.nativeSpec?.leadScopePending && (owner.scope && owner.scope === s.nativeSpec?.verifiedPendingScope
      || project.kind !== 'ssh' && owner.sessionKey === s.sessionKey)) {
      owner.scope = s.nativeSpec?.leadScope;
      owner.pending = false;
    }
    if (owner.scope !== s.nativeSpec?.leadScope) return false;
    if (owner.delivery && s.roleDeliveryId) return owner.delivery === s.roleDeliveryId;
    return owner.sessionKey === s.sessionKey || project.kind === 'ssh' && !!owner.scope;
  }
  const handlers = entry => ({
    capture: () => originOf(entry.session),
    apply: (event, key, origin) => applyDispatchEvent(entry.session, entry.project, { ...event, sessionKey: key }, key, origin),
    refused: value => deps.dispatchRefused?.(value),
  });
  const discardPrevious = id => deps.dispatchRefused?.({ id, code: 'dispatch.conversation_changed' });
  // The runs ended by the owner's 结束并让它接着做 whose lead is not told yet: it hears of the end and of what became of the work in one notice.
  const carrying = new Set();
  async function tellCarriedOn({ s, project, event, release, signed, current }, outcome) {
    carrying.add(event.id);
    try {
      const carriedOn = await outcome;
      if (!inboxes.has(s.terminalId)) return release?.(false);
      const lead = deps.sessions?.get(s.terminalId) ?? s;
      if (!current(lead)) {
        release?.(false);
        return discardPrevious(event.id);
      }
      await deps.roleEnded?.(lead, project, carriedOn ? { ...event, carriedOn } : event, release, signed);
    } finally { carrying.delete(event.id); }
  }
  const completionHolds = new WeakMap();
  const brokerImages = createBrokerImageStash(deps.now);
  const watchedBrokerChannels = new WeakSet();
  function watchBrokerChannel(terminalId) {
    const channel = deps.sessions.get(terminalId)?.remoteConnection;
    if (!channel?.onExit) return;
    if (!watchedBrokerChannels.has(channel)) {
      watchedBrokerChannels.add(channel);
      channel.onExit(() => brokerImages.clear(terminalId));
    }
    if (channel.exited) brokerImages.clear(terminalId);
  }

  function publishRunSteps({ runId, revision, current }) {
    if (Number.isSafeInteger(revision)) deps.send?.('run-steps:changed', { runId, revision, current: current ?? null });
  }
  function recordRunSteps(s, project, call, steps, removed, origin) {
    const gone = Array.isArray(removed) ? removed : [];
    if (project.kind === 'ssh' || !call?.key || !Array.isArray(steps) || !steps.length && !gone.length) return false;
    const stale = !(belongsToLead(s, project, origin) && belongsToLead(s, project, owners.get(call)));
    if (!stale) deps.roleWaits?.observeSteps({ terminalId: s.terminalId, project, call, steps, ...(gone.length && { removed: gone }) });
    const runId = call.key, cwd = call.cwd || project.path;
    const publish = result => { if (result && result.available !== false) publishRunSteps({ ...result, runId }); };
    // The app shell's memory host writes them on its own thread; the main thread never opens the database for steps.
    // A batch it could not write yet answers null, and `onLater` hears of it once it is written.
    try {
      const result = deps.appendRunSteps?.(runId, steps, { project, cwd, onLater: publishRunSteps, ...(gone.length && { removed: gone }) });
      if (result?.then) void result.then(publish, () => {});
      else publish(result);
    } catch {}
    return true;
  }

  function holdRoleCompletion(s, project, calls) {
    const work = s.completionWork;
    if (!project.completionArmed || !work || calls.openDispatch?.().count !== 1) return;
    let hold = completionHolds.get(work);
    if (!hold) {
      hold = { state: work.state, count: 0 };
      completionHolds.set(work, hold);
      // Fold delivery into the existing pending-input check without adding a worker or an owner prompt.
      work.state = (snapshot, gates) => hold.state.call(work, snapshot, { ...gates, queued: true });
    }
    hold.count++;
    const timer = setTimeout(() => release(), ROLE_NOTICE_TIMEOUT);
    timer.unref?.();
    let released = false;
    function release(replay = true) {
      if (released) return;
      released = true;
      clearTimeout(timer);
      if (--hold.count) return;
      work.state = hold.state;
      completionHolds.delete(work);
      if (replay) deps.replayCompletion?.(project, deps.sessions.get(s.terminalId));
    }
    return release;
  }

  // Main binds this before launch, rebinds it on a terminal restart, and disposes it only when that terminal is removed.
  // A signed wake can also establish it. The periodic sweep does not depend on a surviving helper or wake.
  function bindDispatchInbox(s, project) {
    let entry = inboxes.get(s.terminalId);
    const binding = entry?.session !== s;
    const prior = entry ? originOf(entry.session) : null;
    if (!entry) {
      entry = { session: s, project, key: s.sessionKey };
      const bootstrap = s.bootstrapFile && (deps.runtimeDir ? path.join(deps.runtimeDir, `${s.terminalId}.json`) : s.bootstrapFile);
      entry.inbox = new DispatchInbox({ directory: project.kind !== 'ssh' && bootstrap ? dispatchDirectory(bootstrap) : null,
        projectId: s.terminalId, sessionKey: s.sessionKey, ...handlers(entry) });
      inboxes.set(s.terminalId, entry);
    } else if (entry.key !== s.sessionKey) {
      entry.delivery?.dispose();
      delete entry.delivery;
      delete entry.deliveryKey;
      entry.key = s.sessionKey; void entry.inbox.rotate(s.sessionKey, prior);
    }
    if (prior?.scope && prior.scope !== s.nativeSpec?.leadScope && prior.scope !== s.nativeSpec?.verifiedPendingScope) {
      deps.roleWaits?.cancelTerminal(s.terminalId);
    }
    entry.session = s; entry.project = project;
    const calls = deps.callsOf?.(s, project);
    if (calls) {
      calls.dispatchReplay = () => Promise.all([entry.inbox.sweep(), entry.delivery?.sweep()]);
      calls.dispatchEnded = () => deps.replayCompletion?.(entry.project, deps.sessions.get(s.terminalId));
    }
    // Main names the new session's id on the record right after this (terminal-events/shell-events.cjs).
    if (binding && s.nativeStructured && project.kind === 'ssh') queueMicrotask(() => tellHeldEnds(s, project, calls));
    return entry.inbox;
  }
  function outboxClaimed(directory, resolved) {
    for (const entry of inboxes.values()) {
      const current = entry.inbox?.directory;
      if (!current || entry.inbox.disposed) continue;
      if (samePath(current, directory) || resolved && samePath(current, resolved)) return true;
    }
    return false;
  }
  function reportOutboxUnreadable(inbox) {
    try {
      inbox.refuse(null, 'dispatch.outbox_unreadable');
    } catch (error) {
      try { deps.report?.(error); } catch {}
    }
  }
  async function removeOutboxDirectory(inbox) {
    if (!inbox.directory) return;
    try {
      if (outboxClaimed(inbox.directory)) return;
      const parent = path.dirname(inbox.directory);
      const [root, folder, parentStat, dirStat] = await Promise.all([
        fsp.realpath(path.dirname(parent)), fsp.realpath(inbox.directory), fsp.lstat(parent), fsp.lstat(inbox.directory),
      ]);
      const expected = path.join(root, 'dispatch-outbox', path.basename(inbox.directory));
      if (path.basename(parent) !== 'dispatch-outbox' || path.relative(expected, folder)
        || parentStat.isSymbolicLink() || dirStat.isSymbolicLink()
        || outboxClaimed(inbox.directory, folder)) return;
      const staging = path.join(path.dirname(folder), `.removing-${path.basename(folder)}-${randomUUID()}`);
      await fsp.rename(folder, staging);
      if (outboxClaimed(inbox.directory, folder)) {
        const exists = await fsp.lstat(folder).then(() => true, error => error.code !== 'ENOENT');
        if (!exists) {
          try { await fsp.rename(staging, folder); } catch {}
          return;
        }
      }
      await fsp.rm(staging, { recursive: true, force: true });
    } catch (error) {
      if (error?.code !== 'ENOENT') reportOutboxUnreadable(inbox);
    }
  }
  function disposeDispatchInbox(terminalId) {
    if (terminalId === undefined) deps.roleWaits?.dispose();
    else deps.roleWaits?.cancelTerminal(terminalId);
    const entries = terminalId === undefined ? [...inboxes.values()] : [inboxes.get(terminalId)].filter(Boolean);
    // A removed terminal's session never comes back to be told of the ends held for it.
    if (terminalId === undefined) inboxes.clear(); else inboxes.delete(terminalId);
    brokerImages.clear(terminalId);
    const removals = [];
    for (const { inbox, delivery } of entries) {
      delivery?.dispose();
      inbox.dispose();
      if (inbox.directory) removals.push(removeOutboxDirectory(inbox));
    }
    return removals.length ? Promise.all(removals).then(() => {}) : Promise.resolve();
  }

  // The members the closed app cut off wake the lead once, whichever turns started them. Before the outbox gives any end back they are
  // listed as one batch, with the others of their turns or discussions that ended and are not told yet. One still at work is left out.
  async function joinCutOff(s, delivery, current) {
    const { terminalId, sessionKey, bootstrapFile } = s, ended = [], cut = new Set();
    const groupOf = run => leadDiscussion(run) ?? run.batch?.id ?? run.id;
    for (const run of await readLeadRoles(bootstrapFile, { terminalId, sessionKey })) {
      if (run.origin === 'owner' || roleAnswerRead(run) || deps.hasRoleNotice?.(terminalId, { id: run.id, kind: 'finished' })) continue;
      // The end a helper signed goes before its receipt, which the read below ends when the helper is gone.
      let end = await delivery.pendingEnd(run.id);
      try { end ??= (await deps.readRoleReceipt?.(run.cwd, run.id, bootstrapFile))?.ended; }
      catch { /* The pane reads it again when it looks after its batches. */ }
      if (!current()) return;
      if (!end) continue;
      ended.push(run);
      if (end.reason === 'restart-interrupted') cut.add(groupOf(run));
    }
    if (cut.size < 2) return;
    const members = ended.filter(run => cut.has(groupOf(run))).sort((a, b) => a.calledAt - b.calledAt);
    await listCutOffBatch(bootstrapFile, members.map(run => run.id));
  }

  function bindRoleDelivery(s, project, thread) {
    if (!project || project.kind === 'ssh' || !s.bootstrapFile || !thread) return;
    let entry = inboxes.get(s.terminalId);
    if (entry?.delivery && entry.thread === thread && entry.deliverySession === s.sessionKey
      && entry.conversation === s.roleDeliveryId && entry.scope === s.nativeSpec?.leadScope) return;
    bindDispatchInbox(s, project);
    entry = inboxes.get(s.terminalId);
    const channel = deps.bindRoleConversation?.(s.bootstrapFile, s.agent, thread, s.inheritedRoleDelivery);
    if (!channel) return;
    if (channel.leadScopePending) {
      if (s.nativeSpec) s.nativeSpec.leadScopePending = true;
      entry.delivery?.dispose();
      delete entry.delivery;
      delete entry.deliveryKey;
      return;
    }
    if (s.nativeSpec) delete s.nativeSpec.leadScopePending;
    if (channel.leadScope && s.nativeSpec) {
      s.nativeSpec.leadScope ??= channel.leadScope;
      s.leadScope ??= s.nativeSpec.leadScope;
    }
    delete s.inheritedRoleDelivery;
    if (entry.conversation && entry.conversation !== channel.id) deps.roleWaits?.cancelTerminal(s.terminalId);
    entry.conversation = channel.id;
    s.roleDeliveryId = channel.id;
    entry.delivery?.dispose();
    entry.thread = thread;
    entry.deliverySession = s.sessionKey;
    entry.scope = s.nativeSpec?.leadScope;
    entry.deliveryKey = dispatchKeyId(channel.key);
    const delivery = entry.delivery = new DispatchInbox({ directory: path.join(channel.root, 'events'), projectId: s.terminalId,
      sessionKey: channel.key, recover: true, ...handlers(entry),
      received: id => deps.hasRoleNotice?.(s.terminalId, { id, kind: 'finished' }) });
    // The first sweep can replay a missing end before it reaches an already delivered sibling.
    const current = () => !delivery.disposed && s.roleDeliveryId === channel.id;
    void delivery.enqueue(() => deps.restoreBatchNotices?.(s, id => delivery.scan(id, true), current)).catch(error => deps.report?.(error));
    void delivery.enqueue(() => joinCutOff(s, delivery, current)).catch(error => deps.report?.(error));
    // Once the outbox gave back what it holds, the pane looks after its batches (native-session/host.cjs resumeRoleBatches).
    void delivery.sweep().then(() => {
      if (current()) return deps.resumeRoleBatches?.(s, project);
    }).catch(error => deps.report?.(error));
  }

  // True when the event is a dispatch event, which ends its handling, whether or not the gate accepted it.
  function acceptDispatchEvent(s, project, event, acknowledge) {
    if (event.type !== 'dispatch-account' && !DISPATCH_EVENTS.includes(event.type)) return false;
    if (event.version === 1) {
      const standard = bindDispatchInbox(s, project), entry = inboxes.get(s.terminalId);
      const inbox = entry.deliveryKey === event.keyId ? entry.delivery : standard;
      void inbox.accept(event, acknowledge).then(result => {
        if (result.accepted) return inbox.sweep(event.id);
      }).catch(() => inbox.refuse(event, 'dispatch.outbox_unreadable'));
    } else applyDispatchEvent(s, project, event);
    return true;
  }
  function applyDispatchEvent(s, project, event, admissionKey, origin) {
    const { callsOf, send } = deps;
    if (event.type === 'room-message') {
      if (!admissionKey || event.projectId !== s.terminalId) return false;
      const message = roomMessageOf(event);
      return message ? deps.roomHost?.message(project, s, message) ?? false : false;
    }
    if (event.type === 'dispatch-account') {
      // An account report changes nothing the window state shows; the pane is told to read usage again. Only a call the
      // session knows can report.
      const accepted = acceptDispatch(s, event, callsOf(s, project), payload => observeDispatchAccount(project, payload), admissionKey);
      if (accepted) {
        send('agents:usage-changed', { projectId: project.id });
      }
      return accepted;
    }
    if (event.type === 'dispatch-steps') {
      if (project.kind === 'ssh') return false;
      return acceptDispatch(s, event, callsOf(s, project), (steps, call, admitted) => recordRunSteps(s, project, call, steps, admitted.removed, origin), admissionKey);
    }
    return applyCall(s, project, event, admissionKey, callsOf(s, project), origin ?? originOf(s));
  }
  async function applyCall(s, project, event, admissionKey, calls, origin) {
    const { broadcast, rememberClaudeSource } = deps;
    const call = calls?.byId(`dispatch:${event.id}`);
    // However a member ended that the owner's stop of its lead ended: the owner stopped it.
    if (event.type === 'dispatch-end') event = deps.cutOffEnd?.(s.terminalId, event) ?? event;
    const ownerRun = call?.roomOwner ?? (['dispatch-declared', 'dispatch-start', 'dispatch-end'].includes(event.type)
      && deps.roomHost?.isOwnerRun(event.id, s));
    // A run the lead passed through answers the owner: the lead is told of its end only when it leaves a decision, changed files
    // out of scope or did not finish cleanly. One the owner started also tells the lead of the files it changed.
    // Over SSH the lead's record of it stays on the server: the run's signed declaration says it instead.
    const passThrough = event.type === 'dispatch-end' && !ownerRun
      && (project.kind === 'ssh' ? call?.toOwner === true : deps.roomHost?.isPassThrough?.(event.id, s) === true);
    const ending = event.type === 'dispatch-end', starting = event.type === 'dispatch-start', declared = event.type === 'dispatch-declared', lifecycle = declared || starting || ending;
    const current = lead => belongsToLead(lead, project, origin) && belongsToLead(lead, project, owners.get(call));
    const stale = !current(s);
    const notify = ending && !stale && (passThrough
      ? event.needsDecision === true || !(event.reason === 'exit' && (event.exitCode == null || event.exitCode === 0)) || event.outOfScopeCount > 0
      : !ownerRun || event.needsDecision || event.filesChangedCount > 0);
    const verify = notify && deps.roomHost?.needsLeadNotice && needsRoomCheck(event);
    const signed = event.version === 1 && !!admissionKey;
    const remote = notify && project.kind === 'ssh' && signed && call?.dispatch;
    // A disconnect skips a finished card. Save the SSH end before finishing it or waiting for the room.
    if (remote && deps.stashRemoteEnd?.(s, project, event, verify ? call : undefined) === false) return DispatchInbox.RETRY;
    const release = notify && deps.roleEnded && call && !call.done && !call.reviewed ? holdRoleCompletion(s, project, calls) : undefined;
    const accepted = acceptDispatch(s, { ...event, roomOwner: ownerRun === true }, calls, undefined, admissionKey);
    // The run may have ended first, which the card's own check refuses. The signed refusal still settles the room's message.
    const refusal = event.type === 'dispatch-receipt' && event.status === 'rejected' && (accepted || signed)
      && deps.roomHost?.messageRefused?.(project, s.terminalId, { runId: event.id, controlId: event.messageId, cwd: call?.cwd,
        reason: event.reason, agent: call?.sourceAgent }).catch(error => deps.report?.(error));
    // A retry after an unreadable room still owns its wake even though the card is already done.
    if (!accepted && !(verify && call?.done && signed)) {
      release?.(false);
      await refusal;
      return accepted;
    }
    const updated = calls.byId(`dispatch:${event.id}`);
    if ((declared || starting) && updated && !owners.has(updated)) {
      owners.set(updated, origin);
      const discussion = project.kind !== 'ssh' && s.bootstrapFile && discussionOf(s, event.id);
      if (discussion) updated.discussion = discussion;
    }
    if (declared && !stale) followChannel(s, project, calls, event.id);
    if (declared || starting) deps.memberStarted?.(s.terminalId);
    if (ending) {
      carried.get(s.remoteConnection)?.delete(event.id);
      brokerImages.clear(s.terminalId, event.id);
      if (project.kind !== 'ssh') deps.roleWaits?.roleEnded(s.terminalId, event.id);
    }
    if (starting && project.kind !== 'ssh') {
      deps.memberAvailability?.observeRoleLaunch(event.agent, event.requestedModel ?? event.declared?.model ?? event.model, event.unconfirmed !== true);
      if (!stale && !event.unconfirmed) deps.roleWaits?.observeSteps({ terminalId: s.terminalId, project, call: updated });
    }
    if (starting || ending) deps.refreshMemberPresence?.();
    if (starting && !event.unconfirmed) {
      if (event.agent === 'claude') rememberClaudeSource(event.sessionId, 'dispatch');
      try { deps.store?.queueRolePermissionsNotice?.(s.terminalId); } catch (error) { deps.report(error); }
    }
    if (!stale || lifecycle && accepted) (stale || SCHEDULED_CALL_EVENTS.has(event.type) ? deps.scheduleState ?? broadcast : broadcast)?.();
    if (!lifecycle) {
      await refusal;
      return true;
    }
    const observed = !stale && deps.roomHost?.observe(project, s, updated, event)?.catch(deps.report);
    if (!ending) return true;
    const unavailable = verify && (await observed)?.available === false;
    const lead = deps.sessions?.get(s.terminalId) ?? s;
    const roomRefused = verify && !unavailable && !deps.roomHost.needsLeadNotice(event.id);
    const refused = stale || !current(lead) || roomRefused;
    if (refused) {
      if (remote) deps.discardRemoteEnd?.(s, event.id);
      release?.(false);
      discardPrevious(event.id);
    }
    if (notify && !refused) {
      // SSH loses its outbox with the channel. Keep the first unchecked end on both sides.
      // On replay the desktop can also judge it by the conversation saved with that end.
      if (unavailable && (!remote || accepted)) {
        release?.(false);
        return DispatchInbox.RETRY;
      }
      // The restart is not awaited here: its own events come through this very inbox. An SSH notice has no place for the line.
      const outcome = project.kind !== 'ssh' && !ownerRun && event.reason === 'killed' && event.stoppedBy === 'owner' && deps.roomHost?.carryOnOf?.(event.id);
      if (outcome) void tellCarriedOn({ s, project, event, release, signed, current }, outcome).catch(deps.report);
      else deps.roleEnded?.(lead, project, event, release, signed);
    } else if (!refused || signed && roomRefused && project.kind !== 'ssh') {
      // A poll can end the card after a switch. Only a handback rejected by the room settles that run.
      try { deps.markRoleNotice?.(s.terminalId, { id: event.id, kind: 'finished', refused }); }
      catch (error) { deps.report?.(error); }
    }
    // Only a run that answers the owner asks the owner. What a member hands back to the lead is the lead's to decide or to ask.
    if (!refused && event.mentionsOwner === true && (ownerRun || passThrough)) {
      const decisions = ownerDecisionsOf(deps.sessions), asked = {
        key: `role:handback:${event.id}`, at: event.endedAt || Date.now(), excerpt: event.ownerMentionExcerpt ?? '',
        speaker: { kind: 'agent', role: 'role', seatId: updated?.seat ?? null, seatName: updated?.seatName ?? null,
          agent: updated?.sourceAgent ?? null, model: updated?.model ?? null, runId: event.id },
      };
      decisions?.observe(project, s.terminalId, asked);
      // The room lists the questions of the whole handback. Where it did not take it, the excerpt is what there is.
      if (decisions) void Promise.resolve(observed).then(() => {
        if (current(deps.sessions.get(s.terminalId) ?? s)) decisions.questions.hear(s.terminalId, { ...asked, text: asked.excerpt });
      });
    }
    return true;
  }
  // An SSH pane's roles run over the pane's channel, and the server's worker ends them with it. When that channel goes away, each
  // run it carried that has not ended is ended as a local run whose helper died is (AgentCalls readModels), through the same
  // path, so the pane shows it ended and the lead is told. A lead whose pane is restarting or reconnecting is told once its
  // session is back (bindDispatchInbox); the run is recorded ended at once.
  const carried = new WeakMap();
  function followChannel(s, project, calls, key) {
    const channel = s.remoteConnection;
    if (project.kind !== 'ssh' || !channel?.onExit) return;
    let runs = carried.get(channel);
    if (!runs) {
      carried.set(channel, runs = new Map());
      channel.onExit(() => {
        const pending = [...runs.entries()];
        runs.clear();
        for (const [run, target] of pending) {
          brokerImages.clear(target.s.terminalId);
          void endCarried(target.s, target.project, target.calls, run).catch(deps.report);
        }
      });
    }
    runs.set(key, { s, project, calls });
    if (channel.exited) {
      runs.delete(key);
      brokerImages.clear(s.terminalId);
      void endCarried(s, project, calls, key).catch(deps.report);
    }
  }
  function connectionEnd(call) {
    return { type: 'dispatch-end', id: call.key, reason: 'killed', stoppedBy: 'connection', detail: CONNECTION_GONE, exitCode: null,
      model: call.model, effort: call.effort, fast: call.fast, endedAt: call.finishedAt ?? Date.now(), outputTokens: null, activeMs: null };
  }
  async function endCarried(s, project, calls, key) {
    const { terminalId } = s;
    brokerImages.clear(terminalId, key);
    const call = calls.byId(`dispatch:${key}`);
    if (!call || call.done || call.reviewed) return;
    const event = connectionEnd(call);
    const lead = deps.sessions.get(terminalId);
    if (lead?.nativeStructured && lead.status !== 'exited' && calls.dispatchLost && deps.callsOf(lead, project) === calls) return void await calls.dispatchLost(event);
    calls.dispatch(event);
    const owner = owners.get(call);
    if (!owner || !belongsToLead(s, project, owner)) return discardPrevious(key);
    // The bounded call board already has the room line. Only an end that could not be saved needs it for the wake too.
    owner.disconnected = true;
    owner.tell = !call.roomOwner && !deps.stashRemoteEnd?.(s, project, event);
  }
  function tellHeldEnds(s, project, calls) {
    if (deps.sessions.get(s.terminalId) !== s || !s.nativeRuntimeSessionId || s.status === 'exited' || deps.quitting || !inboxes.has(s.terminalId)) return;
    for (const call of calls?.calls?.values() ?? []) {
      const owner = owners.get(call);
      if (!owner?.disconnected) continue;
      delete owner.disconnected;
      if (!belongsToLead(s, project, owner)) { if (owner.tell) discardPrevious(call.key); continue; }
      const event = connectionEnd(call);
      if (owner.tell) deps.roleEnded?.(s, project, event);
      // The room's line for the run is drawn ended as well: it is the session's room that shows it.
      void deps.roomHost?.observe(project, s, call, event)?.catch(deps.report);
    }
    void deps.flushRoleEnds?.(s.terminalId)?.catch(deps.report);
  }
  function observeDispatchAccount(project, payload) {
    if (project.kind === 'ssh' || payload.observedAtMs < (dispatchAccounts.get(project.id)?.observedAtMs ?? -Infinity)) return false;
    dispatchAccounts.set(project.id, payload); return true;
  }
  // A dispatched worker's report is the pane's Codex reading — but only where the project has none of its own: no running Codex session, and no account the project's read named, unless the
  // report names that same account. Another account's report never displaces the project's. Old reports read as stale.
  function dispatchReading(projectId, account, staleAfterMs) {
    const { liveHost } = deps;
    const payload = dispatchAccounts.get(projectId), named = account?.connection?.scopeId;
    if (!payload || liveHost(projectId, 'codex') || named && payload.accountScopeId !== named) return null;
    if (payload.state !== 'ready' || Date.now() - payload.observedAtMs <= staleAfterMs) return payload;
    return Object.defineProperty({ ...payload, state: 'stale' }, 'accountConnection', { value: payload.accountConnection });
  }
  function clearDispatchAccount(projectId) {
    dispatchAccounts.delete(projectId);
    deps.roleWaits?.cancelProject(projectId);
  }

  // The called models belong to the pane, so workers dispatched before the lead restarts stay visible; the lead's usage
  // shares them while it runs.
  function callsOf(s, project) {
    const { AgentCalls, sessions, scheduleState, send, os, claudeConfigDir, sameDirectory, fs: files = fs } = deps;
    const id = s.terminalId;
    const calls = s.calls || AgentCalls.forTerminal(sessions, id, () => {
      const current = () => sessions.get(id);
      return new AgentCalls({ terminalId: id, changed: () => scheduleState(), finished: s.recordRun, local: project.kind !== 'ssh', facts: deps.runFacts,
        appStartedAt: deps.appStartedAt ?? APP_STARTED_AT,
        readDispatchReceipt: (call, alive) => deps.readRoleReceipt?.(call.cwd, call.key, alive === false ? current()?.bootstrapFile : undefined),
        readDispatchWaiting: async call => {
          if (project.kind === 'ssh' || call?.done || call?.reviewed || !UUID_RE.test(call?.key)) return null;
          try {
            // The whole run answers only an app shell without the narrow read.
            const result = await deps.readRunState?.(project, call.key, call.cwd || project.path);
            return result?.view?.state === 'waiting' ? 'owner' : null;
          } catch { return null; }
        },
        roles: () => current()?.remoteConnection?.appliedRouting?.roles ?? deps.routing?.sessionRoles?.(project.id) ?? null,
        conductor: () => (current()?.remoteConnection?.appliedRouting?.conductor ?? deps.routing?.seatsInfo?.(project.id)?.conductor) === true,
        dispatchAlive: async call => {
          if (project.kind === 'ssh') return null;
          const location = await deps.loadTeamLocator().locateTeam(project.path, { details: true });
          if (location?.status === 'outside_git') return AgentCalls.alive(call.helperPid);
          if (!/^[a-f\d-]{36}$/i.test(call.key)) return null;
          if (!deps.fs) return readBoardLivenessAsync(location?.team?.board, call.key, call.cwd, AgentCalls.alive);
          return runLiveness(location?.team?.board, call.key, { files, isAlive: AgentCalls.alive,
            validate: entry => typeof entry.cwd === 'string' && samePath(entry.cwd, call.cwd) });
        },
        remoteDispatch: project.kind === 'ssh' ? async call => {
          const remote = current()?.remoteConnection;
          if (!remote || remote.closed || !/^[a-f\d-]{36}$/i.test(call.key) || typeof call.cwd !== 'string') return null;
          const result = await remote.request('dispatch-run', { runId: call.key, cwd: call.cwd }, { timeout: 10000 });
          // A signed end awaiting room verification takes precedence over the exit receipt, even if its local save failed.
          return await awaitingRoleVerification(id, call.key) ? null : result;
        } : null,
        dispatchLost: async event => {
          const call = calls.byId(`dispatch:${event.id}`);
          let receipt;
          try { if (project.kind !== 'ssh') receipt = await deps.readRoleReceipt?.(call.cwd, event.id); } catch { /* The signed outbox already had a chance to replay. */ }
          if (calls.byId(`dispatch:${event.id}`) !== call || call?.done) return false;
          const end = receipt?.ended;
          // Found lost again at a later start, it still ended when its receipt says, not now.
          if (Number.isFinite(receipt?.endedAt)) event = { ...event, endedAt: receipt.endedAt };
          if (end?.agent || end?.reason === 'restart-interrupted') {
            const { reason, exitCode, stoppedBy, detail } = end;
            event = { ...event, reason, exitCode, stoppedBy, detail, endedAt: receipt.endedAt ?? end.at,
              ...((end.needsDecision === true || receipt?.needsDecision === true) && { needsDecision: true }) };
          }
          else if (event.stoppedBy !== 'connection') {
            const stored = await deps.readLeadHandback?.(current(), project, event.id);
            if (stored?.state === 'ended') event = { ...event, reason: stored.reason, exitCode: stored.exitCode,
              detail: stored.detail, stoppedBy: stored.stoppedBy,
              endedAt: typeof stored.endedAt === 'number' ? stored.endedAt : Date.parse(stored.endedAt),
              ...((stored.needsDecision === true || Array.isArray(stored.needsDecision) && stored.needsDecision.length > 0) && { needsDecision: true }) };
          }
          // Recovery can store a reason such as "lost" that needs the same fallback as a signed end.
          event = admitDispatch(event)?.event;
          if (!event) return false;
          const active = current();
          if (!active || active.calls !== calls) return calls.dispatch(event);
          return applyDispatchEvent(active, project, { ...event, projectId: active.terminalId, sessionKey: active.sessionKey }, active.sessionKey);
        },
        codexHome: () => current()?.codexHome || current()?.usageEnv?.CODEX_HOME || path.join(os.homedir(), '.codex'),
        claudeHome: () => current()?.usageEnv?.CLAUDE_CONFIG_DIR || claudeConfigDir(),
        feedChanged: event => { if (current()?.calls === calls) send('terminal:subagent-feed', { terminalId: id, ...event }); } });
    });
    if (s.nativeStructured && calls.setFolder === AgentCalls.prototype.setFolder) {
      const setFolder = calls.setFolder.bind(calls);
      // A native lead reports its folder on every turn; the same folder must not reset the tracker.
      calls.setFolder = folder => { if (!sameDirectory(folder, calls.folder)) setFolder(folder); };
    }
    return s.calls = calls;
  }
  // An owner intervention's target, from the call the terminal's own tracker holds: never from the renderer. The planner
  // binding is the terminal session together with its CLI conversation, so a replaced conversation is never written to.
  function resolveIntervention(terminalId, callId) {
    const { sessions, store } = deps;
    const s = sessions.get(terminalId);
    const project = store.findTerminal(terminalId)?.project, call = s?.calls?.byId(callId);
    if (!s?.sessionId || !project || !call) return null;
    return { terminalId, callId, parentSessionId: `${s.plannerSessionId || s.sessionId}:${s.claudeSessionId || s.rootThreadId || s.reportedThreadId || ''}`,
      confirmed: !call.unconfirmed, done: !!call.done, title: call.title, route: call.dispatch ? 'dispatch' : 'parent', projectPath: project.path,
      ...(call.dispatch ? { local: project.kind !== 'ssh', runId: callId.slice('dispatch:'.length), cwd: call.cwd, agent: call.sourceAgent } : {}) };
  }
  // The owner's stop, intervention, launch, writer check and receipt read for a role of an SSH project, over the pane's own channel.
  function stopRemoteRun(target) {
    const remote = deps.sessions.get(target.terminalId)?.remoteConnection;
    if (!remote || remote.closed) return Promise.resolve({ status: 'rejected', reason: 'connection_closed' });
    return remote.request('dispatch-stop', { runId: target.runId, cwd: target.cwd }, { timeout: 16000 });
  }
  function uploadRemoteImages(terminalId, images) {
    return uploadSshImages(deps.sessions.get(terminalId)?.remoteConnection, images);
  }
  function stashBrokerImages(terminalId, runId, refId, images, options) {
    watchBrokerChannel(terminalId);
    return brokerImages.stash(terminalId, runId, refId, images, options);
  }
  function resolveBrokerImages(run, refs) {
    return brokerImages.resolve(run, refs);
  }
  function clearBrokerImages(terminalId, runId, refId) {
    brokerImages.clear(terminalId, runId, refId);
  }
  async function interveneRemoteRun(target, control) {
    const remote = deps.sessions.get(target.terminalId)?.remoteConnection;
    const images = control?.room?.images, providedIds = control?.room?.imageIds;
    const hasImages = !!(images?.length || providedIds?.length);
    if (!remote || remote.closed) return hasImages ? { status: 'rejected', reason: 'upload_interrupted' } : { status: 'unknown' };
    if (!control?.room?.ownerMessageId) return { status: 'rejected', reason: 'invalid_message_id' };
    const payload = {
      runId: target.runId, cwd: target.cwd, controlId: control.id, text: control.text,
      messageId: control.room.ownerMessageId,
    };
    let stashedClaudeRef = false;
    if (hasImages) {
      if (workerOf(target.agent)?.sshImages === 'broker') {
        try {
          stashBrokerImages(target.terminalId, target.runId, control.id, images, { kind: 'intervene' });
          stashedClaudeRef = true;
          payload.brokerImageRef = control.id;
        } catch (error) {
          return { status: 'rejected', reason: error.code || 'invalid_broker_image_ref' };
        }
      } else if (Array.isArray(providedIds) && providedIds.length) {
        payload.imageIds = providedIds;
      } else {
        try {
          const uploaded = await uploadSshImages(remote, images);
          if (uploaded.status !== 'ok') return { status: 'rejected', reason: 'upload_interrupted' };
          payload.imageIds = uploaded.imageIds;
        } catch (error) {
          return { status: 'rejected', reason: error.code || 'upload_interrupted' };
        }
      }
    }
    const result = await remote.request('dispatch-intervene', payload, { timeout: 16000, timeoutMessage: 'timeout' });
    if (stashedClaudeRef && result?.status === 'rejected') brokerImages.clear(target.terminalId, target.runId, control.id);
    return result;
  }
  function launchRemoteRun(terminalId, payload) {
    const remote = deps.sessions.get(terminalId)?.remoteConnection;
    if (!remote || remote.closed || !remote.connected) return Promise.resolve({ status: 'offline', reason: 'ssh' });
    return remote.request('dispatch-launch', payload, { timeout: 75000, timeoutMessage: '启动远程角色超时，请重试。' });
  }
  function readRemoteWriters(terminalId, cwd) {
    const remote = deps.sessions.get(terminalId)?.remoteConnection;
    if (!remote || remote.closed || !remote.connected) return Promise.resolve({ uncertain: true });
    const targetCwd = typeof cwd === 'string' && cwd.startsWith('/') ? cwd : remote.info?.cwd || remote.info?.root;
    if (!targetCwd) return Promise.resolve({ uncertain: true });
    return remote.request('dispatch-writers', { cwd: targetCwd }, { timeout: 10000 }).catch(() => ({ uncertain: true }));
  }
  async function readRemoteReceipt(terminalId, cwd, runId) {
    const remote = deps.sessions.get(terminalId)?.remoteConnection;
    if (!remote || remote.closed || !/^[a-f\d-]{36}$/i.test(runId) || typeof cwd !== 'string') return null;
    const result = await remote.request('dispatch-run', { runId, cwd }, { timeout: 10000 }).catch(() => null);
    // `gone`: the server answered, and no helper of this run is left there.
    const gone = !!result && (result.alive === false || result.alive !== true && !result.receipt);
    const receipt = result?.receipt;
    if (!receipt || typeof receipt !== 'object') return gone ? { gone } : null;
    const session = typeof receipt.startedSession === 'string' && receipt.startedSession && receipt.startedSession.length <= 160
      ? receipt.startedSession : receipt.started?.session;
    return { ...receipt, ...(session && !receipt.started && { started: { session } }), ...(gone && { gone }) };
  }
  function dispatchedOnly(s) {
    const calls = s?.calls?.snapshot(null) || [];
    return calls.length ? { provider: null, context: null, round: null, total: null, limits: [], calls } : null;
  }

  function waitStuckRole(projectId, id) {
    if (typeof projectId !== 'string' || typeof id !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) {
      throw new Error('无效的角色运行。');
    }
    for (const [terminalId, session] of deps.sessions) {
      if (deps.store.findTerminal(terminalId)?.project.id !== projectId) continue;
      const calls = session.calls;
      if (calls?.waitStuckRole(id)) return;
    }
    throw new Error('这项任务的状态已经变了，请重新打开看看。');
  }

  function settleRoleDelivery(terminalId, id) { return inboxes.get(terminalId)?.delivery?.sweep(id); }
  async function awaitingRoleVerification(terminalId, id) {
    if (carrying.has(id)) return true;
    const entry = inboxes.get(terminalId);
    if (!entry || !deps.roomHost?.needsLeadNotice) return false;
    return needsRoomCheck(await entry.inbox.pendingEnd(id)) || needsRoomCheck(await entry.delivery?.pendingEnd(id));
  }
  return { acceptDispatchEvent, dispatchReading, clearDispatchAccount, bindDispatchInbox, bindRoleDelivery, disposeDispatchInbox, settleRoleDelivery,
    awaitingRoleVerification, callsOf, dispatchedOnly, resolveIntervention, stopRemoteRun, interveneRemoteRun, launchRemoteRun, readRemoteWriters, readRemoteReceipt,
    uploadRemoteImages, stashBrokerImages, resolveBrokerImages, clearBrokerImages, waitStuckRole };

}

function reportDispatchRefusal({ code, id }, logger = console) {
  logger.warn('Dispatch event refused:', code, id || '');
}

module.exports = { readRoleReceipt, createDispatchIntake, reportDispatchRefusal };
