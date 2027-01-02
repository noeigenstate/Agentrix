// The one engine: a region's rule file is read once, the order's facts are looked up in it, and its steps are booked in turn.
import fs from 'node:fs';
import { basePrice } from './base.js';
import { holds } from './conditions.js';
import { billableGrams, orderFacts } from './facts.js';
import { runSteps } from './steps.js';

const RULES = new URL('../rules/', import.meta.url);
const loaded = new Map();

function rulesOf(region) {
  if (loaded.has(region)) return loaded.get(region);
  if (typeof region !== 'string' || !/^[a-z]+$/.test(region)) throw new RangeError('unknown region');
  const file = new URL(`${region}.json`, RULES);
  if (!fs.existsSync(file)) throw new RangeError('unknown region: ' + region);
  const rules = JSON.parse(fs.readFileSync(file, 'utf8'));
  loaded.set(region, rules);
  return rules;
}

function zoneOf({ special = [], ranges, other }, facts) {
  const named = special.find((entry) => holds(entry.when, facts));
  if (named) return named.zone;
  return ranges.find(([low, high]) => low <= facts.to && facts.to <= high)?.[2] ?? other;
}

export function factsOf(rules, order) {
  const facts = orderFacts(order);
  facts.zone = zoneOf(rules.zones, facts);
  facts.billable = billableGrams(rules.weight.find((entry) => holds(entry.when, facts)), order.parcels);
  return facts;
}

export function price(rules, order) {
  const facts = factsOf(rules, order);
  const refusal = rules.refuse.find((entry) => holds(entry.when, facts));
  if (refusal) return { refused: refusal.reason };
  const base = basePrice(rules.base, facts);
  if (base === null) return { refused: 'no-rate' };
  const lines = runSteps(rules.steps, facts, new Map([['BASE', base]]));
  const kept = [...lines].filter(([, amount]) => amount !== 0);
  return { currency: rules.currency, lines: Object.fromEntries(kept), total: kept.reduce((sum, [, amount]) => sum + amount, 0) };
}

export const evaluate = (region, order) => price(rulesOf(region), order);
