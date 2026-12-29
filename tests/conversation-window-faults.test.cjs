const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { linkPictures, readingMarked } = require('../src/features/reading/markdown-escape.ts');
const { REST, arrange, fitted, layersFrom, project, turnedTo } = require('../src/features/reading/diagram-layers.ts');
const { unsentList } = require('../src/features/native-session/unsent-list.ts');

// What the reader gets: the sanitizer takes out every <template> with what is in it, and every picture (Markdown.tsx allows neither).
const shown = (text, past = [], options = { breaks: true }) => linkPictures(readingMarked.parse(text, options), new Set(past))
  .replace(/<template>.*?<\/template>/gs, '').replace(/<img [^>]*>/g, '').replace(/>\n+/g, '>').trim();
const link = name => `<a href="${name}.png">图${name}</a>`, picture = name => `![图${name}](${name}.png)`;

test('pictures on lines of their own leave no empty line, before, between and after the words of a paragraph or an item', () => {
  assert.equal(shown(`${picture('a')}\n${picture('b')}\n第一行\n${picture('c')}\n${picture('d')} ${picture('e')}\n第二行 ${picture('f')} 后面`), '<p>第一行<br>第二行  后面</p>');
  assert.equal(shown(`第一行\n${picture('a')}\n${picture('b')}`), '<p>第一行<br></p>', 'one break at the end of a paragraph takes no line');
  assert.equal(shown(`- 说明\n  ${picture('a')}\n  后面`), '<ul><li>说明<br>后面</li></ul>');
  assert.equal(shown(`**${picture('a')}**\n[${picture('b')}](https://example.com)\n第一行`), '<p>第一行</p>');
  assert.equal(shown(`> [!NOTE]\n> ${picture('a')}\n> 说明`), '<blockquote class="reading-alert is-note"><p class="reading-alert-title"></p><p>说明</p></blockquote>');
});

test('a paragraph or an item of pictures alone is left empty, which takes no room; words written alone are as they were', () => {
  assert.equal(shown(`第一段\n\n${picture('a')}\n\n${picture('b')}\n${picture('c')}\n\n第二段`), '<p>第一段</p><p></p><p></p><p>第二段</p>');
  assert.equal(shown(`${picture('a')}\n${picture('b')}`, [], { breaks: false }), '<p></p>');
  assert.equal(shown(`1. ${picture('a')}\n2. 说明`), '<ol><li class="is-pictures"></li><li>说明</li></ol>');
  assert.equal(shown(`- 一\n\n- ${picture('a')}\n\n  ${picture('b')}`), '<ul><li><p>一</p></li><li class="is-pictures"></li></ul>');
  const css = readCss('src/features/reading/reading.css');
  assertRule(css, '.reading-markdown p:where(:empty)', { display: 'none' });
  assertRule(css, '.reading-markdown li.is-pictures:empty', { margin: '0', 'list-style': 'none' });
  for (const text of ['一\n二\n\n三', '- 一\n- 二\n\n  三\n-', '| 一 |\n| --- |\n| 二 |']) assert.doesNotMatch(readingMarked.parse(text, { breaks: true }), /<template|is-pictures/);
});

test('a picture without a card is a link on a line of its own again, one break from the words and links around it', () => {
  const mixed = `${picture('a')}\n${picture('b')}\n第一行\n${picture('c')}\n${picture('d')}\n第二行\n${picture('e')}`;
  assert.equal(shown(mixed, ['b.png', 'd.png', 'e.png']), `<p>${link('b')}<br>第一行<br>${link('d')}<br>第二行<br>${link('e')}</p>`);
  assert.equal(shown(`第一段\n\n${picture('a')}\n${picture('b')}\n${picture('c')}`, ['a.png', 'c.png']), `<p>第一段</p><p>${link('a')}<br>${link('c')}</p>`);
  assert.equal(shown(`- ${picture('a')}\n- ${picture('b')}`, ['b.png']), `<ul><li class="is-pictures"></li><li class="is-pictures">${link('b')}</li></ul>`);
});

// The list as React puts it on the page: the refs of the entries first, then the list's; entries are 60px high and 12px apart, the list 192px.
function shownList() {
  const list = { offsetTop: 500, clientHeight: 192, entries: [], top: 0, get scrollHeight() { return Math.max(192, this.entries.length * 72 - 4); },
    get scrollTop() { return Math.min(this.top, this.scrollHeight - 192); }, set scrollTop(value) { this.top = Math.max(0, Math.min(value, this.scrollHeight - 192)); } };
  const draw = ids => {
    const known = new Set(list.entries), { props } = unsentList(ids.map(id => ({ id, words: id, about: '', why: '' })), text => text, () => null).props.children[1];
    list.entries = ids;
    for (const { key, props: { ref } } of props.children) if (!known.has(key)) ref({ parentElement: list, offsetTop: 504 + ids.indexOf(key) * 72, offsetHeight: 60 });
    if (!known.size) props.ref(list);
    return props;
  };
  const scroll = top => { list.top = top; draw(list.entries).onScroll({ currentTarget: list }); };
  return { list, draw, scroll };
}

