import type { ProjectTerminal } from '../../shared/types';

// Where the Orchestrator's own round stands, as main published it: waiting on the owner (with what it asks), or at work.
export function leadState(terminal: ProjectTerminal) {
  const waiting = terminal.needsInput != null;
  return { waiting, working: !waiting && (terminal.mainTurn?.state ?? terminal.codexActivity) === 'working', message: waiting ? terminal.needsInput : null };
}
