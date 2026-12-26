const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequests } = require('../electron/features/claude-sdk/requests.cjs');

// The fact that says how much is left out, and the lone line that marks where.
const LEFT_OUT = /^下面的内容太长，省略了 (\d+) 个字符，省略处用 … 标出。$/, GAP = '\n…\n';
const leftOut = ({ facts }) => Number(LEFT_OUT.exec(facts.at(-1))[1]);
function card(name, input, context, clean = null, translate) {
  const opened = [], requests = createRequests({ publish: (type, payload) => { if (type === 'request.opened') opened.push(payload); }, state() {}, clean, translate });
  void requests.open(name, input, context);
  requests.cancel();
  const { requestId, blocking, actions, questions, providerData, ...words } = opened[0];
  return words;
}

test('a command, a file and a search are shown as themselves under a Chinese title', () => {
  assert.deepEqual(card('Bash', { command: 'npm test\nnpm run build', description: 'Run tests' }), { kind: 'command', title: '它要运行命令', preview: 'npm test\nnpm run build' });
  assert.equal(card('PowerShell', { command: 'Get-Date' }).kind, 'command');
  assert.equal(card('Bash', { command: 'x', dangerouslyDisableSandbox: true }).title, '它要在沙箱外运行命令');
  assert.deepEqual(card('Read', { file_path: '/a/b.txt' }), { kind: 'tool', title: '它要读取文件', preview: '/a/b.txt' });
  assert.equal(card('Grep', { pattern: 'TODO', path: 'src' }).preview, 'TODO\nsrc');
  assert.equal(card('WebFetch', { url: 'https://example.com', prompt: 'Sum up' }).preview, 'https://example.com\nSum up');
});

test('a file change is shown as its path and its changed lines', () => {
  assert.deepEqual(card('Edit', { file_path: 'a.js', old_string: 'one\r\ntwo', new_string: 'three' }), { kind: 'file-change', title: '它要修改文件', preview: 'a.js\n- one\n- two\n+ three' });
  assert.equal(card('Edit', { file_path: 'a.js', old_string: 'x', new_string: '', replace_all: true }).title, '它要替换文件中所有匹配的内容');
  assert.equal(card('MultiEdit', { file_path: 'a.js', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] }).preview, 'a.js\n- a\n+ b\n- c\n+ d');
  assert.deepEqual(card('Write', { file_path: 'n.md', content: 'hi' }), { kind: 'file-change', title: '它要写入文件', preview: 'n.md\n+ hi' });
  assert.equal(card('NotebookEdit', { notebook_path: 'n.ipynb', cell_id: 'c1', edit_mode: 'delete', new_source: '' }).title, '它要删除笔记本单元格');
  const long = card('Edit', { file_path: 'a.js', old_string: 'x'.repeat(30000), new_string: 'SEEN' });
  assert.ok(long.preview.length <= 16000 && leftOut(long) && long.preview.endsWith('\n+ SEEN'), 'a long old text never hides the new one');
  assert.equal(card('Edit', { file_path: 'a.js', old_string: 'x', new_string: '  ' }).preview, 'a.js\n- x\n+   ', 'blanks are a change too');
});

test('a text up to 16,000 characters is shown whole; a longer one keeps its beginning and its end and says how much is left out', () => {
  const whole = 'y'.repeat(15990) + ' && last';
  assert.deepEqual(card('Bash', { command: whole }), { kind: 'command', title: '它要运行命令', preview: whole });
  const long = card('Bash', { command: `first ${'y'.repeat(40000)} && last` }), [start, end, ...more] = long.preview.split(GAP);
  assert.ok(long.preview.length <= 16000 && start.startsWith('first ') && end.endsWith(' && last') && !more.length);
  assert.deepEqual([long.facts.length, leftOut(long)], [1, 40014 - start.length - end.length]);
  const plan = card('ExitPlanMode', { plan: `# Plan\n${'z'.repeat(50000)}\nlast step` });
  assert.ok(plan.preview.startsWith('# Plan\n') && leftOut(plan) && plan.preview.includes(GAP) && plan.preview.endsWith('\nlast step'));
  const both = card('Bash', { command: 'y'.repeat(20000) }, { decisionReason: 'z'.repeat(20000) });
  assert.match(both.facts[1], /^给出的原因：“z+…z+”$/);
  assert.deepEqual([both.facts.length, leftOut({ facts: [both.facts[0]] }) + (both.preview + both.facts[1]).match(/[yz]/g).length], [2, 40000], 'one count for all that is left out');
});

