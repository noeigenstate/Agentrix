// Seeded documents. A sort names only what a point is about, as chances from 0 to 1, so that another fault costs it nothing.
export function chance(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (from, to) => from + Math.floor(next() * (to - from + 1));
  return { int, is: (odds = 0) => next() < odds, pick: (list) => list[int(0, list.length - 1)] };
}

const times = (count, make) => Array.from({ length: count }, (_, index) => make(index));
const PLACES = ['justify', 'left', 'right', 'center'];

export function makeFont({ int, is }, sort) {
  const space = int(1, sort.shrink ? 4 : 2);
  return { lead: int(...(sort.lead ?? [8, 12])), space, shrink: is(sort.shrink) ? int(0, space) : 0, other: int(1, 2),
    ...(is(sort.widths) && { widths: { i: int(0, 1), m: int(2, 5), '-': int(1, 3), '😀': 3 } }) };
}

function word({ int, is, pick }, sort) {
  const letters = times(int(...(sort.letters ?? [1, 6])), () => pick([...'abeimo']));
  const at = int(1, letters.length);
  if (is(sort.soft)) letters.splice(at, 0, '\u00ad');
  else if (is(sort.dash)) letters.splice(at, 0, pick(['-', '-', '--', '\u00a0']));
  if (is(sort.odd)) letters.splice(int(0, letters.length), 0, pick(['\u00ad', '\u00ad\u00ad', '-', '😀', ' ']));
  return letters.join('');
}

export function makeText(random, sort, words) {
  const { is, pick } = random;
  return times(words, () => word(random, sort) + (is(sort.breaks) ? pick(['\n', '\n', ' \n', '\n\n']) : is(sort.odd) ? pick(['  ', '', '\u00ad ']) : ' ')).join('').replace(/ $/, '');
}

// Runs of text with notes, references and other fonts between them.
export function makeRuns(random, sort, { words = sort.words, heads = [], inNote = false } = {}) {
  const { int, is, pick } = random, font = () => (is(sort.fonts) ? { font: pick(['body', 'small', 'tall']) } : {});
  const pieces = times(int(1, 3), () => [
    { text: makeText(random, sort, Math.ceil(int(...words) / 3)) + (is(0.7) ? '' : ' '), ...font() },
    ...(is(sort.refs) && heads.length ? [{ ref: pick(heads), ...font() }] : []),
    ...(!inNote && is(sort.notes) ? [{ note: makeRuns(random, sort, { words: sort.noteWords ?? [1, 9], heads, inNote: true }), ...font() }] : []),
  ]);
  return is(sort.empty) ? [] : pieces.flat();
}

export function makeRows(random, sort, { cols, head, count, heads }) {
  const { int, is, pick } = random, taken = times(count, () => cols.map(() => false));
  return taken.map((own, row) => {
    const cells = [], end = row < head ? head : count;
    for (let col = own.indexOf(false); col >= 0; col = own.indexOf(false)) {
      const span = is(sort.spans) && own[col + 1] === false ? 2 : 1, down = is(sort.downs) ? int(1, Math.min(3, end - row)) : 1;
      for (const line of taken.slice(row, row + down)) line.fill(true, col, col + span);
      cells.push({
        runs: makeRuns(random, sort, { words: sort.cellWords ?? [1, 5], heads }), ...(span > 1 && { span }), ...(down > 1 && { down }),
        ...(is(sort.aligns) && { align: pick(PLACES) }), ...(is(sort.fonts) && { font: pick(['body', 'small', 'tall']) }),
      });
    }
    return { cells };
  });
}

function makeTable(random, sort, heads) {
  const { int, is } = random, cols = times(int(1, 4), () => (is(0.4) ? { width: int(1, 9) } : { share: int(1, 5) })), count = int(...(sort.rows ?? [1, 5]));
  const head = is(sort.heads) ? Math.min(int(1, 2), count - 1) : 0;
  return { cols, rows: makeRows(random, sort, { cols, head, count, heads }), ...(head && { head }), ...(is(0.6) && { gap: int(0, 4) }), ...(is(0.5) && { pad: int(0, 3) }) };
}

// The part of a block every kind has, and what its kind adds. `heads` are the headings a reference may name.
export function makeBlock(random, sort, { kind, id, level, numbered }, heads = []) {
  const { int, is, pick } = random, shared = {
    kind, id, ...(is(sort.gaps) && { before: int(0, 12) }), ...(is(sort.gaps) && { after: int(0, 12) }),
    ...(is(sort.newPage) && { newPage: true }), ...(is(sort.fonts) && { font: pick(['small', 'tall']) }),
  };
  const align = is(sort.aligns) ? pick(PLACES) : sort.align ?? 'left';
  if (kind === 'head') return { ...shared, level, ...(numbered ? {} : { numbered }), runs: makeRuns(random, sort, { words: sort.headWords ?? [1, 4], heads }), ...(is(sort.aligns) && { align }) };
  const hold = { ...(is(sort.keeps) && { keep: true }), ...(is(sort.keeps) && { keepNext: true }) };
  if (kind === 'table') return { ...shared, ...hold, ...makeTable(random, sort, heads) };
  const left = is(sort.indents) ? int(0, 6) : 0;
  return {
    ...shared, ...hold, runs: makeRuns(random, sort, { heads }), align,
    ...(is(sort.ends) ? {} : { orphans: int(1, 4), widows: int(1, 4) }),
    ...(sort.indents && { left, right: int(0, 3), first: int(-left, 6) }),
  };
}

export function makeDoc(random, sort) {
  const { int, is, pick } = random;
  const plan = times(int(...(sort.blocks ?? [1, 1])), (index) => ({ kind: pick(sort.kinds ?? ['para']), id: index ? `b${index}` : 'constructor', level: int(1, 4), numbered: !is(sort.plainHeads) }));
  const heads = plan.filter(({ kind, numbered }) => kind === 'head' && numbered).map(({ id }) => id), costs = [0, 1, 9, 40, 200, 1000];
  return {
    page: {
      width: int(...(sort.width ?? [10, 30])), height: int(...(sort.height ?? [10000, 10000])), font: 'body', ...(is(0.8) && { hyphenCost: pick(costs) }), ...(is(0.8) && { clashCost: pick(costs) }),
      ...(is(sort.noteFont) && { noteFont: 'small' }), ...(is(sort.noteGap) && { noteGap: int(0, 12) }),
      ...(is(sort.noteIndent) && { noteIndent: int(0, 12) }), ...(is(sort.noteIndent) && { noteAlign: pick(PLACES) }),
    },
    fonts: { body: makeFont(random, sort), small: makeFont(random, sort), tall: makeFont(random, { ...sort, lead: [11, 20] }) },
    blocks: plan.map((one) => makeBlock(random, sort, one, heads)),
  };
}
