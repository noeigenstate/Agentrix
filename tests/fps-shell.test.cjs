// What a state from main draws again in the window's own frame, and who is told of a session's news when one listener fails.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { memo } = require('react');
const { appView } = require('./helpers/app-view.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {};
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const part = name => Object.defineProperty(() => null, 'name', { value: name });
const project = (id, tokens = 0) => ({ id, name: id, path: `/${id}`, terminals: [{ id: `${id}-1`, agentUsage: { tokens } }] });
// Every message from main is new objects, whatever it says.
const state = (tokens = 0, settings = {}, rest = {}) => structuredClone({ projects: [project('a'), project('b', tokens), project('c')],
  settings: { language: 'zh', shortcuts: { search: 'Ctrl+K' }, activityPane: true, ...settings }, ...rest });
const agents = () => ({ codex: { installed: true }, claude: { installed: true }, agy: { installed: false } });

// The window on stand-in parts. `redrawn(run)` counts the parts React draws again for each step: those whose props are another object, unless the part
// is a memo (as the real card is) and every prop is the same.
async function shell(t, focusedId, { bridge = {}, ...overrides } = {}) {
  const push = {}, listen = name => fn => { push[name] = fn; return noop; };
  const parts = Object.fromEntries(['ProjectSwitchHud', 'AgentSidebar', 'SeatsHost', 'OverviewMemberWindow', 'VoiceOverlay', 'AppMenu', 'IconButton', 'FilePreview', 'AddProjectDialog']
    .map(name => [name, part(name)]));
  const { ProjectSwitchHud, AgentSidebar, SeatsHost, OverviewMemberWindow, VoiceOverlay, AppMenu, IconButton, AddProjectDialog } = parts;
  const app = appView(t, { bridge: { onState: fn => { push.state = fn; fn(state()); return noop; }, onAgents: listen('agents'), onUpdateState: listen('updates'), ...bridge },
    './ProjectSwitchHud': { ProjectSwitchHud }, './AgentSidebar': { AgentSidebar, OverviewMemberWindow }, './ActivityPane': { SeatsHost }, './VoiceButton': { VoiceOverlay },
    './AppMenu': { AppMenu, NAV_ICON_SIZE: 16 }, './IconButton': { IconButton }, './AddProjectDialog': { AddProjectDialog }, './ProjectPanel': { ProjectCard: memo(part('ProjectCard')) },
    './ready-view': { readyView: read => /FilePreview/.test(read) ? parts.FilePreview : part('View'), loadViewsAhead: noop },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId, focus: noop }) }, ...overrides });
  await settle();
  const drawn = () => {
    const seen = new Map();
    for (const { type, props, key } of app.render()) {
      const name = type.name || type.type?.name;
      if (typeof type !== 'string' && name) seen.set(`${name} ${props.project?.id ?? props.label ?? key}`, { name, props, memo: !!type.type });
    }
    return seen;
  };
  const same = (a, b) => { const keys = Object.keys(a); return keys.length === Object.keys(b).length && keys.every(key => Object.is(a[key], b[key])); };
  const redrawn = steps => {
    const counts = {};
    let before = drawn();
    for (const step of steps) {
      step();
      const after = drawn();
      for (const [id, { name, props, memo: skips }] of after) {
        const old = before.get(id)?.props;
        if (old !== props && !(skips && old && same(old, props))) counts[name] = (counts[name] ?? 0) + 1;
      }
      before = after;
    }
    return counts;
  };
  return { app, push, redrawn };
}
// Ten states of project b at work, five steps of an update's download and two answers about the installed CLIs that say the same.
const series = push => [...Array.from({ length: 10 }, (_, index) => () => push.state(state(index + 1))),
  ...[10, 30, 50, 70, 90].map(percent => () => push.updates({ status: 'downloading', percent })), () => push.agents(agents()), () => push.agents(agents())];

test('on the overview the states of one project at work draw its card and no other part of the window', async t => {
  const { push, redrawn } = await shell(t, null);
  // The member window's host is handed every project, since it shows any one of them: closed, it draws nothing.
  assert.deepEqual(redrawn(series(push)), { ProjectCard: 10, OverviewMemberWindow: 10 });
});

