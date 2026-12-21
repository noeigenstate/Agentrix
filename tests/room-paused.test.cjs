const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
globalThis.MutationObserver ??= class { observe() {} disconnect() {} };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const team = { names: new Map([['lead', { name: '总指挥', custom: false }], ['frontend', { name: '前端', custom: false }], ['backend', { name: '后端', custom: false }]]), conductor: true, lead: 'lead' };
const baseStands = {
  '@phosphor-icons/react': icons,
  './Markdown': { Markdown: ({ text }) => React.createElement('div', { className: 'md' }, text) },
  './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team },
};
const relative = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const at = minute => new Date(2026, 10, 30, 22, minute).getTime();
const leadSpeaker = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: 'claude-opus-5-5', modelVerified: true, runId: null };
const role = (seat, runId) => ({ kind: 'agent', role: 'role', seatId: seat, seatName: seat, agent: 'codex', model: 'gpt-6.2-sol', modelVerified: true, runId });
const entry = (id, minute, speaker, block, extra = {}) => ({
  id, roomId: 'pane', segmentId: 's1', turnId: null, at: at(minute), speaker, provenance: 'runtime_event', blocks: [block], ...extra,
});
const dispatch = (runId, seat, state, minute = 1, patch = {}) => entry(`s1:room:dispatch:${runId}`, minute, leadSpeaker,
  { kind: 'dispatch', runId, seat, title: `${seat} 的任务`, state, readOnly: false, startedAt: at(minute), endedAt: null, ...patch });
const handback = (runId, seat, minute, summary = '已完成。') => entry(`s1:room:handback:${runId}`, minute, role(seat, runId),
  { kind: 'handback', runId, summary, changedFiles: 1, checks: { passed: 1, failed: 0 }, needsDecision: 0 });
const ownerMsg = (id, minute, seat, status, extra = {}) => entry(`s1:room:${id}`, minute, { kind: 'owner' }, { kind: 'text', text: `@${seat} 看下 ${id}` },
  { targets: [{ seat }], deliveries: [{ target: { seat }, runId: null, status, ...(status === 'failed' ? { reason: '未送达' } : {}) }], ...extra });

// Minimal React runner supporting useState, useEffect, useLayoutEffect, useMemo, useRef, React.memo and live useSyncExternalStore updates.
function createRunner({ attachRefs = false } = {}) {
  const draws = [];
  let current = null, flushing = false;
  const dirty = new Set();
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const shallow = (a, b) => {
    const ka = Object.keys(a ?? {}), kb = Object.keys(b ?? {});
    return ka.length === kb.length && ka.every(k => Object.is(a[k], b[k]));
  };
  const slot = make => { const index = current.cursor++; if (!(index in current.slots)) current.slots[index] = make(); return [current, index]; };
  const schedule = inst => { if (flushing) dirty.add(inst); else draw(inst); };
  const effect = (run, deps) => {
    const [inst, index] = slot(() => ({ deps: undefined, cleanup: null, fresh: true }));
    const held = inst.slots[index];
    if (held.fresh || !deps || !same(deps, held.deps)) inst.pending.push(() => {
      held.cleanup?.(); held.deps = deps; held.fresh = false; held.cleanup = run() ?? null;
    });
  };
  const hooks = {
    ...React,
    useState(initial) {
      const [inst, index] = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [inst.slots[index].value, next => {
        const value = typeof next === 'function' ? next(inst.slots[index].value) : next;
        if (Object.is(value, inst.slots[index].value)) return;
        inst.slots[index].value = value;
        schedule(inst);
      }];
    },
    useMemo(make, deps) {
      const [inst, index] = slot(() => ({ deps: null })), held = inst.slots[index];
      if (!same(deps, held.deps)) Object.assign(held, { value: make(), deps });
      return held.value;
    },
    useCallback(callback, deps) { return hooks.useMemo(() => callback, deps); },
    useRef(initial) { const [inst, index] = slot(() => ({ current: initial })); return inst.slots[index]; },
    useId() { const [inst, index] = slot(() => `id-${Math.random()}`); return inst.slots[index]; },
    useContext: context => context._currentValue,
    useSyncExternalStore(subscribe, snapshot) {
      const [inst, index] = slot(() => ({ sub: null, cleanup: null, value: undefined, snapshot }));
      const held = inst.slots[index];
      held.snapshot = snapshot;
      held.value = snapshot();
      if (held.sub !== subscribe) {
        inst.pending.push(() => {
          held.cleanup?.();
          held.sub = subscribe;
          held.cleanup = subscribe(() => {
            const next = held.snapshot();
            if (!Object.is(next, held.value)) { held.value = next; schedule(inst); }
          });
        });
      }
      return held.value;
    },
    useEffect: effect,
    useLayoutEffect: effect,
  };
  const unmount = node => {
    if (Array.isArray(node)) return node.forEach(unmount);
    if (node?.inst) { unmount(node.inst.out); for (const held of node.inst.slots) held?.cleanup?.(); }
    else if (node?.tag) { if (attachRefs && node.props?.ref && typeof node.props.ref === 'object') node.props.ref.current = null; unmount(node.children); }
    else if (node?.children) unmount(node.children);
  };
  const unwrap = type => typeof type === 'function' ? { fn: type, memo: false }
    : type?.$$typeof === Symbol.for('react.memo') ? { fn: type.type, memo: true }
    : type?.$$typeof === Symbol.for('react.forward_ref') ? { fn: Object.defineProperty(p => type.render(p, null), 'name', { value: type.render.name }), memo: false } : null;
  function draw(inst) {
    const outer = current;
    current = inst; inst.cursor = 0; inst.pending = [];
    draws.push(inst.type.name || 'Anonymous');
    const element = inst.type(inst.props);
    current = outer;
    inst.out = reconcile(inst.out, element);
    const prevFlushing = flushing;
    flushing = true;
    try {
      for (const run of inst.pending) run();
    } finally {
      flushing = prevFlushing;
    }
    if (!flushing) {
      while (dirty.size) {
        const next = [...dirty];
        dirty.clear();
        for (const target of next) draw(target);
      }
    }
  }
  function reconcile(prev, next) {
    if (Array.isArray(next)) {
      const old = Array.isArray(prev) ? prev : [];
      const out = next.map((child, i) => reconcile(old[i], child));
      for (let i = next.length; i < old.length; i++) unmount(old[i]);
      return out;
    }
    if (next == null || typeof next === 'boolean') { if (prev !== undefined) unmount(prev); return null; }
    if (typeof next !== 'object') { if (prev !== undefined && typeof prev === 'object') unmount(prev); return String(next); }
    const { type, props } = next;
    if (typeof type === 'string') {
      if (prev?.tag === type) {
        if (attachRefs && prev.props?.ref && prev.props.ref !== props.ref && typeof prev.props.ref === 'object') prev.props.ref.current = null;
        prev.props = props;
        if (attachRefs && props?.ref && typeof props.ref === 'object') props.ref.current = prev.el;
        prev.children = reconcile(prev.children, props.children);
        return prev;
      }
      if (prev !== undefined) unmount(prev);
      const el = { tag: type, offsetHeight: 0 };
      if (attachRefs && props?.ref && typeof props.ref === 'object') props.ref.current = el;
      return { tag: type, el, props, children: reconcile(undefined, props.children) };
    }
    const info = unwrap(type);
    if (!info) return reconcile(prev, props.children);
    if (prev?.inst && prev.inst.type === info.fn) {
      if (info.memo && shallow(prev.inst.props, props)) return prev;
      prev.inst.props = props;
      draw(prev.inst);
      return prev;
    }
    if (prev !== undefined) unmount(prev);
    const inst = { type: info.fn, props, slots: [], pending: [], cursor: 0, out: undefined };
    draw(inst);
    return { inst };
  }
  const text = node => Array.isArray(node) ? node.map(text).join('') : typeof node === 'string' ? node : node?.inst ? text(node.inst.out) : node?.children ? text(node.children) : '';
  return {
    hooks, draws, text, unmount,
    mount: element => reconcile(undefined, element),
    update: (node, element) => reconcile(node, element),
  };
}

