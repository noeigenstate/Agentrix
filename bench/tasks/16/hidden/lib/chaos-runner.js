// Deterministic drivers for SimCluster: waiting on predicates with invariant checks and seeded fault schedules.
// Nothing here reads wall-clock time; every step is a SimCluster tick and every choice comes from createPrng(seed).
import assert from 'node:assert/strict';
import { createPrng } from '../../src/index.js';
import { groupNodes } from './invariants.js';

const DEFAULT_RATES = Object.freeze({ net: 0.04, heal: 0.05, crash: 0.015, restart: 0.06, snapshot: 0.03 });

export function onlineNodes(cluster, groupId = 'shard-0') {
  return groupNodes(cluster, groupId);
}

export function nodeOf(cluster, nodeId, groupId = 'shard-0') {
  return cluster.hosts.get(nodeId)?.groups?.get(groupId) ?? null;
}

export function nodeIds(cluster) {
  return [...cluster.disks.keys()].sort();
}

// Wraps a promise (or a function returning one) so a test can poll its outcome from a synchronous predicate.
export function track(work) {
  const t = { done: false, ok: false, value: undefined, error: undefined };
  let promise;
  try {
    promise = Promise.resolve(typeof work === 'function' ? work() : work);
  } catch (error) {
    promise = Promise.reject(error);
  }
  t.promise = promise.then(
    (value) => Object.assign(t, { done: true, ok: true, value }),
    (error) => Object.assign(t, { done: true, ok: false, error }),
  );
  return t;
}

export async function runWithInvariants(cluster, checker, pred, maxTicks = 1000) {
  return cluster.runUntil(() => {
    checker?.check();
    return pred();
  }, maxTicks);
}

export async function waitLeader(cluster, groupId = 'shard-0', maxTicks = 500) {
  const ok = await cluster.runUntil(() => cluster.leader(groupId) !== null, maxTicks);
  assert.ok(ok, `no ${groupId} leader within ${maxTicks} ticks`);
  return cluster.leader(groupId);
}

// A leader that committed an entry of its own term, with every online replica holding and applying its whole log.
export function isStable(cluster, groupId = 'shard-0') {
  const leader = cluster.leader(groupId);
  if (!leader) return false;
  const last = leader.log.lastIndex();
  if (leader.commitIndex !== last || leader.log.termAt(last) !== leader.currentTerm) return false;
  return groupNodes(cluster, groupId).every((n) => n.log.lastIndex() === last && n.commitIndex >= last && n.lastApplied >= last);
}

export async function waitStable(cluster, groupId = 'shard-0', maxTicks = 800, checker = null) {
  const ok = await runWithInvariants(cluster, checker, () => isStable(cluster, groupId), maxTicks);
  assert.ok(ok, `${groupId} did not settle within ${maxTicks} ticks`);
  return cluster.leader(groupId);
}

// Starts work, drives ticks until it settles and returns the tracked outcome.
export async function settle(cluster, work, { maxTicks = 300, checker = null } = {}) {
  const t = track(work);
  const ok = await runWithInvariants(cluster, checker, () => t.done, maxTicks);
  assert.ok(ok, `operation did not settle within ${maxTicks} ticks`);
  return t;
}

function applyNetFault(cluster, st) {
  const { prng, ids, events } = st;
  const kind = prng.nextInt(0, 3);
  if (kind === 0) {
    const shuffled = [...ids];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = prng.nextInt(0, i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const cut = prng.nextInt(1, shuffled.length);
    cluster.net.partition(shuffled.slice(0, cut), shuffled.slice(cut));
    events.push(['partition', shuffled.slice(0, cut), shuffled.slice(cut)]);
  } else if (kind === 1) {
    const id = prng.pick(ids);
    cluster.net.isolate(id);
    events.push(['isolate', id]);
  } else {
    const from = prng.pick(ids);
    const to = prng.pick(ids.filter((id) => id !== from));
    cluster.net.block(from, to);
    events.push(['block', from, to]);
  }
}

function crashOne(cluster, st) {
  const maxDown = Math.floor((st.ids.length - 1) / 2);
  if (st.crashed.size >= maxDown) return;
  const id = st.prng.pick(st.ids.filter((x) => !st.crashed.has(x)));
  cluster.crash(id, { dropUnsynced: true });
  st.crashed.add(id);
  st.events.push(['crash', id]);
}

function restartOne(cluster, st) {
  const id = st.prng.pick([...st.crashed].sort());
  cluster.restart(id);
  st.crashed.delete(id);
  st.events.push(['restart', id]);
}

function snapshotOne(cluster, st, groupIds) {
  const groupId = st.prng.pick(groupIds);
  const id = st.prng.pick(st.ids.filter((x) => !st.crashed.has(x)));
  const node = nodeOf(cluster, id, groupId);
  if (!node || node.lastApplied <= node.log.snapshotIndex) return;
  node.takeSnapshot();
  st.events.push(['snapshot', id, groupId, node.log.snapshotIndex]);
}

function injectFaults(cluster, st, opts) {
  const { prng, rates } = st;
  if (opts.allowPartition) {
    if (prng.chance(rates.net)) applyNetFault(cluster, st);
    else if (prng.chance(rates.heal)) {
      cluster.net.heal();
      st.events.push(['heal']);
    }
  }
  if (opts.allowCrash && prng.chance(rates.crash)) crashOne(cluster, st);
  if (opts.allowRestart && st.crashed.size > 0 && prng.chance(rates.restart)) restartOne(cluster, st);
  if (opts.allowSnapshot && prng.chance(rates.snapshot)) snapshotOne(cluster, st, opts.groupIds);
}

// Runs exactly `ticks` ticks with seeded partitions, one-way blocks, crashes, restarts and snapshots between ticks.
// With settle (default) it then heals the network and restarts every crashed node so the cluster can converge.
export async function runChaos(cluster, options = {}) {
  const { seed, ticks, groupIds = ['meta', 'shard-0'], checker = null, onTick = null, network = null } = options;
  const { allowCrash = true, allowPartition = true, allowRestart = true, allowSnapshot = false, rates = {}, settle: heal = true } = options;
  assert.ok(Number.isSafeInteger(seed) && Number.isSafeInteger(ticks) && ticks >= 0, 'runChaos needs integer seed and ticks');
  if (network) cluster.net.configure(network);
  const st = { prng: createPrng(seed), ids: nodeIds(cluster), crashed: new Set(), events: [], rates: { ...DEFAULT_RATES, ...rates } };
  const clientPrng = createPrng((seed ^ 0x9e3779b9) >>> 0);
  const opts = { allowCrash, allowPartition, allowRestart, allowSnapshot, groupIds };
  let tick = 0;
  await cluster.runUntil(() => {
    checker?.check();
    if (tick >= ticks) return true;
    injectFaults(cluster, st, opts);
    onTick?.(tick, clientPrng);
    tick += 1;
    return false;
  }, ticks);
  const crashed = [...st.crashed].sort();
  if (heal) {
    cluster.net.heal();
    for (const id of crashed) cluster.restart(id);
    st.crashed.clear();
    st.events.push(['settle', crashed]);
  }
  return { events: st.events, crashed };
}
