// The rule files against the old engines: seeded orders, every rule of a file aimed at until it has changed a result.
// legacy/ may be gone already; TARIFFMERGE_LEGACY then names the folder of a copy, and without one there is nothing to compare.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomInt } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { price } from '../src/evaluate.js';
import { evaluate } from '../src/index.js';
import { aimsOf, allSteps, beside, orderFor, plainOrder, randomFrom } from './orders.js';

const SEED = Number(process.env.TARIFFMERGE_SEED ?? randomInt(2 ** 31)), ORDERS = Number(process.env.TARIFFMERGE_ORDERS ?? 1000), TRIES = 1500;
const LEGACY = process.env.TARIFFMERGE_LEGACY ?? fileURLToPath(new URL('../legacy', import.meta.url));
const ONLY = process.env.TARIFFMERGE_REGION;
const REGIONS = fs.readdirSync(new URL('../rules/', import.meta.url)).map((file) => path.basename(file, '.json')).filter((region) => !ONLY || region === ONLY);

const without = (list, one) => list.filter((other) => other !== one);
// Every rule of a file with the file as it would be without it.
function rulesApart(rules) {
  const { zones, weight, refuse, steps } = rules;
  return [
    ...zones.special.map((rule) => ({ rule, rest: { ...rules, zones: { ...zones, special: without(zones.special, rule) } } })),
    ...weight.slice(0, -1).map((rule) => ({ rule, rest: { ...rules, weight: without(weight, rule) } })),
    ...refuse.map((rule) => ({ rule, rest: { ...rules, refuse: without(refuse, rule) } })),
    ...allSteps(rules).map((rule) => ({ rule, rest: { ...rules, steps: without(steps, rule).map((step) => (step.steps ? { ...step, steps: without(step.steps, rule) } : step)) } })),
  ];
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

for (const region of REGIONS) {
  test(`${region} agrees with its old engine`, { skip: !fs.existsSync(LEGACY) && 'legacy/ is gone' }, async (t) => {
    t.diagnostic(`TARIFFMERGE_SEED=${SEED}`);
    const { legacyQuote } = await import(pathToFileURL(path.join(LEGACY, 'index.js')).href);
    const rules = JSON.parse(fs.readFileSync(new URL(`../rules/${region}.json`, import.meta.url), 'utf8')), r = randomFrom(SEED);
    let compared = 0;
    const agree = (order) => {
      const answer = evaluate(region, order);
      assert.deepEqual(answer, legacyQuote(region, order), JSON.stringify(order));
      compared += 1;
      return answer;
    };
    const aimed = (rule) => orderFor(r, rules, aimsOf(r, rules, rule), 6) ?? plainOrder(r, rules), parts = rulesApart(rules), idle = [];
    for (const { rule, rest } of parts) {
      let felt = false;
      for (let i = 0; i < TRIES && !felt; i += 1) {
        const order = aimed(rule);
        felt = !same(agree(order), price(rest, order));
      }
      if (!felt) idle.push(JSON.stringify(rule));
    }
    assert.deepEqual(idle, [], 'rules that never changed a result');
    for (let i = 0; compared < ORDERS; i += 1) {
      const order = i % 3 === 0 ? plainOrder(r, rules) : aimed(r.pick(parts).rule);
      agree(i % 2 ? beside(r, order) : order);
    }
    t.diagnostic(`${compared} orders, ${parts.length} rules felt`);
  });
}
