const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual, TextDecoder } = require('node:util');
const { rankByName } = require('./seat-rules.mjs');
const { lowerSeat, seatStop } = require('./model-seats.cjs');
const { cleanConfig, expandV1Team, maxSeatSnapshotBytes, resolveTeam, validateTeam } = require('./team-roles.cjs');
const { SEAT_BYTES } = require('../agents/call-seat.cjs');

const ROUTING_PATH = '.agentrix/routing.json';
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_TRUST_BY_PATH = 256;
const FORMAT = 'agentrix-routing';
const VERSION = 2;
const kbText = bytes => `${Math.ceil(bytes / 1024)} KB`;
const mbText = bytes => `${(Math.ceil((bytes / (1024 * 1024)) * 10) / 10).toFixed(1)} MB`;
const hash = (...parts) => {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  return digest.digest('hex');
};
const invalid = (code, digest, raw, { role, field, bytes, limit, message } = {}) => ({
  digest, raw, error: { code, message: message ?? code, ...(role && { role }), ...(field && { field }),
    ...(bytes !== undefined && { bytes }), ...(limit !== undefined && { limit }) },
});
const refusal = (code, extra = {}) => ({ ok: false, code, message: extra.message ?? code, ...extra });

function canonicalJSON(document) {
  const chunks = [], pending = [{ value: document, depth: 0 }];
  let tooDeep = false, unsafe = false;
  while (pending.length) {
    const token = pending.pop();
    if (typeof token === 'string') { chunks.push(token); continue; }
    const { value, depth } = token;
    if (!value || typeof value !== 'object') { chunks.push(JSON.stringify(value)); continue; }
    if (depth >= 5 || depth === 4 && token.nested !== true) tooDeep = true;
    const array = Array.isArray(value), keys = Object.keys(value);
    if (!array) keys.sort();
    chunks.push(array ? '[' : '{');
    pending.push(array ? ']' : '}');
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index];
      if (key === '__proto__' || key === 'constructor') unsafe = true;
      const nested = token.nested || depth === 2 && (key === 'definition' || key === 'fallbacks');
      pending.push({ value: value[key], depth: depth + 1, nested });
      if (!array) pending.push(JSON.stringify(key) + ':');
      if (index) pending.push(',');
    }
  }
  return { json: chunks.join(''), tooDeep, unsafe };
}

function hasDuplicateKeys(json) {
  const objects = [];
  for (const [token, colon] of json.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|[{}]/gu)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (colon) {
      const key = JSON.parse(token.slice(0, -colon.length)), current = objects.at(-1);
      if (current.has(key)) return true;
      current.add(key);
    }
  }
  return false;
}

// The part of a parse that depends on the bytes alone: an invalid result, or the document with its digest and text.
function decodeRouting(bytes) {
  let raw, document;
  try { raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return invalid('bad-utf8', hash('raw\0', bytes)); }
  try { document = JSON.parse(raw); }
  catch { return invalid('bad-json', hash('raw\0', bytes), raw); }
  if (hasDuplicateKeys(raw)) return invalid('bad-json', hash('raw\0', bytes), raw);
  const { json, tooDeep, unsafe } = canonicalJSON(document), digest = hash('agentrix-routing-v1\n', json);
  if (unsafe) return invalid('unknown-key', digest, raw);
  if (tooDeep) return invalid('too-deep', digest, raw);
  if (document?.format !== FORMAT) return invalid('bad-format', digest, raw);
  if (Number.isInteger(document.version) && document.version > VERSION) return invalid('newer-version', digest, raw);
  if (document.version !== 1 && document.version !== VERSION) return invalid('bad-format', digest, raw);
  return { digest, raw, document };
}

function parseRouting(bytes, entry, catalog, defaults, options) {
  return checkRouting(decodeRouting(bytes), entry, catalog, defaults, options);
}

