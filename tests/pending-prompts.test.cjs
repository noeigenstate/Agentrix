const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { elements: viewElements } = require('./helpers/renderer-fixtures.cjs');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const en = require('../electron/locales/en.json');
const user = (id, text) => ({ id, role: 'user', text });
// A TSX module of the reading view, compiled for the test; its own requires go through resolve first.
function compileTsx(filename, resolve) {
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = mod.require.bind(mod);
  mod.require = name => resolve(name) ?? originalRequire(name);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, filename);
  return mod.exports;
}
const timeline = () => compileTsx(path.join(__dirname, '../src/features/reading/Timeline.tsx'), () => null);

function loadEntries(markdown = ({ text }) => text) {
  const filename = path.join(__dirname, '../src/features/reading/PendingPromptEntries.tsx');
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = mod.require.bind(mod);
  const icon = props => React.createElement('svg', { className: props.className });
  mod.require = name => name.endsWith('/UserAvatar') ? { UserAvatar: () => React.createElement('svg') } : name === './Timeline' ? timeline() : name === './AttachedFiles' ? { AttachedFiles: () => null } : name.endsWith('/i18n') ? { t: text => en[text] ?? text } : name.endsWith('.css') ? {} : name === '@phosphor-icons/react' ? new Proxy({}, { get: () => icon }) : name === './pasted-pictures' ? require('../src/features/reading/pasted-pictures.ts') : name === '../files/file-popup' ? { showPopup() {} } : name.endsWith('/shared/time') ? {} : name === './message-quote' ? require('../src/features/reading/message-quote.ts') : name === './Markdown' ? { Markdown: markdown } : originalRequire(name);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, filename);
  return mod.exports;
}
test("an SSH project's pasted picture path is shown as the picture pasted, not as a path", () => {
  const { rememberPicture, withPictures } = require('../src/features/reading/pasted-pictures.ts');
  const path = '/tmp/agentrix-images-0/20261012-210420-21a95830.png';
  rememberPicture(path, 'data:image/png;base64,AAAA');
  assert.deepEqual(withPictures(`${path} 这个是什么`), { text: '这个是什么', images: ['data:image/png;base64,AAAA'] });
  assert.deepEqual(withPictures('/tmp/other.png 看看'), { text: '/tmp/other.png 看看', images: [] }, 'a path not pasted here stays text');
});

// The reading view's own parser (raw HTML escaped); the window's sanitizer is the second guard and needs a DOM.
test("a message a model wrote is laid out as Markdown like a reply; yours with the same words stays plain text", () => {
  const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
  const { UserMessage } = loadEntries(({ text }) => React.createElement('div', { className: 'reading-markdown', dangerouslySetInnerHTML: { __html: readingMarked.parse(text) } }));
  const brief = ['# Project memory', '', '- first `src/a.ts`', '- second', '', '```js', 'const a = 1;', '```', '', '<img src=x onerror=alert(1)>'].join('\n');
  const model = renderToStaticMarkup(React.createElement(UserMessage, { text: brief, rendered: true }));
  assert.match(model, /<h1>Project memory<\/h1>/);
  assert.match(model, /<li>first <code>src\/a\.ts<\/code><\/li>/);
  assert.match(model, /<pre><code class="language-js">const a = 1;/);
  assert.match(model, /reading-user-rendered/);
  assert.doesNotMatch(model, /<img/);
  assert.match(model, /&lt;img/);
  const owner = renderToStaticMarkup(React.createElement(UserMessage, { text: brief }));
  assert.doesNotMatch(owner, /<h1>|<li>|<code|reading-markdown/);
  assert.match(owner, /<p class="is-folded"># Project memory/);
});

test('the feed names system input as Kapelo and marks only planner text as rendered', t => {
  const UserMessage = () => null, TimelineStep = () => null, UserAvatar = () => null;
  const view = conversationView({
    './UserAvatar': { UserAvatar }, './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) },
    './Timeline': { TimelineStep }, './PendingPromptEntries': { UserMessage },
    './result-round': { latestResult: () => null }, './reply-links.ts': { generatedCopies: () => new Map() },
    './useVisibleTail': { blocks: entries => entries, conversationTurns: entries => entries.map(entry => ({ kind: 'user', entry })),
      keepTurns: (_last, grouped) => ({ grouped, retained: [], ids: new Map() }) },
  }, { useContext: () => null });
  t.after(() => view.dispose());
  const entries = [undefined, { kind: 'owner' }, { kind: 'planner' }, { kind: 'system' }].map((sender, id) => ({ id, sender, text: `[Agentrix] ${id}` }));
  // Each message is its own memoised step: draw it (it has no hooks) to read what it shows.
  const steps = viewElements(view.render('ConversationFeed', { entries, agent: 'codex', projectId: 'p', live: false }).result)
    .filter(node => node.type?.$$typeof === Symbol.for('react.memo'));
  const tree = steps.map(node => node.type.type(node.props));
  assert.deepEqual(viewElements(tree).filter(node => node.type === UserMessage).map(node => node.props.rendered), [false, false, true, false]);
  assert.deepEqual(viewElements(tree).filter(node => node.type === TimelineStep).map(node => node.props.who), ['你', '你', '主模型', 'Kapelo']);
  assert.deepEqual(viewElements(tree).filter(node => node.type === UserMessage).map(node => node.props.text),
    ['[Agentrix] 0', '[Agentrix] 1', '[Agentrix] 2', '[Kapelo] 3'], 'only the app’s own mark is shown by the new name');
});
