// Seat choices are configuration, never evidence of which model actually ran.
const { modelRow, mergeModelRow } = require('./model-catalog.cjs');
const { canLead } = require('../cli-adapters/capabilities.mjs');
const { adapters, adapterOf, localModel, canonicalModelId } = require('../cli-adapters/registry.mjs');
const { adapterOfModel, agentOfModel, EFFORT, effortValue, effortRuledOut, allowsUltracode, validModel, namesNoModel, orchestrationMode, rankByName: rankOf, unsupportedEffort,
  modelSeatFast, versionOrder, releaseOf, aliasTargets } = require('./seat-rules.mjs');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const TEAM_ROLES = ['orchestrator', 'product', 'architect', 'designer', 'developer', 'reviewer', 'qa'];
// The retired research seat keeps its old model for projects that still use it.
const SONNET_ROLES = new Set(['designer', 'qa', 'game-qa', 'level-content', 'researcher', 'devops']);
const refusal = (code, seat, message) => ({ ok: false, code, ...(seat ? { seat } : {}), message });
const fail = (code, seat, message) => { throw Object.assign(new Error(message), refusal(code, seat, message)); };

function defaultEffortFor(model, models) {
  const id = canonicalModelId(model);
  const row = models?.find(item => item.model === id);
  if (row?.defaultEffort && EFFORT.test(row.defaultEffort)) return row.defaultEffort;
  if (row?.efforts?.length) return row.efforts.includes('high') ? 'high' : row.efforts[0];
  const { efforts } = adapterOfModel(id).manifest.models;
  return efforts.includes('high') ? 'high' : efforts[0];
}

// The depths a model can be asked for: its list's, and those its CLI knows that the list does not rule out.
function depthsOf(model, models) {
  const row = models.find(item => item.model === model), { efforts, fileEfforts } = adapterOfModel(model).manifest.models;
  return [...new Set([...row?.efforts ?? [], ...efforts, ...fileEfforts])].filter(depth => !effortRuledOut(depth, row));
}
const modelsOf = models => `Models here: ${models.filter(row => row.available).map(row => row.model).join(', ') || 'none is ready'}.`;

const isSpeed = fast => fast === undefined || typeof fast === 'boolean' || fast === 'ultrafast';
// A speed the model is known not to have, or one that is no speed at all. Nothing is lowered here: a choice is kept or refused.
const refusedFast = (fast, manifest, row, defer) => !isSpeed(fast) || !!fast && !defer && modelSeatFast(fast, manifest, row) !== fast;
// A value that means nothing, kept as short plain text for the owner to read.
const plainText = value => (typeof value === 'string' ? value : String(JSON.stringify(value)))
  .replace(/[^\w ?!.,+()-]/g, '?').trim().slice(0, 32).trim();
// The model a settings file names. One that is no name is kept in brackets, which no model id has.
const BRACKETED = /^\((.*)\)$/;
function writtenModel(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (validModel(name)) return canonicalModelId(name);
  const text = plainText(value);
  return BRACKETED.test(text) ? text : `(${text.slice(0, 30).trim()})`;
}
function writtenEffort(value) {
  const text = plainText(value);
  // Brackets keep an empty text, null or an overlong word from passing for a depth.
  return effortValue(value) ?? (text && !effortValue(text) ? text : `(${text.slice(0, 30)})`);
}
function writtenFast(value) {
  if (isSpeed(value)) return value;
  const text = plainText(value);
  return text.toLowerCase() === 'ultrafast' ? 'ultrafast' : text;
}
// The value of a seat that means nothing, and the setting that holds it. Null for a readable seat.
function unreadableValue({ model, effort, fast }) {
  if (!validModel(model)) return { field: 'model', value: model.replace(BRACKETED, '$1') };
  if (!EFFORT.test(effort)) return { field: 'effort', value: effort };
  return isSpeed(fast) ? null : { field: 'fast', value: fast };
}
const UNREADABLE_WORDS = {
  model: 'which is no model name. Choose a model for this role.',
  effort: 'which is no thinking depth. Choose a depth for this role.',
  fast: 'which is no speed. Set fast to true, false or "ultrafast".',
};
// Why such a seat cannot start. Nothing is put in its place.
function unreadableSeat(seat) {
  const unreadable = unreadableValue(seat);
  return unreadable && `The settings hold "${unreadable.value}", ${UNREADABLE_WORDS[unreadable.field]}`;
}
// The seat a start or a seat file takes: an unreadable value goes as a word no CLI knows, never as another depth.
const UNREADABLE = 'unreadable';
const startSeat = seat => unreadableSeat(seat)
  ? { ...seat, ...(!validModel(seat.model) && { model: UNREADABLE }), effort: EFFORT.test(seat.effort) ? seat.effort : UNREADABLE, ...(!isSpeed(seat.fast) && { fast: false }) } : seat;
