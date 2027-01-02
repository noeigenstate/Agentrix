// The little language of the tariff text. A paragraph is a title at the margin and indented lines; "--" is a remark.
//   if / and / or if   conditions; "or if" starts a second set
//   over and under leave the figure itself out, from and up to take it in; days run from 1 Monday to 7 Sunday

export class Consignment {
  lines = {};
  stopped = false;

  constructor(order) {
    const { parcels } = order, dims = (x) => [x.length, x.width, x.height];
    Object.assign(this, order, { card: order.tier, voucher: order.coupon, day: new Date(order.date).getUTCDay() || 7, yearDay: order.date.slice(5) });
    this.contents = parcels.map((x) => x.kind);
    this.pieces = parcels.reduce((n, x) => n + x.count, 0);
    this['scale weight'] = parcels.reduce((n, x) => n + x.count * x.grams, 0);
    this['heaviest piece'] = Math.max(...parcels.map((x) => x.grams));
    this.length = Math.max(...parcels.flatMap(dims));
    this.girth = Math.max(...parcels.map((x) => 2 * dims(x).reduce((a, b) => a + b) - Math.max(...dims(x))));
  }

  of(code) { return this.lines[code] ?? 0; }
  charge(code, cents) { this.lines[code] = this.of(code) + cents; }
  get bill() { return Object.values(this.lines).reduce((a, b) => a + b, 0); }
}

export function paragraphs(lines) {
  const list = [];
  for (const line of lines) {
    if (!line.startsWith(' ')) list.push({ title: line, lines: [] });
    else if (!line.trim().startsWith('--')) list.at(-1).lines.push(line.trim());
  }
  return list;
}

export function amend(rules, lines) {
  const list = rules.map((one) => ({ ...one }));
  for (let i = 0; i < lines.length; i += 1) {
    const reading = /^in "(.*)" read (.*) for (.*)$/.exec(lines[i]), insert = /^(?:after "(.*)"|at the beginning) insert$/.exec(lines[i]);
    if (reading) {
      const one = list.find(({ title }) => title === reading[1]);
      one.lines = one.lines.map((line) => line.replace(reading[3], reading[2]));
    }
    if (insert) {
      const end = lines.indexOf('end', i);
      list.splice(insert[1] ? list.findIndex(({ title }) => title === insert[1]) + 1 : 0, 0, ...paragraphs(lines.slice(i + 1, end)));
      i = end;
    }
  }
  return list;
}

// "4.50" is money, "5 kg" a weight, "120 cm" a length, "7" a number
const figure = (text) => (text.endsWith(' kg') ? Math.round(parseFloat(text) * 1000) : text.endsWith(' cm') ? parseInt(text, 10) : text.includes('.') ? Math.round(Number(text) * 100) : Number(text));
const words = (text) => text.split(/, | or /);
const PHRASES = [
  [/^(service|zone|card|channel|payment|customer|voucher) is not (.*)$/, (name, list) => (c) => !words(list).includes(c[name])],
  [/^(service|zone|card|channel|payment|customer|voucher) is (.*)$/, (name, list) => (c) => words(list).includes(c[name])],
  [/^(\w+) is on the bill$/, (code) => (c) => c.of(code) !== 0],
  [/^(.*) over (.*)$/, (name, x) => (c) => c[name] > figure(x)],
  [/^(.*) under (.*)$/, (name, x) => (c) => c[name] < figure(x)],
  [/^coming from (.*)$/, (list) => (c) => words(list).some((x) => c.from >= x.slice(0, 5) && c.from <= x.slice(-5))],
  [/^going to (.*)$/, (list) => (c) => words(list).some((x) => c.to >= x.slice(0, 5) && c.to <= x.slice(-5))],
  [/^(.*) from (.*)$/, (name, x) => (c) => c[name] >= figure(x)],
  [/^(.*) up to (.*)$/, (name, x) => (c) => c[name] <= figure(x)],
  [/^dated (.*)\.\.(.*)$/, (first, last) => (c) => c.date >= first && (last === '' || c.date <= last)],
  [/^every year on (.*)$/, (list) => (c) => words(list).includes(c.yearDay)],
  [/^every year (.*)\.\.(.*)$/, (first, last) => (c) => c.yearDay >= first && c.yearDay <= last],
  [/^not on day (.*)$/, (list) => (c) => !words(list).includes(String(c.day))],
  [/^on day (.*)$/, (list) => (c) => words(list).includes(String(c.day))],
  [/^on (.*)$/, (list) => (c) => words(list).includes(c.date)],
  [/^with all of (.*)$/, (list) => (c) => words(list).every((x) => c.options.includes(x))],
  [/^with (.*)$/, (list) => (c) => words(list).some((x) => c.options.includes(x))],
  [/^without (.*)$/, (list) => (c) => !words(list).some((x) => c.options.includes(x))],
  [/^containing all of (.*)$/, (list) => (c) => words(list).every((x) => c.contents.includes(x))],
  [/^containing (.*)$/, (list) => (c) => words(list).some((x) => c.contents.includes(x))],
  [/^not containing (.*)$/, (list) => (c) => !words(list).some((x) => c.contents.includes(x))],
];

