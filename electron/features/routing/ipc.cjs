function registerRoutingIpc({ handle, routing, memberPresence = info => info }) {
  handle('routing:seats', (projectId, terminalId) => memberPresence(routing.seatsInfo(projectId, terminalId, true), projectId, terminalId));
  handle('routing:refresh', async (projectId, terminalId, reason = 'manual') =>
    memberPresence(await routing.refreshSeats(projectId, terminalId, reason === 'dialog' ? 'dialog' : 'manual'), projectId, terminalId));
  // Confirm the persisted choice. A connected server publishes its applied seats separately when it answers.
  handle('routing:save', async (scope, projectId, config, base) => routing.setRouting(scope, projectId, config, base));
  handle('routing:resolve', async (projectId, action, digest) => routing.resolveRouting(projectId, action, digest));
}

module.exports = { registerRoutingIpc };
