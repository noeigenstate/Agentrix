const path = require('node:path');
const LIMIT = 2;
// A catalog probe can start before the session router is created. Both index the same local Codex homes.
const sharedQueues = { codex: new Map() };

function profileKey(spec) {
  const home = { codex: spec.env?.CODEX_HOME, claude: spec.env?.CLAUDE_CONFIG_DIR, agy: spec.geminiDir }[spec.agent];
  if (!home) return JSON.stringify([spec.agent, null, { agy: spec.projectId }[spec.agent]]);
  const folder = path.resolve(spec.cwd || '.', home);
  // Windows folds case one character at a time. Expanding a letter can merge distinct directories.
  const key = process.platform === 'win32' ? folder.replace(/./gu, letter => {
    const upper = letter.toUpperCase();
    return upper.length === letter.length ? upper : letter;
  }) : folder;
  return JSON.stringify([spec.agent, key]);
}

// Concurrent cold processes compete while indexing the same profile. Separate homes, including agy's
// per-project profiles, can make progress independently. SSH processes run on another machine.
function createStartGate() {
  const localQueues = new Map();
  return function enter(spec, signal) {
    if (spec.kind === 'ssh' || spec.owner === 'dispatch' || signal?.aborted) return null;
    const queues = sharedQueues[spec.agent] ?? localQueues;
    const key = profileKey(spec);
    const queue = queues.get(key) || [];
    const slot = Promise.withResolvers();
    function release() {
      const index = queue.indexOf(slot);
      if (index < 0) return;
      signal?.removeEventListener('abort', release);
      queue.splice(index, 1);
      slot.resolve();
      if (index < LIMIT) queue[LIMIT - 1]?.resolve();
      if (!queue.length) queues.delete(key);
    }
    queues.set(key, queue);
    signal?.addEventListener('abort', release, { once: true });
    const wait = queue.length >= LIMIT ? slot.promise : null;
    queue.push(slot);
    return { wait, release };
  };
}

// Room on this computer for one conversation's process, and what a pane says while it waits for it. A start takes its profile slot
// first and room second: room never waits for a slot and an owner's wait for it is bounded, so neither can hold the other forever.
function createStartRoom(processBudget, changed) {
  const waits = new Map();
  return {
    guards: spec => !!processBudget && spec.kind !== 'ssh' && spec.owner !== 'dispatch',
    waitingFor: id => waits.get(id) ?? null,
    async acquire({ terminalId, agent }, signal, onWait) {
      let shown = null;
      try {
        return await processBudget.acquire(agent, { owner: true, signal, onWait({ reason, freePercent }) {
          if (signal.aborted) return;
          shown = { kind: 'resources', reason, freePercent };
          waits.set(terminalId, shown);
          onWait();
          changed(terminalId);
        } });
      } finally {
        if (shown && waits.get(terminalId) === shown) { waits.delete(terminalId); changed(terminalId); }
      }
    },
  };
}

module.exports = { createStartGate, createStartRoom };
