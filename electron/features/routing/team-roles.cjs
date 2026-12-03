const modelSeats = require('./model-seats.cjs');
const { roleLocks, validRoleId, validCustomRoleId, normalizeRoleText, checkTeamRules, orderRoles, compactOrder } = require('./role-rules.mjs');
const { normalizeRoleDefinition, ROLE_DEFINITION_LIMITS } = require('./role-definition.mjs');
const { factoryDefinition, isLegacyDefaultDefinition, retiredRole, roleIds } = require('./role-defaults.cjs');
const { adapterOfModel, agentOfModel } = require('./seat-rules.mjs');
const { cleanServices, compactServices } = require('./service-seats.cjs');
const { agentIds, canonicalModelId } = require('../cli-adapters/registry.mjs');
const { outsideFences, region } = require('./guide-format.cjs');

const seatKeys = ['model', 'effort', 'fast', 'ultracode'];
const roleKeys = [...seatKeys, 'enabled', 'fresh', 'from', 'name', 'duty', 'outputs', 'definition'];
const textKeys = ['name', 'duty', 'outputs'];
const movedToLibrary = new Set(['devops', 'security']);
const developerSpecialties = new Set(['frontend', 'backend', 'performance', 'desktop', 'database', 'ai']);
const codexLibraryRoles = new Set(['concept-art']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const emptyConfig = () => ({ roles: {} });
const fail = (code, role, field) => { throw Object.assign(new Error(field ?? code), { code, role, ...(field && { field }) }); };
const unknownKey = (value, keys) => Object.keys(value).some(key => !keys.includes(key));
const unsafeFileModel = value => typeof value === 'string' && (value.endsWith(':') || value.includes('://'));
// A saved card order: distinct role ids. Ids that name no role are kept until the next save compacts them away.
const badOrder = order => order !== undefined && (!Array.isArray(order) || order.length > 64 || !order.every(validRoleId) || new Set(order).size !== order.length);
const clippedDuty = duty => {
  const max = ROLE_DEFINITION_LIMITS.objective[1], chars = [...(duty || '')];
  return chars.length > max ? chars.slice(0, max).join('').trimEnd() : null;
};
const fileEffort = ({ model, effort }, catalog) => {
  if (effort === undefined || typeof model !== 'string') return true;
  const { efforts, fileEfforts } = adapterOfModel(model).manifest.models;
  if (efforts.includes(effort) || fileEfforts.includes(effort)) return true;
  const id = canonicalModelId(model);
  return catalog?.find(row => row.model === id)?.efforts.includes(effort) ?? false;
};

function migratedDefinition(definition) {
  if (!object(definition)) return definition;
  const result = { ...definition };
  for (const key of ['upstream', 'downstream']) {
    const ids = definition[key];
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) continue;
    const mapped = ids.map(id => retiredRole(id.trim())?.replacement ?? id);
    if (mapped.some((id, index) => id !== ids[index])) {
      result[key] = [...new Set(mapped.map(id => id.trim()))].slice(0, ROLE_DEFINITION_LIMITS[key][1]);
    }
  }
  return result;
}

function customFields(id, raw, entry, known) {
  const sources = roleIds(entry).slice(1);
  if (!validCustomRoleId(id) || raw.from !== undefined && !sources.includes(raw.from)) fail('invalid-role', id);
  const name = normalizeRoleText('name', raw.name);
  if (name === null) fail('role-text', id, 'name');
  const duty = normalizeRoleText('duty', raw.duty ?? '');
  const outputs = normalizeRoleText('outputs', raw.outputs ?? '');
  if (raw.definition !== undefined) {
    const clipped = clippedDuty(duty), objective = raw.definition?.objective;
    const legacy = clipped && (objective === clipped || objective === duty);
    const { definition, error } = normalizeRoleDefinition(legacy ? { ...raw.definition, objective: clipped } : raw.definition, known);
    if (error) fail(error.code, id, error.field);
    if (legacy && outputs === null) fail('role-text', id, 'outputs');
    return { name, definition: legacy ? { ...definition, objective: duty } : definition, ...(raw.from && { from: raw.from }),
      ...(legacy && { duty, ...(outputs && { outputs }) }) };
  }
  if (raw.from === undefined && raw.duty === undefined && raw.outputs === undefined) fail('role-definition', id, 'definition');
  if (raw.duty !== undefined && duty === null) fail('role-text', id, 'duty');
  if (outputs === null) fail('role-text', id, 'outputs');
  const base = migratedDefinition(factoryDefinition(entry, raw.from ?? 'architect'));
  const definition = { ...base, objective: duty || base.objective, output: outputs ? base.output + '\n\n' + outputs : base.output };
  return { name, definition, ...(raw.from && { from: raw.from }), ...(duty && { duty }), ...(outputs && { outputs }) };
}