test('a message that joins the unsent ones is brought into view in their list; the ones it opens with leave it at its top', () => {
  const { list, draw } = shownList();
  draw(['一', '二', '三', '四']); assert.equal(list.scrollTop, 0);
  draw(['一', '二', '三', '四', '五']); assert.equal(list.scrollTop, 5 * 72 - 4 - 192);
  draw(['新', '一', '二', '三', '四', '五']); assert.equal(list.scrollTop, 0, 'one that joins above is as near as its top');
});

test('a list the reader has scrolled stays where it is; back where it was left, or taken back shorter, it follows again', () => {
  const { list, draw, scroll } = shownList(), four = ['一', '二', '三', '四'];
  draw(four); scroll(40); draw([...four, '五']);
  assert.equal(list.scrollTop, 40);
  scroll(0); draw([...four, '五', '六']);
  assert.equal(list.scrollTop, 6 * 72 - 4 - 192);
  draw(['一', '二']); scroll(list.scrollTop); draw(['一', '二', '三']);
  assert.equal(list.scrollTop, 3 * 72 - 4 - 192);
});

// Three layers of two boxes, as wide as a reply and as a small card show them.
const box = (id, x, y, width, height) => ({ id, left: x - width / 2, right: x + width / 2, top: y - height / 2, bottom: y + height / 2 });
const layered = layersFrom({ groups: [0, 1, 2].map(at => ({ box: box(`g${at}`, 200, at * 150, 400, 90), title: `层 ${at}` })),
  nodes: [0, 1, 2].flatMap(at => [100, 300].map((x, side) => ({ box: box(`n${at}${side}`, x, at * 150, 80, 40), words: ['输入框 Composer'], shape: 'box' }))),
  lines: [['n01', 'n10'], ['n11', 'n20'], ['n00', 'n01']].map(([from, to]) => ({ from, to, start: false, end: true, label: '发送', dashed: false, thick: false })) });
const views = [[560, layered.wide.most], [560, layered.wide.least], [300, layered.narrow.most], [300, layered.narrow.least]];
const angles = [-1, -.6, -.2, 0, .3, .6, 1].flatMap(yaw => [.1, .35, .6, .9, 1.2].map(pitch => ({ yaw, pitch })));

// How large the smallest label looks beside its own size: the narrowest its box is seen, however it is turned.
const seen = ({ faces }, angle, scale) => Math.min(...faces.filter(face => 'plane' in face).map(({ x, y, z, width, height }) => {
  const [at, right, down] = [[-1, -1], [1, -1], [-1, 1]].map(([dx, dy]) => project([x + dx * width / 2, y + dy * height / 2, z], angle));
  const [u, v] = [right.map((value, axis) => (value - at[axis]) / width), down.map((value, axis) => (value - at[axis]) / height)];
  return scale * Math.min(...Array.from({ length: 180 }, (_, step) => step * Math.PI / 180).map(way => Math.hypot(...u.map((value, axis) => value * Math.cos(way) + v[axis] * Math.sin(way)))));
}));

test('a diagram in layers is whole in its frame at every angle, at rest at its full size, and turns only as far as its labels can be read', () => {
  for (const [width, height] of views) {
    const placed = arrange(layered, width, height), rest = fitted(placed, REST, width, height);
    assert.ok(Math.abs(rest.scale - placed.scale) < 1e-9 && rest.middle.every((value, axis) => Math.abs(value - placed.middle[axis]) < 1e-9));
    const least = .99 * seen(placed, REST, 9.5 / 14);
    for (const angle of angles) {
      const { scale, middle } = fitted(placed, angle, width, height);
      for (const point of placed.points) {
        const [x, y] = project(point, angle).map((value, axis) => (value - middle[axis]) * scale);
        assert.ok(Math.abs(x) <= width / 2 - 13.9 && Math.abs(y) <= height / 2 - 13.9, JSON.stringify({ width, height, angle, x, y }));
      }
      const turned = turnedTo(placed, angle, width, height);
      assert.ok(seen(placed, turned, fitted(placed, turned, width, height).scale) >= least, JSON.stringify({ width, height, angle, turned }));
    }
  }
});

test('nothing jumps as it turns: a small step of the angle is a small step of its size and place, also where the turn ends', () => {
  for (const [width, height] of views) {
    const placed = arrange(layered, width, height), at = angle => fitted(placed, angle, width, height);
    for (const pitch of [.1, .6, 1.2]) {
      let last = at({ yaw: -1, pitch });
      for (let step = 1; step <= 400; step++) {
        const next = at({ yaw: -1 + step / 200, pitch });
        assert.ok(Math.abs(next.scale / last.scale - 1) < .02 && next.middle.every((value, axis) => Math.abs(value - last.middle[axis]) * next.scale < 4), `${width}x${height} ${pitch} ${step}`);
        last = next;
      }
    }
  }
});

test('it still turns well to both sides, more so seen flatter, and a drag that also tips it does not hold it back', () => {
  const [width, height] = views[0], placed = arrange(layered, width, height), to = (yaw, pitch) => turnedTo(placed, { yaw, pitch }, width, height);
  assert.deepEqual(to(REST.yaw, REST.pitch), REST);
  assert.deepEqual(to(.6, .4), { yaw: .6, pitch: .4 });
  assert.ok(to(-1, .6).yaw < -.7 && to(1, .6).yaw > .7 && to(1, .1).yaw > .9);
  assert.equal(to(1, 1.2).yaw, to(1, .6).yaw);
  assert.ok(to(0, 1.2).pitch > .8);
});
