import { adapterOfModel, agentOfModel, localModel } from '../cli-adapters/registry.mjs';

export { adapterOfModel, agentOfModel };

const MODEL_ID = /^[A-Za-z0-9][\w.:@+/[\]-]*$/;
export const EFFORT = /^[a-z][a-z0-9-]{0,31}$/;
export const validModel = model => typeof model === 'string' && model.length <= 160 && MODEL_ID.test(model);
// A provider prefix alone, a web address and the word default pass the syntax but name no model.
export const namesNoModel = model => model.endsWith(':') || model.includes('://') || localModel(model) === 'default';
// The Antigravity CLI lists its orchestration modes among its models (agy-acp/models.cjs isCatalogModel leaves them out of the catalog).
export const orchestrationMode = model => /^(?:agy:)?gemini-pro-orchestrator(?:-|$)/i.test(model);
export const allowsUltracode = (model, isLead) => isLead && adapterOfModel(model).manifest.models.ultracodeLead === true;
export function resolveSeatFast(fast, row) {
  if (fast === 'ultrafast') return row?.ultrafast === true ? fast : row?.fast === true;
  return fast === true && (!row || row.fast === true);
}
// Whether a model runs fast is known only from a current list row that says so.
export const speedUnknown = row => !row || row.listed === false || row.fastReason === 'unknown';
export const noFastMode = manifest => !!manifest.supports?.fast?.unsupported;
// The speed a seat asks its CLI for. A speed nobody has ruled out stays as chosen: the CLI confirms or refuses it.
export function modelSeatFast(fast, manifest, row) {
  if (fast && noFastMode(manifest)) return false;
  if (fast === 'ultrafast' && !manifest.models.ultrafastTier) return row?.fast === true;
  return speedUnknown(row) ? fast : resolveSeatFast(fast, row);
}

// A depth as a list or a settings file spells it: case and outer spaces mean nothing. Null for a value that is no depth at all.
export const effortValue = value => {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return EFFORT.test(text) ? text : null;
};
// The one rule for a depth, in the window and in main: only a list that was read and names the model's depths rules one out, and a
// later failed read does not take that back. A row whose list named no depths says so (effortsReason).
export const effortRuledOut = (effort, row) =>
  !!row && row.listed !== false && row.effortsReason !== 'unknown' && !row.efforts.includes(effort);

export const versionOrder = (left, right) => Number(left[0]) - Number(right[0]) || Number(left[1] || 0) - Number(right[1] || 0);
// The parts of a dated or 1M-context release id: claude-opus-5-5-20260101[1m] is claude-opus-5-5, opus, 5, 5.
export function releaseOf(model) {
  if (!adapterOfModel(model).manifest.models.aliases.length) return null;
  return /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(model.replace(/\[1m\]$/, '').replace(/-\d{8}$/, ''));
}
// The listed release each alias runs: the one its CLI names for it, else the newest, the plain id before its dated or 1M form.
export function aliasTargets(models) {
  const latest = new Map();
  for (const row of models) {
    const release = row.listed === false ? null : releaseOf(row.model);
    if (!release) continue;
    const alias = release[1], version = release.slice(2), explicit = row.alias === alias, prior = latest.get(alias);
    const order = prior ? versionOrder(version, prior.version) : 0;
    if (!prior || explicit && !prior.explicit || explicit === prior.explicit && (order > 0 || !order && row.model === release[0])) {
      latest.set(alias, { model: row.model, version, explicit });
    }
  }
  return latest;
}
export const rankByName = model => /(^|[-_.])(haiku|mini|nano|lite)([-_.]|$)/.test(model) ? 1 : /(^|[-_.])sonnet([-_.]|$)/.test(model) ? 2 : 3;
export const unsupportedEffort = family => `Unsupported ${family} effort.`;

export const MAX_SEAT_REPLICAS = 4;
export const SEAT_REPLICA_PATTERN = /^([a-z][a-z0-9-]{0,31}(?:\/[a-z][a-z0-9-]{0,23})?)(?:#([2-9]))?$/;
export function parseSeatReplica(seat) {
  const match = typeof seat === 'string' && SEAT_REPLICA_PATTERN.exec(seat.trim());
  return match ? { base: match[1], replica: match[2] ? Number(match[2]) : null } : null;
}
export const baseSeatId = seat => typeof seat === 'string' ? seat.trim().replace(/#[2-9]$/, '') : '';
export const replicaOfSeat = seat => parseSeatReplica(seat)?.replica ?? null;
export const formatSeatReplica = (base, replica) => Number.isInteger(replica) && replica >= 2 ? `${base}#${replica}` : String(base ?? '');
export const formatReplicaName = (baseName, replica) => Number.isInteger(replica) && replica >= 2 ? `${baseName} #${replica}` : String(baseName ?? '');
