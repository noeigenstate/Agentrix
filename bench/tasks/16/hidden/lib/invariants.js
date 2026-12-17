// Raft safety invariants (Raft paper Figure 3) checked against live SimCluster replicas after every tick.
// History is cumulative: leaders per term, leader logs, every (index, term) seen and every committed entry.
import assert from 'node:assert/strict';

const LEADER = 'LEADER';
const commandKeys = new WeakMap();

function commandKey(entry) {
  let key = commandKeys.get(entry);
  if (key === undefined) {
    key = JSON.stringify([entry.type, entry.command ?? null]);
    commandKeys.set(entry, key);
  }
  return key;
}

export function groupNodes(cluster, groupId) {
  const nodes = [];
  for (const host of cluster.hosts.values()) {
    const node = host.groups?.get(groupId);
    if (node) nodes.push(node);
  }
  return nodes.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
}

function createGroupState() {
  return {
    leadersByTerm: new Map(),
    leaderLogs: new Map(),
    entryIndex: new Map(),
    committed: new Map(),
    committedOrder: [],
    leaderChecked: new Map(),
    watermarks: new WeakMap(),
  };
}

// LogMatching: an (index, term) pair names exactly one command and one previous term, so equal terms imply equal prefixes.
function scanLog(groupId, node, st, violate) {
  const { log } = node;
  let prevTerm = log.snapshotTerm;
  let expected = log.snapshotIndex + 1;
  for (const entry of log.entries) {
    if (entry.index !== expected) {
      violate(`LogMatching ${groupId}/${node.nodeId}: index ${entry.index} where ${expected} was expected`);
      return;
    }
    let terms = st.entryIndex.get(entry.index);
    if (!terms) st.entryIndex.set(entry.index, (terms = new Map()));
    const key = commandKey(entry);
    const seen = terms.get(entry.term);
    if (!seen) terms.set(entry.term, { key, prevTerm, nodeId: node.nodeId });
    else if (seen.key !== key || seen.prevTerm !== prevTerm) {
      violate(`LogMatching ${groupId} (${entry.index},${entry.term}): ${node.nodeId} ${key}/prev ${prevTerm} vs ${seen.nodeId} ${seen.key}/prev ${seen.prevTerm}`);
    }
    prevTerm = entry.term;
    expected += 1;
  }
}

// ElectionSafety and LeaderAppendOnly for one replica that currently reports LEADER.
function checkLeader(groupId, node, st, violate) {
  const term = node.currentTerm;
  const prev = st.leadersByTerm.get(term);
  if (prev === undefined) st.leadersByTerm.set(term, node.nodeId);
  else if (prev !== node.nodeId) {
    violate(`ElectionSafety ${groupId} term ${term}: leaders ${prev} and ${node.nodeId}`);
    return;
  }
  const { log } = node;
  let rec = st.leaderLogs.get(term);
  if (!rec) st.leaderLogs.set(term, (rec = { lastIndex: log.snapshotIndex, terms: new Map() }));
  const lastIndex = log.lastIndex();
  if (lastIndex < rec.lastIndex) violate(`LeaderAppendOnly ${groupId} term ${term}: log shrank ${rec.lastIndex} -> ${lastIndex}`);
  for (const [index, entryTerm] of rec.terms) {
    if (index <= log.snapshotIndex) rec.terms.delete(index);
    else if (log.termAt(index) !== entryTerm) {
      violate(`LeaderAppendOnly ${groupId} term ${term}: index ${index} term ${entryTerm} -> ${log.termAt(index)}`);
    }
  }
  for (let index = Math.max(rec.lastIndex, log.snapshotIndex) + 1; index <= lastIndex; index += 1) {
    rec.terms.set(index, log.termAt(index));
  }
  rec.lastIndex = Math.max(rec.lastIndex, lastIndex);
}

