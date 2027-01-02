import fs from 'node:fs';
import { amend, condition, paragraphs, rule, weighing } from './language.js';
import { Consignment } from './language.js';

// The tariff of Kestrelby is written in words (text/). This file puts the pages together and reads a bill out of them.
const page = (name) => fs.readFileSync(new URL(`./text/${name}.txt`, import.meta.url), 'utf8').split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('#'));

const fuel = Object.fromEntries(page('fuel').map((line) => line.split(/ +/)).map(([year, ...percent]) => [year, percent.map(Number)]));
const fuelIndex = (c) => fuel[c.date.slice(0, 4)]?.[Number(c.date.slice(5, 7)) - 1] ?? fuel.later[0];

const chapter = (name) => paragraphs(page(name));
const vouchers = chapter('vouchers').map((one) => rule(one, fuelIndex));
const printed = [...chapter('handling'), ...chapter('surcharges'), ...chapter('customers'), { title: 'the vouchers', lines: [] }, ...chapter('closing')];
const rules = amend(printed, page('amendments')).map((one) => (one.title === 'the vouchers' ? { fits: () => true, run: (c) => vouchers.find(({ fits }) => fits(c))?.run(c) } : rule(one, fuelIndex)));
const refusals = chapter('refusals').map(({ title, lines }) => ({ word: title, fits: condition(lines) }));
const ways = chapter('weight').map(({ lines }) => ({ fits: condition(lines), weigh: weighing(lines.at(-1)) }));

const instead = [], places = [];
for (const { title, lines } of paragraphs(page('places'))) {
  if (title.endsWith(' instead')) { instead.push({ zone: title.split(' ')[0], fits: condition(lines) }); continue; }
  for (const line of [...lines, title]) {
    const [, low, high = low, zone] = /^(?:but )?(\d{5})(?:-(\d{5}))? (\w+)/.exec(line);
    places.push({ low, high, zone });
  }
}
const zoneOf = (c) => instead.find(({ fits }) => fits(c))?.zone ?? places.find(({ low, high }) => c.to >= low && c.to <= high)?.zone ?? 'white';

const ZONES = ['green', 'yellow', 'orange', 'red', 'white'];
const lists = paragraphs(page('carriage')).map(({ title, lines }) => {
  const [, service, , until = '9999-12-31'] = /: (\w+)( until (.*))?$/.exec(title), rows = lines.map((line) => line.split(/ +/));
  return { service, until, rows: rows.slice(0, -1).map((row) => row.map(Number)), more: rows.at(-1).slice(1).map(Number) };
});

function carriage(c) {
  const { rows, more } = lists.find(({ service, until }) => service === c.service && c.date <= until), column = ZONES.indexOf(c.zone) + 1, cents = (x) => Math.round(x * 100);
  const row = rows.find(([kg]) => c.weight <= kg * 1000);
  return row ? cents(row[column]) : cents(rows.at(-1)[column]) + Math.ceil((c.weight - rows.at(-1)[0] * 1000) / (more[0] * 1000)) * cents(more[column]);
}

export function readOut(order) {
  if (!lists.some(({ service }) => service === order.service)) return { refused: 'service' };
  const c = new Consignment(order);
  c.zone = zoneOf(c);
  c.weight = ways.find(({ fits }) => fits(c)).weigh(c);
  const refusal = refusals.find(({ fits }) => fits(c));
  if (refusal) return { refused: refusal.word };
  c.charge('BASE', carriage(c));
  for (const { fits, run } of rules) {
    if (c.stopped) break;
    if (fits(c)) run(c);
  }
  return { currency: 'KSB', lines: Object.fromEntries(Object.entries(c.lines).filter(([, cents]) => cents !== 0)), total: c.bill };
}
