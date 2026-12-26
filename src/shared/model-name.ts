import type { AgentProvider } from './agent-events';
import { adapterOfModel, canonicalModelId, localModel } from '../../electron/features/cli-adapters/registry.mjs';
import { aliasTargets } from '../../electron/features/routing/seat-rules.mjs';

// A typed or hand-written name can hold an empty part (gpt-6.2-), which stays empty.
const capital = (part: string) => part.charAt(0).toUpperCase() + part.slice(1);
// A Gemini release by its words: gemini-4-neon → Gemini 4 Neon. Null for any other model.
const geminiName = (model: string) => /^gemini-\d/i.test(model) ? model.split('-').map(capital).join(' ') : null;

// A model named the way its CLI prints it: claude-opus-5-5 → Opus 5.5, gpt-6.1-sol → GPT-6.1-Sol, gemini-4-neon → Gemini 4 Neon. A name Claude Code
// printed itself after /model ("Opus 5.5") and anything unknown stay as they are.
export function modelName(model: string) {
  const claude = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[\w+\])?$/i.exec(model);
  if (claude) return `${claude[1][0].toUpperCase()}${claude[1].slice(1).toLowerCase()} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`;
  if (/^gpt-/i.test(model)) return model.split('-').map(part => /^gpt$/i.test(part) ? 'GPT' : capital(part)).join('-');
  const id = canonicalModelId(model);
  // The id is matched in lowercase; what a CLI printed keeps its capitals.
  return geminiName(id) ?? (id === model.toLowerCase() ? model : id);
}

type ListedModel = { model: string; label: string; family: AgentProvider; listed?: boolean };
// The model an alias runs today, by the rule main starts it with ("opus" is claude-opus-5-5). Null when no release of it is listed.
export const aliasTarget = (catalog: readonly ListedModel[], model: string): string | null =>
  /^[a-z]+$/.test(model) ? aliasTargets(catalog).get(model)?.model ?? null : null;
// What a person reads for a model: a Claude model by its release ("Opus 5.5"), an alias by the release it runs, Codex by its listed name.
export function modelLabel(catalog: readonly ListedModel[], model: string, providerGrouped = false): string {
  const gemini = geminiName(localModel(model));
  if (gemini) return gemini;
  if (adapterOfModel(model).manifest.models.prefix) {
    return providerGrouped ? localModel(model) : canonicalModelId(model);
  }
  const id = aliasTarget(catalog, model) ?? model;
  // The 1M-context variant of a release is its own row.
  if (/^claude-/.test(id)) { const name = modelName(id); if (name !== id) return /\[1m\]$/i.test(id) ? `${name} (1M)` : name; }
  if (/^[a-z]+$/.test(id)) return id[0].toUpperCase() + id.slice(1);
  return catalog.find(row => row.model === id)?.label.replace(/\s*\(follows latest\)$/i, ' (latest)') ?? id;
}
