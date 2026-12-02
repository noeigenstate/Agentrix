const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const cliScreens = require('../src/features/cli-screens/index.ts');

const SCREEN = 'src/features/terminal/terminal-screen.ts';
const prompt = top => [top, '', '────', '❯ ', '────', '  ? for shortcuts'];

// A terminal as xterm drives it: each write's callback, then the end of the batch that parsed it. reads counts whole-screen reads.
function fakeTerminal(rows) {
  let parsed;
  const queued = [];
  const term = {
    reads: 0, cols: 80, get rows() { return rows.length; },
    buffer: { active: { baseY: 0, getLine(index) { if (index === 0) term.reads++; return { translateToString: () => rows[index] ?? '' }; } } },
    onWriteParsed(callback) { parsed = callback; return { dispose() {} }; }, onResize() { return { dispose() {} }; },
    write(data, done) { queued.push({ data, done }); },
    // xterm parses what is queued up to its time slice, calls each write's callback, then reports the batch.
    batch(count = queued.length, next = rows) { rows = next; for (const { done } of queued.splice(0, count)) done(); parsed(); },
    draw(next) { rows = next; parsed(); },
  };
  return term;
}

// The real screen registry on the harness's hooks, with a count of each CLI's rules run on the screen.
function harness(t, file, overrides = {}, redraws = { count: 0 }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  stubGlobals(t, { window: { setTimeout, agentrix: { screenFacts() {} } } });
  const ruled = [];
  const screens = { ...cliScreens, parseAgentScreen: (agent, ...rest) => { ruled.push(agent); return cliScreens.parseAgentScreen(agent, ...rest); } };
  let view;
  const registry = new Proxy({}, { get: (_, name) => view.load(SCREEN)[name] });
  view = hookHarness(file, { './index.ts': screens, './terminal-screen.ts': registry, ...overrides }, {}, () => redraws.count++);
  t.after(() => view.dispose());
  return { view, registry: view.load(SCREEN), ruled, redraws };
}

test('ten screen changes that leave the lead working draw the activity pane once; a stop draws it again', t => {
  const stub = () => null;
  const h = harness(t, 'src/features/agents/ActivityPane.tsx', { './i18n': { t: text => text }, './cli-names': { cliNames: () => '' },
    './RoutingKeyCard': { RoutingKeyCard: stub }, './ApiUsage': { ApiUsage: stub }, './SeatsHost': {} });
  const term = fakeTerminal(prompt('✶ Working… (0s · esc to interrupt)')), terminal = { id: 'activity', sessionId: 'pty', cliActive: true, agent: 'claude' };
  h.registry.setScreenAgent(terminal.id, 'claude');
  t.after(h.registry.registerScreen(terminal.id, term, 'pty'));
  const key = () => h.view.render('ActivityPane', { terminal }).result.props.children[2].props.leadWorking;
  assert.equal(key(), true);
  h.redraws.count = 0;
  for (let second = 1; second <= 10; second++) { term.draw(prompt(`✶ Working… (${second}s · esc to interrupt)`)); t.mock.timers.tick(100); }
  assert.equal(h.redraws.count, 0, 'the spinner moved ten times; the pane drew only its first time');
  term.draw(prompt('log line')); t.mock.timers.tick(100);
  assert.equal(h.redraws.count, 1);
  assert.equal(key(), false);
});

test('the team-and-models dialog does not redraw while the spinner turns, and does when the CLI version changes', t => {
  const h = harness(t, 'src/features/agents/SeatsHost.tsx', { './routing-command.ts': {}, './SeatsDialog': { SeatsDialog: () => null } });
  const term = fakeTerminal(prompt('✶ Working… (0s · esc to interrupt)'));
  h.registry.setScreenAgent('seats', 'claude', { installedVersion: '2.1.331' });
  t.after(h.registry.registerScreen('seats', term, 'pty'));
  const dialog = { terminalId: 'seats', projectId: 'p1', info: {}, opener: null, request: 1 };
  const lead = () => h.view.render('SeatsLead', { dialog, onError() {}, onClose() {} }).result.props.lead;
  assert.deepEqual(lead(), { sessionId: 'pty', agent: 'claude', agentVersion: '2.1.331' });
  h.redraws.count = 0;
  for (let second = 1; second <= 10; second++) { term.draw(prompt(`✻ Working… (${second}s · esc to interrupt)`)); t.mock.timers.tick(100); }
  assert.equal(h.redraws.count, 0);
  h.registry.setScreenAgent('seats', 'claude', { installedVersion: '2.1.332' }); t.mock.timers.tick(100);
  assert.equal(h.redraws.count, 1);
  assert.equal(lead().agentVersion, '2.1.332');
});