function withWindow(t, extra = {}) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const page = new EventTarget();
  const roomListeners = [], stepListeners = new Set();
  const room = { onEntries: listener => { roomListeners.push(listener); return () => {}; }, ...(extra.room ?? {}) };
  Object.defineProperty(globalThis, 'window', {
    configurable: true, writable: true,
    value: Object.assign(page, {
      agentrix: {
        room,
        onRunSteps: listener => { stepListeners.add(listener); return () => stepListeners.delete(listener); },
        ...(extra.agentrix ?? {}),
      },
    }),
  });
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  return {
    pushRoom: packet => roomListeners.forEach(fn => fn(packet)),
    pushStep: change => [...stepListeners].forEach(fn => fn(change)),
    stepListeners,
  };
}

before(() => rendererLoader(baseStands, relative)('src/shared/i18n.ts').applyLanguage('zh'));

test('RunLine stops its 1s timer and onRunSteps subscription when paused, and catches up immediately on resume', t => {
  const win = withWindow(t);
  let activeIntervals = 0;
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: at(1) + 42000 });
  const realSetInterval = globalThis.setInterval, realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (...args) => { activeIntervals++; return realSetInterval(...args); };
  globalThis.clearInterval = id => { activeIntervals = Math.max(0, activeIntervals - 1); return realClearInterval(id); };
  t.after(() => { globalThis.setInterval = realSetInterval; globalThis.clearInterval = realClearInterval; });

  const runner = createRunner();
  const load = rendererLoader({ ...baseStands, react: runner.hooks }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomLiveItem } = load('src/features/room/RoomLive.tsx');
  const { liveItems } = load('src/features/room/room-live.ts');
  const [runningItem] = liveItems([dispatch('run-b', 'backend', 'running', 1, { speaker: role('backend', 'run-b') })]);

  let root = runner.mount(React.createElement(RoomLiveItem, { item: runningItem, projectId: 'p1', terminalId: 't1', onError() {}, paused: false }));
  t.after(() => runner.unmount(root));
  assert.equal(activeIntervals, 1, 'active RunLine holds 1 interval timer');
  assert.equal(win.stepListeners.size, 1, 'active RunLine subscribes to onRunSteps');
  assert.match(runner.text(root), /0:42/);

  root = runner.update(root, React.createElement(RoomLiveItem, { item: runningItem, projectId: 'p1', terminalId: 't1', onError() {}, paused: true }));
  assert.equal(activeIntervals, 0, 'paused RunLine clears its interval timer');
  assert.equal(win.stepListeners.size, 0, 'paused RunLine unsubscribes from onRunSteps');
  runner.draws.length = 0;
  t.mock.timers.tick(5000);
  win.pushStep({ runId: 'run-b', revision: 1, current: 'edit' });
  assert.deepEqual(runner.draws, [], 'paused RunLine does not redraw on ticks or steps');

  root = runner.update(root, React.createElement(RoomLiveItem, { item: runningItem, projectId: 'p1', terminalId: 't1', onError() {}, paused: false }));
  assert.equal(activeIntervals, 1, 'resumed RunLine restarts interval timer');
  assert.equal(win.stepListeners.size, 1, 'resumed RunLine re-subscribes to onRunSteps');
  assert.match(runner.text(root), /0:47/, 'clock catches up immediately after 5s in background');
  win.pushStep({ runId: 'run-b', revision: 2, current: 'check' });
  assert.match(runner.text(root), /跑检查/, 'new step phase updates after resume');
});

