// Screenshots for the README, from an isolated demo profile. Each card's conversation is a native Claude Code session on the demo
// Claude (tests/fixtures/readme-demo-claude.cjs): it plays the Chinese turns below as claude-sonnet-5-5, and the offline fixture
// (tests/fixtures/claude-sdk-cli.cjs) answers everything else it is asked. No model is called. Run with
// `node scripts/readme-shots.mjs`; images are written to docs/images, or to the folder `--out=<dir>` names. With --video it also
// records a short demo with the ffmpeg FFMPEG names, or else the one on PATH (demo.webp for the README, demo.mp4 for an inline video).
// The demo projects live in C:\AgentrixDemo while it runs, so no personal path shows in the pictures.
import { testRun } from './test-output.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { _electron as electron } from 'playwright-core';
import { waitFor } from './wait.mjs';
import { withGuiLock } from './gui-lock.mjs';
import { offlineDesktopEnvironment } from './native-session-smoke.mjs';
import { startConversation } from '../tests/helpers/desktop-task-fixture.mjs';

const require = createRequire(import.meta.url);
const { openDispatchMemory } = require('../electron/features/agents/dispatch-memory.cjs');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const images = path.resolve(process.argv.find(arg => arg.startsWith('--out='))?.slice(6) || path.join(root, 'docs', 'images'));
const names = ['商城前端', '支付服务', '数据看板', '文档站点', '移动端 App', '运维脚本'];
const PICTURE = 'design/coupon-preview.png';
// The storefront's round as its team did it: what each member handed back, in order, and the files it changed.
const MEMBERS = [
  { seat: 'backend', name: '后端', agent: 'codex', model: 'gpt-6.2-sol', title: '券码表和金额计算', files: ['src/lib/price.ts'], passed: 6,
    summary: '券码表和 `applyCoupon` 已加好，6 项测试全过。\n\n- **未知券码**：合计保持原价\n- **金额**：统一按分计算，四舍五入' },
  { seat: 'frontend', name: '前端', agent: 'claude', model: 'claude-opus-5-5', title: '优惠券输入框和结算页', files: ['src/pages/Checkout.tsx', 'src/pages/CouponInput.tsx'], passed: 4,
    summary: `结算页可以输入优惠券，合计实时重算。\n\n- **新增** \`CouponInput\`：输入后立即生效\n- **结算页**：合计改用 \`applyCoupon\`\n\n效果图 ${PICTURE}` },
];
// The same work as the task list of the two positions has it, oldest first: the Researcher's letters and the manager's reports. ago: minutes since it was handed over.
const TASKS = [
  { title: '订单金额统一按分计算', ago: 200, report: '金额统一按分计算，旧订单显示不变。' },
  { title: '结算页接入优惠券', ago: 95, members: MEMBERS, report: '结算页可以使用优惠券，合计会实时重算。未知券码保持原价，10 项测试全部通过。' },
  { title: '结算页显示满减进度', ago: 12, working: true },
  { title: '优惠券和满减一起使用', ago: 3 },
];
const RESEARCH_TURN = { say: '优惠券能和满减活动一起用吗？', answer: ['现在还不能：结算页只会用其中一个。', '- **建议顺序**：先减满减，再按券码打折\n- **要改的地方**：只有 `src/lib/price.ts` 的合计计算\n- **影响**：已下的订单不变',
  '我已把「优惠券和满减一起使用」交给工程经理，排在满减进度之后。'].join('\n\n') };
const tool = (name, input, result) => ({ tool: name, input, result });
// The turns each card is sent, as the demo Claude plays them: its words and tools (a tool with no result is still running),
// then its answer. A turn without an answer keeps working; `ask` stops at a command for the owner to allow, and `release` waits
// for an agentrix-release file in the project folder; after a `team` turn the members hand back. Three cards end at work, two awaiting review, one finished and seen.
const TURNS = [
  [{ say: '结算页接入优惠券，并补上测试', team: true, answer: '分成两块同时做：**后端**加券码表和金额计算，**前端**做输入框并接到结算页。' },
  { say: '顺手把结算相关的测试跑一遍', steps: ['两份都收到了，优惠券可以用了。现在跑结算相关的测试。', tool('Bash', { command: 'npm test -- checkout', description: '运行结算相关的测试' })] }],
  [{ say: '退款接口加幂等校验', answer: '已完成：退款请求按 `idempotency_key` 去重，重复请求直接返回第一次的结果。\n\n- 新增 `refund_requests` 唯一索引\n- 补了 6 个测试，`go test ./...` 全部通过' }],
  [{ say: '把日活图表改成按周汇总', answer: '已完成：图表按 ISO 周聚合，悬停显示每日明细。\n\n- 修改 `charts/active-users.ts`\n- 快照测试已更新' }],
  [{ say: '给部署文档补一节回滚步骤', steps: ['我先读一下现有的部署文档结构。', tool('Read', { file_path: 'docs/deploy.md' })] }],
  [{ say: '登录页适配深色模式，并检查返回键行为', answer: '已完成：登录页跟随系统主题。\n\n- 修复安卓返回键意外退出\n- 8 个界面测试全部通过' }],
  [{ say: '清理演示目录 30 天前的归档日志', steps: ['先确认要删除的范围，再运行清理脚本。'], answer: '清理完成，删除了 214 个归档文件。',
    ask: { command: './cleanup-archive.ps1 -Days 30' } }],
];
// The video's turn on the dashboard: it works until the recording writes agentrix-release.
const VIDEO_TURN = { say: '悬停提示里加上环比变化', steps: ['我改一下悬停提示的数据来源。'], release: true, answer: '已完成：悬停提示显示本周与上周的环比变化。' };
// The mobile app's turn once the overview is taken: it asks the owner, who answers it from the storefront's left column.
const QUESTION_TURN = { say: '登录页加上指纹登录', steps: ['开始之前有一件事要你定。'], answer: '已完成：可以用指纹登录，连续失败 3 次后改用密码。',
  question: { question: '指纹识别连续失败几次后改用密码？', header: '指纹登录', multiSelect: false,
    options: [{ label: '3 次', description: '更安全，和系统锁屏一致' }, { label: '5 次', description: '手指潮湿时更宽松' }] } };
