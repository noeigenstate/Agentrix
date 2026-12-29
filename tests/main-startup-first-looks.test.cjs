const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');

test('only the instance holding the profile lock seeds development settings and starts room recovery', t => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-lock-'));
  t.after(() => fs.rmSync(appData, { recursive: true, force: true }));
  for (const primary of [false, true]) {
    const calls = [], paths = { appData };
    const app = Object.assign(new EventEmitter(), {
      isPackaged: false, getPath: key => paths[key], setPath: (key, value) => { paths[key] = value; }, setName() {}, getVersion: () => '1.0.0',
      requestSingleInstanceLock() { calls.push(paths.userData); return primary; },
      quit: () => calls.push('quit'), whenReady: () => new Promise(() => {}),
    });
    const startup = loadWithStubs(require.resolve('../electron/app/platform-startup.cjs'), (name, load) => {
      if (name === 'node:process') return { platform: 'linux', env: {} };
      if (name === '../dev-profile.cjs') return { seedDevProfile: () => calls.push('seed') };
      return load(name);
    });
    const stubs = { electron: { app, protocol: { registerSchemesAsPrivileged() {} } }, 'node-pty': {}, './app/platform-startup.cjs': startup,
      './app/room-history.cjs': { createRoomHistory: () => calls.push('history') },
      './app/room-host.cjs': { createRoomHost: () => calls.push('rooms') } };
    loadWithStubs(require.resolve('../electron/main.cjs'), (name, load) => stubs[name] ?? load(name));
    assert.deepEqual(calls, [path.join(appData, 'Agentrix Dev'), ...(primary ? ['seed', 'history', 'rooms'] : ['quit'])]);
  }
});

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