// What the settings hold in place of those words, for the sentence of a refusal alone. Null for a readable seat.
const writtenSeat = seat => unreadableSeat(seat) ? { ...(!validModel(seat.model) && { model: seat.model.replace(BRACKETED, '$1') }),
  ...(!EFFORT.test(seat.effort) && { effort: seat.effort }), ...(!isSpeed(seat.fast) && { fast: seat.fast }) } : null;
// The one rule for a choice its model has lost, for lead, role and project file: a speed goes down to the best one left, and a
// lead's depth to the model's default (a role's is refused). `lowered` says from what to what. A list nobody has read lowers nothing.
function lowerSeat(seat, row, { isLead = false } = {}) {
  if (unreadableSeat(seat)) return seat;
  const { manifest } = adapterOfModel(seat.model), lowered = {};
  const fast = seat.fast ? modelSeatFast(seat.fast, manifest, row) : seat.fast;
  if (fast !== seat.fast) lowered.fast = { from: seat.fast, to: fast };
  const effort = isLead && seat.effort !== UNREADABLE && effortRuledOut(seat.effort, row) ? defaultEffortFor(seat.model, [row]) : seat.effort;
  if (effort !== seat.effort) lowered.effort = { from: seat.effort, to: effort };
  if (!Object.keys(lowered).length) return seat;
  return { ...seat, effort, ...(fast !== undefined && { fast }), lowered: { ...seat.lowered, ...lowered } };
}

// `stored` reads a choice as it was saved. `saved` is the seat a new save starts from: what the save leaves as it was is not judged again.
function cleanSeat(raw, seat, models, stored = false, isLead = seat === 'orchestrator', remote = false, saved = null) {
  const model = object(raw) && raw.model !== undefined ? writtenModel(raw.model) : null;
  const kept = model !== null && saved?.model === model ? saved : null;
  if (model === null && stored) fail('invalid-model', seat, 'The settings hold a depth or speed but no model, so they are not used. Choose a model for this role.');
  if (model === null || !stored && !kept && !validModel(raw.model)) fail('invalid-model', seat, 'Expected a valid model id of at most 160 characters.');
  if (!stored && !kept && (namesNoModel(model) || orchestrationMode(model))) fail('invalid-model', seat, 'This name is not a model.');
  const { manifest } = adapterOfModel(model);
  if (isLead && !canLead(manifest)) fail('invalid-model', seat, 'This CLI is available only for dispatched roles.');
  const row = models?.find(row => row.model === model);
  const effort = raw.effort === undefined && stored ? defaultEffortFor(model, models) : writtenEffort(raw.effort);
  if (!stored && kept?.effort !== effort && (!EFFORT.test(effort) || effortRuledOut(effort, row))) {
    fail('invalid-effort', seat, unsupportedEffort(manifest.id));
  }
  const fast = writtenFast(raw.fast);
  if (!stored && (!kept || (kept.fast ?? false) !== (fast ?? false)) && refusedFast(fast, manifest, row, remote && manifest.models.sshRoutingCatalog)) {
    fail('fast-not-allowed', seat, `${fast === 'ultrafast' ? 'Ultrafast' : 'Fast'} mode is unavailable for this model.`);
  }
  const ultracode = allowsUltracode(model, isLead);
  if (Object.hasOwn(raw, 'ultracode') && !stored && (typeof raw.ultracode !== 'boolean' || raw.ultracode && isLead && !ultracode)) {
    fail('ultracode-not-allowed', seat, 'Ultracode requires a Claude orchestrator and a boolean setting.');
  }
  return { model, effort, ...(fast !== undefined ? { fast } : {}), ...(ultracode && raw.ultracode === true && { ultracode: true }) };
}