function recordEntry(groupId, node, index, st, violate, what) {
  const entry = node.log.entryAt(index);
  if (!entry) return;
  const key = commandKey(entry);
  const rec = st.committed.get(index);
  if (!rec) {
    st.committed.set(index, { term: entry.term, key, observedTerm: node.currentTerm, nodeId: node.nodeId });
    st.committedOrder.push(index);
  } else if (rec.term !== entry.term || rec.key !== key) {
    violate(`StateMachineSafety ${groupId} index ${index}: ${node.nodeId} ${what} (${entry.term},${key}) but ${rec.nodeId} had (${rec.term},${rec.key})`);
  }
}

// Committed and applied prefixes: every replica holds the same (term, command) at a committed or applied index.
function recordNode(groupId, node, st, violate) {
  const { log } = node;
  let wm = st.watermarks.get(node);
  if (!wm) st.watermarks.set(node, (wm = { commit: 0, applied: 0 }));
  const lastIndex = log.lastIndex();
  const commitUpTo = Math.min(node.commitIndex, lastIndex);
  for (let index = Math.max(wm.commit, log.snapshotIndex) + 1; index <= commitUpTo; index += 1) {
    recordEntry(groupId, node, index, st, violate, 'committed');
  }
  wm.commit = Math.max(wm.commit, commitUpTo);
  const appliedUpTo = Math.min(node.lastApplied, lastIndex);
  for (let index = Math.max(wm.applied, log.snapshotIndex) + 1; index <= appliedUpTo; index += 1) {
    recordEntry(groupId, node, index, st, violate, 'applied');
  }
  wm.applied = Math.max(wm.applied, appliedUpTo);
}

// LeaderCompleteness: an entry seen committed by a replica in term t is in the log of every leader of a later term.
function checkCompleteness(groupId, node, st, violate) {
  const term = node.currentTerm;
  const { log } = node;
  const from = st.leaderChecked.get(term) ?? 0;
  for (let i = from; i < st.committedOrder.length; i += 1) {
    const index = st.committedOrder[i];
    const rec = st.committed.get(index);
    if (rec.observedTerm >= term || index < log.snapshotIndex) continue;
    const entry = index === log.snapshotIndex ? null : log.entryAt(index);
    if (log.termAt(index) !== rec.term || (entry && commandKey(entry) !== rec.key)) {
      violate(`LeaderCompleteness ${groupId}: leader ${node.nodeId} term ${term} lacks committed (${index},${rec.term}) seen in term ${rec.observedTerm}`);
    }
  }
  st.leaderChecked.set(term, st.committedOrder.length);
}

export function createInvariantChecker(cluster, groupIds = ['meta', 'shard-0']) {
  let states = new Map(groupIds.map((groupId) => [groupId, createGroupState()]));
  const violations = [];
  const targets = (groupId) => (groupId === undefined ? groupIds : [groupId]);
  const stateOf = (groupId) => {
    if (!states.has(groupId)) states.set(groupId, createGroupState());
    return states.get(groupId);
  };
  const run = (groupId, steps) => {
    const found = [];
    const violate = (message) => found.push(message);
    for (const id of targets(groupId)) {
      const st = stateOf(id);
      const nodes = groupNodes(cluster, id);
      for (const step of steps) for (const node of nodes) step(id, node, st, violate);
    }
    if (found.length > 0) {
      violations.push(...found);
      assert.fail(`Raft invariant violated at tick ${cluster.clock.now()}:\n${found.join('\n')}`);
    }
  };
  const leaderOnly = (step) => (id, node, st, violate) => node.role === LEADER && step(id, node, st, violate);
  return {
    violations,
    check(groupId) {
      run(groupId, [scanLog, leaderOnly(checkLeader), recordNode, leaderOnly(checkCompleteness)]);
    },
    recordCommitted() {
      run(undefined, [recordNode]);
    },
    assertAll() {
      this.check();
      assert.deepEqual(violations, [], 'Raft invariants must hold for the whole run');
      const stats = {};
      for (const [id, st] of states) stats[id] = { leaderTerms: st.leadersByTerm.size, committed: st.committed.size };
      return stats;
    },
    reset() {
      states = new Map(groupIds.map((groupId) => [groupId, createGroupState()]));
      violations.length = 0;
    },
  };
}