test('a hundred writes read the whole screen at most once per parsed batch, and only with the running CLI’s rules', t => {
  const h = harness(t, SCREEN), term = fakeTerminal(prompt('log 0'));
  h.registry.setScreenAgent('burst', 'claude');
  t.after(h.registry.registerScreen('burst', term, 'pty'));
  term.reads = 0; h.ruled.length = 0;
  for (let write = 0; write < 100; write++) h.registry.writeScreen('burst', `log ${write}`);
  let batches = 0;
  for (let write = 10; write <= 100; write += 10) { term.batch(10, prompt(`log ${write}`)); batches++; }
  assert.equal(batches, 10);
  assert.ok(term.reads <= batches, `${term.reads} reads for ${batches} batches`);
  assert.deepEqual([...new Set(h.ruled)], ['claude'], 'a known CLI is read with its own rules only');
  h.registry.setScreenAgent('burst', null); h.ruled.length = 0;
  term.draw(prompt('no CLI known'));
  assert.deepEqual([...new Set(h.ruled)].sort(), [...cliScreens.screenAgents].sort(), 'an unknown one is read with every CLI’s');
});

test('subscribers hear nothing when the screen shows nothing new, and hear the next change', t => {
  const h = harness(t, SCREEN), term = fakeTerminal(prompt('same'));
  t.after(h.registry.registerScreen('quiet', term, 'pty'));
  const frames = [];
  t.after(h.registry.subscribeScreen('quiet', frame => frames.push(frame)));
  term.draw(prompt('same')); t.mock.timers.tick(100);
  const heard = frames.length;
  for (let write = 0; write < 5; write++) { h.registry.writeScreen('quiet', 'cursor'); term.batch(); t.mock.timers.tick(100); }
  assert.equal(frames.length, heard, 'five parses of an unchanged screen');
  term.draw(prompt('changed')); t.mock.timers.tick(100);
  assert.equal(frames.length, heard + 1);
  assert.equal(frames.at(-1).rows[0], 'changed');
});

test('the batch that empties the queue is still the moment a waiting paste is judged', t => {
  const h = harness(t, SCREEN), term = fakeTerminal(prompt('ready'));
  h.registry.setScreenAgent('deliver', 'claude');
  t.after(h.registry.registerScreen('deliver', term, 'pty'));
  const parses = [];
  t.after(h.registry.subscribeParsed('deliver', frame => parses.push(frame.pending)));
  h.registry.writeScreen('deliver', 'one'); h.registry.writeScreen('deliver', 'two');
  h.registry.beginScreenPaste('deliver', 'pty', 'hello', false, () => true);
  let pasted = 0;
  h.registry.receiveScreenPaste('deliver', 'pty', 'hello', () => 'claude', () => pasted++);
  term.batch(1);
  assert.equal(pasted, 0, 'output is still queued');
  assert.equal(parses.at(-1), true);
  term.batch(1);
  assert.equal(parses.at(-1), false, 'the parsed frame with nothing queued reaches delivery in the same task');
  assert.equal(pasted, 1);
});

test('opening team and models asks for its data and its code at the same time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = [], target = new EventTarget();
  target.agentrix = { routingSeats: () => { started.push('data'); return new Promise(() => {}); } };
  stubGlobals(t, { window: target, document: { activeElement: null }, HTMLElement: class {} });
  const code = { get SeatsDialog() { started.push('code'); return () => null; } };
  const view = hookHarness('src/features/agents/SeatsHost.tsx', { './routing-command.ts': { OPEN_SEATS: 'open-seats' }, './SeatsDialog': code });
  stubGlobals(t, {}, () => view.dispose());
  view.render('SeatsHost', { onError() {} });
  target.dispatchEvent(new CustomEvent('open-seats', { detail: { projectId: 'p1', terminalId: 't1' } }));
  for (let turn = 0; turn < 6; turn++) await null;
  assert.deepEqual(started.sort(), ['code', 'data'], 'the dialog’s code loads while its data is still on the way');
});
