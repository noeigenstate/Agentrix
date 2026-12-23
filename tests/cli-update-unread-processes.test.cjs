const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCliUpdates } = require('../electron/features/updates/cli-updates.cjs');

const CLAUDE_URL = 'https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest';
const CODEX_URL = 'https://registry.npmjs.org/@openai%2fcodex/latest';

function okResponse(version) {
  return { ok: true, status: 200, json: async () => ({ version }) };
}

test('manual check during an in-flight background check queues one sequential follow-up and retries failed rows', async () => {
  const firstClaude = Promise.withResolvers();
  const secondClaude = Promise.withResolvers();
  const inFlight = { [CLAUDE_URL]: 0, [CODEX_URL]: 0 };
  const maxInFlight = { [CLAUDE_URL]: 0, [CODEX_URL]: 0 };
  const calls = { [CLAUDE_URL]: 0, [CODEX_URL]: 0 };

  const fetch = url => {
    calls[url] += 1;
    inFlight[url] += 1;
    maxInFlight[url] = Math.max(maxInFlight[url], inFlight[url]);
    const done = promise => promise.finally(() => { inFlight[url] -= 1; });
    if (url === CLAUDE_URL) {
      return done(calls[url] === 1 ? firstClaude.promise : secondClaude.promise);
    }
    return done(calls[url] === 1 ? Promise.reject(new Error('network blip')) : Promise.resolve(okResponse('0.180.0')));
  };

  let clock = 1000;
  const cli = createCliUpdates({
    agents: { getState: () => ({}) },
    env: {},
    fetch,
    now: () => (clock += 10),
  });

  const background = cli.check(false);
  // Let the first codex failure settle while claude stays in flight.
  await Promise.resolve();
  assert.equal(calls[CLAUDE_URL], 1);
  assert.equal(calls[CODEX_URL], 1);

  // Repeated manual clicks coalesce into one follow-up round without concurrent requests.
  const passive = cli.check(false);
  assert.equal(passive, background);
  const manualOne = cli.check(true);
  const manualTwo = cli.check(true);
  assert.equal(manualOne, manualTwo);
  assert.notEqual(manualOne, background);
  assert.deepEqual(calls, { [CLAUDE_URL]: 1, [CODEX_URL]: 1 });

  firstClaude.resolve(okResponse('2.1.340'));
  const firstState = await background;
  assert.equal(firstState.claude.check, 'done');
  assert.equal(firstState.codex.check, 'failed');
  // The queued follow-up starts only after the first round finishes.
  assert.deepEqual(calls, { [CLAUDE_URL]: 2, [CODEX_URL]: 2 });

  secondClaude.resolve(okResponse('2.1.341'));
  const finalState = await manualOne;
  assert.deepEqual(await manualTwo, finalState);
  assert.deepEqual([finalState.claude.check, finalState.claude.latest], ['done', '2.1.341']);
  assert.deepEqual([finalState.codex.check, finalState.codex.latest], ['done', '0.180.0']);
  assert.deepEqual(maxInFlight, { [CLAUDE_URL]: 1, [CODEX_URL]: 1 });
  assert.deepEqual(calls, { [CLAUDE_URL]: 2, [CODEX_URL]: 2 });
});