// A choice without a usable model must not erase another seat.
function cleanStoredSeats(raw, seatIds) {
  if (!object(raw)) return {};
  return Object.fromEntries(seatIds.flatMap(id => {
    if (!Object.hasOwn(raw, id)) return [];
    try {
      const seat = cleanSeat(raw[id], id, null, true);
      return validModel(seat.model) ? [[id, seat]] : [];
    } catch { return []; }
  }));
}

function catalog(installed, knownModels = [], refusals = {}) {
  const rows = adapters().flatMap(({ manifest }) => catalogDefaults(manifest, knownModels));
  for (const row of knownModels) {
    const normalized = modelRow(row, row.source || 'live');
    if (!normalized) continue;
    const index = rows.findIndex(item => item.model === normalized.model);
    if (index < 0) rows.push(normalized);
    else rows[index] = rows[index].source === 'alias' ? normalized : mergeModelRow(rows[index], normalized, row);
    const merged = index < 0 ? normalized : rows[index];
    // A release its CLI no longer lists still names the alias it once ran under.
    const aliasIndex = normalized.listed && row.alias && aliasesOf(row.alias).includes(row.alias) ? rows.findIndex(item => item.model === row.alias) : -1;
    if (aliasIndex >= 0) {
      rows[aliasIndex] = { ...merged, model: row.alias, label: rows[aliasIndex].label, source: 'alias', listed: true };
    }
  }
  return rows.map(row => {
    const available = !!installed[row.family] && !refusals[row.family];
    return { ...row, efforts: [...row.efforts], available,
      ...(!available && { reason: refusals[row.family] ?? `${adapterOf(row.family).manifest.label} is not installed.` }) };
  });
}

const titleCase = word => word.charAt(0).toUpperCase() + word.slice(1);

function catalogDefaults({ id, models: { aliases, fallback, fastDefault } }, knownModels) {
  if (aliases.length) return aliases.map(model => modelRow({ model, displayName: `${titleCase(localModel(model))} (follows latest)` }, 'alias'));
  if (!fallback || knownModels.some(row => agentOfModel(row.model || row.value || '') === id)) return [];
  const label = localModel(fallback).split('-').map((word, index) => index ? titleCase(word) : word.toUpperCase()).join('-');
  return [modelRow({ model: fallback, label, fast: fastDefault }, 'cached')];
}

// A default nobody chose: high, or the model's own depth where its list has no high.
const high = (model, models) => ({ model, effort: effortRuledOut('high', models.find(row => row.model === model)) ? defaultEffortFor(model, models) : 'high' });

function providerDefault({ id, models: { fallback, preferred, fastDefault } }, rows) {
  // A row's `available` follows the last read of the list, which moves no default.
  const choices = rows.filter(row => row.listed !== false && agentOfModel(row.model) === id);
  const own = choices.find(row => row.isDefault) ?? choices[0];
  if (!fallback) return own ? { model: own.model, effort: own.defaultEffort ?? own.efforts?.[0] ?? 'high' } : null;
  // A list without the preferred family gives its own default: the fallback is not in it.
  let model = preferred && own ? own.model : fallback, bestVersion;
  if (preferred) for (const row of choices) {
    const match = preferred.exec(localModel(row.model));
    if (!match) continue;
    const version = match.slice(1);
    if (!bestVersion || versionOrder(version, bestVersion) > 0) {
      model = row.model;
      bestVersion = version;
    }
  }
  const row = rows.find(item => item.model === model);
  return { ...high(model, rows), ...(fastDefault && row?.fast === true && { fast: true }) };
}

