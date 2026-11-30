// Who speaks in a conversation: the role the speaker holds in the project's team (总指挥, 前端…) and the model it spoke with, marked by the
// model's maker rather than by the CLI that runs it. Without a role (conductor mode off) the model's own name stands in; without a known
// model the CLI's name does. Pure, so the feed and its tests share one rule.
import { localModel } from '../../electron/features/cli-adapters/registry.mjs';
import { modelName } from './model-name.ts';

export type ModelBrand = 'anthropic' | 'openai' | 'antigravity';
// A model id or a name a CLI printed ("Opus 5.5"), without the CLI's own prefix (agy:). Gemini wears the Antigravity mark, Google's one we have.
const BRANDS: [RegExp, ModelBrand][] = [[/^(claude-|opus|sonnet|haiku|fable)/i, 'anthropic'], [/^(gpt-|o\d|codex)/i, 'openai'], [/^gemini/i, 'antigravity']];

export function modelBrand(model: string | null | undefined): ModelBrand | null {
  if (!model) return null;
  const local = localModel(model);
  return BRANDS.find(([pattern]) => pattern.test(local))?.[1] ?? null;
}

// The name a speaker's head shows and the quieter model part beside it (null when there is none to add).
export function speakerOf(role: string | null, model: string | null, cli: string): { name: string; detail: string | null } {
  const named = model ? modelName(model) : null;
  return role ? { name: role, detail: named } : { name: named ?? cli, detail: null };
}
