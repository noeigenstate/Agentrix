import type { Decision } from './features/home/decisions';

// A permission opens where it is answered: the reading view's terminal popup of its conversation (a terminal the owner
// opened shows its terminal already), then the terminal takes the keyboard.
export function openDecisionTerminal(
  decision: Decision, focusProject: (id: string) => Promise<boolean>, showTerminal: (id: string) => void,
  focusTerminal: (id: string) => void, nextFrame: (callback: FrameRequestCallback) => void,
) {
  void focusProject(decision.projectId).then(accepted => {
    if (!accepted || (decision.kind !== 'approval' && decision.choice?.kind !== 'permission')) return;
    nextFrame(() => { showTerminal(decision.terminalId); focusTerminal(decision.terminalId); });
  });
}