function roleConfig(id, raw, entry, catalog, stored, ignored, file, known) {
  if (stored && !validRoleId(id)) fail('bad-format');
  if (!object(raw)) fail('invalid-role', id);
  if (unknownKey(raw, roleKeys)) fail('unknown-key', id);
  const shipped = entry.seats.includes(id) || entry.library?.includes(id) || retiredRole(id);
  const custom = id.startsWith('x-');
  if (!shipped && !custom) {
    if (!ignored) fail('invalid-role', id);
    ignored.push('roles.' + id);
    return null;
  }
  const fields = {};
  for (const key of ['enabled', 'fresh']) if (Object.hasOwn(raw, key)) {
    if (typeof raw[key] !== 'boolean') fail('invalid-role', id);
    fields[key] = raw[key];
  }
  if (custom) Object.assign(fields, customFields(id, raw, entry, known));
  else {
    if (['from', ...textKeys].some(key => Object.hasOwn(raw, key))) fail('invalid-role', id);
    if (raw.definition !== undefined) {
      const { definition, error } = normalizeRoleDefinition(raw.definition, known);
      if (error) fail(error.code, id, error.field);
      fields.definition = definition;
    }
  }
  const isLead = id === entry.seats[0];
  if (Object.hasOwn(raw, 'ultracode') && typeof raw.ultracode !== 'boolean') fail('ultracode-not-allowed', id);
  if (seatKeys.some(key => Object.hasOwn(raw, key) && (key !== 'ultracode' || isLead))) {
    try {
      if (file && !fileEffort(raw, catalog)) fail('invalid-effort', id);
      Object.assign(fields, modelSeats.cleanSeat(raw, id, catalog, stored, isLead));
    }
    catch (error) {
      if (!ignored) throw error;
      ignored.push('roles.' + id + '.seat');
    }
  }
  return fields;
}

function cleanConfig(raw, entry, catalog, { stored = false, file = false, rejectIgnored = false, legacyCopies = [] } = {}) {
  if (!object(raw) || !object(raw.roles)) fail('bad-format');
  // Tolerate legacy preset fields on read and strip them from the normalized config.
  if (unknownKey(raw, ['roles', 'conductor', 'order', 'services', 'preset'])) fail('unknown-key');
  if (raw.conductor !== undefined && typeof raw.conductor !== 'boolean' || badOrder(raw.order)) fail('bad-format');
  const ignored = stored && !rejectIgnored ? [] : null;
  const known = [...entry.seats, ...entry.library || [], ...Object.keys(raw.roles).filter(validCustomRoleId)];
  const roles = Object.fromEntries(Object.entries(raw.roles).flatMap(([id, value]) => {
    if (file && unsafeFileModel(value?.model)) fail('bad-format', id);
    const input = stored && object(value) ? { ...value } : value;
    if (stored && object(input)) {
      if (legacyCopies.includes(id)) delete input.definition;
      else if (input.definition !== undefined) input.definition = migratedDefinition(input.definition);
    }
    const fields = roleConfig(id, input, entry, catalog, stored, ignored, file, known);
    if (!fields) return [];
    const configured = Object.keys(fields).some(key => key !== 'enabled');
    const retired = retiredRole(id);
    if (retired && fields.enabled !== true && !configured) return [];
    if (stored && !rejectIgnored && raw.preset === undefined && fields.enabled === undefined && configured && (retired || movedToLibrary.has(id))) {
      fields.enabled = true;
    }
    if (stored && fields.definition && isLegacyDefaultDefinition(id, fields.definition)) delete fields.definition;
    return [[id, fields]];
  }));
  const services = cleanServices(raw.services, catalog, { stored, file, ignored });
  const config = {
    roles, ...(raw.order?.length && { order: [...raw.order] }), ...(raw.conductor && { conductor: true }),
    ...(services && { services }),
  };
  return { config, ignored: ignored?.slice(0, 16) ?? [] };
}