const settles = turn => turn.answer && !turn.ask && !turn.release;
const demoRoot = 'C:\\AgentrixDemo';
const video = process.argv.includes('--video');
if (process.platform !== 'win32') throw new Error('The README fixtures require Windows and C:\\AgentrixDemo.');
// The ffmpeg FFMPEG names, else the first one `where` finds on PATH.
function findFfmpeg() {
  if (process.env.FFMPEG) return process.env.FFMPEG;
  try {
    return execFileSync('where.exe', ['ffmpeg'], { windowsHide: true, encoding: 'utf8' }).split(/\r?\n/).find(Boolean);
  } catch { return null; }
}
const ffmpegPath = video ? findFfmpeg() : null;
if (video && !ffmpegPath) throw new Error('Install ffmpeg on PATH, or set FFMPEG to an ffmpeg executable, to record the demo.');

// The storefront is a real Git repository with an uncommitted change, for the hunk review. The app's own folder is ignored.
async function storefront(shop, env) {
  await fs.mkdir(path.join(shop, 'src', 'pages'), { recursive: true });
  await fs.mkdir(path.join(shop, 'src', 'lib'), { recursive: true });
  const text = lines => lines.join('\n') + '\n';
  const price = 'export const totalOf = (cart: CartItem[]) => cart.reduce((sum, item) => sum + item.price * item.quantity, 0);\n'
    + 'export const formatPrice = (total: number) => `¥ ${(total / 100).toFixed(2)}`;\n';
  await fs.writeFile(path.join(shop, 'src', 'lib', 'price.ts'), price);
  await fs.writeFile(path.join(shop, 'src', 'pages', 'Checkout.tsx'), text([
    "import { useState } from 'react';", "import { formatPrice, totalOf } from '../lib/price';", '',
    'export function Checkout({ cart }: { cart: CartItem[] }) {', '  const total = totalOf(cart);', '  return <section className="checkout">',
    '    <h2>订单结算</h2>', '    <CartList items={cart} />', '    <p className="total">合计 {formatPrice(total)}</p>', '    <PayButton amount={total} />', '  </section>;', '}']));
  await fs.writeFile(path.join(shop, 'README.md'), '# 商城前端\n');
  await fs.writeFile(path.join(shop, '.gitignore'), '.agentrix/\n');
  const git = (...args) => execFileSync('git', ['-C', shop, ...args], { windowsHide: true, env });
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Demo'); git('config', 'user.email', 'demo@example.invalid'); git('config', 'core.autocrlf', 'false');
  git('add', '.'); git('commit', '-q', '-m', '结算页初版');
  await fs.writeFile(path.join(shop, 'src', 'pages', 'Checkout.tsx'), text([
    "import { useState } from 'react';", "import { applyCoupon, formatPrice, totalOf } from '../lib/price';", '',
    'export function Checkout({ cart }: { cart: CartItem[] }) {', "  const [coupon, setCoupon] = useState('');", '  const total = applyCoupon(totalOf(cart), coupon);',
    '  return <section className="checkout">', '    <h2>订单结算</h2>', '    <CartList items={cart} />', '    <CouponInput value={coupon} onChange={setCoupon} />',
    '    <p className="total">合计 {formatPrice(total)}</p>', '    <PayButton amount={total} />', '  </section>;', '}']));
  await fs.writeFile(path.join(shop, 'src', 'pages', 'CouponInput.tsx'), text(['export function CouponInput({ value, onChange }: Props) {',
    '  return <input placeholder="优惠券" value={value} onChange={event => onChange(event.target.value)} />;', '}']));
  await fs.writeFile(path.join(shop, 'src', 'lib', 'price.ts'), price + text(['', 'const COUPONS: Record<string, number> = { SPRING20: 0.8 };',
    'export function applyCoupon(total: number, code: string) {', '  const rate = COUPONS[code.trim().toUpperCase()] ?? 1;', '  return Math.round(total * rate);', '}']));
}

