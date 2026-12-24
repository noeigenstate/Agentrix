const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');
const { splitAnswer, asksByReply } = require('../src/features/reading/answer-parts.ts');

const ask = (id, text) => ({ id, text, at: 1, inserted: false });
const asks = [ask('u1', '界面保持现状'), ask('u2', '给我一张\n流程图，越细越好'), ask('u3', '当前项目的逻辑流程')];
const read = (text, list = asks, growing) => splitAnswer(text, list, growing).map(part => [part.ask?.id ?? null, part.text]);

test('an answer is cut where it quotes one of the owner’s messages, whole or its beginning, however spaced, with 我： before it or … after it', () => {
  assert.deepEqual(read('先说一句。\n\n> 界面保持现状\n\n没有动。\n\n- 一条\n\n> 我：给我一张 流程图…\n\n画好了。\r\n\r\n> 你: 当前项目的逻辑流程\n\n分三步。'),
    [[null, '先说一句。'], ['u1', '没有动。\n\n- 一条'], ['u2', '画好了。'], ['u3', '分三步。']]);
  assert.deepEqual(read('> 给我一张\n> 流程图...\n画好了。'), [['u2', '画好了。']], 'a quote of two lines, with its answer right under it');
  assert.deepEqual(read('> 界面保持现状\n\n> 当前项目\n\n一起答。'), [['u1', ''], ['u3', '一起答。']]);
  assert.deepEqual(read('> 好的，继续\n\n行。', [ask('q', '> **前端**：\n> 用主色\n\n好的，继续')]), [['q', '行。']], 'the quote a message carried is not its words');
  assert.deepEqual(read('> 继续\n\n一。\n\n> 继续\n\n二。', [ask('a', '继续'), ask('b', '继续')]), [['a', '一。'], ['b', '二。']]);
  assert.deepEqual(read('> 继续\n\n一。', [ask('a', '继续画图'), ask('b', '继续')]), [['b', '一。']], 'the whole message comes before the beginning of another');
});

test('a quote may leave out the words before its message’s point and, at a …, those between, and write its marks another way', () => {
  const list = [ask('a', '先别急着答完：帮我用命令行等 15 秒（用 Start-Sleep），顺便看看这个空文件夹里有没有文件，然后告诉我。'),
    ask('b', '对了顺便问一句，我刚在笔记里看到 "npm test" 这四个字，它一般是什么意思？不用跑任何测试。'), ask('c', '还有个小问题：煮鸡蛋一般水开后几分钟能熟成溏心蛋？')];
  const text = '> 帮我用命令行等 15 秒……看看这个空文件夹里有没有文件\n\n不是空的。\n\n> 我刚在笔记里看到“`npm test`”这四个字，它一般是什么意思？\n\n运行测试。\n\n> 煮鸡蛋一般水开后几分钟能熟成溏心蛋?\n\n6 分钟。';
  assert.deepEqual(read(text, list), [['a', '不是空的。'], ['b', '运行测试。'], ['c', '6 分钟。']]);
  assert.deepEqual(read('> 保持现状\n\n好。'), [['u1', '好。']], 'half of a short message is enough');
  assert.deepEqual(read('> 继续画图\n\n好。', [ask('a', '先别停，继续画图吧'), ask('b', '继续画图')]), [['b', '好。']], 'the whole message comes first');
  const drawn = [];
  for (let end = 1; end <= text.length; end++) drawn.push(read(text.slice(0, end), list, true));
  assert.ok(drawn.every(parts => parts.every(([, words]) => !words.includes('>'))), 'no quote of a message is drawn as another quote first');
});

test('any other quote stays in the words, which are untouched: other words, more than the message, an empty one, one in code or in a list', () => {
  for (const text of ['> 别的话\r\n\r\n好。', '> 界面保持现状，还有别的\n\n好。', '> 现状\n\n好。', '> 现状……界面保持\n\n好。', '> …\n\n好。', '>\n\n好。', '```\n> 界面保持现状\n```\n\n好。',
    '- 一条\n  > 界面保持现状', '    > 界面保持现状', '没有引用。', '']) assert.deepEqual(read(text), [[null, text]], text);
  assert.deepEqual(read('> 界面保持现状\n\n好。', []), [[null, '> 界面保持现状\n\n好。']]);
  assert.deepEqual(read('> 界面保持现状\n\n好。\n\n> 别的话\n\n完。'), [['u1', '好。\n\n> 别的话\n\n完。']]);
});

test('a message of marks alone, or of nothing but a quoted line, is found by the words it has', () => {
  assert.deepEqual(read('> ？\n\n在做。\n\n> 👍\n\n好。', [ask('a', '？'), ask('b', '👍')]), [['a', '在做。'], ['b', '好。']]);
  assert.deepEqual(read('> ！\n\n好。', [ask('a', '？')]), [[null, '> ！\n\n好。']]);
  assert.deepEqual(read('> 界面保持现状\n\n没有动。', [ask('a', '> 界面保持现状')]), [['a', '没有动。']]);
  assert.deepEqual(read('> 用主色\n\n好。', [ask('a', '> **前端**：\n> 用主色')]), [[null, '> 用主色\n\n好。']], 'a quote that names who said it is not the owner’s words');
});