function defaultsFor(installed, models = [], seatIds = TEAM_ROLES) {
  const defaults = new Map(), roleProviders = new Map();
  let lead, catalogLead;
  for (const { manifest } of adapters()) {
    if (!installed[manifest.id]) continue;
    const seat = providerDefault(manifest, models);
    if (!seat) continue;
    defaults.set(manifest.id, seat);
    for (const role of manifest.models.defaultRoles ?? []) roleProviders.set(role, manifest.id);
    if (canLead(manifest)) {
      if (manifest.models.fallback) lead ??= manifest.id;
      else catalogLead ??= manifest.id;
    }
  }
  // A provider whose models arrive in the background must not displace an existing default lead.
  lead ??= catalogLead;
  const primary = lead ?? defaults.keys().next().value;
  return Object.fromEntries(seatIds.flatMap((id, index) => {
    const provider = index === 0 ? lead : roleProviders.get(id) ?? primary;
    if (!provider) return [];
    const useSonnet = index > 0 && SONNET_ROLES.has(id) && agentOfModel('sonnet') === provider;
    return [[id, useSonnet ? high('sonnet', models) : { ...defaults.get(provider) }]];
  }));
}

// The installed CLIs that give a default lead only once their list is read, while no other one gives any.
function leadsToRead(installed, models) {
  const [lead] = TEAM_ROLES;
  if (defaultsFor(installed, models, [lead])[lead]) return [];
  return adapters().filter(({ manifest }) => installed[manifest.id] && canLead(manifest)).map(({ manifest }) => manifest.id);
}

function effective(defaults, global = {}, project = {}) {
  return structuredClone({ ...defaults, ...global, ...project });
}

// Date and context variants have the same reviewer identity. Explicit provider aliases take precedence for launch.
const aliasesOf = model => adapterOfModel(model).manifest.models.aliases;

function agentAlias(model, models) {
  if (aliasesOf(model).includes(model)) return model;
  const alias = releaseOf(model)?.[1];
  return aliasesOf(model).includes(alias) && aliasTargets(models).get(alias)?.model === model ? alias : null;
}

const concreteAlias = (alias, models) => aliasTargets(models).get(alias)?.model;

function modelIdentity(models) {
  const latest = aliasTargets(models);
  return model => {
    const release = releaseOf(latest.get(model)?.model || model);
    return release ? `${release[1]}-${Number(release[2])}-${Number(release[3] || 0)}` : model;
  };
}

const hasRemoteCatalog = ({ models }) => models.sshRoutingCatalog || models.remoteCatalog;

function resolveSeat(choice, fallback, installed, models, isLead = false) {
  const selected = choice ?? fallback;
  if (!selected) return null;
  let seat = { ...selected, model: canonicalModelId(selected.model) };
  const row = models.find(row => row.model === seat.model);
  if (choice) seat = { ...lowerSeat(seat, row, { isLead }) };
  else {
    if (row && !row.efforts.includes(seat.effort)) seat.effort = row.defaultEffort || row.efforts[0];
    if (seat.fast !== undefined) seat.fast = modelSeatFast(seat.fast, adapterOfModel(seat.model).manifest, row);
  }
  if (seat.ultracode !== true || !allowsUltracode(seat.model, isLead)) delete seat.ultracode;
  return seat;
}

// A conductor whose model is no name belongs to no CLI.
const namelessLead = (map, lead) => Object.hasOwn(map, lead) && !validModel(map[lead].model);

