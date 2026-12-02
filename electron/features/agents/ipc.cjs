const { annotateConversationEntry } = require('./owner-mention.mjs');

function registerAgentsIpc({ handle, agents, openExternal, getSession, findProject, listAgentCommands, routingOwned = () => true, readingPage, gradeDelivery, interventions, relayResult, t }) {
  handle('dashboard:grade', grade => {
    const project = findProject(grade?.terminalId);
    gradeDelivery(grade, project, getSession(grade.terminalId));
  });
  handle('agents:status', () => agents.getState());
  handle('agents:install', agent => agents.install(agent));
  handle('agents:open-node', () => openExternal('https://nodejs.org/'));
  handle('terminal:actions', id => { findProject(id); return getSession(id)?.actions.list || []; });
  handle('terminal:conversation', id => { findProject(id); return (getSession(id)?.conversation.snapshot() || []).map(annotateConversationEntry); });
  handle('agents:intervene', (terminalId, callId, text) => interventions.interveneAgent(terminalId, callId, text));
  handle('agents:stop', (terminalId, callId) => interventions.stopAgent(terminalId, callId));
  handle('agents:relay-result', (id, error) => relayResult(id, error));
  handle('terminal:subagent-feed', async (id, callId) => {
    if (typeof id !== 'string' || id.length > 160 || typeof callId !== 'string' || !/^(?:agent|dispatch):[\w-]{1,160}$/.test(callId)) throw new Error('无效的子代理对话请求。');
    const project = findProject(id), session = getSession(id);
    if (project.kind === 'ssh') throw Object.assign(new Error('远程项目暂不支持查看角色详情。'), { code: 'unavailable' });
    if (!session?.calls || session.terminalId !== id || session.projectId !== project.id) throw new Error('gone');
    const feed = await session.calls.feed(callId);
    return { ...feed, controlReceipts: await interventions?.receipts?.(id, callId) || [] };
  });
  handle('terminal:conversationPage', (id, request) => {
    findProject(id);
    if (!request || typeof request.key !== 'string' || request.cursor != null && typeof request.cursor !== 'string') throw new Error('无效的对话分页请求。');
    return readingPage(id, request);
  });
  handle('terminal:commands', async id => {
    const project = findProject(id), s = getSession(id);
    const commands = await listAgentCommands({ agent: s?.agent || 'claude', projectPath: project.kind === 'ssh' ? undefined : project.path,
      routing: routingOwned(project.id) });
    return commands.map(command => command.source === 'builtin' ? { ...command, description: t(command.description) } : command);
  });
}

module.exports = { registerAgentsIpc };