// The models the stand-ins list; the offline fixture lists none, and the team would show a warning on every seat.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODELS = {
  claude: ['Opus', 'Sonnet', 'Haiku'].map(name => ({ value: name.toLowerCase(), resolvedModel: `claude-${name.toLowerCase()}-5-5`, displayName: `${name} 5.5`,
    description: name, supportsEffort: true, supportedEffortLevels: EFFORTS, supportsFastMode: name === 'Opus' })),
  codex: ['Sol', 'Luna'].map(name => ({ model: `gpt-6.2-${name.toLowerCase()}`, displayName: `GPT-6.2-${name}`,
    supportedReasoningEfforts: EFFORTS.slice(0, 4).map(reasoningEffort => ({ reasoningEffort })),
    serviceTiers: [{ id: 'fast' }] })),
};
// Runs in the stand-in's own process, by its source, before the fixture: its empty model list goes out as the one above, and Claude's replies name their effort.
function listModels(models) {
  const [cli, ...args] = process.argv.slice(2), write = process.stdout.write.bind(process.stdout), asked = new Set();
  if (cli === 'claude') process.stdout.write = (text, ...rest) => write(String(text).replace('"models":[]', () => `"models":${JSON.stringify(models.claude)}`)
    .replace('"type":"assistant",', '"type":"assistant","effort":"high",'), ...rest);
  if (cli !== 'codex' || !args.includes('app-server')) return;
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const { id, method } = JSON.parse(line); if (method === 'model/list') asked.add(id); });
  process.stdout.write = (text, ...rest) => {
    const { id } = JSON.parse(text);
    return write(asked.delete(id) ? JSON.stringify({ id, result: { data: models.codex, nextCursor: null } }) + '\n' : text, ...rest);
  };
}

// The demo Claude in place of the fixture's: AGENTRIX_FAKE_CLI names it.
async function demoClaudeEnvironment(work, env) {
  const cli = path.join(work, 'demo-claude.cjs');
  const turns = Object.fromEntries([...TURNS.flat(), VIDEO_TURN, QUESTION_TURN, RESEARCH_TURN].map(turn => [turn.say, turn]));
  const demo = JSON.stringify(path.join(root, 'tests', 'fixtures', 'readme-demo-claude.cjs'));
  // Antigravity is the lead-switch smoke's offline agy (a version and an ACP model list), so the team shows all three CLIs.
  const agy = JSON.stringify(pathToFileURL(path.join(root, 'tests', 'fixtures', 'lead-switch-cli.mjs')).href);
  await fs.writeFile(cli, `(${listModels})(${JSON.stringify(MODELS)});\nif (process.argv[2] === 'agy') import(${agy});\n`
    + `else require(${demo}).demoClaude(${JSON.stringify(env.AGENTRIX_FAKE_CLI)}, ${JSON.stringify(turns)});\n`);
  await fs.copyFile(path.join(work, 'bin', 'claude.exe'), path.join(work, 'bin', 'agy.exe'));
  return { ...env, AGENTRIX_FAKE_CLI: cli };
}

// The storefront's tasks as the app keeps them: each member's run in the project's own record with the files it changed, and the letters
// and runs of the two positions in the profile. The task nobody began has no order, as one the manager has not read.
async function storefrontTasks(project, dataDir, env) {
  const folder = name => path.join(dataDir, 'native-session', name), now = Date.now(), letters = [], runs = [];
  const memory = openDispatchMemory(project.path, { env });
  assert.ok(memory.available, memory.reason);
  try {
    for (const [index, { title, ago, members = [], report, working }] of TASKS.entries()) {
      const no = index + 1, at = now - ago * 60_000, about = { task: no, title, state: 'delivered' };
      letters.push({ id: randomUUID(), no, from: 'researcher', to: 'manager', kind: 'task', text: '', at, deliveredAt: at,
        ...(report || working) && { order: letters.length }, ...about });
      for (const [turn, { seat, agent, model, title, files }] of members.entries()) {
        const id = randomUUID(), startedAt = at + 60_000 + turn * 1200, endedAt = startedAt + (6 + turn * 3) * 60_000;
        memory.writer.createRun({ run_id: id, title, description: title, brief_text: title, role_type: '执行',
          seat, agent, requested_model: model, cwd: project.path, allow: files, started_at: startedAt });
        memory.writer.finalizeRun({ run_id: id, reason: 'exit', exit_code: 0, run_changed_files: files });
        runs.push({ id, seat, title, cwd: project.path, state: 'done', startedAt, endedAt,
          session: null, taskId: null, readOnly: false, begun: true, owners: false, task: no });
      }
      if (report) letters.push({ id: randomUUID(), no: letters.length, from: 'manager', to: 'researcher', kind: 'report', result: 'done', text: report, at: at + 20 * 60_000,
        deliveredAt: at + 20 * 60_000, order: letters.length, ...about });
    }
  } finally { memory.close(); }
  for (const [name, saved] of [['letters', { format: 'agentrix.letters', version: 1, tasks: TASKS.length, others: letters.length, order: letters.length, letters }],
    ['work', { format: 'agentrix.manager-work', version: 1, runs }]]) {
    await fs.mkdir(folder(name), { recursive: true });
    await fs.writeFile(path.join(folder(name), `${name}-${project.id}.json`), JSON.stringify(saved));
  }
}