function phrase(text) {
  for (const [pattern, make] of PHRASES) {
    const found = pattern.exec(text);
    if (found) return make(...found.slice(1));
  }
  throw new Error('not understood: ' + text);
}

export function condition(lines) {
  const sets = [];
  for (const line of lines) {
    const [, head, text] = /^(if|or if|and) (.*)$/.exec(line) ?? [];
    if (!head) continue;
    if (head !== 'and') sets.push([]);
    sets.at(-1).push(phrase(text));
  }
  return (c) => !sets.length || sets.some((set) => set.every((holds) => holds(c)));
}

// A percentage in full coins. Halves go away from zero unless the text says otherwise.
function percent(cents, rate, coin, way) {
  const exact = Math.abs(cents * Math.round(rate * 100)), unit = coin * 10000, whole = Math.floor(exact / unit), rest = exact - whole * unit;
  const up = way === 'up' ? rest > 0 : way === 'down' ? false : way === 'half-even' ? rest * 2 > unit || (rest * 2 === unit && whole % 2 === 1) : rest * 2 >= unit;
  return Math.sign(cents * rate) * (whole + (up ? 1 : 0)) * coin || 0;
}

// An amount, a percentage, or a choice: by zone (green 4.50, others 3.00), by length (up to 140 cm 4.75, above 9.00)
function choice(text, read) {
  const found = /^by ([a-z ]+) \((.*)\)$/.exec(text);
  if (!found) return () => read(text);
  const [, name, list] = found, options = list.split(', ').map((one) => [one.slice(0, one.lastIndexOf(' ')), one.slice(one.lastIndexOf(' ') + 1)]);
  return (c) => read(options.find(([key]) => key === 'others' || key === 'above' || (key.startsWith('up to ') ? c[name] <= figure(key.slice(6)) : c[name] === key))[1]);
}

