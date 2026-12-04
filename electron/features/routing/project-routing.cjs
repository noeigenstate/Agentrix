const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual, TextDecoder } = require('node:util');
const { rankByName } = require('./seat-rules.mjs');
const { resolveMemorySeat } = require('./service-seats.cjs');
const { cleanConfig, resolveTeam, validateTeam } = require('./team-roles.cjs');

const ROUTING_PATH = '.agentrix/routing.json';
const MAX_BYTES = 512 * 1024;
const MAX_TRUST_BY_PATH = 256;
const FORMAT = 'agentrix-routing';
const hash = (...parts) => {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  return digest.digest('hex');
};
const invalid = (code, digest, raw, { role, field } = {}) => ({
  digest, raw, error: { code, message: code, ...(role && { role }), ...(field && { field }) },
});
const refusal = code => ({ ok: false, code, message: code });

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

function parseRouting(bytes, entry, catalog, defaults, { rejectIgnored = false } = {}) {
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
  if (Number.isInteger(document.version) && document.version > 1) return invalid('newer-version', digest, raw);
  if (document.version !== 1) return invalid('bad-format', digest, raw);
  // Digest the entire legacy document before discarding obsolete configuration.
  const { format, version, operations, ...body } = document;
  try {
    const { config, ignored } = cleanConfig(body, entry, catalog, { stored: true, file: true, rejectIgnored });
    const team = resolveTeam(entry, config, defaults);
    const error = validateTeam(team, entry);
    if (error) return invalid(error.code, digest, raw, error);
    const legacyCopies = Object.keys(config.roles).filter(id => id.startsWith('x-') && body.roles[id].definition === undefined);
    return { digest, raw, config, ignored, legacyCopies };
  } catch (error) {
    return invalid(error.code || 'bad-format', digest, raw, error);
  }
}

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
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
      signature: target.error?.digest ?? (info ? [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':') : '') };
  } catch {
    return { folder: null, signature: 'unreadable' };
  }
}

function readRouting(root, ...context) {
  try { return readAtRoot(fs.realpathSync.native(root), ...context); }
  catch (error) { return error.code === 'ENOENT' ? { digest: null } : nodeError('not-file'); }
}

function readAtRoot(root, entry, catalog, defaults) {
  let handle;
  try {
    const target = locate(root);
    if (target.error) return target.error;
    if (!target.info) return { digest: null };
    handle = fs.openSync(target.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const opened = fs.fstatSync(handle), current = locate(root);
    if (!opened.isFile() || current.error || !sameNode(opened, current.info) || !sameNode(target.dir, current.dir)) {
      return current.error || nodeError('not-file', opened);
    }
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(handle, buffer, length, buffer.length - length, length);
      if (!read) break;
      length += read;
    }
    const bytes = buffer.subarray(0, length), after = fs.fstatSync(handle);
    if (length > MAX_BYTES || after.size > MAX_BYTES) return invalid('too-large', hash('big\0', after.size + ':' + after.mtimeMs + ':', bytes));
    return parseRouting(bytes, entry, catalog, defaults);
  } catch (error) {
    return error.code === 'ELOOP' ? nodeError('link') : nodeError('not-file');
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

function serializeRouting(config) {
  const { conductor, order, roles, services } = config;
  return JSON.stringify({
    format: FORMAT, version: 1, ...(conductor && { conductor: true }), ...(order && { order }), roles,
    ...(services && Object.keys(services).length && { services }),
  }, null, 2) + '\n';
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
  const read = () => readAtRoot(root, ...context);
  const text = serializeRouting(config), bytes = Buffer.from(text);
  if (bytes.length > MAX_BYTES) return refusal('too-large');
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

function reviewServices(config, previousConfig, rank, listed, diff, flag) {
  const before = resolveMemorySeat(previousConfig), after = resolveMemorySeat(config);
  if (isDeepStrictEqual(before, after)) return [];
  const role = 'services.memory';
  diff(role, 'enabled', before.enabled, after.enabled);
  if (!isDeepStrictEqual(before.chain, after.chain)) diff(role, 'chain', before.chain, after.chain);
  if (after.enabled) {
    for (const entry of after.chain) {
      if (rank(entry.model) === 3) flag('expensive-model', role, entry.model);
      if (!listed(entry.model)) flag('unlisted-model', role, entry.model);
      if (entry.fast) flag('fast-on', role, entry.model);
      if (['xhigh', 'max'].includes(entry.effort)) flag('high-effort', role, entry.model);
    }
  }
  const status = !before.enabled && after.enabled ? 'added' : before.enabled && !after.enabled ? 'removed' : 'changed';
  return [{ service: 'memory', status, before, after }];
}

function reviewFile(file, reason, team, previous, catalog, previousConfig = null) {
  const { config, digest, ignored } = file, changes = [], roleChanges = [], flags = [];
  const flag = (code, role, text) => flags.push({ code, role, ...(text !== undefined && { text }) });
  const rank = model => catalog.find(row => row.model === model)?.rank ?? rankByName(model);
  const listed = model => catalog.some(row => row.model === model && row.listed !== false);
  const diff = (role, field, from, to) => {
    if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ role, field, from, to });
  };
  const oldRoles = new Map(previous.team.map(item => [item.row.id, item]));
  const nextRoles = new Map(team.team.map(item => [item.row.id, item]));
  for (const id of new Set([...oldRoles.keys(), ...nextRoles.keys()])) {
    const before = oldRoles.get(id), after = nextRoles.get(id), role = after?.row, old = before?.row, seat = after?.seat;
    if (!old?.enabled && !role?.enabled && !Object.hasOwn(config.roles, id)) continue;
    const change = diffRole(id, before, after, diff);
    if (change) roleChanges.push(change);
    if (role?.source === 'custom') flag('custom-text', id, role.name);
    if (!role?.enabled || !seat) continue;
    const modelChanged = !old?.enabled || before.seat?.model !== seat.model;
    if (modelChanged && rank(seat.model) === 3) flag('expensive-model', id, seat.model);
    if (modelChanged && !listed(seat.model)) flag('unlisted-model', id, seat.model);
    if (seat.fast && (!old?.enabled || !before.seat?.fast || seat.fast === 'ultrafast' && before.seat.fast !== seat.fast)) flag('fast-on', id, seat.model);
    if (['xhigh', 'max'].includes(seat.effort) && (!old?.enabled || before.seat?.effort !== seat.effort)) flag('high-effort', id);
  }
  const serviceChanges = reviewServices(config, previousConfig, rank, listed, diff, flag);
  return { digest, reason, config, changes, roleChanges, serviceChanges, flags, ignored };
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

module.exports = { MAX_BYTES, MAX_TRUST_BY_PATH, ROUTING_PATH, canonicalPath, lookupPathTrust, recordPathTrust, readRouting, writeRouting, routingState, reviewFile, routingWatch };
