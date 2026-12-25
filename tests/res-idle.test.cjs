// What the page does without being asked, counted: timers and wake-ups for many agents, in a window seen and unseen, and work done only to start.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const root = path.join(__dirname, '..');
const sources = fs.globSync('src/**/*.{ts,tsx}', { cwd: root }).map(file => fs.readFileSync(path.join(root, file), 'utf8'));

// The page's timers on a fake clock: how many repeat now, and how often they woke the window.
function idlePage(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000 });
  const { setInterval: set, clearInterval: clear } = globalThis, repeating = new Set(), woken = { count: 0 };
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible', documentElement: { unseen: false, hasAttribute() { return this.unseen; } } });
  const held = { listeners: 0 };
  for (const [name, by] of [['addEventListener', 1], ['removeEventListener', -1]]) {
    const own = page[name].bind(page);
    page[name] = (...args) => { held.listeners += by; own(...args); };
  }
  stubGlobals(t, { document: page, window: {},
    setInterval: (run, ms) => { const id = set(() => { woken.count++; run(); }, ms); repeating.add(id); return id; },
    clearInterval: id => { repeating.delete(id); clear(id); } });
  return { page, repeating, held, change: () => page.dispatchEvent(new Event('visibilitychange')),
    wakes: ms => { woken.count = 0; for (let at = 0; at < ms; at += 1000) t.mock.timers.tick(1000); return woken.count; } };
}

for (const agents of [1, 4, 8]) test(`${agents} working agents wake the window once a second together, and not at all while nobody sees it`, t => {
  const { page, repeating, held, change, wakes } = idlePage(t);
  let redraws = 0;
  const { everySecond } = require('../src/shared/useNow.ts'), { subscribeClock } = require('../src/features/agents/subagent-splits.ts');
  const stops = Array.from({ length: agents }, () => [everySecond(() => redraws++), subscribeClock(() => redraws++)]).flat();
  t.after(() => stops.forEach(stop => stop()));
  assert.deepEqual([repeating.size, wakes(60_000)], [1, 60]);
  assert.equal(redraws, 60 * 2 * agents, 'every view is told every second');
  for (const [hide, show] of [[() => { page.visibilityState = 'hidden'; }, () => { page.visibilityState = 'visible'; }],
    [() => { page.documentElement.unseen = true; }, () => { page.documentElement.unseen = false; }]]) {
    hide(); change();
    assert.deepEqual([repeating.size, wakes(60_000)], [0, 0], 'hidden or minimized: no timer');
    redraws = 0; show(); change();
    assert.deepEqual([repeating.size, redraws], [1, 2 * agents], 'seen again: every view is told at once');
  }
  stops.forEach(stop => stop());
  assert.deepEqual([repeating.size, held.listeners], [0, 0], 'the last view closed leaves no timer and no listener');
});

test('a quota card in a minimized window reads nothing, and reads once when the window is back', t => {
  const { page, repeating, change, wakes } = idlePage(t);
  let reads = 0;
  const view = hookHarness('src/features/agents/ApiUsage.tsx', { './i18n': { t: text => text },
    './native-bridge.ts': { nativeBridge: () => ({ usage: () => { reads++; return new Promise(() => {}); } }) },
    './native-store.ts': { useUsageRevision: () => 0 }, './native-billing-link.ts': {}, './ResetQuota': {}, './Metric': {}, './cli-updates.ts': {} });
  stubGlobals(t, {}, () => view.dispose());
  view.render('ApiUsage', { terminal: { id: 't', prompts: [] }, projectId: 'p' });
  t.mock.timers.tick(0);
  assert.equal(reads, 1, 'read as it opens');
  page.documentElement.unseen = true; change();
  reads = 0;
  assert.deepEqual([repeating.size, wakes(600_000), reads], [0, 0, 0]);
  page.documentElement.unseen = false; change();
  assert.deepEqual([repeating.size, reads], [1, 1]);
});

test('the start builds no phrase patterns; the first finished message in English builds them once', t => {
  let built = 0;
  stubGlobals(t, { document: { documentElement: {} }, RegExp: class extends RegExp { constructor(...args) { super(...args); built++; } } });
  const { applyLanguage, t: say } = rendererLoader()('src/shared/i18n.ts');
  applyLanguage('zh'); say('读取失败：断开'); say('读取失败：{message}', { message: '断开' });
  assert.equal(built, 0);
  applyLanguage('en');
  assert.equal(say('读取失败：X'), say('读取失败：{message}', { message: 'X' }));
  const once = built;
  say('读取失败：Y');
  assert.ok(once > 0); assert.equal(built, once);
});

test('the build leaves out the icon weights the app never draws, and only those', async () => {
  const config = (await import(pathToFileURL(path.join(root, 'vite.config.ts')))).default({ command: 'build' });
  const { transform } = config.plugins.flat().find(plugin => plugin.name === 'icon-weights');
  const defs = path.join(root, 'node_modules/@phosphor-icons/react/dist/defs');
  const names = new Set(sources.flatMap(source => [...source.matchAll(/import \{([^}]*)\} from '@phosphor-icons\/react'/g)])
    .flatMap(([, list]) => list.split(',')).filter(name => !/^\s*type /.test(name)).map(name => name.trim().split(' as ')[0]).filter(Boolean));
  const weights = code => [...code.matchAll(/^ {4}"(\w+)",$/gm)].map(([, weight]) => weight);
  let before = 0, after = 0, icons = 0;
  for (const name of names) {
    const file = path.join(defs, `${name}.es.js`);
    if (!fs.existsSync(file)) continue;
    const code = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n'), kept = transform(code, file).code;
    assert.deepEqual(weights(kept), ['bold', 'fill', 'light', 'regular'], name);
    assert.doesNotThrow(() => new Function(kept.replace(/^import .*$/m, '').replace(/export \{[\s\S]*$/, '')), name);
    before += code.length; after += kept.length; icons++;
  }
  assert.ok(icons > 80, `${icons} icons`); assert.ok(after < before * .67, `${after} of ${before}`);
  assert.equal(transform('const code = 1;', '/src/App.tsx'), undefined);
  const drawn = sources.flatMap(source => [...source.matchAll(/\bweight=(?:"\w+"|\{[^}]*\})|\bweight[:=] ?'\w+'|IconWeight/g)]).join('\n');
  assert.doesNotMatch(drawn, /duotone|thin/);
});
