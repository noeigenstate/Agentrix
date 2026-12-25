const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const { readEnvelope, readLeadSeat, SEAT_REPLICA_PATTERN } = require('./dispatch-events.cjs');
const { agentOfModel, manifestOfModel } = require('../cli-adapters/workers.cjs');

// The SSH helper carries only plain Node modules. tests/seat-replicas.test.cjs pins these rules to routing/seat-rules.mjs.
const MAX_SEAT_REPLICAS = 4;
function parseSeatReplica(seat) {
  const match = typeof seat === 'string' && SEAT_REPLICA_PATTERN.exec(seat.trim());
  return match ? { base: match[1], replica: match[2] ? Number(match[2]) : null } : null;
}
const baseSeatId = seat => typeof seat === 'string' ? seat.trim().replace(/#[2-9]$/, '') : '';
const replicaOfSeat = seat => parseSeatReplica(seat)?.replica ?? null;
const formatSeatReplica = (base, replica) => Number.isInteger(replica) && replica >= 2 ? `${base}#${replica}` : String(base ?? '');
const DESCRIPTION_PREFIX = /^\[([^\]]{1,59})\]\s*/;
const CLAUDE_ALIAS = /^(sonnet|opus|haiku|fable)$/;
const CLAUDE_EFFORT = /^(low|medium|high|xhigh|max)$/;
const isClaudeModel = model => agentOfModel(model) === 'claude';
const SEAT_BYTES = 15360;
const SEAT_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL = /^[A-Za-z0-9][\w.:@+/[\]-]{0,159}$/;
const EFFORT = /^[a-z][a-z0-9-]{0,31}$/;
const SEAT_FORMAT = 'agentrix.seat-map';
const writeSeatMap = seats => JSON.stringify({ format: SEAT_FORMAT, version: 1, seats: seats ?? null });
const validSeatFast = (fast, model) => typeof fast === 'boolean' || fast === 'ultrafast' && !!manifestOfModel(model).models.ultrafastTier;

function parseSeatMap(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > SEAT_BYTES) return null;
  let seats;
  try {
    const { value, legacy } = readEnvelope(text, { format: SEAT_FORMAT });
    seats = legacy ? value : value.seats;
  } catch { return null; }
  if (!seats || typeof seats !== 'object' || Array.isArray(seats)) return null;
  return Object.entries(seats).every(([id, choice]) => SEAT_ID.test(id) && choice && typeof choice === 'object'
    && typeof choice.model === 'string' && MODEL.test(choice.model) && typeof choice.effort === 'string' && EFFORT.test(choice.effort)
    && (!Object.hasOwn(choice, 'fast') || validSeatFast(choice.fast, choice.model))
    && (choice.agentModel == null || typeof choice.agentModel === 'string' && CLAUDE_ALIAS.test(choice.agentModel))) ? seats : null;
}

function readSeatMap(bootstrap, suffix) {
  if (typeof bootstrap !== 'string' || !path.isAbsolute(bootstrap) || /^[\\/]{2}/.test(bootstrap)) return null;
  let descriptor;
  try {
    const file = bootstrap + suffix, named = fs.lstatSync(file, { bigint: true });
    if (!named.isFile() || named.size > BigInt(SEAT_BYTES)) return null;
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) return null;
    const data = Buffer.alloc(SEAT_BYTES + 1);
    const count = fs.readSync(descriptor, data, 0, data.length, null);
    if (count > SEAT_BYTES) return null;
    return parseSeatMap(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, count)));
  } catch { return null; }
  finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch {}
    }
  }
}

const liveSeatMap = bootstrap => readSeatMap(bootstrap, '.seats');
const launchSeatMap = bootstrap => readSeatMap(bootstrap, '.launch-seats');

function seatExpectation(choice) {
  const { model, effort, fast } = choice ?? {};
  if (typeof model !== 'string' || !MODEL.test(model) || typeof effort !== 'string' || !EFFORT.test(effort)) return null;
  if (fast != null && !validSeatFast(fast, model)) return null;
  return { model, effort, fast: fast ?? false };
}

