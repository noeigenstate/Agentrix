import type { AgentProvider } from './agent-events';
import type { CliUpdatesState, Result } from './types';

// What main last said about the CLIs' published releases (electron/features/updates/cli-updates.cjs), shared by the agents
// settings page and the activity pane. Read on the first subscriber, then kept by main's pushes; null until main answers.
// No runtime imports, so tests of the views that use it load it through Node's own TypeScript support.
let current: CliUpdatesState | null = null, started = false;
const listeners = new Set<() => void>();
const api = () => (typeof window === 'undefined' ? undefined : window.agentrix);
function take(result: Result<CliUpdatesState>) {
  if (!result.ok) return;
  current = result.value;
  for (const listener of listeners) listener();
}

export function subscribeCliUpdates(listener: () => void) {
  listeners.add(listener);
  const bridge = api();
  if (!started && bridge?.getCliUpdates) {
    started = true;
    bridge.onCliUpdates(value => take({ ok: true, value }));
    void bridge.getCliUpdates().then(take, () => {});
  }
  return () => { listeners.delete(listener); };
}
export const cliUpdatesSnapshot = () => current;

// The owner's 检查更新 and 更新. Main pushes each step; a refusal comes back as the result's error for the page to say.
export const checkCliUpdates = () => api()!.checkCliUpdates().then(result => { take(result); return result; });
export const updateCli = (agent: AgentProvider) => api()!.updateCli(agent).then(result => { take(result); return result; });
export const openAgentsSettings = () => window.dispatchEvent(new CustomEvent('agentrix:open-settings', { detail: { section: 'agents' } }));
