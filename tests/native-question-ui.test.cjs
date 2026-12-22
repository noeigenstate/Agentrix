const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

test('question and form cards and managed Claude UI are removed', () => {
  for (const file of ['ReadingChoice.tsx', 'ReadingQuestion.tsx', 'NativeApprovalCard.tsx', 'NativeQuestionCard.tsx', 'ManagedSession.tsx', 'native-question.css'])
    assert.equal(fs.existsSync(path.join(__dirname, '../src/features/reading', file)), false, file);
});
test('questions and options that read the same keep their own drafts and keys, and a multiple answer names each choice once', t => {
  const sent = [];
  stubGlobals(t, { window: { agentrix: { nativeSession: { answer: async (...args) => { sent.push(args[3]); return { ok: true, value: {} }; } } } } });
  const harness = hookHarness('src/features/native-session/NativeRequestCard.tsx', { '@phosphor-icons/react': { Check: () => null }, './i18n': { t: text => text } });
  t.after(() => harness.dispose());
  const deep = tree => elements(tree).flatMap(node => typeof node.type === 'function' ? deep(node.type(node.props)) : [node]);
  const drawn = questions => deep(harness.render('NativeRequestCard', { request: { id: 'r1', kind: 'question', title: '', preview: '', questions }, terminalId: 't1', sessionId: 'rs1' }).result);
  const twins = [{ question: 'Same?' }, { question: 'Same?' }], inputs = () => drawn(twins).filter(node => node.type === 'input');
  inputs()[0].props.onChange({ target: { value: 'one' } });
  assert.deepEqual(inputs().map(node => node.props.value), ['one', '']);
  const many = [{ id: 'q', question: 'Which?', multiSelect: true, options: ['a', 'a', 'b'] }], boxes = () => drawn(many).filter(node => node.props.role === 'checkbox');
  assert.equal(new Set(boxes().map(node => node.key)).size, 3);
  boxes()[2].props.onClick(); drawn(many).find(node => node.type === 'input').props.onChange({ target: { value: ' b ' } });
  drawn(many).find(node => node.props.children === '提交回答').props.onClick();
  assert.deepEqual(sent, [{ answers: { q: ['b'] } }]);
});

test('a result window taken off the list twice takes no other with it', t => {
  stubGlobals(t, { document: { body: {}, elementFromPoint: () => 'inside' } });
  const { showPanel, escapeFrom } = require('../src/features/native-session/panel-keys.ts');
  const panel = () => ({ current: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1, height: 1 }), contains: node => node === 'inside' } });
  const first = panel(), second = panel(), leaveFirst = showPanel(first), leaveSecond = showPanel(second);
  leaveSecond(); leaveSecond();
  assert.equal(escapeFrom(first, document.body), 'page'); leaveFirst();
});
