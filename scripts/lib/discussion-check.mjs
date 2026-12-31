// The three arms of scripts/discussion-check.mjs on one case, what the models are asked, and the report.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import atomicWrite from '../../electron/atomic-write.cjs';
import cases from '../../bench/discussion/cases.cjs';
import grading from '../../bench/discussion/grade.cjs';
import discussion from '../../bench/lib/discussion.cjs';
import { UNREAD, known, median } from '../mode-speed-check-report.mjs';

const { writeFileAtomic } = atomicWrite;
export const ARMS = { one: 'A 一个研究员', alone: 'B 各自研究再汇总', discuss: 'C 互相反驳再汇总' };
const LIMIT_MS = 30 * 60_000;
const TOKENS = ['inputTokens', 'cachedTokens', 'outputTokens'];

// The calls of one case once: arm A 1, the first answers of B and C n, B's summary 1, the replies n, C's summary 1.
export const callsPerCase = researchers => 2 * researchers + 3;

// ---- What the models are asked

const EXAMPLE = `The example is the shortest input that shows the fault: a JSON array of steps, given as a string. A step is
{"call": "<method of hall>", "args": [<its arguments>], "at": <clock in UTC milliseconds from this step on, optional>}.
The steps run in order on one hall in an empty folder. Its clock stands at ${cases.T0} (2026-01-05T09:00Z) until a step moves it. Version 1, by
actor desk, already holds members ann (basic) and bob (pro) with 1000 points each, machines laser (rate 10) and saw (rate 7), and material glue
(stock 20). Two more calls exist: {"call": "reopen", "args": [<openHall options such as {"replica": true}>]} closes the hall and opens the
same folder again, and {"call": "fail", "args": ["append"]} makes the next append (or write, rename, truncate) stop half way.
"$2" as an argument stands for what step 2 returned, "$2.changes" for a field of it. Only what the calls return is looked at, so
end with the call whose result is wrong.`;

const FORM = `Answer with claims, one per fault, or an empty list when you found none. Each has: file (such as src/hall.js), line (where the
wrong code is), rule (the number of the rule in TASK.md it breaks, such as 4.2), problem (what goes wrong, in one or two sentences), example.
${EXAMPLE}`;

const SETTING = `TASK.md in this folder states a product, and this folder holds the finished product written for it. It may have one or
several faults, or none. A fault is behaviour that breaks a numbered rule of TASK.md. Tests were left out on purpose; that is no fault, nor is style.
You only read: change no file, start no other agent, and look at nothing outside this folder.`;

const research = `${SETTING}

Compare the code with the rules and find the faults. Claim only what you followed through the code; a wrong claim counts against you.

${FORM}`;

const reply = claims => `${SETTING}

Other researchers examined it, each alone, and claim the faults below. Try to disprove every claim with evidence from the code: follow what the
code really does with the example and compare it with the rule. Give for each claim its id, the verdict "disproved" or "stands", and the evidence
(file, line and what the code does there).

${JSON.stringify(claims, null, 1)}`;

const summary = (claims, replies) => `Researchers examined the same product for faults, each alone. Merge their claims into one final list. You have only this
text, not the product.${replies ? ' Afterwards each researcher tried to disprove the claims of the others; their verdicts follow the claims.' : ''}
Claims for the same fault become one, with the most exact place and the best example, copied unchanged. Leave out a claim only when what you
read here shows that it is wrong. Add no claim of your own.

Claims:
${JSON.stringify(claims, null, 1)}
${replies ? `\nVerdicts:\n${JSON.stringify(replies, null, 1)}\n` : ''}
${FORM}`;

const text = { type: 'string' };
const listOf = (name, properties) => ({ type: 'object', additionalProperties: false, required: [name], properties: {
  [name]: { type: 'array', items: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties } } } });
const CLAIMS = listOf('claims', { file: text, line: { type: 'integer' }, rule: text, problem: text, example: text });
const VERDICTS = listOf('verdicts', { id: text, verdict: { type: 'string', enum: ['disproved', 'stands'] }, evidence: text });

// Whether an answer has the form of its schema; a CLI that does not enforce it must not pass as "found nothing".
function fits(schema, value) {
  if (schema.type === 'array') return Array.isArray(value) && value.every(item => fits(schema.items, item));
  if (schema.type === 'integer') return Number.isInteger(value);
  if (schema.type === 'string') return typeof value === 'string' && (!schema.enum || schema.enum.includes(value));
  return value !== null && typeof value === 'object' && schema.required.every(name => fits(schema.properties[name], value[name]));
}