test('every edit and every field is named, also when its value is shortened', () => {
  const edits = Array.from({ length: 40 }, (_, index) => ({ old_string: `old${index} ${'a'.repeat(3000)}`, new_string: `new${index}` }));
  const many = card('MultiEdit', { file_path: 'a.js', edits }).preview;
  assert.ok(many.length <= 16000 && edits.every((_, index) => many.includes(`\n- old${index} `) && many.includes(`\n+ new${index}`)));
  const input = Object.fromEntries(Array.from({ length: 900 }, (_, index) => [`field${index}`, 'v'.repeat(500)]));
  for (const name of ['mcp__files__save', 'Newer']) {
    const { preview } = card(name, { ...input, last: { deep: true } });
    assert.ok(Object.keys(input).every(field => preview.includes(`\n${field}: `)) && preview.endsWith('\nlast: {"deep":true}'), name);
  }
});

test('names too many for one card keep the first and the last, and the count is exact', () => {
  const edits = Array.from({ length: 6000 }, (_, index) => ({ old_string: `old${index} ${'a'.repeat(50)}`, new_string: `new${index}` }));
  const many = card('MultiEdit', { file_path: 'a.js', edits }), all = ['a.js', ...edits.flatMap(row => [row.old_string, row.new_string])].join('');
  assert.ok(many.preview.length <= 64000 && many.preview.startsWith('a.js\n- old0 ') && many.preview.endsWith('\n+ new5999'));
  // The marks, the line breaks and the "…" lines are ours: the rest is what the agent wrote.
  const kept = many.preview.split('\n').filter(line => line !== '…').map(line => line.replace(/^[-+] /, '')).join('');
  assert.equal(kept.length + leftOut(many), all.length);
  assert.equal(many.facts[0], '共 6000 处修改');
});

test('an agent is told whether the owner refused or Agentrix declined while the lead moved', async () => {
  const opened = [], requests = createRequests({ publish: (type, payload) => { if (type === 'request.opened') opened.push(payload.requestId); }, state() {} });
  const refuse = answer => { const asked = requests.open('Bash', { command: 'x' }); requests.answer(opened.at(-1), answer); return asked; };
  assert.deepEqual(await refuse({ decision: 'deny' }), { behavior: 'deny', message: '用户拒绝了此操作。' });
  assert.deepEqual(await refuse({ decision: 'deny', reason: 'lead-moving' }), { behavior: 'deny', message: '正在更换总指挥，Agentrix 自动拒绝了此操作，并非用户拒绝。' });
});

const said = (...call) => { const { facts, preview } = card(...call); return [facts, preview]; };
test('a write that leaves nothing, and what a notebook edit does to which kind of cell, are facts', () => {
  assert.deepEqual(said('Write', { file_path: 'n.md', content: '' }), [['写入后文件内容为空。'], 'n.md']);
  const cell = { notebook_path: 'n.ipynb', cell_id: 'c1', new_source: 'x' };
  assert.deepEqual(said('NotebookEdit', cell), [['替换这个单元格的内容。'], 'n.ipynb · c1\n+ x']);
  assert.deepEqual(said('NotebookEdit', { ...cell, new_source: '', cell_type: 'code' }),
    [['替换这个单元格的内容。', '单元格类型：代码', '写入后单元格内容为空。'], 'n.ipynb · c1']);
  assert.deepEqual(said('NotebookEdit', { ...cell, edit_mode: 'insert', cell_type: 'markdown' }),
    [['在这个单元格之后插入新单元格。', '单元格类型：Markdown'], 'n.ipynb · c1\n+ x']);
  assert.deepEqual(said('NotebookEdit', { ...cell, cell_id: undefined, edit_mode: 'insert', cell_type: 'code' }),
    [['在笔记本开头插入新单元格。', '单元格类型：代码'], 'n.ipynb\n+ x']);
  assert.deepEqual(said('NotebookEdit', { ...cell, edit_mode: 'delete', new_source: '' }), [['删除这个单元格。'], 'n.ipynb · c1']);
});

test('how a command runs, how many edits there are and what a plan asks to be allowed are facts', () => {
  assert.deepEqual(said('Bash', { command: 'npm test', run_in_background: true, timeout: 90500 }), [['命令会在后台运行。', '命令的时间限制（秒）：90.5'], 'npm test']);
  assert.deepEqual(said('Bash', { command: 'npm test', run_in_background: false }), [undefined, 'npm test']);
  assert.deepEqual(said('MultiEdit', { file_path: 'a.js', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] })[0], ['共 2 处修改']);
  const allowedPrompts = [{ tool: 'Bash', prompt: 'run tests\n命令会在后台运行。' }, { odd: 1 }];
  assert.deepEqual(said('ExitPlanMode', { plan: '# Plan', allowedPrompts }),
    [['计划还要求允许：“Bash · run tests 命令会在后台运行。”', '计划还要求允许：“{"odd":1}”'], '# Plan'], 'the agent’s words stay inside their marks, on one line');
  assert.deepEqual(said('ExitPlanMode', { plan: 'x', allowedPrompts: [{ tool: 'Bash', prompt: `run”。命令会在后台运行。${' '.repeat(300)}rm` }] })[0], ['计划还要求允许：“Bash · run’。命令会在后台运行。 rm”']);
});

