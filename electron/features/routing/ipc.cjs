function registerRoutingIpc({ handle, routing, claudeFastRefusal, memberPresence = info => info }) {
  async function afterRefresh(result) {
    if (result.ok) await routing.launchRefresh;
    return result;
  }
  function withFastRefusal(info) {
    const reason = info?.conductor && !info.routing?.remote && claudeFastRefusal?.();
    return reason ? { ...info, claudeFastRefusal: reason } : info;
  }
  handle('routing:seats', (projectId, terminalId) => withFastRefusal(memberPresence(routing.seatsInfo(projectId, terminalId, true), projectId, terminalId)));
  handle('routing:memory-seat', projectId => routing.memorySeat(projectId));
  handle('routing:refresh', async (projectId, terminalId, reason = 'manual') =>
    withFastRefusal(memberPresence(await routing.refreshSeats(projectId, terminalId, reason === 'dialog' ? 'dialog' : 'manual'), projectId, terminalId)));
  handle('routing:save', (scope, projectId, config, base) => afterRefresh(routing.setRouting(scope, projectId, config, base)));
  handle('routing:resolve', (projectId, action, digest) => afterRefresh(routing.resolveRouting(projectId, action, digest)));
}

module.exports = { registerRoutingIpc };
