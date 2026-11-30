import { useSyncExternalStore } from 'react';
import type { ProjectTerminal } from '../../shared/types';
import { readScreen, subscribeScreen } from '../terminal/terminal-screen.ts';
import { parseAgentScreen } from '../agents/agent-screen.ts';
import { readingState, nextCliState, type CliState } from './reading-state.ts';

// A development conversation (a CLI running in a pane, or its checked history) always shows in the reading view; a
// terminal the owner opened with 新建终端并分屏 always shows its terminal. There is no switch between the two. The one
// exception is automatic: when the CLI waits on something the reading view cannot lay out, the raw terminal shows for
// that notice and the reading view comes back by itself once it ends.
let terminals = new Set<string>();
const listeners = new Set<() => void>();
let snapshot: string[] = [];
const inputSeen = new Set<string>();
const choices = new Set<string>();
const handoffs = new Map<string, ReturnType<typeof setTimeout>>();
const READING_HANDOFF_DELAY = 1500;
const monitors = new Map<string, { terminal: ProjectTerminal; signal: CliState | null; dispose: () => void }>();
let unsubscribeState: (() => void) | undefined;

function releaseMonitor(id: string) {
  monitors.get(id)?.dispose(); monitors.delete(id); cancelHandoff(id);
  if (!monitors.size) { unsubscribeState?.(); unsubscribeState = undefined; }
}

function cancelHandoff(id: string) {
  const timer = handoffs.get(id);
  if (timer !== undefined) clearTimeout(timer);
  handoffs.delete(id);
}

// Screen state comes from ReadingView; the handoff logic does not need a React screen hook.
export function setChoiceVisible(id: string, visible: boolean) {
  if (visible) { choices.add(id); cancelHandoff(id); }
  else choices.delete(id);
}

function showRaw(id: string, raw: boolean) {
  if (terminals.has(id) === raw) return;
  terminals = new Set(terminals);
  if (raw) terminals.add(id); else terminals.delete(id);
  snapshot = [...terminals];
  listeners.forEach(listener => listener());
}
// The terminals the automatic fallback shows raw for the notice they wait on.
export function useRawTerminals() {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => snapshot);
}
export const readingShown = (terminal: ProjectTerminal, raw: string[]) =>
  !terminal.ownerShell && (!!terminal.sessionId && terminal.cliActive || !!terminal.readingHistory) && !raw.includes(terminal.id);
// Forget a terminal's fallback once its agent has exited.
export function agentExited(terminal: ProjectTerminal) {
  if (!terminal.cliActive || !terminal.sessionId) releaseMonitor(terminal.id);
  if (terminal.cliActive || terminal.readingHistory) return;
  cancelHandoff(terminal.id); choices.delete(terminal.id); inputSeen.delete(terminal.id);
  showRaw(terminal.id, false);
}
// One handoff per waiting notice, and its return once the notice ends.
export function syncReading(terminal: ProjectTerminal) {
  agentExited(terminal);
  if (terminal.ownerShell) return;
  // Keep watching the terminal after an automatic handoff unmounts ReadingView; no new host output is needed to return.
  if (terminal.cliActive && terminal.sessionId && terminal.agent) {
    const current = monitors.get(terminal.id);
    if (current) current.terminal = terminal;
    else {
      const monitor = { terminal, signal: null, dispose: () => {} };
      monitors.set(terminal.id, monitor);
      monitor.dispose = subscribeScreen(terminal.id, frame => {
        if (frame?.sessionId === null) { releaseMonitor(terminal.id); return; }
        syncReading(monitor.terminal);
      });
      if (monitors.get(terminal.id) !== monitor) { monitor.dispose(); return; }
      // Removed terminals get no final exit update. Use the complete host inventory
      // to retire their listeners, including a monitor created before xterm mounted.
      if (!unsubscribeState && typeof window !== 'undefined') unsubscribeState = window.agentrix?.onState?.(state => {
        const live = new Map(state.projects.flatMap(project => project.terminals || []).map(value => [value.id, value]));
        for (const [id, watched] of monitors) {
          const value = live.get(id);
          if (value) syncReading(value);
          else agentExited({ ...watched.terminal, sessionId: null, cliActive: false, readingHistory: undefined });
        }
      });
    }
  }
  const monitor = monitors.get(terminal.id), signal = nextCliState(monitor?.signal ?? null, terminal), screen = readScreen(terminal.id);
  if (monitor) monitor.signal = signal;
  const waiting = screen && terminal.agent ? readingState(terminal.agent, screen.rows, parseAgentScreen(terminal.agent, screen.rows, screen.agentVersion), terminal, signal, screen).waiting
    : signal ? signal.state === 'waiting' : terminal.needsInput != null;
  if (!waiting || !terminal.cliActive) {
    cancelHandoff(terminal.id);
    inputSeen.delete(terminal.id);
    showRaw(terminal.id, false);
    return;
  }
  if (inputSeen.has(terminal.id)) return;
  inputSeen.add(terminal.id);
  if (choices.has(terminal.id) || !readingShown(terminal, snapshot)) return;
  handoffs.set(terminal.id, setTimeout(() => {
    handoffs.delete(terminal.id);
    if (!inputSeen.has(terminal.id) || choices.has(terminal.id) || !readingShown(terminal, snapshot)) return;
    showRaw(terminal.id, true);
  }, READING_HANDOFF_DELAY));
}

// The reading view's inline terminal, asked for from outside it (the decision page's 打开终端): the reading view of
// that terminal opens its popup. A pane that shows its terminal already has nothing to open.
export const SHOW_TERMINAL_EVENT = 'agentrix:show-terminal';
export function showTerminal(terminalId: string) {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SHOW_TERMINAL_EVENT, { detail: { terminalId } }));
}