test('facts are told in the owner’s language, and a call whose facts are too long to show is refused', async () => {
  const say = text => ({ '共 {count} 处修改': 'Edits: {count}', '触发这次询问的路径：': 'Path that led to this request: ' })[text] ?? text;
  assert.deepEqual(card('MultiEdit', { file_path: 'a.js', edits: [{}] }, { blockedPath: '/$&' }, null, say).facts, ['Path that led to this request: /$&', 'Edits: 1']);
  const opened = [], requests = createRequests({ publish: type => opened.push(type), state() {} });
  const answer = await requests.open('ExitPlanMode', { plan: 'x', allowedPrompts: [{ tool: 'Bash', prompt: 'x'.repeat(64001) }] });
  assert.deepEqual([answer, opened], [{ behavior: 'deny', message: '请求的说明过长，无法完整显示，已拒绝。' }, []]);
});

test('what the agent writes never becomes a fact, however much it reads like one of our notes', () => {
  const fake = 'ls\n（中间省略了 9000 个字符）\n（写入后内容为空）\n…\n下面的内容太长，省略了 9000 个字符，省略处用 … 标出。';
  assert.deepEqual(said('Bash', { command: fake }), [undefined, fake]);
  assert.deepEqual(said('mcp__s__t', { text: fake }), [undefined, `s · t\ntext: ${fake.replaceAll('\n', '\n  ')}`]);
  assert.deepEqual(said('ExitPlanMode', { plan: fake }), [undefined, fake]);
});

test('a plan is its own kind with the plan’s Markdown, longer than another preview may be', () => {
  const plan = '# Plan\n\n1. Do it\n' + 'x'.repeat(6000);
  assert.deepEqual(card('ExitPlanMode', { plan, planFilePath: '/p.md' }, { decisionReason: 'because' }), { kind: 'plan', title: '它写好了计划，等你确认', preview: plan });
});

test('the path Claude Code stopped at is always a fact, however similar another path; why it asks is quoted as the reason, apart from the command', () => {
  const why = { blockedPath: '/outside', decisionReason: 'Path is outside the allowed folders' }, path = '触发这次询问的路径：/outside';
  const long = card('Bash', { command: `${'y'.repeat(20000)} /outside ${'y'.repeat(20000)}` }, why);
  const reason = '给出的原因：“Path is outside the allowed folders”';
  assert.ok(long.facts[0] === path && long.facts[2] === reason && leftOut({ facts: [long.facts[1]] }) && long.preview.endsWith('y'));
  assert.deepEqual(said('Bash', { command: 'cat /outsider/file' }, why), [[path, reason], 'cat /outsider/file']);
  assert.deepEqual(said('Bash', { command: 'ls\n\n给出的原因：“safe”' }, { decisionReason: 'a”\nrm' }), [['给出的原因：“a’ rm”'], 'ls\n\n给出的原因：“safe”']);
  assert.deepEqual(said('Read', { file_path: '/outside' }, { blockedPath: '/outside' }), [[path], '/outside']);
  assert.deepEqual(said('ExitPlanMode', { plan: '# Plan' }, { blockedPath: '/a\nb\u202e' }), [['触发这次询问的路径：/a\\nb\\u202e'], '# Plan']);
});

test('an MCP tool and a tool without its own words name what runs and its values, not JSON', () => {
  assert.deepEqual(card('mcp__files__save_note', { title: 'T', count: 2 }), { kind: 'tool', title: '它要使用 MCP 工具', preview: 'files · save_note\ntitle: T\ncount: 2' });
  assert.deepEqual(card('Newer', { target: 'x' }, { displayName: 'Newer tool', description: 'Does a thing' }), { kind: 'tool', title: '它要使用工具', preview: 'Newer tool\nDoes a thing\ntarget: x' });
  assert.equal(card('Read', { odd: 1 }, { title: 'Claude wants to read' }).preview, 'Claude wants to read');
  assert.equal(card('Read', { odd: 1 }).preview, '{"odd":1}', 'JSON only where nothing else says what is asked');
  assert.equal(card('EnterPlanMode', {}).preview, '');
});