test('RoomLiveSource defers recomputation, callbacks and mounted RunLine while paused, then catches up with zero lost data', async t => {
  const win = withWindow(t, {
    room: {
      send: async (_p, _t, input) => ({
        ok: true,
        value: { messageId: input.messageId, deliveries: [{ target: { seat: 'frontend' }, runId: null, status: 'queued' }] },
      }),
    },
  });
  let activeIntervals = 0;
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: at(1) + 10000 });
  const realSetInterval = globalThis.setInterval, realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (...args) => { activeIntervals++; return realSetInterval(...args); };
  globalThis.clearInterval = id => { activeIntervals = Math.max(0, activeIntervals - 1); return realClearInterval(id); };
  t.after(() => { globalThis.setInterval = realSetInterval; globalThis.clearInterval = realClearInterval; });

  const runner = createRunner();
  const baseLive = rendererLoader({}, relative)('src/features/room/room-live.ts');
  let liveItemsCalls = 0;
  const spiedLive = { ...baseLive, liveItems: (...args) => { liveItemsCalls++; return baseLive.liveItems(...args); } };
  const load = rendererLoader({ ...baseStands, react: runner.hooks, './room-live': spiedLive }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomLiveSource } = load('src/features/room/RoomLive.tsx');
  const mentions = load('src/features/reading/room-mentions.ts');

  const handedInserts = [], handedReceipts = [];
  const onInserts = list => handedInserts.push(list);
  const onReceipts = map => handedReceipts.push(map);
  const resend = { recorded: new Map(), send() {} };

  let source = runner.mount(React.createElement(RoomLiveSource, { projectId: 'p1', terminalId: 't1', onError() {}, onInserts, onReceipts, resend, paused: false }));
  t.after(() => runner.unmount(source));

  await mentions.sendToRoom({
    projectId: 'p1', terminalId: 't1', messageId: 'm-lead', text: 'check',
    targets: [{ seat: 'frontend', name: '前端', running: [] }], withLead: true, lead: 'u-lead',
  });
  win.pushRoom({ projectId: 'p1', terminalId: 't1', entries: [dispatch('run-1', 'backend', 'running', 1, { speaker: role('backend', 'run-1') })] });
  assert.equal(handedInserts.length, 1);
  assert.equal(handedReceipts.at(-1).get('u-lead')[0].status, 'queued');
  // Mount the insert node (as ConversationFeed does) to verify RoomLiveSource pauses its RunLine too.
  let feedNode = runner.mount(handedInserts.at(-1).map(i => i.node));
  t.after(() => runner.unmount(feedNode));
  assert.equal(activeIntervals, 1);
  assert.equal(win.stepListeners.size, 1);

  // Pause RoomLiveSource: RunLine stops immediately without firing onInserts again.
  handedInserts.length = 0; handedReceipts.length = 0; liveItemsCalls = 0; runner.draws.length = 0;
  source = runner.update(source, React.createElement(RoomLiveSource, { projectId: 'p1', terminalId: 't1', onError() {}, onInserts, onReceipts, resend, paused: true }));
  assert.equal(handedInserts.length, 0, 'entering pause does not call onInserts');
  assert.equal(handedReceipts.length, 0, 'entering pause does not call onReceipts');
  assert.equal(activeIntervals, 0, 'mounted RunLine stops timer when RoomLiveSource pauses');
  assert.equal(win.stepListeners.size, 0, 'mounted RunLine stops onRunSteps when RoomLiveSource pauses');

  // While paused: push completion handback, new owner message, and updated receipt for m-lead.
  runner.draws.length = 0; liveItemsCalls = 0;
  win.pushRoom({ projectId: 'p1', terminalId: 't1', entries: [
    dispatch('run-1', 'backend', 'done', 1, { speaker: role('backend', 'run-1'), endedAt: at(3) }),
    handback('run-1', 'backend', 3, '后台期间已完成。'),
    ownerMsg('m-bg', 4, 'frontend', 'delivered'),
    ownerMsg('m-lead', 2, 'frontend', 'delivered', { withLead: true }),
  ] });
  t.mock.timers.tick(4000);
  assert.deepEqual(runner.draws, [], 'paused RoomLiveSource and RunLine do not re-render on pushes or ticks');
  assert.equal(liveItemsCalls, 0, 'paused RoomLiveSource runs zero liveItems computations');
  assert.equal(handedInserts.length, 0, 'paused RoomLiveSource does not call onInserts');
  assert.equal(handedReceipts.length, 0, 'paused RoomLiveSource does not call onReceipts');

  // Resume: catches up once with every entry, completion handback, and updated receipt.
  source = runner.update(source, React.createElement(RoomLiveSource, { projectId: 'p1', terminalId: 't1', onError() {}, onInserts, onReceipts, resend, paused: false }));
  assert.equal(handedInserts.length, 1, 'resume delivers latest inserts once');
  assert.equal(handedReceipts.length, 1, 'resume delivers latest receipts once');
  assert.deepEqual(handedInserts[0].map(i => i.key), ['run:run-1', 's1:room:m-bg'], 'completed run and background entry are both present');
  assert.equal(handedReceipts[0].get('u-lead')[0].status, 'delivered', 'lead receipt update arrived while paused is preserved');
  assert.equal(liveItemsCalls, 1, 'resume runs liveItems once (not twice)');
  feedNode = runner.update(feedNode, handedInserts[0].map(i => i.node));
  assert.match(runner.text(feedNode), /后台期间已完成/, 'completed handback renders after resume');
  assert.equal(activeIntervals, 0, 'completed run leaves no timer');

  // Pause and resume with no changes: zero extra callbacks.
  handedInserts.length = 0; handedReceipts.length = 0; liveItemsCalls = 0;
  source = runner.update(source, React.createElement(RoomLiveSource, { projectId: 'p1', terminalId: 't1', onError() {}, onInserts, onReceipts, resend, paused: true }));
  source = runner.update(source, React.createElement(RoomLiveSource, { projectId: 'p1', terminalId: 't1', onError() {}, onInserts, onReceipts, resend, paused: false }));
  assert.equal(handedInserts.length, 0, 'unchanged resume fires no extra onInserts');
  assert.equal(handedReceipts.length, 0, 'unchanged resume fires no extra onReceipts');
  assert.equal(liveItemsCalls, 0, 'unchanged resume runs zero liveItems');
});

