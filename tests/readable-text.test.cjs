const { test } = require('node:test');
const assert = require('node:assert/strict');
const { oneLine, cutMiddle, fieldsOf, changeRow, fit, quoted, statementsOf } = require('../electron/shared/readable-text.cjs');
const agents = { claude: require('../electron/features/claude-sdk/requests.cjs'), agy: require('../electron/features/agy-acp/requests.cjs'), codex: require('../electron/features/codex-app-server/requests.cjs') };

test('hidden characters are written out; line breaks, tabs and an emoji’s own colour mark stay', () => {
  const visible = text => cutMiddle(text, Infinity).text;
  assert.equal(visible('a\r\nb\tc\u202ed\u200b\u{e0041}\rz'), 'a\nb\tc\\u202ed\\u200b\\u{e0041}\\u000dz');
  assert.equal(visible('\u2764\ufe0f 1\ufe0f\u20e3 a\ufe0f'), '\u2764\ufe0f 1\ufe0f\u20e3 a\\ufe0f');
});

test('a text of one line stays one line, whatever breaks it holds', () => {
  assert.equal(oneLine('/a\nb\r\nc\td\u2028e\u202e'), '/a\\nb\\u000d\\nc\\td\\u2028e\\u202e');
});

test('a text over its limit keeps both ends around a lone … line and tells how much is left out', () => {
  assert.deepEqual(cutMiddle('x'.repeat(100), 100), { text: 'x'.repeat(100), left: 0 });
  assert.deepEqual(cutMiddle('START' + 'x'.repeat(200) + 'END', 23), { text: 'STARTxxxxx\n…\nxxxxxxxEND', left: 188 });
  const pairs = cutMiddle('\u{1f600}'.repeat(50), 14);
  assert.deepEqual(pairs, { text: '\u{1f600}\u{1f600}\n…\n\u{1f600}\u{1f600}', left: 92 }, 'no half of a character is left at the cut');
});

test('a cut in marked rows gives the row after it its mark, once, wherever the cut falls', () => {
  const text = Array.from({ length: 40 }, (_, index) => 'row' + (index + 10)).join('\n'), marked = text.replaceAll('\n', '\n- ');
  for (let limit = 40; limit < 60; limit++) {
    const cut = cutMiddle(text, limit, '- '), [start, end] = cut.text.split('\n…\n- ');
    assert.ok(cut.text.length <= limit && !end.startsWith('- ') && marked.startsWith(start) && marked.endsWith(end), cut.text);
    assert.equal(cut.left, text.length - (start + end).replaceAll('\n- ', '\n').length, 'our own marks are not counted');
  }
});

test('fields are named on one line, their further lines stand inside them, and a lone text stays as it was written', () => {
  const clean = text => text.replaceAll('key', '<secret>').replace(/^(pin: ).+/, '$1<secret>');
  assert.equal(fit(fieldsOf({ 'a\nb': 1, text: 'x\r\nforce: no', deep: { key: ['key"', null] }, pin: 12 }, clean), 1000).text,
    'a\\nb: 1\ntext: x\n  force: no\ndeep: {"<secret>":["<secret>\\"",null]}\npin: <secret>');
  assert.equal(fit(['one\ntwo', changeRow('+ ', 'x\ny\n')], 1000).text, 'one\n  two\n+ x\n+ y');
  assert.deepEqual([fit(['one\ntwo'], 1000), fit([], 1000)], [{ text: 'one\ntwo', left: 0 }, { text: '', left: 0 }]);
});

test('over 10 blank lines or 200 blanks become a …, all of them counted; ordinary blanks and indentation stay', () => {
  const whole = text => cutMiddle(text, Infinity);
  for (const text of ['a' + '\n'.repeat(11) + 'b', `if x:\n${' '.repeat(200)}y\n\t\tz\u00a0`]) assert.deepEqual(whole(text), { text, left: 0 });
  assert.deepEqual(whole('ls' + '\n'.repeat(3000) + '  rm -rf ~'), { text: 'ls\n…\n  rm -rf ~', left: 3000 });
  assert.deepEqual(whole('a' + '\n \u3000\t'.repeat(12) + '\nb'), { text: 'a\n…\nb', left: 49 });
  assert.deepEqual(whole('\r\n'.repeat(12) + 'b'), { text: '…\nb', left: 24 });
  assert.deepEqual(whole(`a${' '.repeat(201)}b`), { text: 'a…b', left: 201 });
  assert.deepEqual(fit([changeRow('+ ', `a${'\n'.repeat(12)}b`), [`n${' '.repeat(300)}: `, 'x']], 1000), { text: '+ a\n…\n+ b\nn…: x', left: 312 });
});

test('a text of over 400 lines keeps its first and last 200 around one …, the rest counted', () => {
  const rows = (from, to) => Array.from({ length: to - from }, (_, index) => 'r' + (from + index)).join('\n'), whole = (text, mark) => cutMiddle(text, Infinity, mark);
  for (const text of [rows(0, 400), rows(0, 400) + '\n']) assert.deepEqual(whole(text), { text, left: 0 });
  assert.deepEqual(whole(rows(0, 401)), { text: rows(0, 200) + '\n…\n' + rows(201, 401), left: 6 });
  assert.deepEqual(whole(rows(0, 1000).replaceAll('\n', '\r\n'), '- '),
    { text: (rows(0, 200) + '\n…\n' + rows(800, 1000)).replaceAll('\n', '\n- ').replace('- …', '…'), left: rows(200, 800).length + 601 + 2 });
  const padded = 'ls\n' + ('\n'.repeat(10) + '#\n').repeat(300) + 'rm -rf ~', { text, left } = whole(padded);
  assert.ok(text.split('\n').length === 401 && text.endsWith('\nrm -rf ~') && text.replace('\n…\n', '').length + left === padded.length);
  const both = cutMiddle(rows(0, 1000), 100), [start, end, ...more] = both.text.split('\n…\n');
  assert.ok(!more.length && start.startsWith('r0\n') && end.endsWith('\nr999') && start.length + end.length + both.left === rows(0, 1000).length);
});

