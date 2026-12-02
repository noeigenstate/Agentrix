import { adapters } from '../../electron/features/cli-adapters/registry.mjs';
import { currentLanguage } from './i18n';

// Every CLI Agentrix runs, named from the adapter registry in the current language ("Claude Code、Antigravity 或 Codex").
// Interface text names them through this, never by hand, so a sentence about the CLIs cannot leave one out when one is added.
export function cliNames(joiner: 'or' | 'and' = 'or') {
  const names = adapters().map(({ manifest }) => manifest.label), last = names.pop();
  const english = currentLanguage() === 'en', word = english ? joiner : joiner === 'or' ? '或' : '和';
  return names.length ? `${names.join(english ? ', ' : '、')} ${word} ${last}` : last ?? '';
}
