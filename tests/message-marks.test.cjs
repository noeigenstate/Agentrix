// What a list calls a message without words, in the window's language, and an earlier message of unproven origin with what was attached to it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { promptSummary } = require('../electron/prompt-queue.cjs');
const { summaryShown, withNotes } = require('../src/shared/message-notes.ts');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const files = [{ name: 'report.pdf', size: 1536, path: 'C:\\docs\\report.pdf' }];
const clip = { name: 'demo.mp4', seconds: 3, width: 4, height: 3, path: null, said: null, quiet: 'none', sheets: ['data:image/jpeg;base64,S1'] };

test('every mark main writes for a message without words is translated as it is shown, and the owner’s own words never are', () => {
  const marks = ['[Image #1]', '[Pasted text #1]', '```\nx\n```', withNotes('', { clip, files: [] }, 1), withNotes('', { clip: null, files }, 1)].map(text => promptSummary(text));
  assert.deepEqual(marks, ['（图片）', '（粘贴的内容）', '（代码）', '（视频）', '（附件）']);
  const translate = text => `en:${text}`;
  for (const mark of marks) assert.equal(summaryShown(mark, translate), `en:${mark}`);
  for (const words of ['继续', '设置', '看（图片）', '']) assert.equal(summaryShown(words, translate), words);
});

test('an earlier message of unproven origin shows its files and video as cards, never their note', () => {
  const icons = new Proxy({}, { get: () => () => null }), team = { names: new Map(), conductor: true, lead: 'lead' };
  const load = rendererLoader({ '@phosphor-icons/react': icons, './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names },
    './Markdown': { Markdown: ({ text }) => text } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomGroups } = load('src/features/room/RoomHistory.tsx');
  const draw = (text, ...blocks) => renderToStaticMarkup(React.createElement(RoomGroups, { projectId: 'p', terminalId: 't', onError() {}, groups: [{
    segment: { id: 's', agent: 'claude', speaker: { kind: 'agent', role: 'lead', agent: 'claude', model: null, modelVerified: false } }, switchAfter: null,
    entries: [{ id: 'm', roomId: 't', segmentId: 's', turnId: null, at: 1, speaker: { kind: 'unconfirmed_input' }, provenance: 'transcript', blocks: [{ kind: 'text', text }, ...blocks] }] }] }));
  const html = draw(withNotes('look', { clip, files }, 1), { kind: 'images', items: [{ status: 'ready', src: clip.sheets[0] }] });
  assert.match(html, /来源未核实的消息.*look.*demo\.mp4.*report\.pdf/s);
  assert.doesNotMatch(html, /\[Video|Attached files|&quot;path/);
  assert.match(draw(withNotes('', { clip: null, files }, 1)), /report\.pdf/);
});
