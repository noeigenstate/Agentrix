// Small random documents and random changes to them, from a seed.
export function createDice(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  return { int, pick: (items) => items[int(0, items.length - 1)], chance: (share) => next() < share };
}

const ALIGNS = ['justify', 'justify', 'left', 'right', 'center'];
const SCRAPS = ['a', 'b', 'mm', 'i', 'abc', ' ', ' ', ' ', '  ', '-', '\u00ad', 'a\u00adb', 'mi\u00adim', 'a-b', '\n', '\u00a0', '\u{1f600}'];
const FONT_NAMES = ['small', 'wide', 'constructor'];

export function createWriter(dice, { maxBlocks = 6 } = {}) {
  let made = 0;
  const { int, pick, chance } = dice;
  const maybe = (share, fields) => (chance(share) ? fields() : {});
  const text = (most) => Array.from({ length: int(0, most) }, () => pick(SCRAPS)).join('');
  const font = () => {
    const space = int(0, 4);
    return { lead: int(1, 6), space, shrink: int(0, space), other: int(0, 4), widths: { a: int(0, 4), m: int(2, 7), '-': int(0, 3), i: 1 } };
  };
  const page = () => ({
    width: int(4, 30), height: int(5, 40), font: pick(FONT_NAMES), noteGap: int(0, 3),
    hyphenCost: pick([0, 3, 20, 1000]), clashCost: pick([0, 5, 40, 1000]),
    ...maybe(0.5, () => ({ noteFont: pick(FONT_NAMES) })), ...maybe(0.5, () => ({ noteIndent: int(0, 6), noteAlign: pick(ALIGNS) })),
  });
  const run = (heads, notes, most) => {
    const own = maybe(0.3, () => ({ font: pick(FONT_NAMES) }));
    if (notes && chance(0.25)) return { note: runs(heads, false, 5), ...own };
    if (heads.length && chance(0.15)) return { ref: pick(heads), ...own };
    return { text: text(most), ...own };
  };
  const runs = (heads, notes = true, most = 7) => Array.from({ length: int(0, 2) }, () => run(heads, notes, most));
  const shared = () => ({
    ...maybe(0.5, () => ({ before: int(0, 5), after: int(0, 5) })), ...maybe(0.3, () => ({ font: pick(FONT_NAMES) })),
    ...maybe(0.1, () => ({ newPage: true })),
  });
  const keeps = () => ({ ...maybe(0.15, () => ({ keep: true })), ...maybe(0.15, () => ({ keepNext: true })) });
  // Fills `count` rows with cells that meet nowhere, by the same leftmost rule a reader of the rules would use.
  const rows = (cols, count, heads) => {
    const taken = Array.from({ length: count }, () => new Array(cols).fill(false));
    return taken.map((row, r) => {
      const cells = [];
      for (let c = 0; c < cols; c += 1) {
        if (row[c]) continue;
        const span = c + 1 < cols && !row[c + 1] && chance(0.2) ? 2 : 1;
        const down = chance(0.3) ? int(1, Math.min(3, count - r)) : 1;
        for (let y = r; y < r + down; y += 1) taken[y].fill(true, c, c + span);
        cells.push({
          runs: runs(heads, true, 5), ...maybe(0.3, () => ({ align: pick(ALIGNS) })), ...maybe(0.2, () => ({ font: pick(FONT_NAMES) })),
          ...(span > 1 ? { span } : {}), ...(down > 1 ? { down } : {}),
        });
      }
      return { cells };
    });
  };
  const block = (heads, id = `b${made += 1}`) => {
    const kind = pick(['para', 'para', 'table']);
    if (kind === 'para') {
      const left = int(0, 4);
      return {
        kind, id, runs: runs(heads), ...shared(), ...keeps(), ...maybe(0.5, () => ({ align: pick(ALIGNS) })),
        ...maybe(0.4, () => ({ left, right: int(0, 3), first: int(-left, 5) })), ...maybe(0.5, () => ({ orphans: int(1, 3), widows: int(1, 3) })),
      };
    }
    const cols = Array.from({ length: int(1, 3) }, () => (chance(0.4) ? { width: int(1, 10) } : { share: int(1, 4) }));
    const head = int(0, 2);
    return { kind, id, cols, rows: [...rows(cols.length, head, heads), ...rows(cols.length, int(1, 3), heads)], head, gap: int(0, 2), pad: int(0, 1), ...shared(), ...keeps() };
  };
  const heading = (id, heads) => ({
    kind: 'head', id, level: int(1, 4), runs: runs(heads, true, 4), ...shared(), ...maybe(0.2, () => ({ align: pick(ALIGNS) })),
  });
  // One paragraph of many short words in several fonts, where ties and uneven spaces are common.
  const lines = () => ({
    kind: 'para', id: `b${made += 1}`,
    runs: Array.from({ length: int(2, 5) }, () => ({ text: `${pick(['a', 'i', 'mm', 'mi\u00adi'])} ${pick(['a', 'i', 'm'])} `, font: pick(FONT_NAMES) })),
  });
  // One table whose cells hold several lines with notes among them, and reach over up to three rows.
  const grid = () => {
    const cell = () => Array.from({ length: int(1, 3) }, () => (chance(0.4) ? { note: [{ text: pick(['a', 'a\na', 'i\na\ni']) }] } : { text: pick(['a\n', 'i\ni', '\n']) }));
    const body = rows(3, int(2, 5), []).map(({ cells }) => ({ cells: cells.map((old) => ({ ...old, runs: cell() })) }));
    return { kind: 'table', id: `b${made += 1}`, cols: [{ share: 1 }, { share: 2 }, { width: 6 }], rows: body, gap: int(0, 1) };
  };
  const doc = () => {
    const fonts = Object.fromEntries(FONT_NAMES.map((name) => [name, font()]));
    const look = pick(['mixed', 'mixed', 'lines', 'grid']);
    if (look === 'lines') return { page: page(), fonts, blocks: [lines()] };
    if (look === 'grid') return { page: page(), fonts, blocks: [grid()] };
    const heads = ['h1', 'h2', 'h3', 'h4', 'h5'].slice(0, int(0, Math.min(5, maxBlocks)));
    const blocks = Array.from({ length: int(0, maxBlocks - heads.length) }, () => block(heads));
    for (const id of heads) blocks.splice(int(0, blocks.length), 0, heading(id, heads));
    return { page: page(), fonts, blocks };
  };
  // One step that the rules accept for this document, apart from references that lose their heading.
  const step = ({ page: now, blocks }) => {
    const heads = blocks.filter(({ kind, numbered }) => kind === 'head' && numbered !== false).map(({ id }) => id);
    const target = blocks.length ? pick(blocks) : null;
    const before = chance(0.3) ? null : target?.id ?? null;
    const newHead = `n${made += 1}`;
    const fresh = () => (chance(0.25) ? heading(newHead, heads) : block(heads));
    const general = [
      () => ({ op: 'insert', before, block: fresh() }),
      () => ({ op: 'page', page: chance(0.5) ? { ...now, height: int(5, 40) } : page() }),
      () => ({ op: 'font', name: pick(FONT_NAMES), font: font() }),
    ];
    if (!target) return general[0]();
    const { id } = target;
    const change = [() => ({ op: 'remove', id }), () => ({ op: 'replace', id, block: fresh() })];
    const others = blocks.filter((other) => other !== target);
    change.push(() => ({ op: 'move', id, before: others.length && chance(0.8) ? pick(others).id : null }));
    if (target.kind === 'table') {
      const row = int(0, target.rows.length - 1);
      if (target.rows[row].cells.length) change.push(() => ({ op: 'cell', id, row, cell: int(0, target.rows[row].cells.length - 1), runs: runs(heads, true, 5) }));
      change.push(() => ({ op: 'rows', id, at: target.rows.length, remove: 0, insert: rows(target.cols.length, int(0, 2), heads) }));
    } else {
      const at = target.runs.findIndex((item) => item.text !== undefined);
      if (at >= 0) {
        const from = int(0, target.runs[at].text.length);
        const splice = () => ({ op: 'splice', id, run: at, at: from, remove: int(0, target.runs[at].text.length - from), insert: text(3) });
        change.push(splice, splice, splice);
      }
    }
    return (chance(0.3) ? pick(general) : pick(change))();
  };
  return { doc, step };
}
