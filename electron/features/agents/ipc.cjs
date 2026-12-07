function registerAgentsIpc({ handle, agents, openExternal, getSession, findProject, gradeDelivery, interventions, relayResult }) {
  handle('dashboard:grade', grade => {
    const project = findProject(grade?.terminalId);
    gradeDelivery(grade, project, getSession(grade.terminalId));
  });
  handle('agents:status', () => agents.getState());
  handle('agents:install', agent => agents.install(agent));
  handle('agents:open-node', () => openExternal('https://nodejs.org/'));
  handle('agents:intervene', (terminalId, callId, text) => interventions.interveneAgent(terminalId, callId, text));
  handle('agents:stop', (terminalId, callId) => interventions.stopAgent(terminalId, callId));
  handle('agents:relay-result', (id, error) => relayResult(id, error));
}

module.exports = { registerAgentsIpc };
