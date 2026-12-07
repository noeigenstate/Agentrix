function registerRoutingIpc({ handle, routing, memberPresence = info => info }) {
  async function afterRefresh(result) {
    if (result.ok) await routing.launchRefresh;
    return result;
  }
  handle('routing:seats', (projectId, terminalId) => memberPresence(routing.seatsInfo(projectId, terminalId, true), projectId, terminalId));
  handle('routing:memory-seat', projectId => routing.memorySeat(projectId));
  handle('routing:refresh', async (projectId, terminalId, reason = 'manual') =>
    memberPresence(await routing.refreshSeats(projectId, terminalId, reason === 'dialog' ? 'dialog' : 'manual'), projectId, terminalId));
  handle('routing:save', (scope, projectId, config, base) => afterRefresh(routing.setRouting(scope, projectId, config, base)));
  handle('routing:resolve', (projectId, action, digest) => afterRefresh(routing.resolveRouting(projectId, action, digest)));
}

module.exports = { registerRoutingIpc };
