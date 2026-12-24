// Conversation style polish: overflow bounds, named nested containers, composited infinite animations, balanced settings hints, compact team cards,
// diagram height cap, and picture-mention acceptance check on .reading-outbox.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const SHEETS = [
  'src/features/reading/file-cards.css',
  'src/features/reading/reading-flow.css',
  'src/features/reading/reading.css',
  'src/features/reading/reading-quote.css',
  'src/features/reading/reading-motion.css',
  'src/features/reading/reading-marks.css',
  'src/features/native-session/native-panel.css',
  'src/features/settings/settings.css',
  'src/features/agents/seats-dialog.css',
];

test('file cards and quote thumbnails constrain width and wrap, and nested container queries match named containers', () => {
  assertRule(readCss('src/features/reading/file-cards.css'), '.file-card', { 'max-width': '100%' });

  const flow = readCss('src/features/reading/reading-flow.css');
  assertRule(flow, '.reading-scroll', { 'container-type': 'inline-size', 'container-name': 'reading-scroll' });

  const reading = readCss('src/features/reading/reading.css');
  assert.equal(reading.rule('.reading-step::before', '@container (max-width: 480px)'), undefined, 'rail rule does not match nested .reading-scroll');
  assert.deepEqual(reading.rule('.reading-step::before', '@container project-slot (max-width: 480px)'), { display: 'none' });

  const quote = readCss('src/features/reading/reading-quote.css');
  assertRule(quote, '.reply-quote-thumbs', { 'flex-wrap': 'wrap', 'max-width': '100%' });
  // The well hugs its words, so it is no container (that would leave it no width of its own); its narrow layout asks the conversation's width.
  assertRule(quote, '.reply-quote', { width: 'fit-content' });
  assert.equal(quote.declarations.some(({ property }) => property.startsWith('container')), false);
  assertRule(readCss('src/features/reading/reading-flow.css'), '.reading-scroll', { 'container-type': 'inline-size', 'container-name': 'reading-scroll' });
  assert.equal(quote.rule('.reply-quote-item.is-multi', '@container (max-width: 280px)'), undefined);
  assert.deepEqual(quote.rule('.reply-quote-item.is-multi', '@container reading-scroll (max-width: 320px)'), { 'flex-direction': 'column', gap: '0' });
  assert.deepEqual(quote.rule('.reply-quote-row.is-many', '@container reading-scroll (max-width: 320px)'), { 'flex-direction': 'column', 'align-items': 'stretch', gap: '8px' });
});

test('native-panel-shimmer and reading-mark-claude animate only transform/opacity and obey motion settings', () => {
  const panel = readCss('src/features/native-session/native-panel.css');
  assertRule(panel, '.native-panel-skeleton > i', { position: 'relative', overflow: 'hidden' });
  assert.equal(panel.rule('.native-panel-skeleton > i').animation, undefined);
  assert.match(panel.rule('.native-panel-skeleton > i::after').animation, /^native-panel-shimmer\b/);
  const shimmerProps = panel.declarations.filter(({ context }) => context[0] === '@keyframes native-panel-shimmer').map(({ property }) => property);
  assert.ok(shimmerProps.length > 0 && shimmerProps.every(prop => prop === 'transform' || prop === 'opacity'), shimmerProps.join(', '));
  assert.deepEqual(panel.blocks.filter(({ selector }) => selector.includes('data-motion')), [], 'uses shared styles.css motion stop');

  const reading = readCss('src/features/reading/reading.css');
  const mark = reading.rule('.reading-status.is-claude .reading-status-mark::before');
  assert.equal(mark.display, 'inline-block');
  assert.match(mark.animation, /^reading-mark-claude\b/);
  const claudeProps = reading.declarations.filter(({ context }) => context[0] === '@keyframes reading-mark-claude').map(({ property }) => property);
  assert.ok(claudeProps.length > 0 && claudeProps.every(prop => prop === 'transform' || prop === 'opacity'), claudeProps.join(', '));

  const motion = readCss('src/features/reading/reading-motion.css');
  const reduce = '@media (prefers-reduced-motion: reduce)';
  assert.deepEqual(motion.rule(':root[data-motion="off"] .reading-status.is-claude .reading-status-mark::before'), { animation: 'none' });
  assert.deepEqual(motion.rule(':root[data-motion="system"] .reading-status.is-claude .reading-status-mark::before', reduce), { animation: 'none' });
});

