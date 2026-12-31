const modelSeats = require('./model-seats.cjs');
const { roleLocks, validRoleId, validCustomRoleId, normalizeRoleText, checkTeamRules, orderRoles, compactOrder } = require('./role-rules.mjs');
const {
  normalizeRoleDefinition, isLegacyRoleDefinition, normalizeLegacyRoleDefinition, mergeLegacyRoleDefinition,
} = require('./role-definition.mjs');
const { currentDefault, factoryDefinition, isLegacyDefaultDefinition, retiredRole, roleIds } = require('./role-defaults.cjs');
const { roleDefinitionText, roleCardKey } = require('../agents/role-definition.cjs');
const { writeSeatMap, SEAT_BYTES } = require('../agents/call-seat.cjs');
const { adapterOfModel, agentOfModel, validModel } = require('./seat-rules.mjs');
const { agentIds } = require('../cli-adapters/registry.mjs');
const { outsideFences, region } = require('./guide-format.cjs');
const { RESEARCH_LEAD, researchLead } = require('./position-seats.cjs');
const { cleanDiscussion, keptDiscussion } = require('./discussion.cjs');

const seatKeys = ['model', 'effort', 'fast', 'ultracode'];
const positionKeys = ['model', 'effort', 'fast', 'enabled'];
const roleKeys = [...seatKeys, 'enabled', 'fresh', 'from', 'name', 'duty', 'outputs', 'definition'];
const textKeys = ['name', 'duty', 'outputs'];
const movedToLibrary = new Set(['devops', 'security']);
const V1_DEFAULT_SEATS = Object.freeze(['product', 'architect', 'designer', 'developer', 'reviewer', 'qa']);
const developerSpecialties = new Set(['frontend', 'backend', 'performance', 'desktop', 'database', 'ai']);
const codexLibraryRoles = new Set(['concept-art']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const emptyConfig = () => ({ roles: {} });
// Copies of a role follow their number, x-qa-2 before x-qa-10, as the window draws them (src/features/agents/routing-seats.ts byNumber).
const numbers = new Intl.Collator('en', { numeric: true });
const byNumber = (a, b) => numbers.compare(a, b) || (a < b ? -1 : Number(a > b));
function hasConfiguredV1Team(config) {
  if (!object(config)) return false;
  const roles = object(config.roles) ? config.roles : {};
  return config.conductor === true
    || (Array.isArray(config.order) && config.order.length > 0)
    || Object.keys(roles).some(id => id !== 'orchestrator');
}

function expandV1Team(config) {
  if (!hasConfiguredV1Team(config)) return config;
  const roles = { ...(object(config.roles) ? config.roles : {}) };
  for (const id of V1_DEFAULT_SEATS) {
    if (roles[id] === undefined) roles[id] = { enabled: true };
    else if (object(roles[id]) && roles[id].enabled === undefined) roles[id] = { ...roles[id], enabled: true };
  }
  return { ...config, roles };
}
const fail = (code, role, field, extra) => {
  throw Object.assign(new Error(extra?.message ?? field ?? code), { code, role, ...(field && { field }), ...extra });
};
const unknownKey = (value, keys) => Object.keys(value).some(key => !keys.includes(key));
const unsafeFileModel = value => {
  const name = typeof value === 'string' ? value.trim() : '';
  return validModel(name) && (name.endsWith(':') || name.includes('://'));
};
// A saved card order: distinct role ids. Ids that name no role are kept until the next save compacts them away.
const badOrder = order => order !== undefined && (!Array.isArray(order) || !order.every(validRoleId) || new Set(order).size !== order.length);
const summaryLine = description => String(description || '').split(/\r?\n/).find(line => line.trim())?.trim() ?? '';
const mapRetiredId = id => retiredRole(id)?.replacement ?? id;

const LEGACY_DEFAULT = Symbol('legacyDefault');

const cardLimitError = error => error.code === 'role-card-too-large'
  ? { bytes: error.bytes, limit: error.limit, message: `Role description is too large (${Math.ceil(error.bytes / 1024)} KB; limit 256 KB). Shorten the role description.` }
  : undefined;

// A stored text that is an earlier shipped one follows the shipped text: a role drops it, a copy, which holds its text in full, gets today's.
function storedDefault(id, ...forms) {
  if (!validCustomRoleId(id)) return forms.some(form => isLegacyDefaultDefinition(id, form)) ? { legacyDefault: true } : undefined;
  const definition = forms.map(currentDefault).find(Boolean);
  return definition && { definition };
}

function parseRoleDefinition(id, rawDef, stored, names, name = '') {
  if (stored && isLegacyRoleDefinition(rawDef)) {
    const { legacy, error } = normalizeLegacyRoleDefinition(rawDef, { mapId: mapRetiredId });
    if (error) fail(error.code, id, error.field);
    const current = storedDefault(id, rawDef, legacy);
    if (current) return current;
    const merged = mergeLegacyRoleDefinition(legacy, { names, name });
    if (merged.error) fail(merged.error.code, id, merged.error.field, cardLimitError(merged.error));
    return { definition: merged.definition };
  }
  const { definition, error } = normalizeRoleDefinition(rawDef, { name });
  if (error) fail(error.code, id, error.field, cardLimitError(error));
  return stored && storedDefault(id, definition) || { definition };
}

function customFields(id, raw, entry, stored, names) {
  const sources = roleIds(entry).slice(1);
  if (!validCustomRoleId(id) || raw.from !== undefined && !sources.includes(raw.from)) fail('invalid-role', id);
  const name = normalizeRoleText('name', raw.name);
  if (name === null) fail('role-text', id, 'name');
  if (raw.definition !== undefined) {
    const { definition } = parseRoleDefinition(id, raw.definition, stored, names, name);
    return { name, definition, ...(raw.from && { from: raw.from }) };
  }
  const duty = normalizeRoleText('duty', raw.duty ?? '');
  const outputs = normalizeRoleText('outputs', raw.outputs ?? '');
  if (raw.from === undefined && raw.duty === undefined && raw.outputs === undefined) fail('role-definition', id, 'definition');
  if (raw.duty !== undefined && duty === null) fail('role-text', id, 'duty');
  if (outputs === null) fail('role-text', id, 'outputs');
  const base = factoryDefinition(entry, raw.from ?? 'architect');
  const rest = base.description.split('\n').slice(1).join('\n').replace(/^\n+/, '');
  const parts = [duty || summaryLine(base.description), rest, outputs ? '交出：' + outputs : ''].filter(Boolean);
  const { definition, error } = normalizeRoleDefinition({ description: parts.join('\n\n'), access: base.access }, { name });
  if (error) fail(error.code, id, error.field, cardLimitError(error));
  return { name, definition, ...(raw.from && { from: raw.from }), ...(duty && { duty }), ...(outputs && { outputs }) };
}

function roleConfig(id, raw, entry, catalog, stored, ignored, reasons, names, remote, saved) {
  if (stored && !validRoleId(id)) fail('bad-format');
  if (!object(raw)) fail('invalid-role', id);
  if (unknownKey(raw, roleKeys)) fail('unknown-key', id);
  const position = id === RESEARCH_LEAD;
  if (position && unknownKey(raw, positionKeys)) fail('invalid-role', id);
  const shipped = position || entry.seats.includes(id) || entry.library?.includes(id) || retiredRole(id);
  const custom = id.startsWith('x-');
  if (!shipped && !custom) {
    if (!ignored) fail('invalid-role', id);
    ignored.push('roles.' + id);
    return null;
  }
  const fields = {};
  for (const key of ['enabled', 'fresh']) if (Object.hasOwn(raw, key)) {
    if (typeof raw[key] !== 'boolean') fail('invalid-role', id);
    // Who checks is no setting: a role that checks always does. Only an older file's `true` on another role still counts.
    if (key !== 'fresh' || raw.fresh) fields[key] = raw[key];
  }
  if (custom) Object.assign(fields, customFields(id, raw, entry, stored, names));
  else {
    if (['from', ...textKeys].some(key => Object.hasOwn(raw, key))) fail('invalid-role', id);
    if (raw.definition !== undefined) {
      const roleName = entry.roles?.find(role => role.id === id)?.name ?? retiredRole(id)?.name?.zh ?? id;
      const parsed = parseRoleDefinition(id, raw.definition, stored, names, roleName);
      if (parsed.definition) fields.definition = parsed.definition;
      if (parsed.legacyDefault) fields[LEGACY_DEFAULT] = true;
    }
  }
  const isLead = position || id === entry.seats[0];
  // A role that is off runs nothing: its choice is kept as it is and judged when the role joins the team.
  const off = (position || !isLead) && raw.enabled === false;
  if (Object.hasOwn(raw, 'ultracode') && typeof raw.ultracode !== 'boolean') fail('ultracode-not-allowed', id);
  if (seatKeys.some(key => Object.hasOwn(raw, key) && (key !== 'ultracode' || isLead))) {
    try {
      Object.assign(fields, modelSeats.cleanSeat(raw, id, catalog, stored || off, isLead, remote, saved));
      // A write may carry a stopped seat in the form it was read in, never a new name that is none.
      if (!ignored && fields.model !== raw.model && !validModel(fields.model)) fail('invalid-model', id);
    }
    catch (error) {
      if (!ignored) throw error;
      const entry = `roles.${id}.seat`;
      ignored.push(entry);
      reasons[entry] = raw.model === undefined ? { noModel: id } : `roles.${id}: ${error.message}`;
    }
  }
  return fields;
}

// `saved` holds the roles a new save starts from: a seat it leaves alone never fails it.
function cleanConfig(raw, entry, catalog, { stored = false, file = false, rejectIgnored = false, legacyCopies = [], remote = false, saved = {} } = {}) {
  if (!object(raw) || !object(raw.roles)) fail('bad-format');
  // Tolerate the legacy preset field and the retired services block (the memory model seat) on read: neither is checked,
  // reported or kept in the normalized config.
  if (unknownKey(raw, ['roles', 'conductor', 'order', 'discussion', 'services', 'preset'])) fail('unknown-key');
  if (raw.conductor !== undefined && typeof raw.conductor !== 'boolean' || badOrder(raw.order)) fail('bad-format');
  // `ignoredReasons` says why an ignored entry that has more to tell than its place is left out: in words, or
  // `{ noModel: role }` for a depth or speed without a model, which the window words.
  const ignored = stored && !rejectIgnored ? [] : null, ignoredReasons = {};
  const { value: discussion, problem } = cleanDiscussion(raw.discussion);
  if (problem) {
    if (!ignored) fail('invalid-discussion', undefined, 'discussion', { message: problem });
    ignored.push('discussion');
    ignoredReasons.discussion = `discussion: ${problem}`;
  }
  const names = Object.fromEntries(Object.entries(raw.roles)
    .flatMap(([id, value]) => validCustomRoleId(id) && typeof value?.name === 'string' && value.name.trim() ? [[id, value.name.trim()]] : []));
  const roles = Object.fromEntries(Object.entries(raw.roles).flatMap(([id, value]) => {
    if (file && unsafeFileModel(value?.model)) fail('bad-format', id);
    const input = stored && object(value) ? { ...value } : value;
    if (stored && object(input) && legacyCopies.includes(id)) delete input.definition;
    const fields = roleConfig(id, input, entry, catalog, stored, ignored, ignoredReasons, names, remote, Object.hasOwn(saved, id) ? saved[id] : null);
    if (!fields) return [];
    const configured = Object.hasOwn(input, 'fresh') || Object.keys(fields).some(key => key !== 'enabled') || Boolean(fields[LEGACY_DEFAULT]);
    delete fields[LEGACY_DEFAULT];
    const retired = retiredRole(id);
    if (retired && fields.enabled !== true && !configured) return [];
    if (stored && !rejectIgnored && raw.preset === undefined && fields.enabled === undefined && configured && (retired || movedToLibrary.has(id))) {
      fields.enabled = true;
    }
    return [[id, fields]];
  }));
  const config = { roles, ...(raw.order?.length && { order: [...raw.order] }), ...(raw.conductor && { conductor: true }), ...(discussion && { discussion }) };
  return { config, ignored: ignored?.slice(0, 16) ?? [], ...(Object.keys(ignoredReasons).length && { ignoredReasons }) };
}

function baseRows(entry, { roles }) {
  const source = new Map((entry.roles || []).map(role => [role.id, role]));
  const seats = entry.seats;
  const copied = new Set(Object.values(roles).map(role => role.from));
  const library = roleIds(entry).filter(id => !seats.includes(id) && (!retiredRole(id) || Object.hasOwn(roles, id) || copied.has(id)));
  const row = (id, type) => {
    const retired = retiredRole(id);
    const definition = factoryDefinition(entry, id);
    const defaultFresh = !!entry.fresh?.includes(id) || id === 'reviewer' || id === 'a11y';
    const kind = definedKind(id, seats[0], definition, defaultFresh);
    return {
      ...source.get(id) || { id, name: retired?.name.zh ?? id, duty: summaryLine(definition.description), detail: '', outputs: '' },
      definition, definitionEnglish: factoryDefinition(entry, id, 'en'),
      ...(retired && { deprecated: { replacement: retired.replacement } }),
      kind, source: type, defaultEnabled: type === 'builtin', defaultFresh, locked: roleLocks(kind, type),
    };
  };
  const rows = seats.map(id => row(id, 'builtin'));
  const writer = rows.findIndex(item => item.id === 'developer');
  rows.splice(writer === -1 ? rows.length : writer + 1, 0, ...library.map(id => row(id, 'library')));
  return rows;
}

const seatFrom = override => override.model === undefined ? undefined : Object.fromEntries(seatKeys.filter(key => Object.hasOwn(override, key)).map(key => [key, override[key]]));

function libraryDefault(defaults, lead) {
  const model = 'sonnet', provider = agentOfModel(model);
  const seats = Object.values(defaults), effort = seats.find(seat => seat.model === model)?.effort ?? 'high';
  return lead && (seats.some(seat => agentOfModel(seat.model) === provider) ? { model, effort } : lead);
}

function codexDefault(defaults) {
  const provider = agentOfModel('gpt-6.1-sol');
  const seat = Object.values(defaults).find(item => item?.model && agentOfModel(item.model) === provider);
  return seat && { ...seat };
}

function definedKind(id, lead, definition, fresh) {
  if (id === lead) return 'lead';
  if (definition.access === 'scoped' || definition.access === 'all') return 'author';
  return fresh ? 'reviewer' : 'member';
}

function customRow(entry, id, value, inherited, defaultFresh) {
  const { name, from } = value, definition = value.definition ?? customFields(id, value, entry, true, {}).definition;
  const fresh = value.fresh ?? defaultFresh;
  const kind = definedKind(id, entry.seats[0], definition, fresh);
  return { inherited, seat: seatFrom(value) ?? inherited, row: {
    id, name, definition, duty: summaryLine(definition.description), outputs: value.outputs ?? '', detail: '', kind, source: 'custom',
    ...(from ? { from, inherits: from } : inherited ? { defaultSeat: inherited } : {}), defaultEnabled: true, defaultFresh, enabled: value.enabled ?? true, fresh, locked: roleLocks(kind, 'custom'),
  } };
}

function resolveTeam(entry, config, defaults) {
  const builtIn = baseRows(entry, config), overrides = config.roles;
  const librarySeat = libraryDefault(defaults, defaults[entry.seats[0]]);
  const codexSeat = codexDefault(defaults);
  const rows = new Map(builtIn.map(row => [row.id, row]));
  const picks = new Map();
  const chosen = id => {
    if (picks.has(id)) return picks.get(id);
    const row = rows.get(id), override = Object.hasOwn(overrides, id) ? overrides[id] : {};
    const inherits = row.source === 'library' && developerSpecialties.has(id) && rows.has('developer') ? 'developer' : undefined;
    const defaultSeat = id === 'docs' || id === 'a11y' ? librarySeat
      : codexLibraryRoles.has(id) && codexSeat ? codexSeat
        : defaults[id] ?? (row.source === 'library' ? librarySeat : undefined);
    const inherited = inherits ? chosen(inherits).seat : defaultSeat;
    const definition = override.definition ?? row.definition, fresh = override.fresh ?? row.defaultFresh;
    const kind = definedKind(id, entry.seats[0], definition, fresh);
    const resolved = { inherited, seat: seatFrom(override) ?? inherited, row: {
      ...row, definition, definitionEnglish: override.definition ?? row.definitionEnglish, kind, ...(inherits ? { inherits } : { defaultSeat }),
      // The window copies a role into the template from its shipped text, never from this project's.
      ...(override.definition && { shipped: { definition: row.definition, definitionEnglish: row.definitionEnglish } }),
      enabled: override.enabled ?? row.defaultEnabled, fresh,
    } };
    picks.set(id, resolved);
    return resolved;
  };
  const custom = Object.keys(overrides).sort(byNumber).filter(validCustomRoleId).map(id => [id, overrides[id]]);
  const shipped = builtIn.flatMap(base => {
    const resolved = chosen(base.id);
    return [resolved, ...custom.filter(([, value]) => value.from === base.id)
      .map(([id, value]) => customRow(entry, id, value, resolved.seat, resolved.row.fresh))];
  });
  // A role made without copying another runs with Developer's model until it picks its own.
  const developerSeat = rows.has('developer') ? chosen('developer').seat : undefined;
  shipped.push(...custom.filter(([, value]) => !value.from).map(([id, value]) => customRow(entry, id, value, developerSeat, false)));
  const team = orderRoles(shipped, config.order, item => item.row);
  const roles = team.map(item => item.row), enabled = roles.filter(row => row.enabled);
  return { team, order: compactOrder(shipped.map(item => item.row), config.order), shippedOrder: builtIn.map(row => row.id),
    roles: [...enabled, ...roles.filter(row => !row.enabled)], seats: enabled.map(row => row.id),
    authors: enabled.filter(row => row.kind === 'author').map(row => row.id),
    reviewers: enabled.filter(row => row.kind === 'reviewer').map(row => row.id),
    fresh: enabled.filter(row => row.fresh).map(row => row.id),
    researchLead: researchLead(config, chosen(entry.seats[0]).seat),
    effective: Object.fromEntries(team.filter(({ row, seat }) => row.enabled && seat).map(({ row, seat }) => [row.id, { ...seat }])) };
}

const englishNamesByEntry = new WeakMap();

function englishNames(entry) {
  if (englishNamesByEntry.has(entry)) return englishNamesByEntry.get(entry);
  const { visible } = outsideFences((entry.text || '').split(/\r?\n/));
  const names = ['team', 'library'].flatMap(name => {
    const bounds = region(visible, name);
    return bounds ? visible.slice(bounds.start + 1, bounds.end).flatMap(line => {
      const [, id, label] = line.split('|').map(cell => cell.trim());
      return label && (entry.seats.includes(id) || entry.library?.includes(id)) ? [label] : [];
    }) : [];
  });
  englishNamesByEntry.set(entry, names);
  return names;
}

function validateTeam(team, entry) {
  const error = checkTeamRules(team.roles, entry ? englishNames(entry) : []);
  return error ? { ok: false, ...error, message: error.code } : null;
}

function withHistoricalRoles(entry, config, defaults, usedSeats) {
  for (const id of usedSeats) {
    if (Object.keys(config.roles[id] ?? {}).length) continue;
    const candidate = { ...config, roles: { ...config.roles, [id]: { enabled: true } } };
    if (!validateTeam(resolveTeam(entry, candidate, defaults), entry)) config = candidate;
  }
  return config;
}

function compactConfig(entry, config, activeDefaults) {
  const installed = Object.fromEntries(agentIds().map(id => [id, true]));
  const defaults = modelSeats.defaultsFor(installed, [], roleIds(entry));
  const team = resolveTeam(entry, config, defaults);
  const active = activeDefaults && resolveTeam(entry, config, activeDefaults);
  const roles = Object.fromEntries(team.team.flatMap(({ row, seat }) => {
    if (!Object.hasOwn(config.roles, row.id)) return [];
    const override = config.roles[row.id];
    const fields = row.source === 'custom' ? { name: row.name, ...(row.from && { from: row.from }), definition: row.definition }
      : override.definition ? { definition: row.definition } : {};
    const detach = retiredRole(row.from);
    if (detach) delete fields.from;
    if (row.enabled !== row.defaultEnabled || movedToLibrary.has(row.id) && override.enabled === false) fields.enabled = row.enabled;
    if (row.fresh !== row.defaultFresh) fields.fresh = row.fresh;
    // The owner's choice stays a choice, also when it equals the default; only a reset takes it out of the config.
    Object.assign(fields, seatFrom(override));
    if (detach) {
      const choice = active?.team.find(item => item.row.id === row.id)?.seat ?? seat;
      if (choice) Object.assign(fields, choice);
      if (row.fresh) fields.fresh = true;
    }
    // Explicit enabled: false distinguishes saved settings for retired/moved roles from legacy implicit enablement, and marks a kept seat as off.
    if (!row.enabled && Object.keys(fields).length && (override.enabled === false && fields.model || row.deprecated || movedToLibrary.has(row.id))) fields.enabled = false;
    return Object.keys(fields).length ? [[row.id, fields]] : [];
  }));
  const position = config.roles[RESEARCH_LEAD];
  if (position?.enabled || position?.model !== undefined) roles[RESEARCH_LEAD] = { enabled: position.enabled === true, ...seatFrom(position) };
  const order = Object.values(config.roles).some(value => retiredRole(value.from))
    ? compactOrder(resolveTeam(entry, { roles }, defaults).team.map(item => item.row), team.seats)
    : team.order;
  const discussion = keptDiscussion(config.discussion, team.roles.map(row => row.id));
  return { roles, ...(order && { order }), ...(config.conductor && { conductor: true }), ...(discussion && { discussion }) };
}

const dispatchChoice = (choice, catalog, remote, isLead = false) =>
  modelSeats.lowerSeat(choice, catalog?.find(row => row.model === choice.model), { isLead, remote });

function buildSeatSnapshot(map, catalog, roles, { localCard, remote = false, roleDir, lead = 'orchestrator', issues = [] } = {}) {
  if (!map) return null;
  const byId = new Map(roles?.map(role => [role.id, role]));
  const blocking = new Map();
  for (const issue of issues || []) {
    // The issues were read with the saved team: a role outside the map is not part of this start.
    if (blocking.has(issue.slot) || !Object.hasOwn(map, issue.slot)) continue;
    const message = modelSeats.seatUnavailableMessage(issue, map[issue.slot]);
    if (message) blocking.set(issue.slot, message);
  }
  const seats = Object.fromEntries(Object.entries(map).map(([id, choice]) => {
    const unavailable = modelSeats.unreadableSeat(choice) ?? blocking.get(id), written = modelSeats.writtenSeat(choice);
    choice = dispatchChoice(modelSeats.startSeat(choice), catalog, remote, id === lead);
    const role = byId.get(id), agentModel = choice.model === 'fable' ? 'fable'
      : choice.model.includes('[') ? null : modelSeats.agentAlias(choice.model, catalog || []);
    const extra = { ...(unavailable && { unavailable }), ...(written && { written }) };
    if (!role?.definition || role.kind === 'lead') return [id, { ...choice, agentModel, ...extra }];
    const text = roleDefinitionText(role), card = roleCardKey(text);
    localCard?.(card, text);
    return [id, { ...choice, agentModel, access: role.definition.access, fresh: role.fresh, card, ...extra }];
  }));
  if (roleDir && seats[lead]) seats[lead] = { ...seats[lead], roleDir };
  // Past its limit the file cannot be read at all. The notices go first: the window tells them from the seat issues too.
  const tooLarge = () => Buffer.byteLength(writeSeatMap(seats)) > SEAT_BYTES;
  if (tooLarge()) for (const seat of Object.values(seats)) delete seat.lowered;
  if (blocking.size && tooLarge()) {
    for (const id of blocking.keys()) if (seats[id] && !modelSeats.unreadableSeat(map[id])) delete seats[id].unavailable;
  }
  return seats;
}

const WORST_LEAD_SEAT = Object.freeze({
  model: 'm'.repeat(160), effort: 'e'.repeat(32), fast: 'ultrafast', ultracode: true, agentModel: 'sonnet',
});
const MIN_ROLE_DIR_JSON = 512;

// Largest serialized seat map a start can write for this team, accounting for lead CLI overrides, JSON-escaped roleDir,
// alias resolution after catalog load, and ultrafast retention over SSH.
function maxSeatSnapshotBytes(effective, catalog, roles, { lead = 'orchestrator', leads = null, roleDir, remote = false, includeRemote = false } = {}) {
  const measure = isRemote => {
    const dir = isRemote ? undefined
      : (typeof roleDir === 'string' && Buffer.byteLength(JSON.stringify(roleDir)) - 2 > MIN_ROLE_DIR_JSON ? roleDir : 'x'.repeat(MIN_ROLE_DIR_JSON));
    const snap = buildSeatSnapshot(effective, catalog, roles, { remote: isRemote, lead, roleDir: dir });
    if (!snap) return 0;
    for (const [id, entry] of Object.entries(snap)) {
      delete entry.lowered;
      if (id === lead) continue;
      const aliases = adapterOfModel(entry.model).manifest.models.aliases;
      if (entry.agentModel == null && aliases.length && !entry.model.includes('[')) {
        entry.agentModel = aliases.reduce((best, item) => item.length > best.length ? item : best, '');
      }
      if (effective[id]?.fast === 'ultrafast') entry.fast = 'ultrafast';
    }
    const leadBase = dir ? { roleDir: dir } : {};
    const candidates = [
      snap[lead],
      ...(leads ? Object.values(leads).filter(Boolean).map(choice => buildSeatSnapshot({ [lead]: choice }, catalog, roles, { remote: isRemote, lead, roleDir: dir })[lead]) : []),
      { ...WORST_LEAD_SEAT, ...leadBase },
    ].filter(Boolean);
    let max = 0;
    for (const choice of candidates) {
      snap[lead] = choice;
      const bytes = Buffer.byteLength(writeSeatMap(snap));
      if (bytes > max) max = bytes;
    }
    return max;
  };
  return includeRemote ? Math.max(measure(false), measure(true)) : measure(remote);
}

module.exports = { cleanConfig, compactConfig, emptyConfig, resolveTeam, validateTeam, movedToLibrary, withHistoricalRoles,
  V1_DEFAULT_SEATS, hasConfiguredV1Team, expandV1Team, dispatchChoice, buildSeatSnapshot, maxSeatSnapshotBytes };