// What the storefront's members handed back, told to its conversation as main tells it (electron/app/room-entries.cjs). No member runs.
async function handBack(application, page, projectId, terminalId) {
  const { conversation } = await page.evaluate(ids => window.agentrix.room.entries(...ids), [projectId, terminalId]).then(answer => answer.value ?? answer);
  assert.ok(conversation, 'the storefront has a conversation');
  const now = Date.now(), lead = { kind: 'agent', role: 'lead', seatId: 'orchestrator', seatName: '总指挥', agent: 'claude', model: 'claude-sonnet-5-5', modelVerified: true };
  const entries = MEMBERS.flatMap(({ seat, name, agent, model, title, files, passed, summary }, index) => {
    const runId = randomUUID(), startedAt = now - 2, endedAt = now + index;
    const speaker = { kind: 'agent', role: 'role', seatId: seat, seatName: name, runId, agent, model, modelVerified: true };
    const entry = (key, at, speaker, block) => ({ id: `${conversation}:room:${key}:${runId}`, roomId: terminalId, segmentId: conversation, turnId: null,
      at, speaker, provenance: 'runtime_event', conversation, blocks: [block] });
    return [entry('dispatch', startedAt, lead, { kind: 'dispatch', runId, seat, title, state: 'done', readOnly: false, startedAt, endedAt, speaker }),
      entry('handback', endedAt, speaker, { kind: 'handback', runId, summary, changedFiles: files.length, checks: { passed, failed: 0 }, needsDecision: 0 })];
  });
  await application.evaluate(({ BrowserWindow }, packet) => BrowserWindow.getAllWindows()[0].webContents.send('room:entries', packet), { projectId, terminalId, conversation, entries });
}

// The checkout with its coupon, drawn by the app's own renderer into the storefront's design folder: the picture its answer names.
const COUPON_PREVIEW = `<body style="margin:0;height:100vh;display:grid;place-items:center;font:14px 'Microsoft YaHei UI',sans-serif;
  background:radial-gradient(circle at 15% 20%,#e0559b,transparent 45%),radial-gradient(circle at 85% 75%,#4f7cff,transparent 45%),#14122b">
  <div style="width:400px;padding:26px 28px;border-radius:16px;background:#fff;color:#1d1b2c;box-shadow:0 20px 60px #0006">
  <div style="font-size:11px;letter-spacing:2px;color:#999">CHECKOUT</div><h2 style="margin:4px 0 16px">订单结算</h2>
  <p style="display:flex;justify-content:space-between;margin:6px 0;color:#555">降噪耳机 × 1<b>¥ 899</b></p>
  <p style="display:flex;justify-content:space-between;margin:6px 0;color:#555">数据线 × 2<b>¥ 98</b></p>
  <div style="display:flex;gap:8px;margin-top:16px"><span style="flex:1;padding:10px;border:2px solid #8b6cf0;border-radius:8px">SPRING20</span>
  <span style="padding:10px 14px;border-radius:8px;background:#8b6cf0;color:#fff">已使用</span></div>
  <p style="color:#2e9e5b;font-size:12px">✓ 优惠券已生效，立减 ¥ 199</p>
  <p style="display:flex;justify-content:space-between;align-items:baseline;border-top:1px solid #eee;padding-top:14px">合计<b style="font-size:26px">¥ 798</b></p>
  <div style="padding:12px;border-radius:8px;text-align:center;color:#fff;background:linear-gradient(90deg,#f0609e,#8b6cf0)">立即支付</div></div></body>`;
async function couponPreview(application, shop) {
  const png = await application.evaluate(async ({ BrowserWindow }, html) => {
    const window = new BrowserWindow({ show: false, width: 760, height: 520, webPreferences: { offscreen: true } });
    try {
      await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      // Two frames on, one is drawn: a capture asked for before the first one fails now and then.
      await window.webContents.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))');
      return (await window.webContents.capturePage()).toPNG().toString('base64');
    } finally { window.destroy(); }
  }, COUPON_PREVIEW);
  await fs.mkdir(path.join(shop, 'design'), { recursive: true });
  await fs.writeFile(path.join(shop, PICTURE), Buffer.from(png, 'base64'));
}