const SIDE = / (rounded .*|at least .*|at most .*)$/;
function amount(text, fuelIndex) {
  const limits = { least: -Infinity, most: Infinity, coin: 1, way: '' };
  let main = text;
  for (let found = /,(?= (rounded|at least|at most) )/.exec(main) && /^(.*), ((?:rounded|at least|at most) [^,]*)$/.exec(main);
    found; found = /^(.*), ((?:rounded|at least|at most) [^,]*)$/.exec(main)) {
    main = found[1];
    const last = found[2].split(' ').at(-1);
    if (SIDE.test(' ' + found[2]) && found[2].startsWith('at least')) limits.least = figure(last);
    else if (found[2].startsWith('at most')) limits.most = figure(last);
    else Object.assign(limits, { coin: figure(last), way: found[2].split(' ').length > 3 ? found[2].split(' ')[1] : '' });
  }
  const fit = (cents) => Math.min(limits.most, Math.max(limits.least, cents));
  const share = /^(.*) of (the bill|the value|[A-Z][A-Z +]*)$/.exec(main);
  if (share && !main.includes(' for every ')) {
    const rate = share[1] === 'the fuel index' ? fuelIndex : choice(share[1], parseFloat);
    const base = { 'the bill': (c) => c.bill, 'the value': (c) => c.value }[share[2]] ?? ((c) => share[2].split(' + ').reduce((sum, code) => sum + c.of(code), 0));
    return (c) => fit(percent(base(c), rate(c), limits.coin, limits.way));
  }
  const every = /^(?:(.*) plus )?(.*) for every ([\d.]+(?: kg| cm)?) of ([a-z ]+?)(?: above (.*))?$/.exec(main);
  if (!every) { const flat = choice(main, figure); return (c) => fit(flat(c)); }
  const flat = every[1] ? choice(every[1], figure) : () => 0, each = choice(every[2], figure), step = figure(every[3]), free = every[5] ? figure(every[5]) : 0;
  return (c) => fit(flat(c) + Math.ceil(Math.max(0, c[every[4]] - free) / step) * each(c));
}

const ACTIONS = [
  [/^charge (\w+) (.*)$/, (code, text, fuel) => { const cents = amount(text, fuel); return (c) => c.charge(code, cents(c)); }],
  [/^set (\w+) to (.*)$/, (code, text, fuel) => { const cents = amount(text, fuel); return (c) => { c.lines[code] = cents(c); }; }],
  [/^drop (.*)$/, (codes) => (c) => words(codes).forEach((code) => { c.lines[code] = 0; })],
  [/^keep the dearest of (.*)$/, (codes) => (c) => {
    const list = words(codes), dearest = Math.max(...list.map((code) => c.of(code))), kept = list.find((code) => c.of(code) === dearest);
    for (const code of list) if (code !== kept) c.lines[code] = 0;
  }],
  [/^raise the bill to (.*) with (\w+)$/, (text, code) => { const cents = amount(text); return (c) => c.charge(code, Math.max(0, cents(c) - c.bill)); }],
  [/^lower the bill to (.*) with (\w+)$/, (text, code) => { const cents = amount(text); return (c) => c.charge(code, Math.min(0, cents(c) - c.bill)); }],
  [/^round the bill to (.*) with (\w+)$/, (text, code) => (c) => c.charge(code, percent(c.bill, 100, figure(text), '') - c.bill)],
  [/^stop here$/, () => (c) => { c.stopped = true; }],
];

export function rule({ title, lines }, fuelIndex) {
  for (const [pattern, make] of ACTIONS) {
    const found = pattern.exec(lines.at(-1));
    if (found) return { fits: condition(lines), run: make(...found.slice(1), fuelIndex) };
  }
  throw new Error('not understood: ' + title);
}

// weigh every piece, 5000 cm3 count as 1 kg, in full 0.5 kg, at least 1 kg
export function weighing(text) {
  const [, which, , perKilo, step, , least = '0'] = /^weigh (every piece|all pieces together)(, (\d+) cm3 count as 1 kg)?, in full ([\d.]+) kg(, at least ([\d.]+) kg)?$/.exec(text);
  const size = (x) => x.length * x.width * x.height, full = (grams, cm3) => Math.ceil(Math.max(grams, perKilo ? Math.ceil(cm3 * 1000 / Number(perKilo)) : 0) / (step * 1000)) * step * 1000;
  return (c) => Math.max(least * 1000, which === 'every piece'
    ? c.parcels.reduce((n, x) => n + x.count * full(x.grams, size(x)), 0)
    : full(c['scale weight'], c.parcels.reduce((n, x) => n + x.count * size(x), 0)));
}
