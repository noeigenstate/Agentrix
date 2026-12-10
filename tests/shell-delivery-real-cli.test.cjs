require('./fixtures/team-isolation.cjs');
const { test } = require('node:test'), assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { harness, opening, textBlock, finish } = require('./fixtures/claude-real.cjs');
const skip = !process.env.AGENTRIX_REAL_CLAUDE && 'set AGENTRIX_REAL_CLAUDE';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
for (const mode of ['credit-400', 'server-500', 'generic-400', 'success', 'owner-stop']) {
  test(`shell delivery real CLI ${mode} preserves output and reports only unanswered failures`, { skip, timeout: 45000 }, async t => {
    const bodies = [], raw = [], events = []; let healthy = false;
    const f = await harness(t, data => {
      bodies.push(data);
      if (mode === 'owner-stop') return { events: [opening(data)], hold: true };
      if (healthy || mode === 'success') return [opening(data), ...textBlock(0, 'SHELL_REPLY'), ...finish('end_turn')];
      return { status: mode === 'server-500' ? 500 : 400, body: { type: 'error', error: {
        type: mode === 'server-500' ? 'api_error' : 'invalid_request_error',
        message: mode === 'credit-400' ? 'Credit balance is too low' : 'OFFLINE_SHELL_REFUSED',
      } } };
    });
    const runtime = require('../electron/features/claude-sdk/index.cjs').createClaudeRuntime({ directory: path.join(f.cwd, 'state'),
      loadSdk: async () => ({ ...f.sdk, query(spec) {
        const query = f.sdk.query(spec);
        return new Proxy(query, { get(target, key) {
          if (key === Symbol.asyncIterator) return async function* () { for await (const message of target) { raw.push(message); yield message; } };
          const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
        } });
      } }), resolveExecutable: async () => process.env.AGENTRIX_REAL_CLAUDE,
      safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
    f.cleanup(() => runtime.close()); runtime.credentials.save(f.env.ANTHROPIC_API_KEY);
    const spec = { owner: 'gui', projectId: 'shell-project', terminalId: 't', cwd: f.cwd, env: f.env, runtimeSessionId: 'shell-delivery' };
    const session = runtime.create(spec, event => events.push(event)); await session.start();
    if (mode === 'generic-400') {
      healthy = true; await session.send({ clientMessageId: 'previous-reply', text: 'Warm up' });
      for (let n = 0; n < 500 && session.snapshot().state !== 'idle'; n++) await pause(20);
      healthy = false; events.length = 0; raw.length = 0;
    }
    await session.shell('shell-input', 'echo SHELL_RUN >> shell-count.txt; echo SHELL_DELIVERY_OUTPUT');
    if (mode === 'owner-stop') {
      for (let n = 0; n < 500 && !bodies.length; n++) await pause(20);
      assert.ok(bodies.length, 'the CLI accepted the model request before the owner stopped it');
      await session.interrupt();
    }
    for (let n = 0; n < 1000 && !events.some(event => event.type === 'turn.completed'); n++) await pause(20);
    const result = raw.findLast(message => message.type === 'result'); assert.ok(result, 'the real CLI produced its final result');
    t.diagnostic(JSON.stringify({ mode, subtype: result.subtype, is_error: result.is_error, terminal_reason: result.terminal_reason, stop_reason: result.stop_reason }));
    const card = events.findLast(event => event.type === 'item.upsert' && event.itemId === 'shell:shell-input');
    assert.equal(card.payload.status, 'completed'); assert.equal(card.payload.content.exitCode, 0);
    assert.match(card.payload.content.output, /SHELL_DELIVERY_OUTPUT/);
    const notices = events.filter(event => event.type === 'error' && event.payload.code === 'shell_context_rejected');
    if (mode === 'success' || mode === 'owner-stop') {
      assert.notEqual(card.payload.content.modelDelivery, 'rejected'); assert.equal(notices.length, 0);
      if (mode === 'owner-stop') assert.equal(events.find(event => event.type === 'turn.completed').payload.status, 'interrupted');
    }
    else {
      assert.equal(card.payload.content.modelDelivery, 'rejected'); assert.equal(notices.length, 1);
      assert.match(notices[0].payload.message, /命令已执行，但输出未发送给模型/);
      assert.ok(events.indexOf(notices[0]) < events.findIndex(event => event.type === 'turn.completed'), 'notice precedes completion and any fallback');
      assert.equal(events.slice(0, events.findIndex(event => event.type === 'turn.completed')).filter(event => event.type === 'error').at(-1).payload.code,
        'shell_context_rejected', 'a later switch notice cannot hide the shell delivery explanation');
    }
    assert.match(JSON.stringify(bodies.at(-1).messages), /SHELL_DELIVERY_OUTPUT/);
    // The key's account cannot pay: new turns go on with Claude Code's own sign-in (there is no terminal fallback since beta.8).
    if (mode === 'credit-400') assert.equal(runtime.route().billing, 'subscription');
  });
}
