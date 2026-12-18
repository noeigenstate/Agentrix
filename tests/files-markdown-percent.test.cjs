const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { PreviewResources } = require('../electron/preview-resources.cjs');

// The preview's own link/image pass runs on stand-in nodes; parsing and sanitizing are left to the other preview tests.
function render(t, links, images, headings) {
  const node = (attributes, extra = {}) => ({ dataset: {}, ...extra, getAttribute: name => attributes[name] ?? null,
    removeAttribute(name) { delete attributes[name]; if (name === 'href') this.removed = true; } });
  const nodes = { a: links.map(href => node({ href })), img: images.map(src => node({ src })), headings: headings.map(textContent => ({ textContent, dataset: {} })) };
  const select = selector => selector === 'a' ? nodes.a : selector === 'img' ? nodes.img : selector.startsWith('h1') || selector === '[data-md-anchor]' ? nodes.headings : [];
  const saved = { window: global.window, document: global.document };
  global.window = {};
  global.document = { createElement: () => ({ content: { querySelectorAll: () => [] }, append() {}, querySelectorAll: select, innerHTML: '' }) };
  t.after(() => { global.window = saved.window; global.document = saved.document; });
  const root = { contains: () => true, querySelectorAll: select };
  const load = rendererLoader({ react: { useMemo: make => make(), useRef: () => ({ current: root }) }, 'react/jsx-runtime': { jsx: (type, props) => ({ type, props }) },
    dompurify: () => ({ sanitize: fragment => fragment }), marked: { Marked: class { parse() { return ''; } } },
    './i18n': { t: text => text }, './markdown-emphasis': { markdownEmphasis: {} } });
  const opened = [];
  const article = load('src/features/files/MarkdownPreview.tsx').MarkdownPreview({ content: '', baseUrl: 'project-preview://grant/docs/readme.md', onOpenLink: target => opened.push(target) });
  const click = link => article.props.onClick({ target: { closest: selector => selector.startsWith('button') ? null : link }, preventDefault() {} });
  return { ...nodes, opened, click };
}

test('Markdown links, images and anchors with a lone percent sign work, and correct escapes are not encoded twice', t => {
  const view = render(t, ['100%.md', 'rate%25.md', 'my%20notes.md', '#100%'], ['100%.png', 'done%25.png', '../../outside%.png'], ['100%']);
  assert.deepEqual(view.a.slice(0, 3).map(link => [link.dataset.mdTarget, link.href]), [
    ['docs/100%.md', 'project-preview://grant/docs/100%25.md'],
    ['docs/rate%.md', 'project-preview://grant/docs/rate%25.md'],
    ['docs/my notes.md', 'project-preview://grant/docs/my%20notes.md'],
  ]);
  assert.deepEqual(view.img.map(image => image.src), ['project-preview://grant/docs/100%25.png', 'project-preview://grant/docs/done%25.png', 'project-preview://grant/outside%25.png']);
  const [anchor] = view.a.slice(3);
  assert.equal(anchor.removed, undefined); assert.equal(anchor.dataset.mdFragment, '100%');
  let scrolled = false; view.headings[0].scrollIntoView = () => { scrolled = true; };
  view.click(anchor); assert.equal(scrolled, true, 'the anchor finds the heading named 100%');
  view.click(view.a[0]); assert.deepEqual(view.opened, ['docs/100%.md']);
});

test('preview resources decode a lone percent sign as itself and still refuse escapes out of the project', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'files-percent-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const project = { id: 'p', path: path.join(directory, 'project') };
  await fs.mkdir(path.join(project.path, 'docs'), { recursive: true });
  await fs.writeFile(path.join(project.path, 'docs', '100%.png'), 'png');
  await fs.writeFile(path.join(directory, 'secret.png'), 'png');
  const resources = new PreviewResources();
  const view = resources.open(project, 'docs/page.html', 'html');
  const real = await fs.realpath(path.join(project.path, 'docs', '100%.png'));
  assert.equal((await resources.resolve(view.url.replace('page.html', '100%.png'))).path, real);
  assert.equal((await resources.resolve(view.url.replace('page.html', '100%25.png'))).path, real);
  for (const escape of ['%2e%2e/%2e%2e/secret.png', '..%2f..%2fsecret.png', '%%2e%2e/..%2f..%2fsecret.png']) {
    await assert.rejects(resources.resolve(view.url.replace('page.html', escape)), escape);
  }
});