test('with a project expanded another one at work draws neither its sidebar, nor its open file, nor the title bar', async t => {
  const { app, push, redrawn } = await shell(t, 'a');
  // The two answers about the CLIs reach the expanded card alone, whose activity pane shows them.
  assert.deepEqual(redrawn(series(push)), { ProjectCard: 12 });
  await app.render().find(node => node.type.name === 'AgentSidebar').props.children({}).props.onSelectFile('a.txt');
  assert.ok(app.render().some(node => node.type.name === 'FilePreview'));
  assert.deepEqual(redrawn(series(push)), { ProjectCard: 10 });
  const own = structuredClone(state(10)); own.projects[0].terminals[0].agentUsage.tokens = 5;
  assert.deepEqual(redrawn([() => push.state(own)]), { ProjectCard: 1, AgentSidebar: 1 }, 'its own news still draws its sidebar');
});

test('another language or other keys draw every part again, and a ready update draws the title bar', async t => {
  const { push, redrawn } = await shell(t, 'a');
  for (const settings of [{ language: 'en' }, { language: 'en', shortcuts: { search: 'Ctrl+J' } }]) {
    const counts = redrawn([() => push.state(state(0, settings))]);
    for (const name of ['AppMenu', 'IconButton', 'AgentSidebar', 'SeatsHost', 'VoiceOverlay']) assert.ok(counts[name], name);
    assert.equal(counts.ProjectCard, 3);
  }
  assert.equal(redrawn([() => push.updates({ status: 'ready' })]).AppMenu, 1);
});

test('the native title bar’s buttons are listened to once however many states come, and open the first project of the newest', async t => {
  let navigate, listened = 0;
  const opened = [], focus = id => opened.push(id);
  const { app, push } = await shell(t, null, { bridge: { acknowledge: async () => ({ ok: true }), setTitlebarState: noop, onTitlebarNavigate: fn => { navigate = fn; listened++; return noop; } },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: null, focus }) },
    './app-commands': { handleTitlebarNavigate: (_document, target, show) => show(target) } });
  for (let tokens = 1; tokens <= 10; tokens++) { push.state(state(tokens, {}, { nativeTitlebar: true })); app.render(); }
  assert.equal(listened, 1);
  push.state({ ...state(0, {}, { nativeTitlebar: true }), projects: [project('c')] }); app.render();
  navigate('workspace'); await settle();
  assert.deepEqual(opened, ['c']);
});

// Three sessions answering in one frame, each with a reader; the first one's throws.
test('a listener that throws keeps no other from its news, in this frame or the next, and its error is reported', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const event = (id, sequence, type, payload, itemId = null) => ({ schemaVersion: 1, eventId: `${id}-${sequence}`, sequence, connectionEpoch: 'e', provider: 'claude', transport: 'claude-sdk',
    projectId: 'p', terminalId: id, runtimeSessionId: `rs-${id}`, providerSessionId: null, runId: null, turnId: 'turn', itemId, receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type, payload });
  let frames = [], emit, reader, now = 0;
  const heard = [], reported = [], ids = ['t1', 't2', 't3'];
  // Each commit costs 9 ms, so once measured only one session is told in a frame and the others wait for the next.
  t.mock.method(performance, 'now', () => now += 9);
  stubGlobals(t, { document: { hidden: false }, requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop, reportError: error => reported.push(error.message),
    window: { agentrix: { nativeSession: { onEvent: listener => { emit = listener; return noop; },
      snapshot: async id => ({ ok: true, value: { runtimeSessionId: `rs-${id}`, lastSequence: 1, events: [event(id, 1, 'session.state', { state: 'running', reason: null })] } }) } } } });
  const react = { useSyncExternalStore: (subscribe, read) => { const name = reader; subscribe(() => { heard.push(name); if (name === 't1') throw new Error('broken view'); }); return read(); } };
  const store = rendererLoader({ react }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  t.after(() => store.disposeNativeStore());
  for (const id of ids) store.ensureNativeSession(id);
  await settle();
  for (reader of ids) store.useNativeEntry(reader);
  reader = 'all'; store.useNativeValue(all => all.size);
  const say = sequence => { for (const id of ids) emit(event(id, sequence, 'item.delta', { channel: 'text', text: 'x' }, 'a')); };
  const draw = async () => { const due = frames; frames = []; heard.length = 0; for (const run of due) run(); await settle(); return [...heard]; };
  say(2);
  assert.deepEqual(await draw(), ['t1', 't2', 't3', 'all'], 'the rest of the same frame');
  say(3);
  assert.deepEqual([await draw(), await draw(), await draw(), frames.length], [['t1', 'all'], ['t2', 'all'], ['t3', 'all'], 0], 'and those left for the next frames, with no new event');
  assert.deepEqual(reported, ['broken view', 'broken view']);
});