// The decoded part is shared with the read cache: the caller gets its own copy of everything it can change.
function checkRouting(decoded, entry, catalog, defaults, { rejectIgnored = false } = {}) {
  if (decoded.error) return structuredClone(decoded);
  const { digest, raw } = decoded;
  // Digest the entire legacy document before discarding obsolete configuration.
  const { format, version, operations, ...body } = structuredClone(decoded.document);
  try {
    const cleaned = cleanConfig(body, entry, catalog, { stored: true, file: true, rejectIgnored });
    const config = version === 1 ? expandV1Team(cleaned.config) : cleaned.config;
    const team = resolveTeam(entry, config, defaults);
    const error = validateTeam(team, entry);
    if (error) return invalid(error.code, digest, raw, error);
    const seatBytes = maxSeatSnapshotBytes(team.effective, catalog, team.roles, { lead: entry.seats[0], includeRemote: true });
    if (seatBytes > SEAT_BYTES) {
      return invalid('seat-map-too-large', digest, raw, { bytes: seatBytes, limit: SEAT_BYTES,
        message: `Enabled team seat map is too large (${kbText(seatBytes)}; limit 15 KB). Disable some roles or shorten role IDs or model names.` });
    }
    const legacyCopies = Object.keys(config.roles).filter(id => id.startsWith('x-') && body.roles[id].definition === undefined);
    // Roles whose file names a model and no depth: the depth here is the model's default as its list reads now.
    const openDepths = Object.keys(config.roles).filter(id => config.roles[id].model && body.roles[id].effort === undefined);
    return { digest, raw, version, config, ...(version === 1 && { rawConfig: cleaned.config }), ignored: cleaned.ignored,
      ignoredReasons: cleaned.ignoredReasons, legacyCopies, openDepths };
  } catch (error) {
    return invalid(error.code || 'bad-format', digest, raw, error);
  }
}

// Nanosecond (bigint) stats: two writes within one millisecond still differ in their times.
const stat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const sameNode = (left, right) => left && right && left.dev === right.dev && left.ino === right.ino;
const nodeError = (code, info) => invalid(code, hash('link\0', [code, info?.mode, info?.size, info?.mtimeMs].join(':')));

function locate(root) {
  const folder = path.join(root, '.agentrix'), dir = stat(folder);
  if (!dir) return { folder, watch: root };
  if (dir.isSymbolicLink()) return { watch: root, error: nodeError('link', dir) };
  if (!dir.isDirectory()) return { watch: root, error: nodeError('not-file', dir) };
  const file = path.join(folder, 'routing.json'), info = stat(file);
  if (info?.isSymbolicLink()) return { folder, dir, error: nodeError('link', info) };
  if (info && !info.isFile()) return { folder, dir, error: nodeError('not-file', info) };
  return { folder, file, info, dir };
}

