import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { openHub } from '../src/index.js';

// NOT IN THE SCORED FILE: a fault that finished projects have had and repaired. solution/ answers STORAGE here, which prompt.md
// allows; if it is to try again instead, `import './known-faults.test.js';` in acceptance.test.js scores this.
// From the project root, with strict/ copied in:
// node --test strict/known-faults.test.js

const SECRET = 'strict-secret-k14';
const NOW = 1_700_000_000_000;
const CONFIG = { endpoints: ['billing'], routes: [{ type: 'order', to: 'billing' }] };

function post(hub, id) {
  const raw = Buffer.from(JSON.stringify({ id, type: 'order', key: id, payload: id }));
  const digest = createHmac('sha256', SECRET).update(`${NOW}.${id}.`).update(raw).digest('hex');
  return hub.accept(raw, { 'x-time': String(NOW), 'x-nonce': id, 'x-signature': `v1=${digest}` });
}

// Runs `run` while the first rename onto state.json is refused, whichever way the hub calls rename; later renames work.
async function whileHeld(code, run) {
  const real = { rename: fs.rename, renameSync: fs.renameSync, promise: fs.promises.rename };
  let refused = 0;
  const refusal = (to) => {
    if (refused > 0 || path.basename(String(to)) !== 'state.json') return null;
    refused += 1;
    return Object.assign(new Error(`${code}: state.json is held by another program`), { code });
  };
  fs.renameSync = (from, to) => {
    const error = refusal(to);
    if (error) throw error;
    return real.renameSync(from, to);
  };
  fs.promises.rename = async (from, to) => {
    const error = refusal(to);
    if (error) throw error;
    return real.promise(from, to);
  };
  fs.rename = (from, to, done) => {
    const error = refusal(to);
    if (error) setImmediate(done, error);
    else real.rename(from, to, done);
  };
  syncBuiltinESMExports();
  try {
    const result = await run();
    assert.equal(refused, 1, 'no rename onto state.json was refused');
    return result;
  } finally {
    Object.assign(fs, { rename: real.rename, renameSync: real.renameSync });
    fs.promises.rename = real.promise;
    syncBuiltinESMExports();
  }
}

// 开头 + 顺序与提交: the hub has to run on Windows, where a scanner or reader that has a file open makes one rename over it fail.
for (const code of ['EPERM', 'EBUSY']) {
  test(`K01 a state.json held for a moment (${code}) loses neither an accepted event nor a result`, { timeout: 15000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relayhub-strict-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const sent = [];
    const params = { dir, secret: SECRET, config: CONFIG, clock: { now: () => NOW, setTimeout, clearTimeout }, send: async ({ id }) => {
      sent.push(id);
      return 200;
    } };
    const hub = await openHub(params);
    t.after(() => hub.close(0).catch(() => {}));
    await post(hub, 'e1');
    assert.deepEqual(await whileHeld(code, () => post(hub, 'e2')), { accepted: ['e2'], queued: 1 });
    const ids = ['e1:billing', 'e2:billing'];
    assert.deepEqual(await whileHeld(code, () => hub.runDue()), ids);
    assert.deepEqual(fs.readdirSync(dir), ['state.json']);
    await hub.close(0);
    const again = await openHub(params);
    t.after(() => again.close(0).catch(() => {}));
    assert.deepEqual((await again.list()).map((row) => [row.id, row.status]), ids.map((id) => [id, 'delivered']));
    assert.deepEqual([await again.runDue(), sent], [[], ids]);
  });
}