// Chromium's screencast of the overview and the storefront: every painted frame with its time, so motion plays back at its real
// speed. The dashboard takes a turn and finishes it (VIDEO_TURN works until agentrix-release appears in its folder), then the
// storefront opens on its conversation and its team, and the overview comes back.
async function recordDemo({ page, work, project, say, state, panel }) {
  const frames = path.join(work, 'frames');
  await fs.mkdir(frames, { recursive: true });
  const client = await page.context().newCDPSession(page);
  const captured = [], frameWrites = [];
  let frameError;
  const captureFrame = ({ data, metadata, sessionId }) => {
    const file = path.join(frames, `f${String(captured.length).padStart(5, '0')}.jpg`);
    captured.push({ file, time: metadata.timestamp });
    frameWrites.push(fs.writeFile(file, Buffer.from(data, 'base64')).catch(error => { frameError ??= error; })
      .then(() => client.send('Page.screencastFrameAck', { sessionId })).catch(error => { frameError ??= error; }));
  };
  client.on('Page.screencastFrame', captureFrame);
  await page.evaluate(() => document.activeElement?.blur()); await page.mouse.move(800, 2);
  try {
    await client.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: 1600, maxHeight: 900, everyNthFrame: 1 });
    await page.waitForTimeout(1500);
    await say(2, VIDEO_TURN.say);
    await waitFor(async () => (await state(2)).codexActivity === 'working', 'dashboard working');
    await page.waitForTimeout(2200);
    await fs.writeFile(path.join(project(2).path, 'agentrix-release'), '');
    await waitFor(async () => (await state(2)).unread > 0, 'dashboard finished');
    await page.waitForTimeout(4200);
    await openStorefront(page, panel);
    await page.mouse.move(800, 2);
    await page.waitForTimeout(3000);
    await openTeam(page);
    await page.waitForTimeout(3500);
    await closeTeam(page);
    await page.waitForTimeout(1200);
    await page.locator('[data-nav="all"]').click();
    await page.waitForFunction(() => !document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
    await page.waitForTimeout(3500);
  } finally {
    await client.send('Page.stopScreencast').catch(error => { frameError ??= error; });
    client.off('Page.screencastFrame', captureFrame);
    await Promise.all(frameWrites);
    await client.detach();
  }
  assert.ifError(frameError);
  assert.ok(captured.length > 1, 'the video contains painted frames');
  // Each frame lasts until the next one arrived; the concat list carries those durations to ffmpeg.
  const entry = frame => `file '${frame.file.replaceAll('\\', '/')}'`;
  const list = captured.map((frame, index) => `${entry(frame)}\nduration ${Math.max(1 / 60, (captured[index + 1]?.time ?? frame.time + 1 / 30) - frame.time).toFixed(4)}`)
    .join('\n') + `\n${entry(captured.at(-1))}\n`;
  await fs.writeFile(path.join(work, 'frames.txt'), list);
  const run = args => execFileSync(ffmpegPath, ['-y', '-loglevel', 'error', ...args], { windowsHide: true });
  run(['-f', 'concat', '-safe', '0', '-i', path.join(work, 'frames.txt'), '-vf', 'fps=30,scale=1600:-2:flags=lanczos,format=yuv420p',
    '-c:v', 'libx264', '-crf', '20', '-preset', 'slow', '-movflags', '+faststart', path.join(images, 'demo.mp4')]);
  run(['-i', path.join(images, 'demo.mp4'), '-vf', 'fps=12,scale=960:-2:flags=lanczos', '-c:v', 'libwebp_anim', '-loop', '0',
    '-quality', '82', '-compression_level', '6', '-an', path.join(images, 'demo.webp')]);
  const sizes = await Promise.all(['demo.webp', 'demo.mp4'].map(async name => `${name} ${((await fs.stat(path.join(images, name))).size / 2 ** 20).toFixed(2)} MB`));
  console.log(`Demo recorded: ${captured.length} frames; ${sizes.join(', ')}`);
}

// The cards of the running app: what each holds, its element, and a message to its conversation as the reading view sends one.
function cardsOf(application, page, projects) {
  const panes = [];
  const state = async index => (await page.evaluate(() => window.agentrix.getState())).value.projects.find(project => project.id === projects[index].id);
  const panel = index => page.locator(`[data-project-id="${projects[index].id}"]`);
  const say = async (index, text) => {
    const sent = await page.evaluate(async ({ id, text }) => {
      const pane = (await window.agentrix.getState()).value.projects.flatMap(project => project.terminals).find(terminal => terminal.id === id);
      return window.agentrix.nativeSession.send(id, pane.nativeRuntimeSessionId, crypto.randomUUID(), text);
    }, { id: panes[index], text });
    assert.ok(sent.ok, `${projects[index].name}: ${sent.error}`);
  };
  // Each card's conversation and its turns, one card at a time, each settled before the next starts.
  async function start() {
    for (const [index, project] of projects.entries()) {
      panes[index] = await startConversation(page, project.id, waitFor);
      for (const turn of TURNS[index]) {
        const { lastCompletedAt } = await state(index);
        await say(index, turn.say);
        await waitFor(async () => {
          const current = await state(index);
          return settles(turn) ? current.lastCompletedAt !== lastCompletedAt : current.codexActivity === 'working';
        }, `${project.name}: ${turn.say}`);
        if (turn.team) await handBack(application, page, project.id, panes[index]);
      }
    }
  }
  return { state, panel, say, start, pane: (index, id) => { panes[index] = id; }, project: index => projects[index] };
}

