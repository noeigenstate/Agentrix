// Several researchers answer one question (the `discuss` tool): who takes part, on which model and depth. The tool and the project's setting
// (`discussion` in its routing file) have the same fields: count, members, models. What the call names and does not fit is refused in one
// sentence, before anything starts: no other model takes a named one's place, and no part of a group starts. What of the setting does not fit is left aside.
const { isDeepStrictEqual } = require('node:util');
const { adapterOf, agentOfModel, canonicalModelId } = require('../cli-adapters/registry.mjs');
const { defaultEffortFor, depthsOf, modelIdentity, modelsOf, unreadableSeat } = require('./model-seats.cjs');
const { RESEARCH_LEAD } = require('./position-seats.cjs');
const { effortRuledOut, effortValue, validModel } = require('./seat-rules.mjs');

// The setting's name in the file. No role has this id, so a change of the lead names the setting by it where others name a role.
const DISCUSSION = 'discussion';
const LEAST = 2, MOST = 12, USUAL = 3;
const FIELDS = ['count', 'members', 'models'];
const stop = text => { throw Object.assign(new Error(text), { refusal: text }); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const whole = (value, least) => Number.isSafeInteger(value) && value >= least && value <= MOST;
const text = (value, limit) => typeof value === 'string' && !!value.trim() && value.length <= limit;
const listOf = (value, test) => Array.isArray(value) && value.length > 0 && value.length <= MOST && value.every(test);
const entry = value => object(value) && Object.keys(value).every(key => ['model', 'effort', 'count'].includes(key)) && text(value.model, 160)
  && (value.effort === undefined || text(value.effort, 32)) && (value.count === undefined || whole(value.count, 1));

// How many researchers these fields name: their count, else the counts of their models, else their members where they are several. Null when they name none.
const sumOf = models => models?.[0].count === undefined ? null : models.reduce((sum, { count }) => sum + count, 0);
const numberOf = ({ count, members, models }) => count ?? sumOf(models) ?? (members?.length > 1 ? members.length : null);

function problemOf(fields) {
  const foreign = Object.keys(fields).find(key => !FIELDS.includes(key)), { count, members, models } = fields;
  if (foreign) return `a discussion takes no ${foreign}, only count, members and models.`;
  if (count !== undefined && !whole(count, LEAST)) return `count is the number of researchers, ${LEAST} to ${MOST}.`;
  if (members !== undefined && !listOf(members, id => text(id, 64))) return `members lists 1 to ${MOST} seat ids.`;
  if (models !== undefined && !listOf(models, entry)) return `models lists 1 to ${MOST} entries, each with a model, and if wanted an effort and a count from 1 to ${MOST}.`;
  if (models && (models.length > 1 || models[0].count !== undefined) && models.some(item => item.count === undefined)) {
    return 'with several models each one needs a count, and the counts add up to the number of researchers.';
  }
  const sum = sumOf(models), number = numberOf(fields);
  if (sum !== null && !whole(sum, LEAST)) return `the counts of the models add up to ${sum}, and a discussion has ${LEAST} to ${MOST} researchers.`;
  if (sum !== null && count !== undefined && sum !== count) return `the counts of the models add up to ${sum}, not to count ${count}: make them equal.`;
  return members && number !== null && members.length > number
    ? `${members.length} members are named for ${number} researchers: raise the number or name fewer members.` : null;
}

// The fields as a file or a call holds them: { value } without empty parts (undefined for none), or { problem }.
function cleanDiscussion(raw) {
  if (raw === undefined || raw === null) return {};
  if (!object(raw)) return { problem: 'the setting is no object with count, members and models.' };
  const problem = problemOf(raw);
  if (problem) return { problem };
  const value = Object.fromEntries(FIELDS.filter(key => raw[key] !== undefined).map(key => [key, structuredClone(raw[key])]));
  return Object.keys(value).length ? { value } : {};
}

// The setting without the members that are no longer among `ids`.
function keptDiscussion(setting, ids) {
  if (!setting?.members) return setting;
  const { members, ...rest } = setting, kept = members.filter(id => ids.includes(id));
  return kept.length ? { ...setting, members: kept } : Object.keys(rest).length ? rest : undefined;
}

// What a change of the lead holds under `id`: a role's settings, or the discussion's. Null for none.
const settingOf = (config, id) => (id === DISCUSSION ? config?.discussion : config?.roles?.[id]) ?? null;

const readersOf = roles => roles.filter(role => role.enabled && role.kind !== 'lead' && role.definition?.access === 'read').map(role => role.id);
function checkMembers(ids, roles) {
  const others = `Read-only members: ${readersOf(roles).join(', ') || 'none'}.`;
  for (const id of ids) {
    const role = roles.find(item => item.id === id);
    if (id === RESEARCH_LEAD || role?.kind === 'lead') stop(`${id} is the lead, not a member. ${others}`);
    if (!role) stop(`There is no member "${id}" in this project. ${others}`);
    if (!role.enabled) stop(`${id} is switched off: enable it with edit_team or name another one. ${others}`);
    if (role.definition?.access !== 'read') stop(`${id} may change files, and a discussion takes read-only members alone. ${others}`);
  }
  return ids;
}

const wordsOf = name => ` ${(name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ')} `;
// The one model of the lists with this id, else with this name, else with these words in its id or name.
function findModel(name, catalog) {
  const listed = catalog.filter(row => row.listed !== false), written = name.trim(), words = wordsOf(name);
  const exact = validModel(written) && listed.find(row => row.model === canonicalModelId(written));
  if (exact) return exact;
  const named = listed.filter(row => wordsOf(row.label) === words);
  const found = named.length || !words.trim() ? named : listed.filter(row => [row.model, row.label].some(item => wordsOf(item).includes(words)));
  if (found.length > 1) stop(`"${written}" fits several models: ${found.map(row => row.model).join(', ')}. Name one of them.`);
  return found[0] ?? stop(`There is no model "${written}" here. ${modelsOf(catalog)}`);
}
function depthOf(model, effort, catalog) {
  const depths = depthsOf(model, catalog), depth = effortValue(effort);
  return depths.includes(depth) ? depth : stop(`${model} has no effort "${effort}". It has: ${depths.join(', ')}.`);
}
const chosenModel = ({ model: name, effort, count }, catalog) => {
  const { model } = findModel(name, catalog);
  return { model, ...(effort !== undefined && { effort: depthOf(model, effort, catalog) }), ...(count !== undefined && { count }) };
};

// Why this model cannot run on this computer now, in the words of the model lists. Null when it can.
function notReady(model, { catalog, installed }) {
  const family = agentOfModel(model), row = catalog.find(item => item.model === model) ?? catalog.find(item => item.family === family);
  if (row ? row.available : installed[family]) return null;
  return row?.reason ?? `${adapterOf(family).manifest.label} is not installed.`;
}
// One researcher: a named model at its named depth, at the member's own when that is the member's model, else at the model's default.
function personOf(seat, chosen, info) {
  const { catalog } = info, own = info.effective[seat], same = modelIdentity(catalog);
  if (!chosen && !own) stop(`${seat} has no model: choose one for it with edit_team, or name models with this call.`);
  if (!chosen && unreadableSeat(own)) stop(`${seat} cannot run. ${unreadableSeat(own)}`);
  const model = chosen?.model ?? own.model, reason = notReady(model, info);
  if (reason) stop(`${chosen ? model : `${seat} runs on ${model}, which`} cannot run here: ${reason} ${modelsOf(catalog)}`);
  let { effort } = chosen ?? own;
  if (chosen && effort === undefined) effort = own && same(own.model) === same(model) ? own.effort : defaultEffortFor(model, catalog);
  if (effortRuledOut(effort, catalog.find(row => row.model === model))) stop(`${seat}: ${model} has no effort "${effort}". It has: ${depthsOf(model, catalog).join(', ')}.`);
  return { seat, agent: agentOfModel(model), model, effort };
}

// What `work` answers, or null where it refuses.
function unlessRefused(work) {
  try { return work(); }
  catch (error) { if (!error.refusal) throw error; return null; }
}

// What this call takes of the project's setting. Shares for another number than the call names, models that cannot run and members who
// cannot take part now are left aside instead of refusing the call, and `unused` says so in words.
function fittingSetting(info, asked) {
  const setting = info.config?.discussion ?? {}, sum = sumOf(setting.models), number = numberOf(asked), unused = [];
  let models;
  if (setting.models && !asked.models) {
    if (sum !== null && number !== null && sum !== number) unused.push(`the model shares, which add up to ${sum}, not to ${number}`);
    else {
      const found = unlessRefused(() => setting.models.map(item => chosenModel(item, info.catalog)));
      if (found?.every(({ model }) => !notReady(model, info))) models = found;
      else unused.push('the models, which cannot all run now');
    }
  }
  // A member's own model matters only where no other is chosen for it.
  const able = id => unlessRefused(() => checkMembers([id], info.roles) && (asked.models || models || personOf(id, undefined, info)));
  const away = asked.members ? [] : (setting.members ?? []).filter(id => !able(id));
  if (away.length) unused.push(`${away.join(', ')}, who cannot take part now`);
  const { members, ...rest } = away.length ? keptDiscussion(setting, setting.members.filter(id => !away.includes(id))) ?? {} : setting;
  return { models, members, number: numberOf({ ...rest, members }), unused };
}

function peopleOf(info, fields) {
  if (!info) stop('The team settings cannot be read now. Nothing was started: try again.');
  if (info.routing.remote) stop('An SSH project has no discussions yet.');
  if (!info.conductor) stop('Conductor mode is off: discuss is unavailable.');
  const { value: asked = {}, problem } = cleanDiscussion(fields);
  if (problem) stop(`This discussion cannot start: ${problem}`);
  const readers = readersOf(info.roles);
  if (!readers.length) {
    stop('This project has no read-only member to discuss with. Create one with edit_team (action create, a name, a description, access read) or enable one, then call discuss again.');
  }
  const members = asked.members && checkMembers(asked.members, info.roles), named = asked.models?.map(item => chosenModel(item, info.catalog));
  const saved = fittingSetting(info, asked), group = members ?? saved.members ?? readers, models = named ?? saved.models;
  const routes = sumOf(models) === null ? null : models.flatMap(({ count, ...route }) => Array(count).fill(route));
  const people = Array.from({ length: numberOf(asked) ?? saved.number ?? USUAL }, (_, index) => personOf(group[index % group.length], routes?.[index] ?? models?.[0], info));
  return { people, ...(saved.unused.length && { note: `Not used from the project's discussion setting, which stays as it is: ${saved.unused.join('; ')}.` }) };
}

// Main's answer to `discussion.plan`: { people }, with a note where a part of the setting was not used, or { refused }. info: the project's seats (RoutingStore.seatsInfo).
function planDiscussion(info, fields = {}) {
  try { return peopleOf(info, fields); }
  catch (error) { if (!error.refusal) throw error; return { refused: error.refusal }; }
}

// The setting after edit_team's action: a field left out stays as it was, null clears one. Models are kept by their ids.
function changedDiscussion({ config, team, catalog }, input) {
  const before = settingOf(config, DISCUSSION);
  if (!Object.keys(input).length) stop('discussion needs count, members or models; null clears one.');
  if (input.members) checkMembers(input.members, team.map(item => item.row));
  const { value: next = null, problem } = cleanDiscussion(Object.fromEntries(Object.entries({ ...before, ...input }).filter(([, value]) => value !== null)));
  if (problem) stop(`The setting cannot hold this: ${problem}${before ? ` It is ${JSON.stringify(before)} now; what you leave out stays, null clears it.` : ''}`);
  if (input.models) next.models = next.models.map(item => chosenModel(item, catalog));
  if (isDeepStrictEqual(next, before)) stop('Nothing to change: the discussion setting is like this already.');
  return next;
}

module.exports = { DISCUSSION, cleanDiscussion, keptDiscussion, settingOf, changedDiscussion, planDiscussion };
