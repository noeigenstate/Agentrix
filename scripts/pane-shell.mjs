import { waitFor } from './wait.mjs';

// The project's first pane as the window reports it.
const firstPane = async (page, projectId) => (await page.evaluate(() => window.agentrix.getState())).value.projects.find(item => item.id === projectId).terminals[0];

// Starts the plain shell of a project's first pane, the way its 重新启动 does for a pane with no conversation, and
// returns the project's name. It uses no UI text, so a smoke in any language can share it.
export function startPaneShell(page, projectId) {
  return page.evaluate(async id => {
    const project = (await window.agentrix.getState()).value.projects.find(item => item.id === id);
    const started = await window.agentrix.startTerminal(project.terminals[0].id);
    if (!started.ok) throw new Error(started.error);
    return project.name;
  }, projectId);
}

// Ends the native conversation in a project's first pane and starts that pane's plain shell in its place, staying on
// the overview. Restarting the pane would reopen the same conversation, so a smoke that needs the prompt back asks for it.
export async function stopToPlainTerminal(page, projectId, label) {
  const { id } = await firstPane(page, projectId);
  const snapshot = await page.evaluate(terminalId => window.agentrix.nativeSession.snapshot(terminalId), id);
  await page.evaluate(p => window.agentrix.nativeSession.stop(p.id, p.runtime), { id, runtime: snapshot.value.runtimeSessionId });
  // A pane still running its conversation ignores a start, so the shell starts once the stop has ended it.
  await waitFor(async () => {
    const pane = await firstPane(page, projectId);
    return !pane.cliActive && ['exited', 'stopped'].includes(pane.status);
  }, `${label}: the conversation ends`);
  await startPaneShell(page, projectId);
  await waitFor(async () => { const pane = await firstPane(page, projectId); return pane.shellReady && !pane.cliActive; }, label);
}
