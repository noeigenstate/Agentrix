const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const en = require('../electron/locales/en.json');

// A message's state, told plainly: delivered (the CLI has it) is never "queued", Antigravity's held message goes after the turn, and a
// long turn gets one light line. The source modules are compiled as they are, with English words, plain icons and no stores.
const src = path.join(__dirname, '..', 'src');
const english = (key, values = {}) => (en[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
const stubs = {
  [path.join(src, 'shared/i18n.ts')]: { t: english, currentLanguage: () => 'en' },
  [path.join(src, 'features/terminal/terminal-screen.ts')]: {
    readScreen: () => null, subscribeScreen: () => () => {}, nextCliState: (_, terminal) => terminal.cliState ?? null,
    cliStateFor: (_agent, _frame, terminal) => ({ input: false, waiting: false, working: terminal.codexActivity === 'working' }),
  },
  [path.join(src, 'features/native-session/native-store.ts')]: { useNativeEntries: () => new Map() },
  // The reading view's parts are not under test; native-entries.ts takes only splitQuote from them.
  [path.join(src, 'features/reading/feed-parts.ts')]: { splitQuote: text => ({ quote: '', rest: text }) },
};
const cache = new Map();
const resolve = (from, name) => [name, `${name}.ts`, `${name}.tsx`].map(candidate => path.resolve(path.dirname(from), candidate))
  .find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
function load(filename) {
  if (stubs[filename]) return stubs[filename];
  if (cache.has(filename)) return cache.get(filename).exports;
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  cache.set(filename, mod);
  const original = mod.require.bind(mod);
  mod.require = name => {
    if (name.endsWith('.css')) return {};
    if (name.endsWith('.json')) return original(name);
    if (name === '@phosphor-icons/react') return new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
    return name.startsWith('.') ? load(resolve(filename, name)) : original(name);
  };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
  return mod.exports;
}
const feature = relative => load(path.join(src, relative));

function sidebar(terminal) {
  const { MainModel, useMainTurn } = feature('features/agents/MainModel.tsx');
  const Main = () => React.createElement(MainModel, { turn: useMainTurn(terminal) });
  return renderToStaticMarkup(React.createElement(Main));
}
const roles = html => [...html.matchAll(/<span class="activity-call-role">([^<]*)<\/span>([^<]*)<\/p>/g)].map(([, role, words]) => `${role}|${words}`);
const terminal = (prompts, extra = {}) => ({ id: 't', agent: 'codex', cliActive: true, codexActivity: 'working', prompts, agentSettings: { model: 'gpt-5' }, ...extra });

test('the sidebar says delivered for a message the CLI already has, and queued only for one Agentrix still holds', () => {
  const now = Date.now(), prompts = [{ id: 'w', text: 'Fix it.', summary: 'Fix it.', state: 'working', at: now - 5000 },
    { id: 'd', text: 'Also the test.', summary: 'Also the test.', state: 'delivered', at: now - 2000 }, { id: 'q', text: 'Then docs.', summary: 'Then docs.', state: 'queued', at: now - 1000 }];
  assert.deepEqual(roles(sidebar(terminal(prompts))), [`${en['处理中']}|Fix it.`, `${en['排队中']}|Then docs.`, `${en['已送达']}|Also the test.`]);
  const agy = roles(sidebar(terminal(prompts, { agent: 'agy', nativeMode: 'agy-acp' })));
  assert.ok(agy.includes('Sends after this turn|Then docs.') && agy.includes('Delivered|Also the test.'), 'Antigravity holds a message until its turn ends and says so');
});

test('Antigravity says its waiting message goes after the turn; the others keep the pending bubble’s own words', () => {
  const { queuedNote } = feature('features/native-session/native-words.ts');
  assert.equal(queuedNote('agy-acp'), "Sends when this turn ends: new messages can't be read mid-reply", 'an ACP session takes one message per turn');
  assert.equal(queuedNote('claude-sdk'), undefined); assert.equal(queuedNote('codex-app-server'), undefined); assert.equal(queuedNote(null), undefined);
});

test('the button goes on the message the runtime sends next: the oldest it holds, never a refused or echoed one', () => {
  const { nextQueued } = feature('features/native-session/native-entries.ts');
  const prompts = [{ id: 'lost', at: 1 }, { id: 'older', at: 2 }, { id: 'newer', at: 3 }];
  assert.equal(nextQueued({ prompts, queued: new Set(['newer', 'older']), lost: new Set(['lost']) }), 'older');
  assert.equal(nextQueued({ prompts, queued: new Set(), lost: new Set(['lost']) }), null);
});

test('a turn past two minutes gets one light line: how long, and that the owner can still write or press Esc', () => {
  const { longTurnWords, LONG_TURN_MS } = feature('features/native-session/native-words.ts');
  assert.equal(LONG_TURN_MS, 120_000);
  assert.equal(longTurnWords(119_999), null);
  assert.equal(longTurnWords(120_000), 'This turn has run for 2 min. You can send a message any time, or press Esc to stop it.');
  assert.match(longTurnWords(7 * 60_000 + 59_000), /run for 7 min/);
});
