const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');

test('the registry and host load without provider runtimes and a broken Codex leaves the other factories available', async t => {
  let registering = true;
  const hook = registerHooks({ resolve(name, context, next) {
    const result = next(name, context);
    if (result.url.endsWith('/codex-app-server/index.cjs') || registering && /\/(claude-sdk\/index|agy-acp\/(index|session))\.cjs$/.test(result.url)) {
      throw new Error('provider unavailable');
    }
    return result;
  } });
  t.after(() => hook.deregister());
  const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
  const { createNativeHost } = require('../electron/features/native-session/host.cjs');
  registering = false;
  await assert.rejects(adapterOf('codex').native.load(), /provider unavailable/);
  const agy = await adapterOf('agy').native.load();
  assert.deepEqual([typeof createNativeHost, typeof await adapterOf('claude').native.load(), typeof agy().create], ['function', 'function', 'function']);

  const { stopLocalProcess } = require('../electron/features/agy-acp/session.cjs');
  const stopped = [], child = { kill: signal => stopped.push(signal) };
  await stopLocalProcess(child, { onTreeStopFailure: error => stopped.push(error.message) });
  await stopLocalProcess({ ...child, exitCode: 0 });
  assert.deepEqual(stopped, ['SIGKILL', 'process_tree_stop_unavailable']);
});
