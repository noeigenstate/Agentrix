// Writes the solo and team comparison as one offline report.html and a PNG of each figure, from the results.json (bench/run.cjs) and
// resources.json of each run. A target is a batch folder of mode-speed-check.mjs, one run's results folder, or a folder of run folders.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadNotes, loadQuitCompare, loadRuns } from './bench-report/data.mjs';
import { reportHtml } from './bench-report/page.mjs';
import { withGuiLock } from './gui-lock.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const SHOOT_LIMIT_MS = 5 * 60 * 1000;
const help = 'node scripts/bench-report.mjs <汇总目录或结果目录...> --out <目录> [--app-version <结果里没记版本时用的软件版本>] [--quit-compare <退出残留修复前后对照.json>] [--notes <说明.json>] [--trial <试过的做法的结果目录>]';

export function options(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { out: { type: 'string' }, 'app-version': { type: 'string' },
    'quit-compare': { type: 'string' }, notes: { type: 'string' }, trial: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) return { help: true };
  if (!positionals.length || !values.out) throw new Error('要给出至少一个结果目录和 --out\n用法：' + help);
  const targets = positionals.map(dir => path.resolve(dir)), lost = targets.find(dir => !fs.existsSync(dir));
  if (lost) throw new Error('找不到结果目录：' + lost);
  const given = (key, name) => {
    const file = values[key] === undefined ? null : path.resolve(values[key]);
    if (file && !fs.existsSync(file)) throw new Error('找不到' + name + '：' + file);
    return file;
  };
  return { targets, out: path.resolve(values.out), appVersion: values['app-version'] ?? null, quitCompare: given('quit-compare', '退出对照文件'), notes: given('notes', '说明文件'),
    trial: given('trial', '试验结果目录') };
}

export function writeReport({ targets, out, appVersion, quitCompare, notes, trial }) {
  const { runs, otherModes } = loadRuns(targets, ROOT);
  if (!runs.length) throw new Error('这些目录里没有单兵或团队的运行结果');
  const quitRows = quitCompare && loadQuitCompare(quitCompare);
  const html = reportHtml(runs, { appVersion, otherModes, quitRows, trialRuns: trial ? loadRuns([trial], ROOT).runs : [], ...notes && loadNotes(notes) }), page = path.join(out, 'report.html');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(page, html);
  return { page, figures: [...html.matchAll(/data-figure="([^"]+)"/g)].map(match => match[1]) };
}

// The pictures, drawn by a hidden Electron window with a throwaway profile; only that process is ended if it hangs.
export function shoot(page, out, shots) {
  return withGuiLock('bench-report', async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-report-'));
    const env = { ...process.env, AGENTRIX_DATA_DIR: profile, CODEX_HOME: path.join(profile, 'codex'), BENCH_REPORT_SHOTS: JSON.stringify({ page, out, shots }) };
    delete env.ELECTRON_RUN_AS_NODE;
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(createRequire(import.meta.url)('electron'), [path.join(ROOT, 'scripts', 'bench-report', 'shoot.cjs')], { env, stdio: 'inherit', windowsHide: true });
        const timer = setTimeout(() => child.kill(), SHOOT_LIMIT_MS);
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('exit', code => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error('图片没有画完，Electron 退出码 ' + code)); });
      });
    } finally { await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  });
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help) { console.log(help); return; }
  const { page, figures } = writeReport(opts);
  console.log('报告已写到 ' + page);
  // A figure an earlier report drew here and this one does not must not stay beside it.
  for (const name of fs.readdirSync(opts.out)) if (/^图\d+-[\w-]+\.png$/.test(name)) fs.unlinkSync(path.join(opts.out, name));
  console.log('正在画图；有别的窗口测试在跑时会先等它结束');
  await shoot(page, opts.out, figures.map((id, index) => ({ width: 1200, selector: `[data-figure="${id}"]`, scale: 2, file: `图${String(index + 1).padStart(2, '0')}-${id}.png` })));
  console.log('图片 ' + figures.length + ' 张');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
