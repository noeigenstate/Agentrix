// The steps of a rule file, run in the order they stand in; `lines` maps a code to its amount.
import { amountOf, numberFor, rounded } from './amounts.js';
import { holds } from './conditions.js';

const book = (lines, code, amount) => lines.set(code, (lines.get(code) ?? 0) + amount);

function keepHighest(lines, codes) {
  const present = codes.filter((code) => lines.get(code));
  const best = Math.max(...present.map((code) => lines.get(code))), kept = present.find((code) => lines.get(code) === best);
  for (const code of present) if (code !== kept) lines.delete(code);
}

const ACTIONS = {
  add: (step, facts, lines) => book(lines, step.code, amountOf(step, facts, lines)),
  set: (step, facts, lines) => lines.set(step.code, amountOf(step, facts, lines)),
  drop: (step, facts, lines) => step.codes.forEach((code) => lines.delete(code)),
  highest: (step, facts, lines) => keepHighest(lines, step.codes),
  lift: (step, facts, lines) => book(lines, step.code, Math.max(0, numberFor(step.amount, facts) - facts.sum)),
  cap: (step, facts, lines) => book(lines, step.code, Math.min(0, numberFor(step.amount, facts) - facts.sum)),
  round: (step, facts, lines) => book(lines, step.code, rounded(facts.sum, step) - facts.sum),
};

// The facts as they stand now: the running sum and the codes booked so far change from step to step.
function current(facts, lines) {
  const booked = [...lines].filter(([, amount]) => amount !== 0);
  return { ...facts, sum: booked.reduce((sum, [, amount]) => sum + amount, 0), lines: new Set(booked.map(([code]) => code)) };
}

export function runSteps(steps, facts, lines) {
  for (const step of steps) {
    const now = current(facts, lines);
    if (!holds(step.when, now)) continue;
    if (step.do === 'stop') break;
    const chosen = step.do === 'first' ? step.steps.find((one) => holds(one.when, now)) : step;
    if (chosen) ACTIONS[chosen.do](chosen, now, lines);
  }
  return lines;
}
