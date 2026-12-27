// Made-up resources.json files beside copies of real results.json, to build the report before the bench records resources.
// Every file says sample: true, which the report prints on each figure drawn from it. node scripts/bench-report/sample.mjs <结果目录...> --out <目录>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readGroups } from '../mode-speed-check-report.mjs';
import { known } from './data.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

// A repeatable wobble between 0 and 1, so the same run always gives the same made-up curve.
const wobble = (index, seed) => { const value = Math.sin(index * 12.9898 + seed * 78.233) * 43758.5453; return value - Math.floor(value); };

export function sampleResources(results, { intervalMs = 2000, leftover = false } = {}) {
  const end = results.elapsedMs, sent = results.sentAt, runs = (results.usage?.runs ?? []).filter(run => known(run.startedAt) && known(run.endedAt));
  const seed = Number(results.task) || 1, samples = [], use = (n, cpu, memMB, more) => ({ n, cpu: Math.round(cpu * 10) / 10, memMB: Math.round(memMB), ...more });
  for (let t = -16000, index = 0; t <= end + 62000; t += intervalMs, index++) {
    const working = t > 0 && t <= end, roles = runs.filter(run => run.startedAt - sent <= t && run.endedAt - sent > t).length, w = wobble(index, seed);
    const testing = working && wobble(Math.floor(index / 8), seed + 3) > .6, agents = t > -6000 ? 1 + roles : 0;
    const groups = { window: use(1, working ? 9 + 8 * w : 4 * w, 260 + Math.min(120, t / 9000)), graphics: use(1, 3 + 6 * w, 150, { gpuMB: 310 }),
      main: use(1, working ? 5 + 7 * w + roles : 2, 190 + roles * 6), helpers: use(3, 2 + 2 * w, 170), cli: use(agents, agents * (working ? 9 + 14 * w : 2), agents * 290),
      commands: use(testing ? 3 + roles * 2 : 1, testing ? (70 + 90 * w) * (1 + roles * .6) : 1, testing ? 180 + roles * 140 : 40), driver: use(2, 6, 210) };
    const total = Object.entries(groups).reduce((all, [, group]) => ({ cpu: all.cpu + group.cpu, mem: all.mem + group.memMB }), { cpu: 0, mem: 0 });
    samples.push({ t, rolesRunning: roles, system: { cpu: Math.min(100, Math.round(total.cpu / 16 + 7 + 6 * w)), memUsedMB: Math.round(14200 + total.mem) }, groups });
  }
  const ghost = { pid: 21344, name: 'conhost.exe', group: 'commands', command: 'conhost.exe 0x4', startedAt: sent + 90000, parent: 18820, cpu: 0, memMB: 7 };
  const slow = { pid: 18820, name: 'node.exe', group: 'commands', command: 'node --test', startedAt: sent + 88000, parent: 17004, cpu: 2, memMB: 64 };
  return { version: 1, sample: true, intervalMs, cores: 16, memoryTotalMB: 32768, startedAt: sent - 16000, samples,
    phases: [{ name: 'open', from: -16000, to: 0 }, { name: 'work', from: 0, to: end }, { name: 'settle', from: end, to: end + 60000 }, { name: 'quit', from: end + 60000, to: end + 62000 }],
    seen: { total: 40 + runs.length * 6, byGroup: { cli: 1 + runs.length, commands: 30 + runs.length * 5 } },
    afterQuit: { exitMs: 1400 + runs.length * 90, checks: [{ afterMs: 2000, left: leftover ? [slow, ghost] : [] }, { afterMs: 10000, left: leftover ? [ghost] : [] }, { afterMs: 30000, left: leftover ? [ghost] : [] }] } };
}

export function writeSamples(targets, out) {
  let leftover = true;
  for (const { dir } of readGroups(targets, { root: ROOT }).runs) {
    const results = JSON.parse(fs.readFileSync(path.join(dir, 'results.json'), 'utf8')), target = path.join(out, path.basename(dir));
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'results.json'), JSON.stringify(results));
    if (!known(results.elapsedMs) || !known(results.sentAt)) continue;
    // One team run is given a process that stays, so the table of leftovers can be looked at too.
    const stays = leftover && results.mode === 'team';
    if (stays) leftover = false;
    fs.writeFileSync(path.join(target, 'resources.json'), JSON.stringify(sampleResources(results, { leftover: stays })));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' } } });
  if (!positionals.length || !values.out) { console.error('用法：node scripts/bench-report/sample.mjs <结果目录...> --out <目录>'); process.exitCode = 1; }
  else writeSamples(positionals.map(dir => path.resolve(dir)), path.resolve(values.out));
}