test('useRoomInserts deduplicates liveItems on 60 entries and useRunTalk subscribes per terminal', t => {
  const win = withWindow(t);
  const runner = createRunner();
  const baseLive = rendererLoader({}, relative)('src/features/room/room-live.ts');
  let liveItemsCalls = 0, runTalkCalls = 0;
  const spiedLive = {
    ...baseLive,
    liveItems: (...args) => { liveItemsCalls++; return baseLive.liveItems(...args); },
    runTalk: (...args) => { runTalkCalls++; return baseLive.runTalk(...args); },
  };
  const load = rendererLoader({ ...baseStands, react: runner.hooks, './room-live': spiedLive }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomLiveSource } = load('src/features/room/RoomLive.tsx');
  const { useRunTalk, owedNow } = load('src/features/room/useRoomLive.ts');

  const sixty = Array.from({ length: 60 }, (_, i) => i % 6 === 0
    ? ownerMsg(`m${i}`, i + 1, 'frontend', i === 0 ? 'failed' : 'delivered', i === 0 ? { withLead: true } : {})
    : dispatch(`run-${i}`, i % 2 ? 'frontend' : 'backend', 'done', i + 1, { endedAt: at(i + 2) }));

  let latestInserts = [];
  const source = runner.mount(React.createElement(RoomLiveSource, {
    projectId: 'p1', terminalId: 't1', onError() {}, onInserts: list => { latestInserts = list; }, resend: { recorded: new Map(), send() {} },
  }));
  t.after(() => runner.unmount(source));

  liveItemsCalls = 0;
  win.pushRoom({ projectId: 'p1', terminalId: 't1', entries: sixty });
  assert.equal(liveItemsCalls, 1, '60-entry pane runs liveItems once for both live items and refused elsewhere lines');
  assert.ok(latestInserts.some(i => i.key === 'refused:s1:room:m0'), 'withLead refused owner message still produces RefusedLine');
  assert.equal(owedNow('p1', 't1', 'm0', []).length, 1, 'owedNow finds refused delivery');

  // Mount useRunTalk watching only t1; pushes on t2..t5 must cause 0 re-renders and 0 runTalk calls.
  let talkResult = [];
  function TalkHost({ terminalIds, runId }) { talkResult = useRunTalk('p1', terminalIds, runId); return null; }
  const talkHost = runner.mount(React.createElement(TalkHost, { terminalIds: ['t1'], runId: 'run-f' }));
  t.after(() => runner.unmount(talkHost));
  runTalkCalls = 0; runner.draws.length = 0;
  for (let i = 0; i < 10; i++) {
    win.pushRoom({ projectId: 'p1', terminalId: `other-${i}`, entries: [dispatch(`other-run-${i}`, 'backend', 'running', i + 1)] });
  }
  assert.equal(runTalkCalls, 0, 'unrelated terminal pushes trigger zero runTalk recomputations');
  assert.deepEqual(runner.draws, [], 'unrelated terminal pushes trigger zero renders on t1 subscribers');

  // Push talk on watched terminal t1 -> updates immediately.
  const fe = role('frontend', 'run-f'), be = role('backend', 'run-b');
  win.pushRoom({ projectId: 'p1', terminalId: 't1', entries: [
    entry('s1:room:talk:a1', 5, fe, { kind: 'role-talk', askId: 'a1', from: fe, to: be, question: '接口叫什么？', answer: 'room.send' }),
  ] });
  assert.equal(runTalkCalls, 1, 'watched terminal push updates useRunTalk once');
  assert.equal(talkResult.length, 2, 'talk messages for run-f received');
});

