// Measures whether researchers who discuss find more faults than one, or than several who only work alone: finished products with
// known faults (bench/discussion/cases.cjs), examined by one researcher (A), by several with one summary (B), and by the same
// several after they tried to disprove each other (C). For us, not for users; every call costs tokens.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import cases from '../bench/discussion/cases.cjs';
import discussion from '../bench/lib/discussion.cjs';
import { adapters, agentOfModel } from '../electron/features/cli-adapters/registry.mjs';
import { callsPerCase, reportText, runCheck } from './lib/discussion-check.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_MODEL = 'claude:claude-opus-5-6:high';
const help = 'node scripts/discussion-check.mjs [--researchers N] [--models <CLI:模型:强度>,...（每个研究员一项）] [--cases 01,02,...] [--repeat N] [--out <结果目录>] [--dry-run]';
const refuse = message => { throw new Error(message + '\n用法：' + help); };

function modelOf(text) {
  const [, cli, model, effort] = /^([^:]+):(.+):([^:]+)$/.exec(text) ?? refuse('--models 的每一项要写成 CLI:模型:强度：' + text);
  if (!Object.hasOwn(discussion.CLIS, cli)) refuse('--models 的 CLI 只能是 ' + Object.keys(discussion.CLIS).join('、') + '：' + text);
  if (agentOfModel(model) !== cli) refuse(`模型 ${model} 不归 ${cli} 运行`);
  const { efforts } = adapters().find(({ manifest }) => manifest.id === cli).manifest.models;
  if (!efforts.includes(effort)) refuse(`${cli} 的强度只能是 ${efforts.join('、')}：${text}`);
  return { cli, model, effort, text };
}

const whole = (name, text, least) => /^\d+$/.test(text) && Number(text) >= least ? Number(text) : refuse(`--${name} 要是不小于 ${least} 的整数：${text}`);
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

export function options(args) {
  const { values } = parseArgs({ args, options: { researchers: { type: 'string', default: '3' }, models: { type: 'string' }, cases: { type: 'string' },
    repeat: { type: 'string', default: '1' }, out: { type: 'string' }, 'dry-run': { type: 'boolean', default: false }, help: { type: 'boolean' } } });
  if (values.help) return { help: true };
  const researchers = whole('researchers', values.researchers, 2), known = Object.keys(cases.CASES);
  const models = values.models === undefined ? Array(researchers).fill(DEFAULT_MODEL) : values.models.split(',');
  if (models.length !== researchers) refuse(`--models 有 ${models.length} 项，研究员是 ${researchers} 个，要一样多`);
  const ids = values.cases === undefined ? known : [...new Set(values.cases.split(','))];
  for (const id of ids) if (!known.includes(id)) refuse(`没有题 ${id}（有：${known.join('、')}）`);
  return { cases: ids, repeat: whole('repeat', values.repeat, 1), models: models.map(modelOf), dryRun: values['dry-run'],
    out: path.resolve(values.out ?? path.join(ROOT, '.test-output', 'discussion', stamp())) };
}

export function planText({ cases: ids, repeat, models }) {
  const each = callsPerCase(models.length);
  return `${ids.length} 道题 × ${repeat} 次 × 每次 ${each} 次调用 = ${ids.length * repeat * each} 次模型调用\n`
    + `每次：A 1，B 和 C 共用的第一轮 ${models.length}，B 汇总 1，C 反驳 ${models.length}，C 汇总 1\n题：${ids.join('、')}\n研究员：${models.map(({ text }) => text).join('、')}（A 和汇总用第一个）`;
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help || opts.dryRun) return console.log(opts.help ? help : planText(opts));
  console.log(planText(opts));
  const check = await runCheck(opts);
  console.log(reportText(check) + '\n结果在 ' + check.files.results);
  if (check.status === 'stopped') process.exitCode = 130;
  else if (check.rounds.some(round => round.calls.some(call => call.status === 'failed'))) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
