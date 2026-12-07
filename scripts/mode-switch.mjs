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