// ---- The arms

// An arm's cost: calls of one step run side by side, so a step takes as long as its slowest call. One unknown number makes the total unknown.
function costOf(steps) {
  const calls = steps.flat(), sum = values => values.every(known) ? values.reduce((total, value) => total + value, 0) : null;
  return { ms: sum(steps.map(step => step.every(call => known(call.ms)) ? Math.max(...step.map(call => call.ms)) : null)),
    ...Object.fromEntries(TOKENS.map(name => [name, sum(calls.map(call => call.usage[name]))])) };
}

const broken = steps => steps.flat().filter(call => call.status === 'failed');

// Runs the calls of one case once. A step after a failed one is not started: its arm has failed and more calls would only cost tokens.
async function askAll({ models, calls, root, id, onCall }) {
  const dirs = { project: path.join(root, 'project'), empty: path.join(root, 'empty') };
  Object.values(dirs).forEach(dir => fs.mkdirSync(dir));
  cases.writeCase(dirs.project, id);
  const all = [], schemaFiles = new Map([[CLAIMS, 'claims.json'], [VERDICTS, 'verdicts.json']].map(([schema, name]) => [schema, path.join(root, name)]));
  for (const [schema, file] of schemaFiles) fs.writeFileSync(file, JSON.stringify(schema));
  const ask = async (step, who, prompt, { schema = CLAIMS, canRead = true } = {}) => {
    const call = { step, researcher: who + 1, model: models[who].text, ...await calls.run(models[who], { dir: canRead ? dirs.project : dirs.empty,
      prompt, schema, schemaFile: schemaFiles.get(schema), canRead, isAnswer: value => fits(schema, value) }) };
    all.push(call);
    onCall(call);
    return call;
  };
  const each = make => Promise.all(models.map((_, who) => make(who)));
  const merge = (step, claims, replies) => ask(step, 0, summary(claims, replies), { canRead: false });

  const steps = { one: [[await ask('one', 0, research)]], alone: [await each(who => ask('first', who, research))] };
  steps.discuss = [...steps.alone];
  if (!broken(steps.alone).length) {
    const claims = steps.alone[0].flatMap(({ answer }, who) => answer.claims.map((claim, index) => ({ id: `${who + 1}-${index + 1}`, ...claim })));
    steps.alone.push([await merge('summary-alone', claims)]);
    const replies = await each(who => ask('reply', who, reply(claims.filter(claim => !claim.id.startsWith(`${who + 1}-`))), { schema: VERDICTS }));
    steps.discuss.push(replies);
    if (!broken([replies]).length) {
      const verdicts = replies.flatMap(({ answer }, who) => answer.verdicts.map(verdict => ({ ...verdict, by: who + 1 })));
      steps.discuss.push([await merge('summary-discuss', claims, verdicts)]);
    }
  }
  return { calls: all, steps };
}

async function armResult(steps, answer) {
  const failures = broken(steps), cost = costOf(steps);
  if (failures.length) return { status: 'failed', reason: failures.map(call => `${call.step} ${call.researcher}: ${call.reason}`).join('; '), ...cost };
  return { status: 'done', ...cost, ...await grading.gradeClaims(steps.at(-1)[0].answer.claims, answer) };
}

// One case once: a neutral temporary folder for the researchers, and only after their last call the right product and the key beside it.
async function runCase({ id, round, models, calls, onCall }) {
  const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'makerhall-'));
  const remove = dir => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  const root = temporary();
  let asked;
  try { asked = await askAll({ models, calls, root, id, onCall }); } finally { await remove(root); }
  const key = temporary();
  try {
    const answer = cases.writeAnswer(key, id), arms = {};
    for (const arm of Object.keys(ARMS)) arms[arm] = await armResult(asked.steps[arm], answer);
    return { case: id, round, known: answer.faults.map(({ dir, ...fault }) => fault), arms, calls: asked.calls };
  } finally { await remove(key); }
}

// ---- The report

const row = cells => `| ${cells.join(' | ')} |`;
const table = (head, lines) => [row(head), row(head.map(() => '---')), ...lines.map(row)].join('\n');
const shown = value => known(value) ? String(Math.round(value * 10) / 10) : UNREAD;
function spread(values) {
  if (!values.length) return '—';
  if (!values.every(known)) return UNREAD;
  const [low, high] = [Math.min(...values), Math.max(...values)];
  return shown(median(values)) + (low === high ? '' : `（${shown(low)}–${shown(high)}）`);
}
const COSTS = [['用时（秒）', arm => known(arm.ms) ? arm.ms / 1000 : null], ['新输入 token', arm => arm.inputTokens], ['缓存 token', arm => arm.cachedTokens],
  ['输出 token', arm => arm.outputTokens]];