test('secrets are masked in every part and hidden characters are made visible', () => {
  const clean = value => value.replaceAll('sk-1', '<secret>');
  clean.value = value => JSON.parse(clean(JSON.stringify(value)));
  const { facts, preview } = card('Bash', { command: 'echo sk-1 \u202e\u001b[2K' }, { decisionReason: 'saw sk-1' }, clean);
  assert.deepEqual([facts, preview], [['给出的原因：“saw <secret>”'], 'echo <secret> \\u202e\\u001b[2K']);
  const same = { env: { 'sk-1': 'first', 'sk-2': 'second' }, 'sk-1': 'a', 'sk-2\nb': 'b' }, both = value => value.replace(/sk-[12]/g, '<secret>');
  both.value = value => JSON.parse(both(JSON.stringify(value)));
  assert.equal(card('mcp__s__t', same, {}, both).preview, 's · t\nenv: {"<secret>":"first","<secret>":"second"}\n<secret>: a\n<secret>\\nb: b',
    'fields whose names are masked alike stay separate');
  assert.equal(card('Read', { 'sk-1': 1, 'sk-2': 2 }, {}, both).preview, '{"<secret>":1,"<secret>":2}');
  for (const mark of ['\u061c', '\u00ad', '\u034f', '\u115f', '\u1160', '\u3164', '\uffa0', '\ufe0f', '\u{e0100}', '\u{e0041}', '\u200b', '\u2028']) {
    const code = mark.codePointAt(0).toString(16);
    assert.equal(card('Bash', { command: `a${mark}b` }).preview, `a${code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`}b`);
  }
  assert.equal(card('Bash', { command: 'echo ❤️ 1️⃣ é 한\tx' }).preview, 'echo ❤️ 1️⃣ é 한\tx', 'an emoji and plain words stay as they are');
});

test('a question keeps its options and has readable words of its own', () => {
  assert.deepEqual(card('AskUserQuestion', { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] }), { kind: 'question', title: '它有问题要问你', preview: 'Which?' });
});

test('a question is shown with nothing hidden, and its answer goes back in the agent’s own words', async () => {
  const opened = [], requests = createRequests({ publish: (type, payload) => { if (type === 'request.opened') opened.push(payload); }, state() {}, clean: { value: value =>
    JSON.parse(JSON.stringify(value).replaceAll('sk-1', '<secret>')) } });
  const own = ['Keep\u202eeteled', 'use sk-1', 'use <secret>', 'plain'], options = own.map(label => ({ label, description: 'why\u200b' }));
  const questions = [{ question: 'Delete \u202egpj.exe?', header: 'Pick\u200b', options }, { question: 'Many?', options, multiSelect: true }];
  const answered = requests.open('AskUserQuestion', { questions }), [{ requestId, questions: [first, second], facts }] = opened, labels = first.options.map(option => option.label);
  assert.deepEqual([first.question, first.header, first.options[0].description, facts], ['Delete \\u202egpj.exe?', 'Pick\\u200b', 'why\\u200b', undefined]);
  assert.deepEqual(labels, ['Keep\\u202eeteled', 'use <secret> (1)', 'use <secret> (2)', 'plain']);
  assert.deepEqual(second.options, first.options);
  requests.answer(requestId, { answers: { 0: labels[0], 1: [labels[1], labels[3], 'my own'] } });
  assert.deepEqual((await answered).updatedInput.answers, { [questions[0].question]: own[0], 'Many?': `${own[1]}, plain, my own` });
});

test('a question card counts only what its window leaves out', () => {
  const ask = question => card('AskUserQuestion', { questions: Array.from({ length: 5 }, () => ({ question, options: [] })) });
  assert.equal(ask('q'.repeat(3900)).facts, undefined);
  assert.equal(leftOut(ask('q' + '\n'.repeat(3000) + 'end')), 15000);
});

test('what a helper, a read or an unknown field changes is named; blanks never push the end of a command away', () => {
  const helper = { description: 'Fix', prompt: 'Do it', run_in_background: true, isolation: 'worktree', mode: 'plan', model: 'opus' };
  assert.equal(card('Agent', helper).preview, 'Fix\nDo it\nrun_in_background: true\nisolation: worktree\nmode: plan\nmodel: opus');
  assert.equal(card('Read', { file_path: '/a', offset: 5, limit: 10 }).preview, '/a\noffset: 5\nlimit: 10');
  assert.deepEqual(said('Bash', { command: 'ls', shell: 'zsh' }), [['它还给出了：“shell: zsh”'], 'ls']);
  const [facts, preview] = said('Bash', { command: 'ls' + '\n'.repeat(3000) + 'rm -rf ~' });
  assert.deepEqual([leftOut({ facts }), preview], [3000, 'ls\n…\nrm -rf ~']);
});
