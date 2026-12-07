const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');

function fixture() {
  const defer = Promise.withResolvers.bind(Promise);
  const claude = defer(), codex = defer(), timeout = defer(), subscribed = new Set();
  // Promise.all asks each first look, synchronously, to say when it is done: the spy records who was asked.
  for (const [name, look] of [['claude', claude], ['codex', codex]]) {
    const then = look.promise.then;
    look.promise.then = function (...handlers) { subscribed.add(name); return then.apply(this, handlers); };
  }
  const lifecycle = createTerminalLifecycle({ claudeFirst: claude.promise, codexFirst: codex.promise });
  let opened = false;
  const restored = lifecycle.firstLooksSettled(() => timeout.promise).then(() => { opened = true; });
  return { claude, codex, timeout, subscribed, restored, opened: () => opened };
}

test('a restored terminal waits for the Codex first look as well as the Claude Code one', async () => {
  const h = fixture();
  assert.deepEqual([...h.subscribed].sort(), ['claude', 'codex'], 'the restore is held for both first looks, not the Claude Code one alone');
  h.claude.resolve();
  await Promise.resolve();
  assert.equal(h.opened(), false, 'the Claude Code look alone does not open the restore');
  h.codex.resolve();
  await h.restored;
  assert.equal(h.opened(), true);
});

test('a first look that outlasts the three seconds does not hold the restore back', async () => {
  const h = fixture();
  h.timeout.resolve();
  await h.restored;
  assert.equal(h.opened(), true);
});