// The overview: three cards at work (one stopped at a command to approve), two awaiting review, one finished and seen.
async function overviewShot(page, { panel, project }, shot) {
  const acknowledged = await page.evaluate(id => window.agentrix.acknowledge(id), project(2).id);
  assert.ok(acknowledged.ok);
  await waitFor(() => panel(2).locator('.status-badge.is-complete').isVisible(), 'dashboard acknowledged');
  for (const index of [0, 3]) assert.ok(await panel(index).locator('.status-badge.is-working').isVisible(), `${names[index]} working`);
  for (const index of [1, 4]) assert.ok(await panel(index).locator('.status-badge.is-review').isVisible(), `${names[index]} awaiting review`);
  await panel(5).getByRole('button', { name: '允许本次', exact: true }).waitFor();
  await panel(5).locator('.status-badge.is-decide').waitFor();
  // With no project open the title bar's path is all projects and their number.
  assert.match(await page.locator('.titlebar [data-nav="all"]').innerText(), new RegExp(`^全部项目\\s*${names.length}$`));
  assert.equal(await page.locator('.titlebar .project-path-name').count(), 0);
  await shot('overview.jpg');
}

// The storefront's team in conductor mode: the lead plans, and builders and checkers on Claude Code, Codex and Antigravity do the
// work. Only the routing is saved; no role runs. The lead and the Researcher keep the model the demo Claude reports.
const TEAM = { conductor: true, roles: { orchestrator: { model: 'sonnet', effort: 'high' },
  'research-lead': { enabled: false, model: 'sonnet', effort: 'high' },
  frontend: { enabled: true, model: 'opus', effort: 'medium' }, backend: { enabled: true, model: 'gpt-6.2-sol', effort: 'high' },
  reviewer: { enabled: true, model: 'gemini-4-neon', effort: 'high' }, qa: { enabled: true, model: 'gpt-6.2-sol', effort: 'medium' } } };

