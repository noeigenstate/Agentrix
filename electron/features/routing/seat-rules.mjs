import { adapterOfModel, agentOfModel } from '../cli-adapters/registry.mjs';

export { adapterOfModel, agentOfModel };

const MODEL_ID = /^[A-Za-z0-9][\w.:@+/[\]-]*$/;
export const EFFORT = /^[a-z][a-z0-9-]{0,31}$/;
export const validModel = model => typeof model === 'string' && model.length <= 160 && MODEL_ID.test(model);
export const allowsUltracode = (model, isLead) => isLead && adapterOfModel(model).manifest.models.ultracodeLead === true;
export function resolveSeatFast(fast, row) {
  if (fast === 'ultrafast') return row?.ultrafast === true ? fast : row?.fast === true;
  return fast === true && (!row || row.fast === true);
}
export function modelSeatFast(fast, manifest, row, deferCatalogCheck = false) {
  if (fast === 'ultrafast') {
    if (!manifest.models.ultrafastTier) return row?.fast === true;
    if (deferCatalogCheck) return fast;
  }
  return resolveSeatFast(fast, row);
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