function claudeLeadSeat(bootstrap) {
  try {
    if (typeof bootstrap !== 'string' || !path.isAbsolute(bootstrap) || /^[\\/]{2}/.test(bootstrap)) return null;
    const next = fs.lstatSync(bootstrap + '.lead.env', { throwIfNoEntry: false });
    const file = next ? bootstrap + '.lead.env' : bootstrap + '.lead';
    const stat = next ?? fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 2 * SEAT_BYTES) return null;
    const text = fs.readFileSync(file, 'utf8');
    const { model, effort } = next ? readLeadSeat(text) : legacyLeadSeat(text);
    return isClaudeModel(model) ? seatExpectation({ model, effort }) : null;
  } catch { return null; }
}

function legacyLeadSeat(text) {
  const [model, effort] = text.split(/\r?\n/, 2);
  return { model, effort };
}

function launchCandidates(value) {
  const parsed = parseSeatReplica(value);
  if (!parsed) return [];
  const [seat, specialty] = parsed.base.split('/');
  return seat === 'developer' && specialty ? [specialty, seat] : [seat];
}

function launchSeat(value, enabledIds) {
  return launchCandidates(value).find(id => enabledIds.includes(id)) ?? null;
}

// The one seat a run occupies: its enabled launch seat, else its base (developer/x and developer share developer unless x is enabled).
const canonicalSeat = (value, enabledIds) => launchSeat(value, enabledIds) ?? (baseSeatId(value).split('/')[0] || null);

function declaredSeat(value, rolesOf) {
  const parsed = parseSeatReplica(value);
  if (!parsed || value !== value.trim()) return null;
  const roles = rolesOf() ?? [];
  const enabled = roles.flatMap(role => typeof role === 'string' ? [role] : role.enabled ? [role.id] : []);
  const [base, specialty] = parsed.base.split('/');
  const selected = launchSeat(parsed.base, enabled);
  const seat = selected ?? base;
  const role = roles.find(role => role.id === seat);
  if (!selected && !role) return null;
  const remapped = base === 'developer' && selected === specialty;
  return { seat: parsed.replica ? value : seat, ...(parsed.replica && { baseSeat: seat, replica: parsed.replica }), seatSource: 'declared',
    ...(specialty && !remapped && { specialty }), ...(role && { seatName: role.name }), ...(!selected && { offTeam: true }) };
}

function agentDescription(description, rolesOf) {
  const prefix = typeof description === 'string' && DESCRIPTION_PREFIX.exec(description);
  const labels = prefix ? declaredSeat(prefix[1], rolesOf) : null;
  return { title: labels ? description.slice(prefix[0].length) : description, labels };
}

function inferredSeat({ role, kind, agentType }, model) {
  if (role === '审查' || kind === 'review') return 'reviewer';
  if (kind === 'ui-check' || kind === 'test') return 'qa';
  if (role === '调查' || kind === 'investigate' || ['Explore', 'Plan'].includes(agentType) || /^(?:claude-)?haiku(?:[-\[]|$)/i.test(model || '')) return 'architect';
  return 'developer';
}

function callSeat(call, model) {
  if (call.seatSource !== 'declared') return { seat: inferredSeat(call, model), seatSource: 'inferred' };
  const { seat, baseSeat, replica, specialty, seatSource, seatName, offTeam } = call;
  return { seat, seatSource, ...(replica && { baseSeat, replica }), ...(specialty ? { specialty } : {}),
    ...(seatName === undefined ? {} : { seatName }), ...(offTeam ? { offTeam } : {}) };
}

module.exports = { agentDescription, declaredSeat, callSeat, launchSeat, canonicalSeat, CLAUDE_ALIAS, CLAUDE_EFFORT, agentOfModel, manifestOfModel, isClaudeModel,
  MAX_SEAT_REPLICAS, SEAT_REPLICA_PATTERN, parseSeatReplica, baseSeatId, replicaOfSeat, formatSeatReplica, launchCandidates,
  liveSeatMap, launchSeatMap, parseSeatMap, writeSeatMap, seatExpectation, claudeLeadSeat, SEAT_BYTES };