async function openStorefront(page, panel) {
  await panel(0).getByRole('button', { name: `进入 ${names[0]}`, exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
}

// The storefront's lead as two positions: the Researcher's conversation, and the work list with a finished task opened. Its conversation so far
// becomes the manager's, so this comes last.
async function positionsShot(application, page, { panel, pane, say, state, project }, shot) {
  await resize(application, page, 1040);
  await openStorefront(page, panel);
  const split = await page.evaluate(id => window.agentrix.leadPositions.split(id), project(0).id);
  assert.ok(split.ok !== false, JSON.stringify(split));
  let researcher;
  await waitFor(async () => {
    const { positions, terminals } = await state(0), terminal = terminals.find(({ id }) => id === positions?.researcher);
    return researcher = terminal?.cliActive && terminal.nativeRuntimeSessionId && terminal.id;
  }, 'the Researcher runs');
  pane(0, researcher);
  await say(0, RESEARCH_TURN.say);
  await panel(0).getByText('交给工程经理，排在满减进度之后').waitFor();
  const list = page.locator('.focus-sidebar:visible .work-column'), task = list.locator('.work-task').filter({ hasText: TASKS[1].title });
  await list.locator('.work-fold').click();
  await task.locator('.work-go').click();
  await task.locator('.result-file').filter({ hasText: 'CouponInput.tsx' }).waitFor();
  await page.waitForTimeout(1500);
  await shot('positions.jpg');
}

// The window's content height, waited for: the next picture is taken at that size.
async function resize(application, page, height) {
  await application.evaluate(({ BrowserWindow }, height) => BrowserWindow.getAllWindows()[0].setContentSize(1600, height), height);
  await page.waitForFunction(height => window.innerHeight === height, height);
}

// The expanded card's Agent tab, then 团队与模型 from its foot: the routing dialog with its team chart.
async function openTeam(page) {
  await page.locator('.focus-sidebar:visible .explorer-tabs').getByRole('button', { name: 'Agent', exact: true }).click();
  await page.locator('.focus-sidebar:visible').getByRole('button', { name: '团队与模型', exact: true }).click();
  await page.locator('.seats-chart [data-conductor][aria-pressed="true"]').waitFor();
}
async function closeTeam(page) {
  await page.locator('header:has([data-reset])').getByRole('button', { name: '关闭', exact: true }).click();
  await page.locator('.seats-chart').waitFor({ state: 'detached' });
}

async function saveTeam(page, projectId) {
  const saved = await page.evaluate(async ({ projectId, config }) => {
    const current = await window.agentrix.routingSeats(projectId, null);
    return window.agentrix.saveRouting('project', projectId, config, current.routing.digest ?? null);
  }, { projectId, config: TEAM });
  assert.ok(saved.ok, JSON.stringify(saved));
}

async function teamShot(application, page, shot) {
  await resize(application, page, 1040);
  await openTeam(page);
  for (const seat of ['frontend', 'backend', 'reviewer', 'qa']) await page.locator(`.seats-chart [data-seat="${seat}"]`).waitFor();
  await page.waitForTimeout(600);
  await shot('team-models.jpg');
  await closeTeam(page);
  await resize(application, page, 900);
}

// The storefront stays open while the mobile app's question is answered in its left column: one card for each project that waits, the question's opened and an
// answer picked. Sent, the card goes and the mobile app carries on.
async function questionShot(page, { panel, say }, shot) {
  await say(4, QUESTION_TURN.say);
  const cards = page.locator('.focus-sidebar:visible .column-questions .owner-question'), card = cards.filter({ hasText: names[4] });
  await card.locator('.owner-question-line').filter({ hasText: '待回答' }).click();
  await card.getByRole('radio').filter({ hasText: QUESTION_TURN.question.options[0].label }).click();
  await cards.filter({ hasText: names[5] }).filter({ hasText: '待批准' }).waitFor();
  // The send button takes a press only once it has stood still for 0.7 s.
  await page.waitForTimeout(1000);
  await shot('questions.jpg');
  await card.getByRole('button', { name: '提交回答', exact: true }).click();
  await card.waitFor({ state: 'detached' });
  await panel(0).locator('.reading-view').waitFor();
}

// The storefront expanded, a question of another project, its Git change, its team, then dictation over the payments card.
async function detailShots(application, page, cards, shot) {
  const { panel } = cards;
  // The storefront, expanded: its members' hand-back cards and the picture one of them names, while the lead runs the tests.
  await resize(application, page, 1040);
  await openStorefront(page, panel);
  const reader = panel(0).locator('.reading-view');
  for (const { name } of MEMBERS) await reader.locator('.is-report').filter({ hasText: name }).first().waitFor();
  await waitFor(() => reader.locator('.is-report img').evaluateAll(images => images.some(image => image.complete && image.naturalWidth > 0)), 'the report shows its picture');
  assert.equal(await page.locator('.titlebar-tools').getByRole('group', { name: '显示方式', exact: true }).count(), 0, 'there is no reading / terminal switch');
  await page.locator('.team-settings-button:visible').waitFor();
  await page.locator('[data-routing-target]').waitFor({ state: 'detached' });
  await page.locator('.team-foot').filter({ hasText: 'Claude' }).waitFor();
  await shot('reading-view.jpg');
  await questionShot(page, cards, shot);

  // Git: the change, hunk by hunk.
  await resize(application, page, 900);
  await page.locator('.focus-sidebar:visible .explorer-tabs').getByRole('button', { name: 'Git 历史', exact: true }).click();
  await page.locator('.git-panel:visible').getByRole('button', { name: '已修改 src/pages/Checkout.tsx', exact: true }).click();
  const diff = page.locator('.git-diff-view');
  await diff.getByRole('listitem', { name: '第 1 处更改', exact: true }).waitFor();
  await diff.getByRole('button', { name: '保留 第 1 处', exact: true }).waitFor();
  assert.ok(await diff.getByRole('button', { name: '还原 第 1 处', exact: true }).isEnabled());
  assert.ok(await diff.locator('.git-line-added').filter({ hasText: '<CouponInput' }).isVisible());
  assert.ok(await diff.locator('.git-line-removed').filter({ hasText: 'const total = totalOf(cart)' }).isVisible());
  await page.locator('.git-history:visible .git-commit-row').filter({ hasText: '结算页初版' }).waitFor();
  await shot('git-review.jpg');
  await diff.getByRole('button', { name: '关闭更改视图', exact: true }).click();
  await teamShot(application, page, shot);
  await page.locator('[data-nav="all"]').click();
  await page.waitForFunction(() => !document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));

  // Dictation over the payments card, from its message box.
  await panel(1).getByRole('textbox').click();
  assert.equal(await page.locator('.app-shell.focus-mode').count(), 0, 'typing in a card keeps it small');
  await page.keyboard.press('Control+t');
  await page.locator('.voice-overlay .voice-title').filter({ hasText: '正在聆听…' }).waitFor();
  await page.locator('.voice-overlay .voice-stage.is-recording').waitFor();
  const [overlay, card] = [await page.locator('.voice-overlay').boundingBox(), await panel(1).boundingBox()];
  assert.ok(overlay.x >= card.x && overlay.y >= card.y && overlay.x + overlay.width <= card.x + card.width && overlay.y + overlay.height <= card.y + card.height,
    'the voice overlay sits over the payments card');
  // The recorder opens asynchronously; let its meter and the overlay's entry settle.
  await page.waitForTimeout(1200);
  await shot('voice.jpg');
  await page.keyboard.press('Escape');
  await page.locator('.voice-overlay').waitFor({ state: 'detached' });
}

await withGuiLock('readme-shots', async () => {
  const work = await testRun('readme'), dataDir = path.join(work, 'profile');
  const projects = names.map(name => ({ id: randomUUID(), name, path: path.join(demoRoot, name), kind: 'local', restore: { terminal: false, codex: false } }));
  let application, page, demoIdentity;
  const errors = [];
  try {
    // An exclusive mkdir refuses an existing directory, including a stale demo someone may have kept.
    await fs.mkdir(demoRoot);
    demoIdentity = await fs.lstat(demoRoot, { bigint: true });
    // The offline CLIs come first on PATH, and the session homes are the run's own, even inside a live agent's shell.
    const env = { ...await demoClaudeEnvironment(work, await offlineDesktopEnvironment(work)), AGENTRIX_DATA_DIR: dataDir, AGENTRIX_TEST_HOME: '1', CODEX_HOME: path.join(work, 'codex-home'),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_TERMINAL_PROMPT: '0' };
    delete env.ELECTRON_RUN_AS_NODE; delete env.AGENTRIX_DEV_URL;
    for (const directory of [dataDir, env.CODEX_HOME, images, ...projects.map(project => project.path)]) await fs.mkdir(directory, { recursive: true });
    await storefront(projects[0].path, env);
    await storefrontTasks(projects[0], dataDir, env);
    await fs.writeFile(path.join(dataDir, 'workspace.json'), JSON.stringify({ version: 2, projects, settings: { startView: 'workspace', language: 'zh',
      activityPane: true, explorerCollapsed: false, notifications: false, sound: false, announce: false, closeToTray: false, restoreSessions: false, fontSize: 13, guideVersion: '9.9.9' } }));
    // A scale of 1.5 keeps the images 2400 pixels wide, as the committed ones are.
    application = await electron.launch({ executablePath: require('electron'), args: [root, '--force-device-scale-factor=1.5', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
      cwd: root, env, timeout: 30000 });
    assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), dataDir, 'the app must use only the demo profile');
    page = await application.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(25000);
    await page.waitForSelector('.project-panel');
    await application.evaluate(({ BrowserWindow, dialog, ipcMain }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setContentSize(1600, 900);
      window.webContents.setBackgroundThrottling(false);
      dialog.showMessageBox = async () => ({ response: 1 });
      // Keep the real recorder and overlay, but never download, warm or invoke a speech model.
      const ready = { phase: 'ready', ready: true, percent: 100, model: 'demo', choice: 'demo', active: null, models: [], error: null, downloadBytes: 0 };
      for (const channel of ['voice:state', 'voice:prepare', 'voice:warm']) {
        ipcMain.removeHandler(channel); ipcMain.handle(channel, () => ({ ok: true, value: ready }));
      }
      // The usage of two accounts on a plan, which the offline CLIs cannot tell.
      const until = hours => Date.now() + hours * 3_600_000, used = (usedPercent, windowDurationMins, hours) => ({ usedPercent, windowDurationMins, resetsAtMs: until(hours) });
      const plan = limitsById => ({ connection: { kind: 'subscription', active: true }, limits: { state: 'ok', observedAtMs: Date.now(), limitsById } });
      ipcMain.removeHandler('native:usage');
      ipcMain.handle('native:usage', () => ({ ok: true, value: { apiRecords: false, todayUsdMicros: 0, monthUsdMicros: 0, agents: {
        claude: plan({ five_hour: { primary: used(38, 300, 2) }, seven_day: { primary: used(24, 10080, 90) } }),
        codex: plan({ codex: { primary: used(52, 300, 3), secondary: used(17, 10080, 110) } }) } } }));
      ipcMain.removeHandler('voice:transcribe'); ipcMain.handle('voice:transcribe', () => { throw new Error('The README demo must not transcribe audio.'); });
      window.webContents.send('voice:state', ready);
    });
    const shot = async name => {
      await page.evaluate(() => document.fonts.ready.then(() => document.activeElement?.blur()));
      await page.mouse.move(800, 2);
      assert.deepEqual(errors, [], 'renderer errors');
      assert.equal(await page.evaluate(() => window.scrollY), 0, 'the title bar stays fully in frame');
      await page.screenshot({ path: path.join(images, name), type: 'jpeg', quality: 90 });
    };
    await couponPreview(application, projects[0].path);
    // The lead seat names the model the demo Claude reports, so no lead shows a model switch under way.
    await page.evaluate(() => window.agentrix.saveRouting('template', null, { roles: { orchestrator: { model: 'sonnet', effort: 'high' } } }, null));
    await saveTeam(page, projects[0].id);
    await page.evaluate(id => window.agentrix.refreshRouting(id, null), projects[0].id);
    const cards = cardsOf(application, page, projects);
    await cards.start();
    await overviewShot(page, cards, shot);
    await detailShots(application, page, cards, shot);
    if (video) await recordDemo({ page, work, ...cards });
    await positionsShot(application, page, cards, shot);
    console.log(`README screenshots written to ${images}`);
    assert.deepEqual(errors, [], 'renderer errors');
  } catch (error) {
    if (page && !page.isClosed()) await page.screenshot({ path: path.join(work, 'failure.png') }).catch(() => {});
    throw error;
  } finally {
    const child = application?.process();
    try {
      if (application) await application.close();
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'the owned Electron process exits', 5000);
      }
      if (demoIdentity) {
        const current = await fs.lstat(demoRoot, { bigint: true });
        assert.equal(path.resolve(demoRoot), 'C:\\AgentrixDemo');
        assert.equal((await fs.realpath(demoRoot)).toLowerCase(), demoRoot.toLowerCase());
        assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.dev === demoIdentity.dev && current.ino === demoIdentity.ino, 'cleanup must own the original demo directory');
        await fs.rm(demoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
        assert.equal(await fs.lstat(demoRoot).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; }), false, 'demo directory removed');
      }
    }
  }
});