function leadOptions(map, agent, installed, models = [], lead = 'orchestrator', remote = false) {
  const adapter = adapterOf(agent);
  if (!adapter || !canLead(adapter.manifest)) return null;
  // Without options a CLI starts on its own default model.
  if (namelessLead(map, lead)) return startSeat(map[lead]);
  const configured = Object.hasOwn(map, lead) && agentOfModel(map[lead].model) === agent;
  if (!installed[agent] && !(remote && configured && hasRemoteCatalog(adapter.manifest))) return null;
  const fallback = providerDefault(adapter.manifest, models);
  return resolveSeat(configured ? startSeat(map[lead]) : null, fallback, installed, models, true);
}

function leadConfiguration(map, lead, installed, models, remote = false, refusals = {}) {
  const ids = adapters().filter(({ manifest }) => canLead(manifest)).map(({ manifest }) => manifest.id);
  const nameless = namelessLead(map, lead);
  const leads = Object.fromEntries(ids.map(id => [id, refusals[id] && !nameless ? null : leadOptions(map, id, installed, models, lead, remote)]));
  const preferred = Object.hasOwn(map, lead) ? agentOfModel(map[lead].model) : null;
  if (nameless) return { leads, leadAgent: null };
  // Never silently substitute another CLI when routing explicitly configured a lead whose CLI is unavailable.
  return { leads, leadAgent: preferred ? (leads[preferred] ? preferred : null) : ids.find(id => leads[id]) ?? null };
}

// Whether a default lead may still give way to a CLI that main looks for (`looking`): one that leads by its own model comes before it, or none leads yet.
function leadMayChange(agent, looking) {
  const order = adapters().filter(({ manifest }) => canLead(manifest) && manifest.models.fallback).map(({ manifest }) => manifest.id);
  const at = order.indexOf(agent);
  return looking.some(id => order.includes(id) && (at < 0 || order.indexOf(id) < at));
}

function cliStateOf(agents, family) {
  if (!object(agents) || !Object.hasOwn(agents, family) || !object(agents[family])) return 'unknown';
  const state = agents[family];
  if (state.installed == null || state.pending === true || state.checking === true || state.scan === 'running') return 'unknown';
  if (!state.installed) return 'missing';
  if (state.incomplete === true) return 'incomplete';
  if (state.reason === 'too_old') return 'outdated';
  return 'ready';
}

// Only a program known to be too old or incomplete is ruled out as a lead; a missing one is not among the installed.
const absentClis = states => Object.fromEntries(Object.entries(states).map(([id, state]) => [id, ['outdated', 'incomplete'].includes(state)]));

function seatCliIssue(slot, family, row, models, state = {}) {
  const { installed, agents, cliStates, catalogErrors, catalogPending, remoteRefusals } = state;
  if (remoteRefusals?.[family]) return { slot, code: 'cli-refused', family, reason: remoteRefusals[family] };
  const error = catalogErrors?.[family];
  const cliState = cliStates?.[family] ?? (agents ? cliStateOf(agents, family)
    : installed ? (!Object.hasOwn(installed, family) || installed[family] == null ? 'unknown' : installed[family] ? 'ready' : 'missing')
      : row?.available === false ? 'missing' : null);
  if (cliState === 'refused') return { slot, code: 'cli-refused', family, ...(row?.reason && { reason: row.reason }) };
  if (cliState === 'unknown') return { slot, code: 'cli-unknown', family };
  if (cliState === 'missing' || error === 'cli_required') return { slot, code: 'cli-missing', family, ...(row?.reason && { reason: row.reason }) };
  if (cliState === 'outdated' || error === 'cli_outdated') return { slot, code: 'cli-outdated', family };
  if (cliState === 'incomplete') return { slot, code: 'cli-incomplete', family };
  if (error === 'auth_required') return { slot, code: 'auth-required', family };
  if (error === 'no_models') return { slot, code: 'catalog-empty', family };
  const familyListed = models.some(item => item.family === family && item.listed !== false && item.available !== false);
  if (catalogPending?.[family] && (!row || row.listed === false)) return { slot, code: 'catalog-loading', family };
  if (error === 'probe_failed' && (!row || row.listed === false)) return { slot, code: 'catalog-error', family };
  if (!familyListed && (installed || agents || cliStates)) return { slot, code: 'catalog-empty', family };
  if (!familyListed && models.some(item => item.family === family && item.available === false)) return { slot, code: 'cli-missing', family };
  return null;
}

