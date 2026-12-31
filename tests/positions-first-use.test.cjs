// Two positions in a project nobody has used yet. Every part of the app is the real one, only the CLIs are played (positions-joined.test.cjs).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { app, handOver, settled } = require('./positions-joined.test.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { positionStates } = require('../src/shared/position-state.ts');

const save = (a, conductor, enabled) => {
  const { config, routing } = a.host.routing.seatsInfo(a.project.id);
  const roles = { ...config.roles, 'research-lead': { ...config.roles['research-lead'], enabled } };
  assert.equal(a.host.routing.setRouting('project', a.project.id, { ...config, conductor, roles }, routing.digest).ok, true);
};
// One conversation, opened with conductor mode as given.
async function opened(t, agent, conductor) {
  const a = await app(t);
  save(a, conductor, false);
  await a.native.start(a.project.id, { agent });
  await a.ready(a.project.id);
  return a;
}
const sent = (a, id = a.manager) => a.runs.filter(run => run.spec.terminalId === id).flatMap(run => run.sent.map(({ text }) => text));
const renewed = (a, first) => waitFor(() => ![undefined, first].includes(a.live(a.manager)), 'the renewed manager');

for (const agent of ['claude', 'codex']) for (const conductor of [false, true]) {
  test(`${agent}, conductor mode ${conductor ? 'on' : 'off'} before: a manager nobody ever wrote to takes its position with no turn and no alert`, async t => {
    const a = await opened(t, agent, conductor), first = a.live(a.project.id);
    const forgotten = [];
    a.host.forgetModeNote = id => forgotten.push(id);
    save(a, true, true);
    await renewed(a, first);
    await Promise.all([a.ready(a.manager), a.ready(a.researcher)]);
    await settled(a);
    const manager = a.live(a.manager);
    assert.deepEqual([manager.spec.position, manager.lists[0], sent(a), sent(a, a.researcher)], ['manager', 'report', [], []]);
    assert.deepEqual([a.told(), positionStates(a.host.publicState().projects[0]).manager, forgotten, a.reports], [[0, 0], 'idle', [a.manager], []]);
    await handOver(a, 'make it blue', 'Blue');
    await waitFor(() => sent(a).length, 'the first task');
    assert.deepEqual([sent(a).length, sent(a)[0].startsWith('[Agentrix] From the Researcher')], [1, true], 'its first turn is its first task');
  });
  test(`${agent}, conductor mode ${conductor ? 'on' : 'off'} before: a conversation with history is told of its position once`, async t => {
    const a = await opened(t, agent, conductor), first = a.live(a.project.id);
    await a.say(a.project.id, 'the old work');
    first.finish();
    await a.ready(a.project.id);
    save(a, true, true);
    await renewed(a, first);
    await waitFor(() => sent(a).length > 1, 'the note');
    a.live(a.manager).finish();
    await settled(a);
    if (a.live(a.manager).turn()) a.live(a.manager).finish();
    await settled(a);
    assert.deepEqual([sent(a).length, a.reports], [2, []]);
  });
}
