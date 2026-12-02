// A project's panes are its conversation (src/features/terminal/LeadStart.tsx): no pane offers a plain terminal, and the product's way to
// one is the project menu's 新建终端并分屏, which adds a split of the owner's. A smoke that needs a plain shell in a project's first pane
// starts that pane's shell the way its 重新启动 does, then enters the project so the shell shows (a small card shows only agents).
export async function openPlainTerminal(page, projectId, { enter = true } = {}) {
  const name = await page.evaluate(async id => {
    const project = (await window.agentrix.getState()).value.projects.find(item => item.id === id);
    const started = await window.agentrix.startTerminal(project.terminals[0].id);
    if (!started.ok) throw new Error(started.error);
    return project.name;
  }, projectId);
  const entry = page.locator(`[data-project-id="${projectId}"]`).getByRole('button', { name: `进入 ${name}`, exact: true });
  if (enter && await entry.count()) await entry.click();
}

// The id of the project a smoke shows first, for the scripts that read their projects from the window.
export const firstProjectId = async page => (await page.evaluate(() => window.agentrix.getState())).value.projects[0].id;
