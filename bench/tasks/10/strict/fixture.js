// Shared set-up for the stricter acceptance: temporary folders, an injected clock, the standard catalogue and a disk that can fail.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createDepotApp } from '../src/app.js';
import { runCli } from '../src/cli/main.js';

export const START = '2025-03-10T08:00:00.000Z';

export function tempDir(t, name = 'data') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depotflow-strict-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return path.join(root, name);
}

export function makeClock(iso = START) {
  let ms = Date.parse(iso);
  const now = () => new Date(ms);
  now.set = text => { ms = Date.parse(text); };
  return now;
}

export const appOn = (dir, now) => ({ dir, now, ...createDepotApp({ dataDir: dir, now }) });

// Two warehouses with storage and quarantine bins, and three SKUs of volume 2, 1 and 40.
export function seeded(t, start = START) {
  const s = appOn(tempDir(t), makeClock(start)), { catalog } = s;
  catalog.createSku({ sku: 'BOLT-10', name: 'Bolt', unitVolume: 2 });
  catalog.createSku({ sku: 'NUT-5', name: 'Nut', unitVolume: 1 });
  catalog.createSku({ sku: 'CRATE', name: 'Crate', unitVolume: 40 });
  for (const warehouseId of ['WH1', 'WH2']) {
    catalog.createWarehouse({ warehouseId, name: warehouseId });
    for (const binCode of ['A-01', 'A-02']) catalog.createBin({ warehouseId, binCode, zone: 'A', maxVolume: 200 });
    catalog.createBin({ warehouseId, binCode: 'B-01', zone: 'B', maxVolume: 100 });
    catalog.createBin({ warehouseId, binCode: 'Q-01', zone: 'Q', maxVolume: 100, kind: 'quarantine' });
  }
  return s;
}

export const receive = (s, warehouseId, binCode, sku, lotCode, qty, expiresAt = null) =>
  s.inbound.receive({ warehouseId, sku, lotCode, expiresAt, allocations: [{ binCode, qty }] }).lots[0];

export const order = (s, lines, warehouseId = 'WH1') =>
  s.orders.createOrder({ warehouseId, customerId: 'ACME', lines: Object.entries(lines).map(([sku, qty]) => ({ sku, qty })) }).id;

export const picks = list => list.map(({ sku, lotCode, binCode, qty }) => ({ sku, lotCode, binCode, qty }));

export function ship(s, orderId) {
  const { pickList } = s.fulfillment.allocateOrder(orderId);
  s.fulfillment.pickAndPack(orderId, picks(pickList), { maxBoxVolume: 100 });
  return s.fulfillment.shipOrder(orderId, { carrier: 'UPS', trackingNo: '1Z' });
}

export const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
export const writeJson = (dir, name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2) + '\n');
export const lotOf = (s, id) => readJson(s.dir, 'lots.json').find(lot => lot.id === id);

export function stock(s, warehouseId, sku) {
  const { physical, available, reserved, quarantined, expired } = s.allocation.getStockSummary({ warehouseId, sku });
  return [physical, available, reserved, quarantined, expired];
}

// Every file of the folder with its exact text; null when the folder does not exist.
export function diskState(dir) {
  if (!fs.existsSync(dir)) return null;
  return Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
}

export function refuses(dir, run, type, label = '') {
  const before = diskState(dir);
  assert.throws(run, error => {
    assert.ok(error instanceof type, `${label} expected ${type.name}, got ${error?.name}: ${error?.message}`);
    return true;
  }, label);
  assert.deepEqual(diskState(dir), before, `${label} changed the folder`);
}

export async function cli(dir, now, ...argv) {
  const out = [], err = [], sink = list => ({ write(text) { list.push(text); return true; } });
  const code = await runCli(argv, { dataDir: dir, now, stdout: sink(out), stderr: sink(err) });
  return { code, out: out.join(''), err: err.join('') };
}

const diskError = code => Object.assign(new Error(`${code}: injected disk failure`), { code });

// Runs `run` on a disk whose nth call of the given kinds (from 0) fails; a failed write leaves half of its data behind.
// Only that call fails, so the code under test is able to clean up; `renameCode` is the error of a failed rename. Returns { fired, error }.
function withFailure(nth, kinds, run, renameCode) {
  const real = { writeFileSync: fs.writeFileSync, appendFileSync: fs.appendFileSync, writeSync: fs.writeSync, renameSync: fs.renameSync };
  let calls = 0, nested = false, error = null;
  const fails = kind => !nested && kinds.includes(kind) && calls++ === nth;
  const inner = work => { const outer = nested; nested = true; try { return work(); } finally { nested = outer; } };
  fs.renameSync = (from, to) => {
    if (fails('rename')) throw diskError(renameCode);
    return real.renameSync(from, to);
  };
  fs.writeFileSync = (file, data, options) => {
    const failing = fails('write'), bytes = typeof data === 'string' ? Buffer.from(data) : data;
    inner(() => real.writeFileSync(file, failing ? bytes.subarray(0, bytes.length >> 1) : data, options));
    if (failing) throw diskError('ENOSPC');
  };
  fs.appendFileSync = (file, data, options) => fs.writeFileSync(file, data, { ...(typeof options === 'string' ? { encoding: options } : options), flag: 'a' });
  fs.writeSync = (...args) => {
    if (fails('write')) throw diskError('ENOSPC');
    return real.writeSync(...args);
  };
  syncBuiltinESMExports();
  try { run(); } catch (thrown) { error = thrown; } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
  return { fired: calls > nth, error };
}

// Runs an operation on copies of the folder, failing a later disk call each time: when the operation throws, the folder must be
// as before; when it recovers and returns, it must have done its whole job. With `mustRecover` it may not throw at all.
export function survivesEveryFailure(t, base, name, run, kinds = ['write', 'rename'], { renameCode = 'EIO', mustRecover = false } = {}) {
  const root = tempDir(t, 'copies');
  const attempt = nth => {
    const dir = path.join(root, String(nth));
    fs.cpSync(base.dir, dir, { recursive: true });
    const app = appOn(dir, base.now), before = diskState(dir);
    return { ...withFailure(nth, kinds, () => run(app), renameCode), before, after: diskState(dir) };
  };
  const clean = attempt(Infinity);
  assert.equal(clean.error, null, `${name}: ${clean.error?.message}`);
  assert.notDeepEqual(clean.after, clean.before, name);
  let nth = 0;
  for (;; nth += 1) {
    const { fired, error, before, after } = attempt(nth);
    if (!fired) break;
    const label = `${name}, failure at ${kinds.join('/')} ${nth}`;
    assert.deepEqual(after, error ? before : clean.after, label);
    if (mustRecover) assert.equal(error, null, `${label}: ${error?.message}`);
  }
  assert.ok(nth >= 1, `${name} made no ${kinds.join('/')}`);
}