// `reason` is English, for the agents. `unreadable` names the value that means nothing, for the window to word.
// An issue's `substitute` is what runs instead of the choice. A refused depth has none: only the lead opens without its depth.
function seatIssues(map, models, remote = false, state = {}) {
  const issues = [], lead = state.lead ?? TEAM_ROLES[0];
  for (const [slot, seat] of Object.entries(map)) {
    if (!validModel(seat.model)) {
      // No CLI is at fault, so none is named.
      issues.push({ slot, code: 'cli-refused', reason: unreadableSeat(seat), unreadable: unreadableValue(seat) });
      continue;
    }
    const row = models.find(row => row.model === seat.model);
    const { manifest } = adapterOfModel(seat.model), family = manifest.id;
    const cliIssue = seatCliIssue(slot, family, row, models, state);
    const unreadable = unreadableSeat(seat), badEffort = !EFFORT.test(seat.effort);
    if (unreadable && !badEffort) issues.push({ slot, code: 'cli-refused', family, reason: unreadable, unreadable: unreadableValue(seat) });
    if (cliIssue) issues.push(cliIssue);
    else if (!row || row.listed === false) issues.push({ slot, code: 'model-unlisted', family, model: seat.model, substitute: seat.model });
    if (badEffort || effortRuledOut(seat.effort, row)) {
      issues.push({ slot, code: 'effort-unsupported', family, model: seat.model, effort: seat.effort, efforts: [...(row ?? manifest.models).efforts],
        ...(slot === lead && !badEffort && { substitute: defaultEffortFor(seat.model, models) }) });
    }
    if (cliIssue || unreadable) continue;
    if (remote && manifest.models.sshRoutingCatalog && (!row?.available || !row.listed || row.fastReason === 'unknown')) continue;
    // An unlisted model's speed is unknown: it is asked for as chosen, unless its CLI has no such speed at all.
    if (seat.fast) {
      const substitute = modelSeatFast(seat.fast, manifest, row);
      if (seat.fast !== substitute) issues.push({ slot, code: 'fast-unsupported', substitute });
    }
  }
  return issues;
}

// Why the seat file refuses a start. A program that is missing, too old, signed out or not checked yet is no reason here: the
// file may be older than the install or sign-in, and the start looks for the program itself and says what it found.
function seatUnavailableMessage(issue, seat) {
  const unreadable = unreadableSeat(seat);
  if (unreadable || issue?.code !== 'effort-unsupported' || issue.substitute) return unreadable;
  const supported = issue.efforts?.length ? ` (supported: ${issue.efforts.join(', ')})` : '';
  return `${seat.model} does not support effort "${seat.effort}"${supported}.`;
}

// The same for a choice that is still under review, as values: the window words them. `model` and `efforts` come with a depth the model has lost.
const seatStop = (seat, row) => unreadableValue(seat)
  ?? (effortRuledOut(seat.effort, row) ? { field: 'effort', value: seat.effort, model: seat.model, efforts: [...row.efforts] } : null);

module.exports = { cleanSeat, unreadableSeat, startSeat, writtenSeat, lowerSeat, seatStop, cleanStoredSeats, defaultEffortFor, depthsOf, modelsOf,
  cliStateOf, absentClis, modelIdentity, catalog, defaultsFor, leadsToRead, effective, hasRemoteCatalog,
  leadOptions, leadConfiguration, leadMayChange, resolveSeat, agentAlias, concreteAlias, seatIssues, seatUnavailableMessage, rankOf };