test('a message quoted a second time by another of its questions keeps that question in the words: never the whole message drawn twice', () => {
  const list = [ask('a', '第一，把按钮改成蓝色。第二，加一个搜索框。')];
  const text = '> 把按钮改成蓝色\n\n改好了。\n\n> 加一个搜索框\n\n加好了。', parts = [['a', '改好了。\n\n> 加一个搜索框\n\n加好了。']];
  assert.deepEqual(read(text, list), parts);
  for (let end = 1; end <= text.length; end++) assert.ok(read(text.slice(0, end), list, true).length <= 1, 'nor while it is written');
});

test('as an answer is written nothing drawn is taken back: a quote that may be a message’s waits, and the parts before it stay', () => {
  const whole = '先说一句。\n\n> 我：界面保持现状...\n\n没有动。\n\n> 别的话\n\n> 当前项目的逻辑流程\n\n分三步。', drawn = [];
  for (let end = 1; end <= whole.length; end++) drawn.push(read(whole.slice(0, end), asks, true));
  drawn.forEach((parts, index) => {
    const before = drawn[index - 1] ?? [];
    before.forEach(([id, text], at) => {
      assert.equal(parts[at]?.[0], id);
      assert.ok(at < before.length - 1 ? parts[at][1] === text : parts[at][1].startsWith(text.trimEnd()), `${JSON.stringify(before)} → ${JSON.stringify(parts)}`);
    });
    assert.ok(parts.every(([, text]) => !/> (?:我|界|当)/.test(text)), 'its own mark is never shown');
  });
  assert.deepEqual(drawn.at(-1), read(whole));
});

const user = (id, text, patch = {}) => ({ id, role: 'user', at: 1, text, ...patch });
const says = (id, text, patch = {}) => ({ id, role: 'assistant', at: 1, text, ...patch });
const step = (id, patch) => ({ id, role: 'tool', at: 1, tool: { kind: 'command', tool: 'command', target: 'npm test', phrase: '运行测试', detail: '', done: true, failed: false, ...patch } });
const answer = '> 界面保持现状\n\n没有动。第二句。第三句。\n\n> 当前项目的逻辑流程\n\n分三步。第二句。第三句。';
const round = [user('u1', '界面保持现状'), says('p1', '先按这个停下。'), user('u2', '给流程图', { joined: true }), step('t1'), user('u3', '当前项目的逻辑流程', { joined: true }), says('a1', answer)];

test('a reply may quote the messages of its round sent before it; a list that reads the same is kept as the conversation goes on', () => {
  const found = asksByReply(round), ids = map => [...map].map(([id, list]) => [id, list.map(one => one.id)]);
  assert.deepEqual(ids(found), [['p1', ['u1']], ['a1', ['u1', 'u2', 'u3']]]);
  const next = asksByReply([...round, user('w', 'wake', { internal: true }), says('a2', 'x'), user('u4', '下一条'), user('q', 'q', { queued: true }), says('a3', 'x')], found);
  assert.deepEqual(ids(next).slice(2), [['a3', ['u4']]], 'an answer to main’s own message, and a message still queued, have none');
  assert.equal(next.get('a1'), found.get('a1'));
});

test('a reply that quotes may quote an earlier round’s message too: a reopened record splits the messages that came mid-turn into rounds of their own', () => {
  const reopened = round.map(({ joined, ...entry }) => entry), found = asksByReply(reopened), parts = splitAnswer(answer, found.get('a1'));
  assert.deepEqual(parts.map(part => part.ask?.id), ['u1', 'u3']);
  assert.deepEqual(found.get('a1').map(one => one.id), ['u3', 'u2', 'u1'], 'its own round first');
  assert.deepEqual(asksByReply([...reopened, user('u4', '下一条'), says('a2', '没有引用。')], found).get('a2').map(one => one.id), ['u4'], 'one without a quote keeps to its round');
  const long = Array.from({ length: 40 }, (_, index) => [user(`m${index}`, `第 ${index} 条`), says(`r${index}`, '好')]).flat();
  assert.equal(asksByReply([...long, user('n', '最后'), says('z', '> 别的话\n\n好')]).get('z').length, 13, 'only the newest of them');
});

test('a round stopped before any answer lends the next one nothing, but a message of it that the next one quotes is found, by what follows the quote too', () => {
  const cut = [user('u1', '界面保持现状'), step('t1', { failed: true }), user('u2', '给流程图', { joined: true }), user('u3', '下一条')], ids = list => list.map(one => one.id);
  assert.deepEqual(asksByReply([...cut, says('a1', '好。')]).get('a1').map(({ id, inserted }) => [id, inserted]), [['u3', false]]);
  const found = asksByReply([...cut, says('p1', '> 界面保持现状\n\n没动。'), says('a1', '好。')]);
  assert.deepEqual([ids(found.get('p1')), ids(found.get('a1'))], [['u3', 'u2', 'u1'], ['u3', 'u2', 'u1']]);
  assert.equal(splitAnswer('> 界面保持现状\n\n没动。', found.get('p1'))[0].ask.id, 'u1');
});

