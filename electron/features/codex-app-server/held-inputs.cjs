// The owner's messages that wait for a turn Codex steers nothing into, a review or a compaction, in the order sent. They go out once
// when it ends. Loaded by an owner's session only: a role runs neither.
const TAKES_NONE = ['compact', 'review'];
// Only a higher rank is looser: what the router compares for a message it holds.
const PERMISSION_RANK = { ask: 0, config: 1, full: 2 };

// session: active() and command() tell the turn, readAccount() and permissions() what a message goes out under now, give(input, context)
// sends one, fail(input, error) gives one back, queue(task) runs behind the sends before it, settled() waits for a
// change of seat or settings, accountChanges() counts the changes Codex announced, and abandon() drops a command that started no turn.
function createHeldInputs({ session, timers, startMs }) {
  const items = [];
  let timer = null;
  const settle = () => { timers.clearTimeout(timer); timer = null; };
  const busy = () => TAKES_NONE.includes(session.command());
  const refusal = code => Object.assign(new Error(code), { code });
  // A change that failed left the seat as it was, and what waits goes on under it.
  async function settled() {
    for (;;) try { return await session.settled(); } catch { }
  }
  // Each goes the way of a new message, so all but the first are steered into the turn the first one starts.
  function release() {
    settle();
    if (items.length) session.queue(async () => {
      while (items.length) {
        await settled();
        if (!items.length) return;
        const { input, context } = items.shift();
        if ((await session.give(input, { ...context, released: true })).status === 'queued') return;
      }
    });
  }
  return {
    release,
    size: () => items.length,
    // Whether this message waits: its turn takes none, or others wait before it.
    holds: ({ released }) => busy() || items.length > 0 && !released,
    add(input, context) {
      items[context.released ? 'unshift' : 'push']({ input, context: { ...context,
        account: context.account ?? session.readAccount(), accountChange: context.accountChange ?? session.accountChanges() } });
      if (session.active()) return;
      if (!busy()) release();
      // The turn of a command Codex accepted starts at once. One that never does holds nothing up.
      else timer ??= timers.setTimeout(() => { timer = null; if (!session.active()) { session.abandon(); release(); } }, startMs);
    },
    giveBack(code) { settle(); for (const { input } of items.splice(0)) session.fail(input, refusal(code)); },
    async otherAccount({ account, released }) {
      if (!released || busy()) return false;
      const [was, is] = await Promise.all([account, session.readAccount()]);
      return !!was.scopeId && !!is.scopeId && was.scopeId !== is.scopeId;
    },
    // What waited goes out under nothing looser than the owner saw when sending, and on no other account.
    // A change Codex announced meanwhile counts too: it leaves an account still being read then unknown.
    assertTerms({ order, released, accountChange }, moved) {
      if (moved || released && accountChange !== session.accountChanges()) throw refusal('held_account');
      if (released && PERMISSION_RANK[session.permissions()] > PERMISSION_RANK[order.permissions]) throw refusal('held_permissions');
    },
  };
}

module.exports = { createHeldInputs };