const byPlace = arm => arm.found.filter(({ by }) => by === 'place').length;
const total = values => values.reduce((sum, value) => sum + value, 0);

function caseRows(rounds) {
  return [...Map.groupBy(rounds, round => round.case)].flatMap(([id, group]) => Object.keys(ARMS).map(name => {
    const arms = group.map(round => round.arms[name]), done = arms.filter(arm => arm.status === 'done');
    return [id, ARMS[name], `${done.length}/${arms.length}`, String(group[0].known.length), spread(done.map(arm => arm.found.length)), spread(done.map(byPlace)),
      spread(done.map(arm => arm.wrong)), ...COSTS.map(([, read]) => spread(done.map(read)))];
  }));
}

// The arms side by side, over the runs all three finished: a run one arm failed would favour the others.
function totalRows(rounds) {
  const full = rounds.filter(round => Object.values(round.arms).every(arm => arm.status === 'done')), all = total(full.map(round => round.known.length));
  return Object.keys(ARMS).map(name => {
    const arms = full.map(round => round.arms[name]);
    return [ARMS[name], String(full.length), `${total(arms.map(arm => arm.found.length))}/${all}`, String(total(arms.map(byPlace))), String(total(arms.map(arm => arm.wrong))),
      ...COSTS.map(([, read]) => arms.every(arm => known(read(arm))) ? shown(total(arms.map(read))) : UNREAD)];
  });
}

export function reportText({ settings, status, rounds }) {
  const costs = COSTS.map(([title]) => title), failures = rounds.flatMap(round => round.calls.filter(call => call.status === 'failed')
    .map(call => `- 题 ${round.case} 第 ${round.round} 次，${call.step}，研究员 ${call.researcher}（${call.model}）：${call.reason}`));
  return ['# 研究员对比', '', `状态：${{ running: '进行中', done: '已跑完', stopped: '中途停止' }[status]}；每题 ${settings.repeat} 次；研究员：${settings.models.join('、')}`,
    '', '## 合计（只算三种做法都完成的运行）', '', table(['做法', '运行', '找到的已知错误', '其中只按位置和规则认定', '错误的指认', ...costs], totalRows(rounds)),
    '', '## 每题的中位数（最低–最高）', '',
    table(['题', '做法', '完成', '已知错误', '找到', '其中只按位置和规则认定', '错误的指认', ...costs], caseRows(rounds)),
    '', '## 失败的调用', '', ...failures.length ? failures : ['没有。'],
    '', 'B 和 C 用同一批第一轮回答，两边的用时和 token 都算进了它。失败的做法不进中位数，也不算“没找到”。', ''].join('\n');
}

// ---- The whole check

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];

// Runs every case `repeat` times and writes results.json and summary.md after each. A signal ends the running calls with their
// children; what was measured until then stays.
export async function runCheck({ cases: ids, repeat, models, out }, { locate, limitMs = LIMIT_MS, signals = process, log = console.log } = {}) {
  const files = { results: path.join(out, 'results.json'), summary: path.join(out, 'summary.md') };
  for (const file of Object.values(files)) if (fs.existsSync(file)) throw new Error('这里已有结果，换一个 --out：' + file);
  const calls = new discussion.Calls({ limitMs, ...(locate && { locate }) }), stop = () => { calls.stop(); };
  const check = { format: 'discussion-check', createdAt: new Date().toISOString(), status: 'running',
    settings: { cases: ids, repeat, models: models.map(model => model.text), limitMs }, rounds: [] };
  const save = () => {
    writeFileAtomic(files.results, JSON.stringify(check, null, 2) + '\n');
    writeFileAtomic(files.summary, reportText(check));
  };
  for (const signal of SIGNALS) signals.on(signal, stop);
  try {
    save();
    for (let round = 1; round <= repeat; round++) for (const id of ids) {
      if (calls.isStopped) break;
      const onCall = call => log(`题 ${id} 第 ${round} 次 ${call.step} 研究员 ${call.researcher}：${call.status === 'done' ? '完成' : '失败，' + call.reason}`);
      check.rounds.push(await runCase({ id, round, models, calls, onCall }));
      save();
    }
    check.status = calls.isStopped ? 'stopped' : 'done';
    save();
  } finally { for (const signal of SIGNALS) signals.off(signal, stop); }
  return { ...check, files };
}
