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
export const modelSeatFast = (fast, agent, row) => fast === 'ultrafast' && agent !== 'codex' ? row?.fast === true : resolveSeatFast(fast, row);
export const rankByName = model => /(^|[-_.])(haiku|mini|nano|lite)([-_.]|$)/.test(model) ? 1 : /(^|[-_.])sonnet([-_.]|$)/.test(model) ? 2 : 3;
export const unsupportedEffort = family => `Unsupported ${family} effort.`;
