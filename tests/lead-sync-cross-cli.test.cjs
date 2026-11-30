const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { leadRoutingFailure, leadRoutingPending, leadRoutingScope, leadRoutingSnapshot, routedLead, subscribeLeadRouting } =
  require('../src/shared/lead-routing-notices.ts');

const leads = { claude: { model: 'opus', effort: 'high', fast: true }, codex: { model: 'gpt-6.2-sol', effort: 'high' } };

test('the orchestrator seat routes only a lead of its own CLI and names where it moved otherwise', () => {
  assert.deepEqual(routedLead({ conductor: true, leadAgent: 'claude', leads }, 'claude'), { seat: leads.claude, moved: null });
  assert.deepEqual(routedLead({ conductor: true, leadAgent: 'codex', leads }, 'claude'), { seat: null, moved: { agent: 'codex', seat: leads.codex } });
  assert.deepEqual(routedLead({ conductor: false, leadAgent: 'codex', leads }, 'claude'), { seat: null, moved: null });
  assert.deepEqual(routedLead(null, 'claude'), { seat: null, moved: null });
});

// Owner report 2026-11-29: a lead seat moved to Codex typed /model into the running Claude Code and switched it to Claude's default.
test('a lead seat on another CLI types nothing into the running terminal, even on an unverified version', async t => {
  const terminal = { id: 'cross-cli', sessionId: 'pty', agent: 'claude', cliActive: true, readingHistory: { threadId: 'conversation' },
    agentSettings: { model: 'Fable 5.2', effort: 'medium', fast: false, ultracode: false } };
  const scope = leadRoutingScope(terminal), keys = [];
  let seats, reload, agentVersion = '2.1.331';
  const previous = global.window;
  global.window = { agentrix: { routingSeats: () => seats, onRouting: load => { reload = load; }, answerTerminal: (_id, key) => keys.push(key),
    leadFastSettings: async () => assert.fail('fast settings were accessed') } };
  const harness = hookHarness('src/features/terminal/lead-sync.ts', {
    './i18n': { t: text => text },
    './terminal-screen': { readScreen: () => ({ sessionId: 'pty', agent: 'claude', agentVersion, rows: [] }), canPasteScreen: () => true,
      subscribeScreen: () => () => {} },
    './lead-picker.ts': { async applyLeadStep(step, driver, hooks) {
      driver.write(`/${step.kind}`); hooks.submitted(`/${step.kind}`);
      hooks.observed({ effort: step.target }, { effort: step.target });
      return true;
    } },
  });
  t.after(() => { harness.dispose(); global.window = previous; });
  const settle = async () => { await seats; for (let i = 0; i < 5; i++) await Promise.resolve(); };
  seats = Promise.resolve({ conductor: true, leadAgent: 'codex', leads });
  harness.render('LeadSync', { projectId: 'project', terminal });
  await settle();
  assert.deepEqual(keys, [], 'no key reaches a Claude terminal whose seat moved to Codex');
  assert.equal(leadRoutingPending(scope), null);
  assert.deepEqual(leadRoutingSnapshot(scope), []);
  agentVersion = '2.1.316';
  seats = Promise.resolve({ conductor: true, leadAgent: 'codex', leads: { ...leads } });
  reload();
  await settle();
  assert.equal(leadRoutingFailure(scope), null, 'an unverified version is not reported for a seat this CLI does not hold');
  assert.deepEqual(keys, []);

  agentVersion = '2.1.331';
  const completed = new Promise(resolve => {
    const off = subscribeLeadRouting(() => {
      const outcome = leadRoutingSnapshot(scope).at(-1)?.outcome;
      if (outcome) { off(); resolve(outcome); }
    });
  });
  seats = Promise.resolve({ conductor: true, leadAgent: 'claude', leads: { ...leads, claude: { model: 'fable', effort: 'high' } } });
  reload();
  await completed;
  assert.deepEqual(keys, ['/effort'], 'the same CLI still follows its seat');
});