function routingWatch(root) {
  try {
    const target = locate(fs.realpathSync.native(root)), info = target.info;
    return { folder: target.dir ? target.folder : target.watch ?? null,
      signature: target.error?.digest ?? (info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') : '') };
  } catch {
    return { folder: null, signature: 'unreadable' };
  }
}

// The decoded file of each project root, kept while the file's and its folder's stat signature stay the same. A file
// changed within RACY_NS of its read can change again in the same clock tick without changing its stat, so it is not
// kept (Git's racy-clean rule) and is read again next time.
const MAX_CACHED_READS = 32, RACY_NS = 2_000_000_000n;
const readCache = new Map();
const signatureOf = (info, dir) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, dir.dev, dir.ino].join(':');
const settled = (info, readAt) => info.mtimeNs < readAt - RACY_NS && info.ctimeNs < readAt - RACY_NS;

function readRouting(root, ...context) {
  try { return readAtRoot(fs.realpathSync.native(root), context, readCache); }
  catch (error) { return error.code === 'ENOENT' ? { digest: null } : nodeError('not-file'); }
}

function cacheRead(cache, root, signature, decoded) {
  cache.delete(root);
  cache.set(root, { signature, decoded });
  if (cache.size > MAX_CACHED_READS) cache.delete(cache.keys().next().value);
}

// The file's bytes, read up to one byte past the limit so an oversized file is seen; the buffer grows with what is there.
function readBytes(handle, size) {
  let buffer = Buffer.alloc(Math.min(size, MAX_BYTES) + 1), length = 0;
  for (;;) {
    if (length === buffer.length) {
      if (buffer.length > MAX_BYTES) break;
      const bigger = Buffer.alloc(Math.min(buffer.length * 2, MAX_BYTES + 1));
      buffer.copy(bigger);
      buffer = bigger;
    }
    const read = fs.readSync(handle, buffer, length, buffer.length - length, length);
    if (!read) break;
    length += read;
  }
  return buffer.subarray(0, length);
}

// `cache` is given by readRouting only: a write's own conflict checks always read the file.
function readDecodedAtRoot(root, cache = null) {
  let handle;
  try {
    const target = locate(root);
    if (target.error) return target.error;
    if (!target.info) { cache?.delete(root); return { digest: null }; }
    const signature = signatureOf(target.info, target.dir), cached = cache?.get(root);
    if (cached?.signature === signature) return cached.decoded;
    handle = fs.openSync(target.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const opened = fs.fstatSync(handle, { bigint: true }), current = locate(root), readAt = BigInt(Date.now()) * 1_000_000n;
    if (!opened.isFile() || current.error || !sameNode(opened, current.info) || !sameNode(target.dir, current.dir)) {
      return current.error || nodeError('not-file', opened);
    }
    const bytes = readBytes(handle, Number(opened.size)), length = bytes.length, after = fs.fstatSync(handle, { bigint: true });
    const decoded = length > MAX_BYTES || after.size > MAX_BYTES
      ? invalid('too-large', hash('big\0', after.size + ':' + after.mtimeMs + ':', bytes), undefined, {
        bytes: Number(after.size), limit: MAX_BYTES,
        message: `Routing file is too large (${mbText(Number(after.size))}; limit 4 MB). Shorten role descriptions or remove some roles.`,
      }) : decodeRouting(bytes);
    // A file that changed while it was read, or so recently that it can still change unseen, is read again next time.
    if (cache && signatureOf(after, target.dir) === signature && settled(after, readAt)) cacheRead(cache, root, signature, decoded);
    return decoded;
  } catch (error) {
    return error.code === 'ELOOP' ? nodeError('link') : nodeError('not-file');
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

function readAtRoot(root, context, cache = null) {
  const decoded = readDecodedAtRoot(root, cache);
  return decoded.digest === null ? decoded : checkRouting(decoded, ...context);
}

function serializeRouting(config) {
  const { conductor, order, roles, discussion } = config;
  return JSON.stringify({ format: FORMAT, version: VERSION, ...(conductor && { conductor: true }), ...(order && { order }), ...(discussion && { discussion }), roles }, null, 2) + '\n';
}

function removeStaleTemps(target) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(target.folder)) {
    if (!/^\.routing-[a-z0-9-]+\.tmp$/.test(name)) continue;
    const file = path.join(target.folder, name), info = stat(file);
    if (info?.isFile() && info.mtimeMs < cutoff && sameNode(stat(target.folder), target.dir)) fs.rmSync(file, { force: true });
  }
}

function writeRouting(root, config, base, context, beforeRename) {
  const read = () => readDecodedAtRoot(root);
  const text = serializeRouting(config), bytes = Buffer.from(text);
  if (bytes.length > MAX_BYTES) {
    return refusal('too-large', { bytes: bytes.length, limit: MAX_BYTES,
      message: `Routing file is too large (${mbText(bytes.length)}; limit 4 MB). Shorten role descriptions or remove some roles.` });
  }
  const { digest, error, config: cleaned } = parseRouting(bytes, ...context, { rejectIgnored: true });
  if (error) return { ok: false, ...error };
  let target, temporary, rollback;
  try {
    root = fs.realpathSync.native(root);
    if (read().digest !== base) return refusal('file-changed');
    target = locate(root);
    if (target.error) return refusal('file-unwritable');
    if (!target.dir) {
      try { fs.mkdirSync(target.folder, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      target = locate(root);
      if (!target.dir || target.error) return refusal('file-unwritable');
    }
    removeStaleTemps(target);
    temporary = path.join(target.folder, '.routing-' + randomUUID() + '.tmp');
    fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    if (read().digest !== base) return refusal('file-changed');
    rollback = beforeRename(digest, cleaned);
    if (read().digest !== base) { rollback(); return refusal('file-changed'); }
    const current = locate(root);
    if (current.error || !sameNode(target.dir, current.dir)) throw new Error('Routing directory changed.');
    fs.renameSync(temporary, target.file);
    readCache.delete(root);
    return { ok: true };
  } catch {
    rollback?.();
    return refusal('file-unwritable');
  } finally {
    if (temporary) {
      try { if (sameNode(stat(target.folder), target.dir)) fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
    }
  }
}

function reviewRoleState(item) {
  if (!item) return null;
  const { row, seat } = item, { enabled, fresh, from, name, duty, outputs, definition } = row;
  return {
    enabled, fresh, ...(seat && { model: seat.model, effort: seat.effort }), fast: seat?.fast ?? false,
    ...(seat?.ultracode === true && { ultracode: true }),
    ...(from && { from }), ...(row.source === 'custom' && { custom: { name, duty, outputs } }), definition,
  };
}

function diffRole(id, before, after, diff) {
  const oldState = reviewRoleState(before), newState = reviewRoleState(after);
  if (isDeepStrictEqual(oldState, newState)) return null;
  for (const field of ['enabled', 'fresh', 'from', 'model', 'effort', 'fast', 'ultracode']) diff(id, field, oldState?.[field], newState?.[field]);
  for (const field of ['name', 'duty', 'outputs']) diff(id, field, oldState?.custom?.[field], newState?.custom?.[field]);
  for (const field of Object.keys(newState?.definition ?? oldState.definition)) {
    const beforeValue = oldState?.definition?.[field], afterValue = newState?.definition?.[field];
    if (!isDeepStrictEqual(beforeValue, afterValue)) diff(id, 'definition.' + field, JSON.stringify(beforeValue), JSON.stringify(afterValue));
  }
  let status = 'changed';
  if (!oldState || !oldState.enabled && newState?.enabled) status = 'added';
  else if (!newState || oldState.enabled && !newState.enabled) status = 'removed';
  return { role: id, source: (after ?? before).row.source, status, before: oldState, after: newState };
}

// `discussion`: that setting as it holds now.
function reviewFile(file, reason, team, previous, catalog, discussion = null) {
  const { config, digest } = file, ignored = [], noModel = [], stopped = [], adjusted = [], changes = [], roleChanges = [], flags = [];
  for (const entry of file.ignored) {
    const why = file.ignoredReasons?.[entry] ?? entry;
    if (why.noModel) noModel.push(why.noModel);
    else ignored.push(why);
  }
  const flag = (code, role, text) => flags.push({ code, role, ...(text !== undefined && { text }) });
  const rank = model => catalog.find(row => row.model === model)?.rank ?? rankByName(model);
  const listed = model => catalog.some(row => row.model === model && row.listed !== false);
  const diff = (role, field, from, to) => {
    if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ role, field, from, to });
  };
  const byId = ({ team: items, researchLead }) => new Map([...items, researchLead].map(item => [item.row.id, item]));
  const oldRoles = byId(previous), nextRoles = byId(team);
  for (const id of new Set([...oldRoles.keys(), ...nextRoles.keys()])) {
    const before = oldRoles.get(id), after = nextRoles.get(id), role = after?.row, old = before?.row, seat = after?.seat;
    if (!old?.enabled && !role?.enabled && !Object.hasOwn(config.roles, id)) continue;
    const change = diffRole(id, before, after, diff);
    if (change) roleChanges.push(change);
    if (role?.source === 'custom') flag('custom-text', id, role.name);
    if (!role?.enabled || !seat) continue;
    const row = catalog.find(row => row.model === seat.model), start = lowerSeat(seat, row, { isLead: role.kind === 'lead' });
    const stop = seatStop(start, row);
    if (stop) stopped.push({ role: id, ...stop });
    else if (start.lowered) adjusted.push({ role: id, model: start.model, ...start.lowered });
    const modelChanged = !old?.enabled || before.seat?.model !== seat.model;
    if (modelChanged && rank(seat.model) === 3) flag('expensive-model', id, seat.model);
    if (modelChanged && !listed(seat.model)) flag('unlisted-model', id, seat.model);
    if (start.fast && (!old?.enabled || !before.seat?.fast || seat.fast === 'ultrafast' && before.seat.fast !== seat.fast)) flag('fast-on', id, seat.model);
    if (['xhigh', 'max'].includes(seat.effort) && (!old?.enabled || before.seat?.effort !== seat.effort)) flag('high-effort', id);
  }
  const wanted = config.discussion ?? null;
  return { digest, reason, config, changes, roleChanges, flags, ignored, noModel, stopped, adjusted,
    ...(!isDeepStrictEqual(discussion, wanted) && { discussion: { before: discussion, after: wanted } }) };
}

function canonicalPath(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  let resolved;
  try { resolved = fs.realpathSync.native(dir); }
  catch { resolved = path.resolve(dir); }
  const normalized = path.resolve(resolved);
  return process.platform === 'win32' ? normalized.replace(/\\/g, '/').toLowerCase() : normalized;
}

const isPathTrustRecord = record => !!record && typeof record === 'object' && !Array.isArray(record) && typeof record.digest === 'string' && record.digest.length > 0;

function lookupPathTrust(stored, projectPath) {
  const map = stored?.trustByPath;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const key = canonicalPath(projectPath);
  if (!key || !Object.hasOwn(map, key)) return null;
  return isPathTrustRecord(map[key]) ? map[key] : null;
}

function recordPathTrust(existing, projectPath, digest, acceptedAt, limit = MAX_TRUST_BY_PATH) {
  const key = canonicalPath(projectPath);
  if (!key || typeof digest !== 'string' || !digest) return existing;
  const entries = [];
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    for (const [entryKey, record] of Object.entries(existing)) {
      if (entryKey === key || !isPathTrustRecord(record)) continue;
      entries.push([entryKey, { digest: record.digest, acceptedAt: Number.isFinite(record.acceptedAt) ? record.acceptedAt : 0 }]);
    }
  }
  entries.push([key, { digest, acceptedAt: Number.isFinite(acceptedAt) ? acceptedAt : 0 }]);
  if (entries.length > limit) {
    const ranked = entries.map((entry, index) => ({ entry, index }))
      .sort((a, b) => (b.entry[1].acceptedAt - a.entry[1].acceptedAt) || (b.index - a.index))
      .slice(0, limit)
      .sort((a, b) => a.index - b.index);
    return Object.fromEntries(ranked.map(item => item.entry));
  }
  return Object.fromEntries(entries);
}

function routingState(project, file, stored, seen = false, acceptedConfig) {
  const id = project?.id, remote = project?.kind === 'ssh';
  const local = id && Object.hasOwn(stored.local || {}, id) ? stored.local[id] : null;
  const trust = id && Object.hasOwn(stored.trust || {}, id) ? stored.trust[id] : null;
  const pathTrust = !remote && !trust ? lookupPathTrust(stored, project?.path) : null;
  const source = { layer: local ? 'local' : 'template', state: 'absent', remote, path: project && !remote ? ROUTING_PATH : null, digest: file.digest, actions: [] };
  if (!file.digest) {
    if (!remote && (trust || seen)) source.notice = 'file-deleted';
    return { source, config: local };
  }
  if (file.config && trust?.digest === file.digest && isDeepStrictEqual(file.config, acceptedConfig === undefined ? trust.config : acceptedConfig)) {
    return { source: { ...source, layer: 'file', state: 'trusted' }, config: file.config };
  }
  if (file.config && pathTrust?.digest === file.digest) {
    return { source: { ...source, layer: 'file', state: 'trusted' }, config: file.config };
  }
  const rejected = trust?.rejected === file.digest;
  source.state = rejected ? 'rejected' : file.error ? 'invalid' : 'pending';
  if (file.error) source.error = file.error;
  if (file.raw !== undefined) source.raw = file.raw;
  if (file.config) source.actions.push('apply');
  if (!rejected) source.actions.push('keep');
  if (!['link', 'not-file'].includes(file.error?.code)) source.actions.push('overwrite');
  if (trust?.config) source.layer = 'accepted';
  return { source, config: trust?.config ?? local, reason: trust?.digest || trust?.rejected || pathTrust?.digest ? 'changed' : 'new-on-machine' };
}

module.exports = { MAX_BYTES, MAX_TRUST_BY_PATH, ROUTING_PATH, canonicalJSON, canonicalPath, lookupPathTrust,
  recordPathTrust, readRouting, writeRouting, serializeRouting, routingState, reviewFile, routingWatch };
