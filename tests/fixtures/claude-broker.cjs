// A stand-in for main's Claude Agent SDK broker ('claude-sdk.run'): it names the billing, runs one turn that answers
// `text` and completes, as electron/features/native-session/worker.cjs does over the control channel.
function answeringBroker(text, { billing = 'subscription', onRun } = {}) {
  return async (run, payload, stream) => {
    onRun?.(run, payload);
    const emit = event => stream.emit({ providerSessionId: 'synthetic-claude-session', ...event });
    stream.emit({ type: 'path.changed', payload: { previous: null, selected: billing, reason: null } });
    emit({ type: 'turn.started', turnId: 'synthetic-turn', payload: { origin: 'user' } });
    emit({ type: 'item.upsert', turnId: 'synthetic-turn', payload: { kind: 'agent-message', status: 'completed', content: { text } } });
    emit({ type: 'turn.completed', turnId: 'synthetic-turn', payload: { status: 'completed' } });
    return { status: 'completed' };
  };
}

module.exports = { answeringBroker };
