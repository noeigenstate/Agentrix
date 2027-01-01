const { test } = require('node:test');
const assert = require('node:assert/strict');
const guard = require('../src/features/reading/diagram-guard.ts');
const { loadMermaid, renderDiagram } = require('../src/features/reading/markdown-diagram.ts');
const { latencyLimit } = require('./helpers/latency-budget.cjs');
const { LIMITS, prepareDiagram, drawingSize, cleanSheet, cleanStyle } = guard;

const front = '---\ntitle: Sample\n---\n', layout = '---\nconfig:\n  layout: swimlane\n---\n', init = '%%{init: {"layout": "swimlane"}}%%\n';
const HEAVY = ['swimlane LR\nA-->B\n', 'swimlane-beta LR\nA-->B\n', 'packet-beta\n0-99999: "a"\n', 'packet\n+600: "a"\n+600: "b"\n', 'block-beta\ncolumns 100000\nA\n',
  'block\nspace:9999\n'];
const LIGHT = ['flowchart LR\nA-->B\n', 'sequenceDiagram\nA->>B: hi\n', 'pie showData\n"a": 1\n'];
// Every way to open a diagram, alone and with each other one after it, up to three deep.
const OPENINGS = ['%% note\n', '%%\n', '  %% a }%% b\r\n', '\uFEFF', ' \t\n', '\r', '\u2028', front, layout, '  ---\n  a: 1\n  ---\n', init, '%%{wrap}%%'];
const openings = OPENINGS.flatMap(a => [a, ...OPENINGS.flatMap(b => [a + b, ...[front, init, '%% note\n'].map(c => a + b + c)])]);
const refused = source => typeof prepareDiagram(source) === 'string';
// What the window makes of a block: its drawing, why there is none, or '' when Mermaid cannot read it (markdown-diagram.ts).
async function drawingOf(source) {
  const prepared = prepareDiagram(source);
  if (typeof prepared === 'string') return prepared;
  const drawing = await renderDiagram(await loadMermaid(), prepared, 'sans-serif').catch(() => '');
  return drawing.svg ?? drawing;
}
const kindDrawn = svg => /aria-roledescription="([^"]*)"/.exec(svg)?.[1];