test('what is left out is counted in the characters that were written, and no cut splits a written-out one', () => {
  for (let limit = 60; limit < 72; limit++) {
    const { text, left } = cutMiddle('\u200b'.repeat(500), limit), kept = text.split('\n…\n').map(half => half.match(/^(\\u200b)+$/)[0].length / 6);
    assert.equal(left, 500 - kept[0] - kept[1]);
  }
});

test('an agent’s words in a statement stay on one line inside their marks, and a statement’s own blanks count too', () => {
  assert.equal(quoted('', 'a„b‟c＂d').text, '“a‘b‘c’d”');
  assert.deepEqual(quoted('A: ', ' x”。\n\n  B。“\u202e '), { text: 'A: “x’。 B。‘\\u202e”', left: 0 });
  assert.deepEqual(statementsOf([null, `/a${' '.repeat(300)}/b`, quoted('A: ', 'y'.repeat(50), 11)], 5, text => text),
    ['/a…/b', 'A: “yyyyy…yyyyy”', '下面的内容太长，省略了 345 个字符，省略处用 … 标出。']);
  assert.deepEqual(statementsOf(['/a'], 5, text => text, quoted('A: ', 'y'.repeat(50), 11)),
    ['/a', '下面的内容太长，省略了 45 个字符，省略处用 … 标出。', 'A: “yyyyy…yyyyy”'], 'the agent’s reason stands last, and its own cut is counted before it');
  assert.equal(statementsOf(['x'.repeat(64001)], 0, text => text), null);
});

// The same call as each agent asks for it; what its card shows.
function cards() {
  const shown = [], publish = (type, payload) => { if (type === 'request.opened') shown.push(payload); }, rpc = { respond() {}, reject() {} };
  const claude = agents.claude.createRequests({ publish, state() {} }), codex = agents.codex.createRequests(rpc, { publish, binding: {} }, () => {});
  const agy = agents.agy.createRequests({ spec: { owner: 'gui', permissions: 'ask' }, rpc, events: { publish }, providerSessionId: () => 's', active: () => true, setState() {} });
  return {
    claude: (name, input) => { void claude.open(name, input); return shown.at(-1); },
    agy: (name, rawInput) => { agy.open({ id: 1, method: 'session/request_permission', params: { sessionId: 's', options: [], toolCall: { toolCallId: 'c', name, rawInput } } }); return shown.at(-1); },
    codex: tool_params => { codex.open({ id: 1, method: 'mcpServer/elicitation/request', params: { mode: 'form', message: 'db · save', requestedSchema: { type: 'object' }, _meta: { tool_params } } }); return shown.at(-1); },
  };
}
test('the same call reads the same on every agent’s card', () => {
  const { claude, agy, codex } = cards();
  for (const input of [{ text: 'x\nforce: no', 'a\nb': { c: [1, 'd\ne'] } }, { long: 'line\n'.repeat(9000), other: 'v'.repeat(9000), last: true },
    Object.fromEntries(Array.from({ length: 9000 }, (_, index) => ['field' + index, 'v'.repeat(50)]))]) {
    const told = [claude('mcp__db__save', input), agy('call_mcp_tool', { ServerName: 'db', ToolName: 'save', Arguments: input })];
    assert.deepEqual([told[1].preview, told[1].facts], [told[0].preview, told[0].facts]);
    if (!told[0].facts) assert.equal(codex(input).preview, told[0].preview.replace('\n', '\n\n'));
  }
  assert.match(codex({ text: 'line\n'.repeat(9000), last: 1 }).preview, /^db · save\n\ntext: line\n {2}line\n[^]*\n…\n {2}[^]*\n {2}line\n {2}\nlast: 1$/);
  const path = 'a\n+ b.js', old_string = 'old\n'.repeat(9000), new_string = 'new\n'.repeat(9000);
  const change = claude('Edit', { file_path: path, old_string, new_string });
  assert.deepEqual([change.preview, change.facts], (({ preview, facts }) => [preview, facts])(agy('edit_file', { Path: path, Target: old_string, Replacement: new_string })));
  const lines = '#\n'.repeat(3000), cut = [claude('Bash', { command: lines }), agy('run_command', { CommandLine: lines }), codex({ lines })];
  for (const { facts, preview } of cut) assert.deepEqual([facts, preview.match(/#/g).length], [['下面的内容太长，省略了 5201 个字符，省略处用 … 标出。'], 400]);
  assert.match(change.preview, /^a\\n\+ b\.js\n(- .*\n)+…\n(- .*\n)+(\+ .*\n)+…\n(\+ .*\n)+\+ new$/);
  assert.equal(claude('Grep', { pattern: 'TODO\n/etc', path: 'src' }).preview, agy('grep_search', { Query: 'TODO\n/etc', SearchPath: 'src' }).preview);
  assert.deepEqual(claude('Bash', { command: 'a\nb', run_in_background: true }).facts, agy('run_command', { CommandLine: 'a\nb', IsDaemon: true }).facts);
});