test('RoomHistory with real useRoomHistory pauses recomputation and observers in background, caches historyIds per group, and catches up on resume', async t => {
  const seg = id => ({ id, agent: 'claude', providerSessionId: `${id}-t`, startedAt: at(0), endedAt: at(10), speaker: leadSpeaker });
  const mkGroup = (id, minute) => ({ segment: seg(id), entries: [{ ...ownerMsg(`h-${id}`, minute, 'frontend', 'waiting'), segmentId: id }], switchAfter: null });
  const initialGroups = [mkGroup('g1', 1), mkGroup('g2', 2), mkGroup('g3', 3), mkGroup('g4', 4)];
  const historyDone = Promise.withResolvers();
  const win = withWindow(t, {
    room: {
      history: async () => {
        const value = { activeSegment: null, segments: initialGroups, nextCursor: null, timelineAvailable: true };
        historyDone.resolve();
        return { ok: true, value };
      },
    },
  });
  const runner = createRunner();
  const baseEntries = rendererLoader(baseStands, relative)('src/features/room/room-entries.ts');
  let historyIdsCalls = 0, historyIdsGroups = 0, withLiveCalls = 0;
  const spiedEntries = {
    ...baseEntries,
    withLive: (...args) => { withLiveCalls++; return baseEntries.withLive(...args); },
    historyIds: groups => { historyIdsCalls++; historyIdsGroups += groups.length; return baseEntries.historyIds(groups); },
  };
  const baseShown = rendererLoader({}, relative)('src/features/room/room-shown.ts');
  const shownCalls = [];
  const load = rendererLoader({
    ...baseStands,
    react: runner.hooks,
    './room-entries': spiedEntries,
    './room-shown': { ...baseShown, showInHistory: (...args) => { shownCalls.push(args); return baseShown.showInHistory(...args); } },
    './ConversationFeed': { ConversationDecorations: React.createContext(null), ConversationFeed: () => null },
  }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomHistory } = load('src/features/room/RoomHistory.tsx');

  const scroller = { current: null };
  let node = runner.mount(React.createElement(RoomHistory, { projectId: 'p1', terminalId: 't1', session: 's1', scroller, onError() {}, paused: false }));
  t.after(() => runner.unmount(node));
  await historyDone.promise;
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(shownCalls.at(-1)[2].length, 4);

  // Re-render with identical groups: historyIds is cached (0 recomputations).
  historyIdsCalls = 0; historyIdsGroups = 0;
  node = runner.update(node, React.createElement(RoomHistory, { projectId: 'p1', terminalId: 't1', session: 's1', scroller, onError() {}, paused: false }));
  assert.equal(historyIdsCalls, 0, 'identical groups do not rerun historyIds');

  // Push update affecting only g4 -> only g4 recomputes historyIds; g1..g3 hit cache.
  historyIdsCalls = 0; historyIdsGroups = 0;
  win.pushRoom({ projectId: 'p1', terminalId: 't1', entries: [{ ...ownerMsg('h-g4', 4, 'frontend', 'delivered'), segmentId: 'g4' }] });
  assert.equal(historyIdsGroups, 1, 'only the 1 changed group recomputes historyIds; 3 unchanged groups hit cache');

  // Pause RoomHistory: pushes cause 0 renders (including real useRoomHistory), 0 withLive, 0 historyIds, 0 showInHistory.
  node = runner.update(node, React.createElement(RoomHistory, { projectId: 'p1', terminalId: 't1', session: 's1', scroller, onError() {}, paused: true }));
  withLiveCalls = 0; historyIdsCalls = 0; historyIdsGroups = 0; shownCalls.length = 0; runner.draws.length = 0;
  win.pushRoom({ projectId: 'p1', terminalId: 't1', entries: [
    { ...ownerMsg('h-g3', 3, 'frontend', 'delivered'), segmentId: 'g3' },
    { ...entry('g3:room:reply:r1', 5, role('frontend', 'r1'), { kind: 'text', text: '后台到达的回复' }), segmentId: 'g3' },
  ] });
  assert.deepEqual(runner.draws, [], 'paused RoomHistory with real useRoomHistory does not re-render on pushes');
  assert.equal(withLiveCalls, 0, 'paused RoomHistory skips withLive');
  assert.equal(historyIdsCalls, 0, 'paused RoomHistory skips historyIds');
  assert.equal(shownCalls.length, 0, 'paused RoomHistory skips showInHistory');

  // Resume: immediately merges latest live updates and updates showInHistory once.
  node = runner.update(node, React.createElement(RoomHistory, { projectId: 'p1', terminalId: 't1', session: 's1', scroller, onError() {}, paused: false }));
  assert.equal(withLiveCalls, 1, 'resume runs withLive once');
  assert.equal(historyIdsGroups, 1, 'resume only recomputes historyIds for the 1 group updated while paused');
  assert.equal(shownCalls.length, 1, 'resume updates showInHistory once');
  assert.ok(shownCalls[0][2].includes('g3:room:reply:r1'), 'reply arrived while paused is merged into history');
});