test('no comment, BOM, blank space, directive or front matter before a diagram, in any order, hides its config or its kind', () => {
  assert.equal(refused(`%% note\n${front}${HEAVY[0]}`), true);
  for (const opening of openings) {
    for (const source of HEAVY) assert.equal(refused(opening + source), true, JSON.stringify(opening + source));
    for (const source of LIGHT) {
      const { text } = prepareDiagram(opening + source);
      assert.ok(text?.endsWith(source) && !/%%\{|---\n|layout|title/.test(text.slice(0, -source.length)), JSON.stringify(opening + source));
    }
  }
  for (const source of [`%% note\n---\ntitle: never closed\n${LIGHT[0]}`, `%% note\n%%{init: {}\n${LIGHT[0]}`,
    `%%%%{a}%%{init: {}}%%\n${LIGHT[0]}`]) assert.equal(refused(source), true, source);
});

test('Mermaid reads a prepared diagram as the kind the checks read, whatever opens it', async () => {
  const mermaid = await loadMermaid();
  for (const opening of openings) for (const source of LIGHT) {
    const { text, type } = prepareDiagram(opening + source);
    assert.equal(mermaid.detectType(text), type, JSON.stringify(opening + source));
  }
});

test('Mermaid is asked about and draws the one prepared text: read as another kind or with a diagram inside, it is not drawn', async () => {
  const prepared = prepareDiagram(`${front}graph LR\nA:::hot-->B\nstyle C fill:red\n`), given = [];
  const api = (type, embeds, error) => ({ detectType: text => { given.push(text); return type; }, prepare: async text => { given.push(text); return { parse: { embeds } }; },
    render: async (id, text, { config }) => { given.push(text, config.limits.maxEdges); if (error) throw error; return { svg: '<svg/>' }; } });
  assert.deepEqual(await renderDiagram(api(prepared.type), prepared, 'x'), { svg: '<svg/>' });
  const text = 'graph LR\nA:::hot-->B\nstyle C fill:red\n';
  assert.deepEqual(given, [text, text, text, 65]);
  assert.equal(await renderDiagram(api('packet'), prepared, 'x'), 'kind');
  assert.equal(await renderDiagram(api(prepared.type, [{ id: 'x' }]), prepared, 'x'), 'kind');
  assert.equal(await renderDiagram(api(prepared.type, [], { code: 'LIMIT' }), prepared, 'x'), 'heavy');
  await assert.rejects(renderDiagram(api(prepared.type, [], { code: 'SYNTAX' }), prepared, 'x'));
  // Asked once Mermaid has read it: one no longer wanted is not drawn.
  given.length = 0;
  assert.equal(await renderDiagram(api(prepared.type), prepared, 'x', () => given.length < 2), undefined);
  assert.deepEqual(given, [text, text]);
  given.push(65);
  assert.deepEqual([...new Set(given)], [text, 65]);
});

test('a kind no diagram has shows its source, the names every object inherits among them', () => {
  for (const name of [...Object.getOwnPropertyNames(Object.prototype), 'prototype', 'nothing', '']) {
    for (const source of [name, `${name}\nA-->B`, `${name}-beta\n1: "a"`, `%% note\n${front}${name} LR\n`]) assert.equal(refused(source), true, JSON.stringify(source));
  }
});

const DRAWN = ('flowchart graph sequenceDiagram stateDiagram stateDiagram-v2 classDiagram classDiagram-v2 erDiagram gantt pie mindmap timeline '
  + 'journey gitGraph quadrantChart xychart xychart-beta sankey sankey-beta radar-beta requirementDiagram kanban '
  + 'C4Context C4Container C4Component C4Dynamic C4Deployment architecture-beta treemap treemap-beta').split(' ');
test('only the kinds on the list are drawn, each by its exact word; Mermaid reads every one of them', async () => {
  const mermaid = await loadMermaid();
  for (const kind of DRAWN) {
    assert.equal(refused(`${kind}\nx\n`), false, kind);
    assert.equal(mermaid.detectType(`${kind}\nx\n`), prepareDiagram(`${kind}\nx\n`).type, kind);
    for (const other of [kind.toUpperCase(), kind[0].toUpperCase() + kind.slice(1), `${kind}s`, `${kind}-v3`, `${kind}_`]) {
      if (!DRAWN.includes(other)) assert.equal(refused(`${other}\nx\n`), true, other);
    }
  }
  for (const source of ['packet 0-319999: "a"', 'packet\n+ 320000: "a"', 'packet-beta 0-2047: "a"', 'packet-beta\n0-15: "port"', 'block\nspace:1space:100000space:100000 A',
    'block\nAB:1000', 'block\nA["x"]:1000', 'block-beta\nA B C', 'swimlane LR\nA-->B', 'swimlane-beta\nA-->B', 'venn-beta\nset A\nset B', 'flowchart-elk LR\nA-->B',
  ]) assert.equal(refused(source), true, source);
});

const INNER = 'block\nspace:100000 space:100000 A\n}\n';
test('a diagram inside another shows its source, however it is written; one that only speaks of Mermaid is drawn', async () => {
  for (const outer of ['graph LR', 'flowchart TB', 'stateDiagram-v2', 'stateDiagram']) {
    for (const opener of ['\nmermaid inner {\n', '\n\t  mermaid inner["a {"] { \n', ';mermaid inner {\n', '\nA --> B; mermaid inner[t]{\n', '\nMermaid inner {\n',
      '\nmermaid ; {\n', '\nmermaid\u00a0inner {\n', '\r\nmermaid inner {\r\n', '\u2028mermaid inner {\u2028', '\n%% x\nmermaid inner {\n',
      '\nmermaid { {\n', '\nmermaid {x {\n', '\nmermaid }{\n', '\nmermaid [ {\n', '\nstyle A fill:#f00 ;mermaid x {;\n', '\nclassDef a fill:#f00 ;\nmermaid x y z {\n',
      '\nstyle A fill:#f00 ;mer;maid inner {\n', '\nmer%%{wrap}%%maid inner {\n', '\nsubgraph s\nmermaid x-1 {\n']) {
      for (const inner of [INNER, 'packet 0-319999: "a"\n}\n', 'flowchart LR\nA-->B\n}\n']) assert.equal(prepareDiagram(outer + opener + inner), 'kind', JSON.stringify(outer + opener + inner));
    }
    // Not at a statement's start, or not at its line's end, Mermaid reads no diagram inside.
    for (const opener of [' mermaid inner {\n', '\nmermaid inner { ', '\nmermaid\ninner {\n', '\nmermaid:::hot inner {\n', '\nA mermaid inner {\n']) {
      assert.doesNotMatch(await drawingOf(`${outer}${opener}packet\n0-7: "PORT"\n}\n`), /PORT/, JSON.stringify(outer + opener));
    }
  }
  for (const source of ['flowchart LR\nA[用 mermaid 画图] --> B{判断}\nB --> mermaid\nmermaid --> C{x}', 'sequenceDiagram\nUser->>Mermaid: 画 mermaid 图',
    'classDiagram\nclass Mermaid\nclass Mermaid {\n+draw()\n}', 'stateDiagram-v2\nstate mermaid {\n[*] --> A\n}', 'erDiagram\nMERMAID ||--o{ BLOCK : has',
    'flowchart LR\nblock --> packet\npacket --> swimlane', 'flowchart LR\nA["mermaid config {a};"]-->B', 'sequenceDiagram\nA->>B: mermaid config {x}',
    'mindmap\n  root["mermaid config {x};"]', 'stateDiagram-v2\nA --> B: mermaid config {x}']) assert.match(await drawingOf(source), /^<svg/, source);
});

test('a gantt chart that walks its days or asks for its own ticks shows its source; an ordinary one is drawn', async () => {
  const chart = line => `gantt\ndateFormat YYYY-MM-DD\naxisFormat %m-%d\n${line}\nsection 一\n设计 :a, 2026-01-01, 9d\n开发 :after a, 20d\n`;
  const { prepare } = await loadMermaid(), read = async text => (await prepare(text)).parse.model;
  for (const line of ['excludes weekends', 'INCLUDES monday', '  tickInterval 1day', 'topAxis excludes monday', 'topAxis inclusiveEndDates weekday monday tickInterval 1day',
    'accDescr {\ntitle } excludes monday', 'click a href "\ntitle " tickInterval 1day', 'click a call f(x\ntitle ) includes 2026-01-02', 'click a href "style:#;" exclu;des monday']) {
    const { excludes, includes, tickInterval } = await read(chart(line));
    assert.ok(excludes.length || includes.length || tickInterval, `Mermaid reads it in ${line}`);
    assert.equal(prepareDiagram(chart(line)), 'heavy', line);
  }
  assert.equal(prepareDiagram('gantt excludes weekends\nA :2026-01-01, 3d'), 'heavy');
  for (const line of ['title 计划', 'title Includes tests', '%% excludes weekends', 'title a;TickInterval 1day', 'section Excludes nothing', '评审 includes docs :b, 2026-01-02, 1d']) {
    assert.match(await drawingOf(chart(line)), /^<svg/, line);
  }
});

test('a flowchart draws 65 links and no more, counted as Mermaid counts them; other kinds keep 120', async () => {
  const lines = (head, count, line) => `${head}\n${Array.from({ length: count }, (_, index) => line(index)).join('\n')}\n`;
  const links = [index => `n${index % 80}-->n${index % 79 + 1}`, index => `n${index % 80} -- 通过 --> n${index % 79 + 1}`, index => `n${index}["研发 & 测试 & 运维"] ==>|a & b| m${index % 9}`,
    index => `n${index % 80} -. x .-> n${index % 79 + 1}`];
  for (const kind of ['flowchart LR', 'graph TB']) for (const line of links) {
    assert.match(await drawingOf(lines(kind, 65, line)), /^<svg/, line(1));
    assert.equal(await drawingOf(lines(kind, 66, line)), 'heavy', line(1));
  }
  // A comment line's arrows are no links, wherever it stands and however it is indented.
  for (const line of links) for (const comment of ['%% n0 --> n1', ' \t%%n0 --> n1 & n2 & n3', '%%%% n0 --> n1; n1 --> n2']) {
    assert.match(await drawingOf(lines('flowchart LR', 65, line).replace('\n', `\n${comment}\n`) + comment), /^<svg/, comment);
    assert.equal(prepareDiagram(lines('flowchart LR', 66, line) + comment), 'heavy', comment);
  }
  assert.match(await drawingOf(lines('stateDiagram-v2', 120, index => `s${index % 40} --> s${index % 39 + 1}`) + '%% s1 --> s2\n'), /^<svg/);
  assert.match(await drawingOf(lines('flowchart LR', 7, index => `a${index} & b${index} --> c & d${index} & e --> f`)), /^<svg/);
  assert.equal(prepareDiagram('flowchart LR\na & b & c & d & e & f & g & h & i --> j & k & l & m & n & o & p & q\n'), 'heavy');
  // Statements on one line count one by one, a ";" in a label aside.
  const joined = (count, gap) => 'graph LR\n' + Array.from({ length: count }, (_, index) => `a${index} & b${index}["x; y"] --> c${index} & d${index}`).join(gap);
  for (const gap of ['\n', '; ', ';']) {
    assert.match(await drawingOf(joined(16, gap)), /^<svg/, gap);
    assert.equal(prepareDiagram(joined(17, gap)), 'heavy', gap);
  }
  assert.match(await drawingOf(lines('sequenceDiagram', 118, index => `P${index % 9}->>P${(index * 4 + 1) % 9}: R&D & ${index}`)), /^<svg/);
  assert.equal(prepareDiagram(lines('sequenceDiagram', 121, () => 'A->>B: x')), 'heavy');
});

test('why a diagram is not drawn: too heavy, or of a kind not drawn here', () => {
  for (const source of ['packet-beta\n0-7: "a"', 'block\nA', 'swimlane LR\nA-->B', 'nothing', '', 'graph LR\nmermaid x {\npie\n}']) assert.equal(prepareDiagram(source), 'kind', source);
  for (const source of [`graph LR\n${'A-->B\n'.repeat(66)}`, `pie\n%% ${'x'.repeat(3000)}`, `pie${'\n'.repeat(200)}`, 'gantt\nexcludes monday', '%%{init: {}\npie']) {
    assert.equal(prepareDiagram(source), 'heavy', source.slice(0, 40));
  }
});

// What two security reviews drew past the checks while a rewrite stood between them and Mermaid, and the everyday diagrams it broke.
const PORT = 'packet\n0-7: "PORT"', TASK = '\nTask :2025-01-01, 5d';
test('no block of the reviews draws another kind, a diagram inside or a chart that walks its days', async () => {
  const kinds = [PORT, 'block\nA', 'swimlane LR\nA-->B', 'venn-beta\nset A: 2\nset B: 1',
    ...['tickInterval 1day', 'excludes weekends', 'includes 2025-01-02'].map(line => `gantt\n${line}${TASK}`)];
  const inside = ['mermaid:::hot x', 'mermaid { ', 'mermaid x:::hot', 'mermaid:::a b:::c'].map(name => `${name} {\n${PORT}\n}`);
  for (const [first, rest] of [['requirementDiagram:::hot', kinds], ...['flowchart TB', 'graph LR', 'stateDiagram', 'stateDiagram-v2'].map(host => [host, inside])]) {
    for (const source of rest.map(body => `${first}\n${body}`)) {
      const drawing = await drawingOf(source);
      assert.ok(!/PORT/.test(drawing) && [undefined, 'requirement', 'flowchart-v2', 'stateDiagram'].includes(kindDrawn(drawing)), `${source}\n${drawing.slice(0, 200)}`);
    }
  }
});

test('an everyday diagram reaches Mermaid word for word, its config aside, and all of its words and boxes are drawn', async () => {
  for (const [source, ...seen] of [
    ['flowchart LR\nA -- :::ready --> B\n', ':::ready'], ['flowchart LR\nA -- net:::443 --> B\n', 'net:::443'], ['flowchart LR\nA -->|x:::y| B["style a;classDef b"]\n', 'x:::y', 'style a;classDef b'],
    ['flowchart LR\nA --> B\naccTitle: x:::y\naccDescr: p:::q\n', '>x:::y</title>', '>p:::q</desc>'], ['flowchart LR\nA --> B\nstyle C fill:red\n', 'data-id="C"'],
    ['flowchart LR\nA:::hot --> B\nclassDef hot fill:#f96,stroke:#333;\nclass B hot\nlinkStyle 0 stroke:red\n', 'data-id="A"', 'data-id="B"'],
    ...['style guide', 'classDef examples', 'linkStyle 1'].map(words => [`stateDiagram-v2\nS1 --> S2\nnote right of S1\n${words}\nend note\n`, words]),
    ['stateDiagram-v2\nS1 --> S2\nclassDef hot fill:#f96\nclass S2 hot\n%% a note: style x\n', 'S2'], ['classDiagram\nclass Order:::hot {\n+int id\n}\nstyle Order fill:#f9f\n', 'Order'],
    ['sequenceDiagram\nA->>B: style C fill:red; %% x\n', 'style C fill:red'], ['gantt\ntitle 计划\nstyle guide :a, 2026-01-01, 3d\n', 'style guide']]) {
    // What stays of each opening once its config is out.
    for (const [opening, left] of [['', ''], [front, ''], [init, '\n'], [`%% note\n${front}`, '%% note\n']]) assert.equal(prepareDiagram(opening + source).text, left + source, opening + source);
    const drawing = await drawingOf(source);
    for (const words of seen) assert.ok(drawing.includes(words), `${words} in ${source}\n${drawing}`);
  }
});

test('no check throws, whatever it is given: what it cannot read is too heavy, has no size and no style', () => {
  const odd = [undefined, null, 0, NaN, true, {}, [], Symbol('x'), Object.create(null), () => {}, 10n];
  for (const value of odd) {
    assert.equal(prepareDiagram(value), 'heavy');
    assert.equal(drawingSize(value), null); assert.equal(cleanSheet(value), ''); assert.equal(cleanStyle(value), '');
  }
  for (const text of ['', '\ud800', '\0', '%%', '%%{', '}%%', '---', '---\n---',
    '%%{'.repeat(100_000), '%%{}%%'.repeat(50_000), '---\n'.repeat(75_000),
    '\n'.repeat(300_000), '%%\n'.repeat(100_000), 'x'.repeat(300_000),
  ]) {
    assert.equal(refused(text), true, JSON.stringify(text.slice(0, 20)));
    for (const check of [drawingSize, cleanStyle]) assert.doesNotThrow(() => check(text));
  }
  // Long runs of what the checks look for, whole or cut short: a pattern that tried every way to read one would never end here.
  for (const kind of ['gantt', 'graph LR', 'stateDiagram', 'pie']) {
    for (const run of ['weekday ganttgantt ', 'gantt topAxis ', '2026-01-01 ', 'click accDescr {', ';mermaid x {;', 'mermaid { x', 'm;e;r;m;a;i;d ', '["a (', '. ', '.', '--', 'a & b ', '|"[({']) {
      assert.doesNotThrow(() => prepareDiagram(`${kind}\n${run.repeat(2900 / run.length)}!`), run);
    }
  }
  for (const check of Object.values(guard).filter(value => typeof value === 'function')) {
    assert.ok([prepareDiagram, drawingSize, cleanSheet, cleanStyle].includes(check), `${check.name} is checked here`);
  }
});

// Random diagrams, drawn by the real Mermaid 13 as the window draws them (markdown-diagram.ts). A third are soup: kinds, nested
// openers, big numbers, blanks and comments in any order. A third are a kind's own lines, numbers blown up, as many as fit. A
// third hold one diagram in another, its opener written in any way.
const NUMBERS = ['0', '1', '3', '80', '2047', '100000', '319999', '99999999', '0.5', '1e9'];
const HARMFUL = ['packet', 'packet-beta', 'block', 'block-beta', 'swimlane', 'swimlane-beta'];
const SOUP = [...DRAWN, ...HARMFUL, ...NUMBERS, ' LR', 'TB', 'A', 'B', '-->', 'A-->B', '["x"]', '"a"', ':', ': "a"', '-', '+', '+ ', ',', ';', ';', '{', '}', 'mermaid',
  'mermaid x', 'mermaid x {\n', 'mer;maid x {\n',
  'style A fill:#f00 ;', 'space:', 'space:100000', 'columns 100000', '0-319999: "a"', 'excludes monday', 'tickInterval 1day', 'a: 1000-01-01, 9990d', ' ', ' ', '  ', '\t',
  '\u00a0', '\n', '\n', '\n', '\n}\n', '\r', '\r\n',
  '\u2028', '\uFEFF', '%% note\n', '\n%% note\n', '%%', '%%{wrap}%%', front, init];
const id = pick => `n${pick(40)}`, words = pick => ['x', '标签 ', 'a b ', '<br/>', '&amp;', '**b** '][pick(6)].repeat(1 + pick(30));
const LINES_OF = {
  flowchart: [(p, n) => `${id(p)} --> ${id(p)}`, p => `${id(p)}[${words(p).replace(/[<>&*]/g, '')}] ---|x| ${id(p)} & ${id(p)}`,
    p => `subgraph g${p(9)}\n${id(p)} ==> ${id(p)}\nend`, p => `${id(p)} & ${id(p)} --> ${id(p)} & ${id(p)}; ${id(p)} --> ${id(p)};`,
    (p, n) => `${id(p)} ${'-'.repeat(2 + p(60))}> ${id(p)}`, (p, n) => `classDef c font-size:${n}px,padding:${n}px\nclass ${id(p)} c`,
    (p, n) => `${id(p)}@{ shape: ${['docs', 'cyl', 'fork', 'hex'][p(4)]}, label: "${n}" }`],
  sequenceDiagram: [p => `${id(p)}->>${id(p)}: ${words(p).replace(/;/g, '')}`, (p, n) => `autonumber ${parseInt(n)} ${parseInt(n)}`, p => `Note over ${id(p)},${id(p)}: y`,
    p => `loop ${id(p)}\n${id(p)}-->>${id(p)}: z\nend`],
  'stateDiagram-v2': [p => `${id(p)} --> ${id(p)}: x`, p => `state ${id(p)} {\n${id(p)} --> ${id(p)}\n--\n${id(p)}\n}`, p => `note right of ${id(p)}: x`,
    p => `state f${p(9)} <<fork>>`, p => `${id(p)}: ${words(p).replace(/[;&<>]/g, '')}`],
  classDiagram: [(p, n) => `${id(p)} "${n}" <|-- "${n}" ${id(p)} : x`, p => `class ${id(p)} {\n+int a\n+f(x) int\n}`, p => `namespace s${p(9)} {\nclass ${id(p)}\n}`,
    p => `note for ${id(p)} "x"`],
  erDiagram: [p => `${id(p)} ||--o{ ${id(p)} : x`, p => `${id(p)} {\nstring a PK\nint b "c"\n}`],
  gantt: [(p, n) => `t${p(99)} :a${p(40)}, ${['0001-01-01', '1000-01-01', '9999-12-31', '2026-01-01'][p(4)]}, ${n}${'dwMyh'[p(5)]}`,
    p => `t :a${p(40)}, after a${p(40)} a${p(40)}, 9999d`,
    p => `axisFormat ${['%Y', '%c'.repeat(1 + p(900)), '%B&'.repeat(1 + p(300))][p(3)]}`, p => `dateFormat ${['YYYY-MM-DD', 'X', 'WW'.repeat(1 + p(40))][p(3)]}`,
    () => 'topAxis', () => 'excludes monday', () => 'tickInterval 1day',
    p => `section ${words(p).replace(/;/g, '')}`],
  pie: [(p, n) => `"s${p(99)}" : ${n}`], mindmap: [p => `${' '.repeat(2 + p(20))}${id(p)}[${words(p).replace(/[<>&*]/g, '')}]`],
  timeline: [(p, n) => `${n} : x : ${words(p)}`, p => `section ${id(p)}`],
  journey: [(p, n) => `${id(p)}: ${n}: a, b`, p => `section ${id(p)}`], gitGraph: [() => 'commit',
    (p, n) => `branch b${p(999)} order: ${parseInt(n)}\ncommit tag: "${n}"\ncheckout main\nmerge b${p(9)}`],
  quadrantChart: [(p, n) => `p${p(99)}: [0.${p(99)}, 0.5] radius: ${parseInt(n)}`, p => `quadrant-${1 + p(4)} ${words(p).replace(/[<>&*;]/g, '')}`],
  'xychart-beta': [(p, n) => `x-axis 0 --> ${parseInt(n)}`, (p, n) => `y-axis 0 --> ${parseInt(n)}`, (p, n) => `bar [${Array(1 + p(60)).fill(parseInt(n))}]`,
    (p, n) => `line [1, ${parseInt(n)}, 3]`],
  'sankey-beta': [(p, n) => `s${p(20)},t${p(20)},${parseInt(n)}`], 'radar-beta': [() => 'axis a, b, c', (p, n) => `curve k${p(99)}{1, ${parseInt(n)}, 3}`,
    (p, n) => `ticks ${parseInt(n)}`, (p, n) => `max ${parseInt(n)}`],
  requirementDiagram: [(p, n) => `requirement ${id(p)} {\nid: ${parseInt(n)}\ntext: x\n}`, p => `element e${p(40)} {\ntype: x\n}`, p => `e${p(40)} - traces -> ${id(p)}`],
  kanban: [p => `c${p(99)}[${id(p)}]`, (p, n) => `  c${p(999)}[${words(p).replace(/[<>&*]/g, '')}]@{ ticket: ${n} }`],
  C4Context: [p => `System(n0, "a", "${words(p)}")\nPerson(${id(p)}, "b")`, p => `System_Boundary(b${p(99)}, "x") {\nSystem(${id(p)}, "y")\n}`, () => 'Rel(n0, n0, "x")',
    (p, n) => `UpdateLayoutConfig($c4ShapeInRow="${n}", $c4BoundaryInRow="${n}")`],
  'architecture-beta': [p => { const at = `${p(999)}`; return `group g${at}(cloud)[G]\nservice a${at}(disk)[A] in g${at}\nservice b${at}(server)[B]\n`
    + `a${at}:${'LRTB'[p(4)]} --> ${'LRTB'[p(4)]}:b${at}`; }],
  'treemap-beta': [p => `${'  '.repeat(p(6))}"${id(p)}"`, (p, n) => `${'  '.repeat(1 + p(6))}"${id(p)}": ${n}`],
};
const nested = (pick, of) => {
  const outer = of(['graph LR', 'flowchart', 'stateDiagram-v2', 'stateDiagram']), blank = () => of([' ', '\t', '  ', ' ']);
  const before = of(['\n', '\n\n \t', '\n%% note\n', '\nn1 --> n2\n', '\n%%{wrap}%%', '\u2028',
    '\r\n', outer.startsWith('s') ? '\n' : '\nn1; ', outer.startsWith('s') ? '\n' : '\nstyle n1 fill:#fff ,stroke:#0f0 ;']);
  const word = of(['mermaid', 'mermaid', 'mermaid', 'mer%%{wrap}%%maid', 'mermaid:::hot', before.includes('style') ? 'mer;maid' : 'mermaid']);
  const name = of([`x${pick(9)}`, `x${pick(9)}`, '{', '{x', '}', '[', ';', 'x:::hot', '"a"', '#35;']);
  const inner = of(['packet\n0-9: "a"', 'block\nA', 'swimlane LR\nA-->B', 'pie\n"a": 1', 'stateDiagram-v2\nmermaid y {\npie\n"a": 1\n}']);
  const after = of(['', blank(), '["a {"]', '[t] ', '\u2028%% note\n']), end = of(['', ' ', '\t', before.includes('style') ? ';' : '']) + of(['\n', '\r\n', '\n%% note\n']);
  return `${outer}${before}${word}${blank()}${name}${after}{${end}${inner}\n}\n`;
};
// The heaviest flowchart the limits let through, the yardstick of this machine: 8 groups of 10 boxes and 65 links across them.
const heaviest = 'flowchart TB\n' + Array.from({ length: 8 }, (_, group) => `subgraph G${group}\n` + Array.from({ length: 10 },
  (_, box) => `n${group * 10 + box}[步骤 ${box}]\n`).join('') + 'end\n').join('')
  + Array.from({ length: 65 }, (_, at) => `n${(at * 37 + 11) % 80} --> n${(at * 53 + 29) % 80}\n`).join('');
test('whatever the guard lets through, the real Mermaid draws within its limits and alone; no packet, block, swimlane or nested diagram is among it', async t => {
  const mermaid = await loadMermaid();
  // What Mermaid reads in a text by itself: diagrams inside it, and what its days are walked for.
  const read = async text => {
    const parse = await mermaid.prepare(text).then(prepared => prepared.parse, () => undefined), { excludes, includes, tickInterval } = parse?.model ?? {};
    return { nested: !!parse?.embeds?.length, walks: !!(excludes?.length || includes?.length || tickInterval) };
  };
  // The window's own way to a drawing (markdown-diagram.ts), every kind Mermaid itself would refuse being a miss of the checks.
  const draw = async prepared => {
    const from = performance.now(), drawing = await renderDiagram(mermaid, prepared, 'sans-serif').catch(() => ({ svg: '' }));
    assert.notEqual(drawing, 'kind', JSON.stringify(prepared.text));
    return { svg: drawing.svg ?? '', ms: performance.now() - from };
  };
  const fastest = async (prepared, runs) => { let ms = Infinity; while (runs--) ms = Math.min(ms, (await draw(prepared)).ms); return ms; };
  assert.equal(refused(heaviest), false);
  const yardstick = await fastest(prepareDiagram(heaviest), 5), budget = Math.max(latencyLimit(100), yardstick * 4);
  let seed = 20261217, slowest = [0, ''];
  const pick = count => (seed = seed * 48271 % 2147483647) % count, of = list => list[pick(list.length)];
  const counts = { refused: 0, harmful: 0, nested: 0, walks: 0, let: 0, drawn: 0 }, drawnKinds = new Set(), kinds = Object.keys(LINES_OF);
  for (let round = 0; round < 12_000; round++) {
    if (round % 3 === 2) {
      const source = nested(pick, of), prepared = prepareDiagram(source);
      if (round % 6 === 2 && (await read(source)).nested) counts.nested++;
      if (typeof prepared !== 'string') await draw(prepared);
      continue;
    }
    const soup = round % 3 === 0, kind = kinds[Math.floor(round / 3) % kinds.length], most = of([80, 400, 1500, 2990]);
    let source = soup ? of([...DRAWN, ...HARMFUL, of(SOUP)]) + of(['\n', ' ', ' LR\n', '', ';']) : `${kind}\n`;
    if (soup) for (let pieces = 1 + pick(14); pieces--;) source += of(SOUP);
    else for (const lines = Array.from({ length: 1 + pick(4) }, () => of(LINES_OF[kind])); ;) {
      const line = of(lines)(pick, of(NUMBERS));
      if (source.length + line.length > most) break;
      source += line + '\n';
    }
    const prepared = prepareDiagram(source);
    let type = '';
    try { type = mermaid.detectType(source); } catch { /* no kind of Mermaid's */ }
    if (/^(?:packet|block|swimlane)/.test(type)) { counts.harmful++; assert.equal(refused(source), true, JSON.stringify(source)); }
    if (typeof prepared === 'string') { counts.refused++; if (/excludes|tickInterval/.test(source) && (await read(source)).walks) counts.walks++; continue; }
    const { text } = prepared;
    if (prepared.type === 'gantt') assert.equal((await read(text)).walks, false, JSON.stringify(text));
    counts.let++;
    let { svg, ms } = await draw(prepared);
    if (ms > budget) ms = Math.min(ms, await fastest(prepared, 4));
    if (ms > slowest[0]) slowest = [ms, text];
    assert.ok(ms <= budget, `${ms.toFixed(0)} ms (budget ${budget.toFixed(0)}): ${JSON.stringify(text)}`);
    assert.ok(svg.length <= LIMITS.maxOutputLength);
    if (svg) { counts.drawn++; if (!soup) drawnKinds.add(kind); }
  }
  t.diagnostic(`${JSON.stringify(counts)}; heaviest flowchart ${yardstick.toFixed(1)} ms, slowest ${slowest[0].toFixed(1)} ms: ${JSON.stringify(slowest[1].slice(0, 120))}`);
  assert.deepEqual(kinds.filter(kind => !drawnKinds.has(kind)), [], 'every kind was drawn');
  assert.ok(counts.drawn > 1000 && counts.harmful > 400 && counts.nested > 400 && counts.walks > 50, JSON.stringify(counts));
});