// The feed on its real grouping and rounds: the asks quoted at the head of the turn, and what the answer draws, in order.
function feed(t) {
  const Markdown = () => null, ReplyQuote = () => null, ReplyFacts = () => null, none = () => null, Item = () => null;
  let decorations;
  const view = conversationView({
    './i18n': { t: text => text }, './Markdown': { Markdown }, './ReplyQuote': { quotedAsks: list => list, ReplyQuote }, './ResultCard': { ReplyFacts, RunningStatus: none },
    './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'), './result-round': require('../src/features/reading/result-round.ts'),
    './reply-links.ts': { generatedCopies: () => new Map() }, './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) },
    './Timeline': { TimelineStep: none, AgentTurnItem: Item, AgentMark: none, stepTime: () => '' },
    './FileCards': { FileCards: none, previewable: () => false }, './user-speaker.ts': { leadName: () => null, memberNames: () => [], userSpeaker: () => ({}) },
  }, { useContext: () => decorations, useMemo: run => run() });
  t.after(() => view.dispose());
  return (entries, { running = false, main = true, ...props } = {}) => {
    const { latestResult } = require('../src/features/reading/result-round.ts'), result = running ? null : latestResult(entries, { idle: true, interrupted: false });
    decorations = main ? { start: 0, status: running ? '…' : null, running, asks: result?.asks, anchor: result?.anchor, beforeResult: null, afterResult: null } : null;
    const tree = view.render('ConversationFeed', { entries, agent: 'claude', projectId: 'p', live: running, onError() {}, ...props }).result;
    const turn = elements(tree).filter(node => node.props?.turn).map(node => elements(node.type.type(node.props)))
      .find(nodes => nodes.some(node => node.props?.entry?.id === 'a1' && node.props.agent));
    const reply = turn.find(node => node.props?.entry?.id === 'a1' && node.props.agent), names = list => list.map(one => one.id).join();
    return { head: turn.filter(node => node.type === ReplyQuote).map(node => names(node.props.asks)).join(),
      notes: turn.filter(node => node.type === Item && elements(node.props.children).some(({ props }) => props?.entry)).map(node => node.props.note),
      drawn: elements(reply.type.type(reply.props)).flatMap(node =>
      node.type === ReplyQuote ? [names(node.props.asks)] : node.type === Markdown ? [[node.props.text.slice(0,3), node.props.growing, node.props.lead?.type === ReplyFacts ? 'tags' : node.props.lead]]
        : node.type === ReplyFacts ? ['tags'] : []) };
  };
}
const PARTS = ['u1', ['没有动', false, null], 'u3', ['分三步', false, null], 'tags'];

test('each part stands under its message and leads for itself, the tags come after the last; only a message left out is quoted at the head', t => {
  const draw = feed(t);
  assert.deepEqual(draw(round), { head: 'u2', notes: [undefined], drawn: PARTS });
  assert.deepEqual(draw([...round, user('u4', '下一条')]).drawn, PARTS, 'the next message changes nothing in it');
  assert.deepEqual(draw([...round, user('u4', '下一条'), says('a2', '好')], { running: true }).drawn, PARTS);
  assert.deepEqual(draw(round, { running: true }).drawn, ['u1', ['没有动', false, undefined], 'u3', ['分三步', true, undefined]], 'the same parts while it is written');
});

test('one message answered without a quote is drawn as before, its tags with its conclusion; a split’s and a role’s quotes stay plain', t => {
  const draw = feed(t), plain = [user('u1', '界面保持现状'), step('t1'), says('a1', '没有动。第二句。')];
  assert.deepEqual(draw(plain), { head: 'u1', notes: [undefined], drawn: [['没有动', false, 'tags']] });
  assert.deepEqual(draw([plain[0], step('t1'), says('a1', '> 界面保持现状\n\n没有动。')]), { head: '', notes: [undefined], drawn: ['u1', ['没有动', false, 'tags']] });
  assert.deepEqual(draw(round, { main: false }).drawn, [['> 界', false, undefined]]);
  assert.deepEqual(draw(round, { role: '前端' }).drawn, [['> 界', false, undefined]]);
});

test('an answer given on the way under its own quote stays in sight; what the last answer quotes too folds, and the head names neither', t => {
  const draw = feed(t), both = [user('u1', '界面保持现状'), user('u2', '给我一张流程图')], first = says('p1', '> 界面保持现状\n\n没有动。');
  const entries = [...both, first, step('t1'), says('a1', '> 给我一张流程图\n\n画好了。')];
  assert.deepEqual([draw(entries).head, draw(entries).notes], ['', [undefined, undefined]]);
  const again = [...both, first, step('t1'), says('a1', '> 界面保持现状\n\n没有动。\n\n> 给我一张流程图\n\n画好了。')];
  assert.deepEqual([draw(again).head, draw(again).notes], ['', ['folded', undefined]]);
});