test('keepPlace reads height from ResizeObserverEntry without offsetHeight and defers scrollTop writes to rAF', t => {
  const savedRO = globalThis.ResizeObserver, savedRAF = globalThis.requestAnimationFrame, savedCAF = globalThis.cancelAnimationFrame;
  const observers = [], frames = new Map();
  let nextFrame = 1;
  globalThis.ResizeObserver = class { constructor(cb) { this.cb = cb; observers.push(this); } observe() {} disconnect() { this.disconnected = true; } };
  globalThis.requestAnimationFrame = cb => { const id = nextFrame++; frames.set(id, cb); return id; };
  globalThis.cancelAnimationFrame = id => { frames.delete(id); };
  t.after(() => {
    globalThis.ResizeObserver = savedRO;
    if (savedRAF === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = savedRAF;
    if (savedCAF === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = savedCAF;
  });

  const { keepPlace } = rendererLoader(baseStands, relative)('src/features/room/RoomHistory.tsx');
  let offsetReads = 0, scrollWrites = 0, scrollVal = 120;
  const node = { get offsetHeight() { offsetReads++; return 999; } };
  const area = { get scrollTop() { return scrollVal; }, set scrollTop(v) { scrollWrites++; scrollVal = v; } };
  const scroller = { current: area };

  const stop = keepPlace(node, scroller);
  assert.equal(offsetReads, 0, 'keepPlace mount does not read offsetHeight');

  // Initial observation from browser: establishes baseline height without moving scrollTop.
  observers[0].cb([{ borderBoxSize: [{ blockSize: 0 }] }]);
  assert.equal(offsetReads, 0, 'ResizeObserver uses borderBoxSize without reading offsetHeight');
  assert.equal(scrollWrites, 0, 'initial measurement writes no scrollTop');
  assert.equal(frames.size, 0, 'initial measurement schedules no rAF');

  // Two resizes in the same frame: zero sync scrollTop writes, coalesced into 1 rAF.
  observers[0].cb([{ borderBoxSize: [{ blockSize: 485 }] }]);
  observers[0].cb([{ borderBoxSize: [{ blockSize: 714 }] }]);
  assert.equal(offsetReads, 0, 'resizes never read offsetHeight');
  assert.equal(scrollWrites, 0, 'no scrollTop write inside ResizeObserver frame');
  assert.equal(frames.size, 1, 'multiple resizes in one frame schedule a single rAF');

  // Next frame flush applies combined delta once.
  const [flush] = [...frames.values()];
  frames.clear();
  flush();
  assert.equal(scrollWrites, 1, 'rAF writes scrollTop once');
  assert.equal(scrollVal, 834, 'scrollTop moves by combined height delta (120 + 714)');

  // Pending rAF is cancelled on disconnect.
  observers[0].cb([{ borderBoxSize: [{ blockSize: 900 }] }]);
  assert.equal(frames.size, 1);
  stop();
  assert.equal(observers[0].disconnected, true);
  assert.equal(frames.size, 0, 'disconnect cancels pending rAF');
});

test('paneLiveCache clears all panes of a terminal and notifies when conversation transitions from empty to concrete', t => {
  // Case A: another project sets the terminal conversation after a packet without packet-level conversation.
  {
    const win = withWindow(t);
    const runner = createRunner();
    const { useRoomLive } = rendererLoader({ ...baseStands, react: runner.hooks }, relative)('src/features/room/useRoomLive.ts');
    let items = [];
    function Host() { items = useRoomLive('p1', 't1'); return null; }
    const h = runner.mount(React.createElement(Host));
    t.after(() => runner.unmount(h));
    win.pushRoom({ projectId: 'p1', terminalId: 't1', entries: [ownerMsg('m1', 2, 'frontend', 'delivered', { conversation: 'c1' })] });
    assert.equal(items.length, 0, 'without terminal conversation, m1 is not current yet');
    win.pushRoom({ projectId: 'p2', terminalId: 't1', conversation: 'c1', entries: [dispatch('r2', 'backend', 'running', 3)] });
    assert.deepEqual(items.map(i => i.key), ['s1:room:m1'], 'other project setting conversation invalidates p1 cache and notifies');
  }
  // Case B: same pane receives { conversation, entries: [] }.
  {
    const win = withWindow(t);
    const runner = createRunner();
    const { useRoomLive } = rendererLoader({ ...baseStands, react: runner.hooks }, relative)('src/features/room/useRoomLive.ts');
    let items = [];
    function Host() { items = useRoomLive('p1', 't1'); return null; }
    const h = runner.mount(React.createElement(Host));
    t.after(() => runner.unmount(h));
    win.pushRoom({ projectId: 'p1', terminalId: 't1', entries: [ownerMsg('m1', 2, 'frontend', 'delivered', { conversation: 'c1' })] });
    assert.equal(items.length, 0);
    win.pushRoom({ projectId: 'p1', terminalId: 't1', conversation: 'c1', entries: [] });
    assert.deepEqual(items.map(i => i.key), ['s1:room:m1'], 'empty entries packet with concrete conversation notifies and refreshes p1');
  }
});

test('useRoomInserts binds paused snapshots to projectId and terminalId without cross-project leaks', t => {
  const win = withWindow(t);
  const runner = createRunner();
  const load = rendererLoader({ ...baseStands, react: runner.hooks }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { useRoomInserts } = load('src/features/room/RoomLive.tsx');
  let out = [];
  function Host({ projectId, terminalId, paused }) {
    out = useRoomInserts(projectId, terminalId, () => {}, undefined, paused);
    return null;
  }
  let h = runner.mount(React.createElement(Host, { projectId: 'p1', terminalId: 't1', paused: false }));
  t.after(() => runner.unmount(h));
  win.pushRoom({ projectId: 'p1', terminalId: 't1', conversation: 'c1', entries: [ownerMsg('m1', 1, 'frontend', 'waiting', { conversation: 'c1' })] });
  win.pushRoom({ projectId: 'p2', terminalId: 't2', conversation: 'c2', entries: [ownerMsg('m2', 2, 'backend', 'waiting', { conversation: 'c2' })] });
  assert.deepEqual(out.map(i => i.key), ['s1:room:m1']);

  h = runner.update(h, React.createElement(Host, { projectId: 'p2', terminalId: 't2', paused: true }));
  assert.ok(!out.some(i => i.key === 's1:room:m1'), 'switching panes while paused never returns previous pane entries');

  h = runner.update(h, React.createElement(Host, { projectId: 'p2', terminalId: 't2', paused: false }));
  assert.deepEqual(out.map(i => [i.key, i.node.props.projectId, i.node.props.terminalId]), [['s1:room:m2', 'p2', 't2']], 'resuming reads new pane entries with matching ids');
});

test('keepPlace preserves pending rAF delta across RoomHistory pause, discards on unmount, and fallback first callback only sets baseline', t => {
  const savedRO = globalThis.ResizeObserver, savedRAF = globalThis.requestAnimationFrame, savedCAF = globalThis.cancelAnimationFrame;
  const observers = [], frames = new Map();
  let nextFrame = 1;
  globalThis.ResizeObserver = class { constructor(cb) { this.cb = cb; observers.push(this); } observe() {} disconnect() { this.disconnected = true; } };
  globalThis.requestAnimationFrame = cb => { const id = nextFrame++; frames.set(id, cb); return id; };
  globalThis.cancelAnimationFrame = id => { frames.delete(id); };
  t.after(() => {
    globalThis.ResizeObserver = savedRO;
    if (savedRAF === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = savedRAF;
    if (savedCAF === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = savedCAF;
  });

  // Fallback without borderBoxSize/contentRect.height: first callback only records baseline height.
  const { keepPlace } = rendererLoader(baseStands, relative)('src/features/room/RoomHistory.tsx');
  const fallbackNode = { offsetHeight: 500 }, fallbackArea = { scrollTop: 120 };
  const stopFallback = keepPlace(fallbackNode, { current: fallbackArea });
  observers.at(-1).cb([{}]);
  assert.equal(frames.size, 0, 'fallback first callback schedules no rAF');
  assert.equal(fallbackArea.scrollTop, 120, 'fallback first callback does not add offsetHeight to scrollTop');
  fallbackNode.offsetHeight = 750;
  observers.at(-1).cb([{}]);
  assert.equal(frames.size, 1);
  for (const fn of [...frames.values()]) { frames.clear(); fn(); }
  assert.equal(fallbackArea.scrollTop, 370, 'subsequent fallback resize shifts scrollTop by delta only');
  stopFallback();

  // RoomHistory pause before rAF flushes preserves +400 delta until resume; unmount discards pending delta.
  withWindow(t, { room: { history: async () => ({ ok: true, value: { activeSegment: null, segments: [], nextCursor: null, timelineAvailable: true } }) } });
  const runner = createRunner({ attachRefs: true });
  const load = rendererLoader({
    ...baseStands,
    react: runner.hooks,
    './ConversationFeed': { ConversationDecorations: React.createContext(null), ConversationFeed: () => null },
  }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomHistory } = load('src/features/room/RoomHistory.tsx');
  const area = { scrollTop: 200 }, scroller = { current: area };
  observers.length = 0; frames.clear();

  let node = runner.mount(React.createElement(RoomHistory, { projectId: 'p1', terminalId: 't1', session: 's1', scroller, onError() {}, paused: false }));
  observers.at(-1).cb([{ borderBoxSize: [{ blockSize: 100 }] }]);
  observers.at(-1).cb([{ borderBoxSize: [{ blockSize: 500 }] }]);
  assert.equal(frames.size, 1, '+400 compensation queued in rAF');

  node = runner.update(node, React.createElement(RoomHistory, { projectId: 'p1', terminalId: 't1', session: 's1', scroller, onError() {}, paused: true }));
  assert.equal(frames.size, 0, 'pause cancels active rAF');
  assert.equal(observers.at(-1).disconnected, true, 'pause disconnects observer');

  node = runner.update(node, React.createElement(RoomHistory, { projectId: 'p1', terminalId: 't1', session: 's1', scroller, onError() {}, paused: false }));
  observers.at(-1).cb([{ borderBoxSize: [{ blockSize: 500 }] }]);
  for (const fn of [...frames.values()]) { frames.clear(); fn(); }
  assert.equal(area.scrollTop, 600, 'preserved +400 delta is applied after resume');

  observers.at(-1).cb([{ borderBoxSize: [{ blockSize: 900 }] }]);
  assert.equal(frames.size, 1);
  runner.unmount(node);
  assert.equal(frames.size, 0, 'unmount cancels pending rAF');
  assert.equal(area.scrollTop, 600, 'unmount discards pending delta');
});

test('RoomLiveSource skips onInserts and onReceipts on resume after duplicate handback or older queued pushes, keeping bidirectional first-read merge', async t => {
  const reads = [];
  const win = withWindow(t, {
    room: {
      entries: (projectId, terminalId) => {
        const deferred = Promise.withResolvers();
        reads.push({ projectId, terminalId, ...deferred });
        return deferred.promise;
      },
      send: async (_p, _t, input) => ({
        ok: true,
        value: { messageId: input.messageId, deliveries: [{ target: { seat: 'frontend' }, runId: null, status: 'delivered' }] },
      }),
    },
  });
  const runner = createRunner();
  const load = rendererLoader({ ...baseStands, react: runner.hooks }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomLiveSource } = load('src/features/room/RoomLive.tsx');
  const mentions = load('src/features/reading/room-mentions.ts');

  const handedI = [], handedR = [];
  const onInserts = v => handedI.push(v), onReceipts = v => handedR.push(v), onError = () => {};
  const resend = { recorded: new Map(), send() {} };

  let src = runner.mount(React.createElement(RoomLiveSource, { projectId: 'p1', terminalId: 't1', onError, onInserts, onReceipts, resend, paused: true }));
  t.after(() => runner.unmount(src));

  // Push arrives before stale first-read while paused -> bidirectional merge keeps ended run + read's run + earlier mark.
  win.pushRoom({
    projectId: 'p1', terminalId: 't1', conversation: 'c1',
    entries: [
      dispatch('run-1', 'backend', 'done', 2, { endedAt: at(5) }),
      handback('run-1', 'backend', 5, '已完成。'),
      ownerMsg('m-early', 3, 'frontend', 'delivered', { conversation: 'c1' }),
    ],
  });
  reads[0].resolve({
    ok: true,
    value: {
      conversation: 'c1',
      entries: [
        dispatch('run-1', 'backend', 'running', 2),
        dispatch('run-2', 'frontend', 'running', 1),
        { ...ownerMsg('m-early', 3, 'backend', 'queued', { conversation: 'c1' }), earlier: true },
      ],
    },
  });
  await reads[0].promise;
  await Promise.resolve();
  assert.equal(handedI.length, 0, 'still silent while paused');

  src = runner.update(src, React.createElement(RoomLiveSource, { projectId: 'p1', terminalId: 't1', onError, onInserts, onReceipts, resend, paused: false }));
  assert.deepEqual(handedI.at(-1).map(i => i.key), ['run:run-2', 'run:run-1'], 'bidirectional merge preserves ended run, read run, and earlier filter');

  await mentions.sendToRoom({
    projectId: 'p1', terminalId: 't1', messageId: 'm-lead', text: 'hi',
    targets: [{ seat: 'frontend', name: '前端', running: [] }], withLead: true, lead: 'u-lead',
  });
  win.pushRoom({
    projectId: 'p1', terminalId: 't1', conversation: 'c1',
    entries: [ownerMsg('m-lead', 4, 'frontend', 'delivered', { withLead: true, conversation: 'c1' })],
  });

  // Pause and push older queued receipt + duplicate handback -> resume fires 0 onInserts and 0 onReceipts.
  const iBefore = handedI.length, rBefore = handedR.length;
  src = runner.update(src, React.createElement(RoomLiveSource, { projectId: 'p1', terminalId: 't1', onError, onInserts, onReceipts, resend, paused: true }));
  win.pushRoom({
    projectId: 'p1', terminalId: 't1', conversation: 'c1',
    entries: [
      handback('run-1', 'backend', 5, '已完成。'),
      ownerMsg('m-lead', 4, 'frontend', 'queued', { withLead: true, conversation: 'c1' }),
    ],
  });
  src = runner.update(src, React.createElement(RoomLiveSource, { projectId: 'p1', terminalId: 't1', onError, onInserts, onReceipts, resend, paused: false }));
  assert.equal(handedI.length - iBefore, 0, 'duplicate handback and older queued push fire 0 onInserts on resume');
  assert.equal(handedR.length - rBefore, 0, 'older queued push fires 0 onReceipts on resume');
  assert.equal(handedR.at(-1).get('u-lead')[0].status, 'delivered', 'delivered receipt stays intact');
});
