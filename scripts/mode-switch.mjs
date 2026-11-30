// There is no terminal / reading switch any more: a conversation pane always reads and a terminal the owner opened always
// shows its terminal. A check that needs a conversation's live terminal opens the reading view's terminal popup, the
// way the decision page does (the agentrix:show-terminal request), and 'reading' closes that popup again.
const SHOW_TERMINAL_EVENT = 'agentrix:show-terminal';

// Keep the fixture's raw terminal visible on the overview even when it reports an active CLI.
export function startOwnerTerminal(page, projectId) {
  return page.evaluate(async projectId => {
    const api = window.agentrix, state = await api.getState();
    if (!state.ok) throw new Error(state.error);
    const project = state.value.projects.find(item => item.id === projectId);
    if (!project) throw new Error('Missing fixture project');
    // The first addition may reuse the primary pane. Start it first so the owner's split has its own ID.
    if (!project.terminals.some(terminal => terminal.sessionId) && project.terminals.length === 1 && project.terminals[0].id === projectId) {
      const primary = await api.startTerminal(projectId);
      if (!primary.ok) throw new Error(primary.error);
    }
    const split = await api.addTerminal(projectId, true);
    if (!split.ok || split.value === projectId) throw new Error('Could not open a separate owner terminal');
    return split.value;
  }, projectId);
}

// The split a check means: the one named, else the selected split of the expanded project.
const splitId = async (page, terminalId) => terminalId
  ?? await page.locator('section.terminal-split.is-active-terminal').first().getAttribute('data-terminal-id');

// Opens a conversation's live terminal in its reading view's popup (nothing to do when it is open already).
export async function showLiveTerminal(page, terminalId) {
  const id = await splitId(page, terminalId), popup = page.locator(`[data-terminal-popup-id="${id}"]`);
  if (!await popup.count()) await page.evaluate(({ name, terminalId }) => window.dispatchEvent(new CustomEvent(name, { detail: { terminalId } })), { name: SHOW_TERMINAL_EVENT, terminalId: id });
  await popup.waitFor({ state: 'visible' });
  return popup;
}

// Closes that popup again, back to the conversation (nothing to do when none is open).
export async function closeLiveTerminal(page, terminalId) {
  const id = await splitId(page, terminalId), popup = page.locator(`[data-terminal-popup-id="${id}"]`);
  if (!await popup.count()) return;
  await popup.getByRole('button', { name: '关闭', exact: true }).click();
  await popup.waitFor({ state: 'detached' });
}

// terminalId: the split to act on, for a project with several terminals (otherwise the project's first split).
export async function setMode(page, projectName, mode, { terminalId } = {}) {
  const id = terminalId ?? await page.locator(`section.terminal-split[aria-label^="${projectName} "]`).first().getAttribute('data-terminal-id');
  if (mode === 'terminal') await showLiveTerminal(page, id);
  else await closeLiveTerminal(page, id);
}