function baseRows(entry, { roles }) {
  const source = new Map((entry.roles || []).map(role => [role.id, role]));
  const seats = entry.seats;
  const copied = new Set(Object.values(roles).map(role => role.from));
  const library = roleIds(entry).filter(id => !seats.includes(id) && (!retiredRole(id) || Object.hasOwn(roles, id) || copied.has(id)));
  const row = (id, type) => {
    const retired = retiredRole(id);
    const definition = migratedDefinition(factoryDefinition(entry, id));
    const defaultFresh = !!entry.fresh?.includes(id) || id === 'reviewer' || id === 'a11y';
    const kind = definedKind(id, seats[0], definition, defaultFresh);
    return {
      ...source.get(id) || { id, name: retired?.name.zh ?? id, duty: definition.objective, detail: '', outputs: '' },
      definition, definitionEnglish: migratedDefinition(factoryDefinition(entry, id, 'en')),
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
const sameSeat = (left, right) => left?.model === right?.model && left?.effort === right?.effort
  && !!left?.fast === !!right?.fast && !!left?.ultracode === !!right?.ultracode;

function libraryDefault(defaults, lead) {
  const model = 'sonnet', provider = agentOfModel(model);
  return lead && (Object.values(defaults).some(seat => agentOfModel(seat.model) === provider) ? { model, effort: 'high' } : lead);
}

function codexDefault(defaults) {
  const provider = agentOfModel('gpt-6.1-sol');
  const seat = Object.values(defaults).find(item => item?.model && agentOfModel(item.model) === provider);
  return seat && { ...seat };
}

function definedKind(id, lead, definition, fresh) {
  if (id === lead) return 'lead';
  if (definition.tools.write === 'scoped') return 'author';
  return fresh ? 'reviewer' : 'member';
}

function customRow(entry, id, value, inherited, defaultFresh) {
  const { name, from } = value, definition = value.definition ?? customFields(id, value, entry, []).definition;
  const fresh = value.fresh ?? defaultFresh;
  const kind = definedKind(id, entry.seats[0], definition, fresh);
  return { inherited, seat: seatFrom(value) ?? inherited, row: {
    id, name, definition, duty: definition.objective, outputs: value.outputs ?? definition.output, detail: '', kind, source: 'custom',
    ...(from && { from, inherits: from }), defaultEnabled: true, defaultFresh, enabled: value.enabled ?? true, fresh, locked: roleLocks(kind, 'custom'),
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
      enabled: override.enabled ?? row.defaultEnabled, fresh,
    } };
    picks.set(id, resolved);
    return resolved;
  };
  const custom = Object.keys(overrides).sort().filter(validCustomRoleId).map(id => [id, overrides[id]]);
  const shipped = builtIn.flatMap(base => {
    const resolved = chosen(base.id);
    return [resolved, ...custom.filter(([, value]) => value.from === base.id)
      .map(([id, value]) => customRow(entry, id, value, resolved.seat, resolved.row.fresh))];
  });
  const leadSeat = chosen(entry.seats[0]).seat;
  const { ultracode, ...standaloneSeat } = leadSeat ?? {};
  shipped.push(...custom.filter(([, value]) => !value.from).map(([id, value]) => customRow(entry, id, value, leadSeat && standaloneSeat, false)));
  const team = orderRoles(shipped, config.order, item => item.row);
  const roles = team.map(item => item.row), enabled = roles.filter(row => row.enabled);
  return { team, order: compactOrder(shipped.map(item => item.row), config.order), shippedOrder: builtIn.map(row => row.id),
    roles: [...enabled, ...roles.filter(row => !row.enabled)], seats: enabled.map(row => row.id),
    authors: enabled.filter(row => row.kind === 'author').map(row => row.id),
    reviewers: enabled.filter(row => row.kind === 'reviewer').map(row => row.id),
    fresh: enabled.filter(row => row.fresh).map(row => row.id),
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
  const roles = Object.fromEntries(team.team.flatMap(({ row, seat, inherited }) => {
    if (!Object.hasOwn(config.roles, row.id)) return [];
    const override = config.roles[row.id];
    const fields = row.source === 'custom' ? { name: row.name, ...(row.from && { from: row.from }), definition: row.definition }
      : override.definition ? { definition: row.definition } : {};
    const detach = retiredRole(row.from);
    const clipped = clippedDuty(override.duty);
    if (clipped) {
      if (detach || !row.from) fields.definition = { ...row.definition, objective: clipped };
      else delete fields.definition;
      fields.duty = override.duty;
      if (override.outputs) fields.outputs = override.outputs;
    }
    if (detach) delete fields.from;
    if (row.enabled !== row.defaultEnabled || movedToLibrary.has(row.id) && override.enabled === false) fields.enabled = row.enabled;
    if (row.fresh !== row.defaultFresh) fields.fresh = row.fresh;
    if (override.model !== undefined && (row.deprecated || movedToLibrary.has(row.id) || !sameSeat(seat, inherited))) {
      Object.assign(fields, seatFrom(override));
    }
    if (detach) {
      const choice = active ? active.team.find(item => item.row.id === row.id)?.seat : seat;
      if (choice) Object.assign(fields, choice);
      if (row.fresh) fields.fresh = true;
    }
    // Explicit enabled: false distinguishes saved settings for retired/moved roles from legacy implicit enablement.
    if (!row.enabled && Object.keys(fields).length && (row.deprecated || movedToLibrary.has(row.id))) fields.enabled = false;
    return Object.keys(fields).length ? [[row.id, fields]] : [];
  }));
  const order = Object.values(config.roles).some(value => retiredRole(value.from))
    ? compactOrder(resolveTeam(entry, { roles }, defaults).team.map(item => item.row), team.seats)
    : team.order;
  const services = compactServices(config.services);
  return { roles, ...(order && { order }), ...(config.conductor && { conductor: true }), ...(services && { services }) };
}

module.exports = { cleanConfig, compactConfig, emptyConfig, resolveTeam, validateTeam, movedToLibrary, withHistoricalRoles };
