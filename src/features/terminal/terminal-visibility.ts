import type { ProjectTerminal } from '../../shared/types';

export function visibleTerminals(terminals: ProjectTerminal[], expanded: boolean) {
  return expanded ? terminals : terminals.filter(terminal => !!terminal.sessionId && (terminal.cliActive || terminal.agentStarting));
}

// The terminal in use: the one the reader picked, else the first.
export const terminalInUse = (terminals: ProjectTerminal[], pickedId: string | null) => terminals.find(terminal => terminal.id === pickedId) ?? terminals[0];

// The project's lead pane: the picked terminal unless it is the owner's own split shell (新建终端并分屏, never a conversation), then the
// lead pane picked before it (`lastLeadId`), else the first that is not such a shell. Local and SSH projects alike.
export function leadInUse(terminals: ProjectTerminal[], pickedId: string | null, lastLeadId: string | null = null) {
  const lead = (id: string | null) => terminals.find(terminal => terminal.id === id && !terminal.ownerShell);
  return lead(pickedId) ?? lead(lastLeadId) ?? terminals.find(terminal => !terminal.ownerShell) ?? terminalInUse(terminals, pickedId);
}