test('settings hints wrap with balance, team cards stay compact with a two-line duty, and diagrams cap at max(70vh, 760px)', () => {
  const settings = readCss('src/features/settings/settings.css');
  assertRule(settings, '.setting-row small', { 'text-wrap': 'balance' });
  assertRule(settings, '.theme-option-text small', { 'text-wrap': 'balance' });

  const seats = readCss('src/features/agents/seats-dialog.css');
  assertRule(seats, '.seats-team-duty', { '-webkit-line-clamp': '2' });
  assert.equal(seats.rule('.seats-team-card')['aspect-ratio'], undefined, 'a card is as high as its words');
  assert.equal(seats.rule('.seats-team-card.is-lead .seats-team-info'), undefined, 'the lead’s card has the same spacing as the others');

  const marks = readCss('src/features/reading/reading-marks.css');
  assertRule(marks, '.reading-code-doc.reading-diagram', { 'max-height': 'max(70vh, 760px)' });

  for (const file of SHEETS) {
    assert.deepEqual(readCss(file).declarations.filter(({ property }) => property === 'content-visibility'), [], `${file} adds no content-visibility`);
  }
});

function stubPictureMention({ reasonRepeat, overlayErrors }) {
  const waited = [], shots = [], sends = [];
  let boxValue = '', phase = 'compose';
  const loc = selector => ({
    filter: ({ hasText }) => loc(`${selector}[text*=${hasText}]`),
    getByRole: (_role, { name }) => loc(`${selector} button:${name}`),
    locator: sub => loc(`${selector} ${sub}`),
    async waitFor() { waited.push(selector); },
    async fill(value) { boxValue = value; },
    async click() {
      if (selector === '.reading-send') {
        sends.push({ text: boxValue, images: ['data:image/png;base64,' + 'A'.repeat(120)], targets: [{ seat: 'product' }] });
        boxValue = '';
        phase = sends.length === 1 ? 'refused' : sends.length === 2 ? 'undelivered' : 'sent';
      } else if (selector.includes('取回')) {
        boxValue = '请看这张截图里的按钮。';
        phase = 'compose';
      }
    },
    async scrollIntoViewIfNeeded() {},
    async inputValue() { return boxValue; },
    async innerText() {
      if (selector.includes('span:not(.reading-notice-text)')) return '发给 产品 · 1 张图片';
      if (selector.includes('.reading-notice-text')) return '请看这张截图里的按钮。';
      if (selector.includes('.reading-undelivered small')) return '未送达：这个角色收不了图片：当前使用的工具没有图片输入。';
      return '已送达';
    },
    async count() {
      if (selector === '.native-error, .error-toast') return overlayErrors;
      if (selector === '.reading-outbox li') return phase === 'refused' || phase === 'undelivered' ? 1 : 0;
      if (selector === '.reading-outbox') return phase === 'sent' ? 0 : 1;
      if (selector === '.reading-room-sent') return phase === 'refused' ? 0 : 1;
      if (selector.includes('重新发送')) return 0;
      if (selector.includes('.reading-attachments') || selector.includes('.reading-mention-target')) return phase === 'compose' ? 1 : 0;
      return 1;
    },
    async evaluate(fn) {
      if (selector.includes('.reading-user-image img')) return true;
      if (selector.includes('.reading-undelivered small')) return { actual: '#888', expected: '#888' };
      return undefined;
    },
  });
  const app = {
    async evaluate(fn, arg) {
      if (typeof arg === 'number') return sends.slice(arg);
      return sends.length;
    },
  };
  const page = {
    locator: loc,
    async evaluate(fn, arg) {
      if (typeof arg === 'string') {
        const previous = globalThis.document;
        globalThis.document = { body: { innerText: Array(reasonRepeat).fill(arg).join('\n') } };
        try { return fn(arg); } finally { globalThis.document = previous; }
      }
      if (Array.isArray(arg)) return { toast: { top: 400, bottom: 520 }, box: { top: 532, bottom: 580 }, height: 800 };
      return undefined;
    },
  };
  const shot = async (state, _target, fields, checks) => { shots.push({ state, fields, checks }); };
  return { app, page, shot, waited, shots };
}

test('picture-mention acceptance waits on .reading-outbox li, checks single refusal reason and forbids .native-error/.error-toast', async () => {
  const { views } = await import('../scripts/ui-acceptance-views.mjs');
  const { refusals } = await import('./fixtures/ui-acceptance.mjs');

  const ok = stubPictureMention({ reasonRepeat: 1, overlayErrors: 0 });
  await views['picture-mention'](ok);
  assert.ok(ok.waited.includes(`.reading-outbox li[text*=${refusals.thrown}]`), 'waits on .reading-outbox li');
  assert.ok(!ok.waited.some(selector => selector.includes('.native-error')), 'never waits on .native-error');
  const refused = ok.shots.find(row => row.state === 'refused');
  assert.ok(refused.fields.some(field => field.selector === '.reading-outbox .reading-notice-why'));
  assert.ok(refused.checks.every(item => item.pass), JSON.stringify(refused.checks));

  const bad = stubPictureMention({ reasonRepeat: 2, overlayErrors: 1 });
  await views['picture-mention'](bad);
  const failedNames = bad.shots.find(row => row.state === 'refused').checks.filter(item => !item.pass).map(item => item.name);
  assert.equal(failedNames.length, 2, JSON.stringify(failedNames));
});
