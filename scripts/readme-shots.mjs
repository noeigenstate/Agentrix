// Screenshots for the README, from an isolated demo profile. Each card's conversation is a native Claude Code session on a demo
// Claude this script writes into its run folder: it plays the Chinese turns below as claude-sonnet-5-5, and the offline fixture
// (tests/fixtures/claude-sdk-cli.cjs) answers everything else it is asked. No model is called. Run with
// `node scripts/readme-shots.mjs`; images are written to docs/images, or to the folder `--out=<dir>` names. With --video and an
// ffmpeg path in FFMPEG, it also records a short demo (demo.gif for the README, demo.mp4 to upload to GitHub for an inline video).
// The demo projects live in C:\AgentrixDemo while it runs, so no personal path shows in the pictures.
import { testRun } from './test-output.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { _electron as electron } from 'playwright-core';
import { waitFor } from './wait.mjs';
import { withGuiLock } from './gui-lock.mjs';
import { offlineDesktopEnvironment } from './native-session-smoke.mjs';
import { startConversation } from '../tests/helpers/desktop-task-fixture.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const images = path.resolve(process.argv.find(arg => arg.startsWith('--out='))?.slice(6) || path.join(root, 'docs', 'images'));
const names = ['商城前端', '支付服务', '数据看板', '文档站点', '移动端 App', '运维脚本'];
const fence = '```';
const STOREFRONT_ANSWER = ['改好了，结算页现在可以输入优惠券，合计会实时重算。', '## 方案',
  '- 新增受控组件 `CouponInput`，输入后实时重算合计\n- `applyCoupon(total, code)` 对未知券码保持原价',
  [`${fence}ts`, 'const COUPONS: Record<string, number> = { SPRING20: 0.8 };', '', 'export function applyCoupon(total: number, code: string) {',
    '  const rate = COUPONS[code.trim().toUpperCase()] ?? 1;', '  return Math.round(total * rate);', '}', fence].join('\n'),
  '| 文件 | 改动 |\n| --- | --- |\n| `Checkout.tsx` | 接入优惠券，合计改用 `applyCoupon` |\n| `CouponInput.tsx` | 新增优惠券输入框 |\n| `price.ts` | 新增券码表和 `applyCoupon` |',
  '效果图在 `design/coupon-preview.png`：'].join('\n\n');
const PICTURE = 'design/coupon-preview.png';
const tool = (name, input, result) => ({ tool: name, input, result });
// The turns each card is sent, as the demo Claude plays them: its words and tools (a tool with no result is still running),
// then its answer. A turn without an answer keeps working; `ask` stops at a command for the owner to allow, and `release` waits
// for an agentrix-release file in the project folder. Three cards end at work, two awaiting review, one finished and seen.
const TURNS = [
  [{ say: '结算页接入优惠券，并补上测试', answer: STOREFRONT_ANSWER, steps: ['先看一下结算页的组件结构和现有的价格计算。',
    tool('Read', { file_path: 'src/pages/Checkout.tsx' }, '读取了 12 行'), tool('Read', { file_path: 'src/lib/price.ts' }, '读取了 2 行'),
    tool('Edit', { file_path: 'src/pages/Checkout.tsx', old_string: 'const total = totalOf(cart);', new_string: 'const total = applyCoupon(totalOf(cart), coupon);' }, '已更新'),
    tool('Write', { file_path: 'src/pages/CouponInput.tsx', content: 'export function CouponInput({ value, onChange }: Props) { … }' }, '已创建'),
    tool('Edit', { file_path: 'src/lib/price.ts', old_string: 'export const totalOf', new_string: 'export function applyCoupon(total: number, code: string) { … }\nexport const totalOf' }, '已更新')] },
  { say: '顺手把结算相关的测试跑一遍', steps: ['好的，先跑结算相关的测试。', tool('Bash', { command: 'npm test -- checkout', description: '运行结算相关的测试' })] }],
  [{ say: '退款接口加幂等校验', answer: '已完成：退款请求按 `idempotency_key` 去重，重复请求直接返回第一次的结果。\n\n- 新增 `refund_requests` 唯一索引\n- 补了 6 个测试，`go test ./...` 全部通过' }],
  [{ say: '把日活图表改成按周汇总', answer: '已完成：图表按 ISO 周聚合，悬停显示每日明细。\n\n- 修改 `charts/active-users.ts`\n- 快照测试已更新' }],
  [{ say: '给部署文档补一节回滚步骤', steps: ['我先读一下现有的部署文档结构。', tool('Read', { file_path: 'docs/deploy.md' })] }],
  [{ say: '登录页适配深色模式，并检查返回键行为', answer: '已完成：登录页跟随系统主题。\n\n- 修复安卓返回键意外退出\n- 8 个界面测试全部通过' }],
  [{ say: '清理演示目录 30 天前的归档日志', steps: ['先确认要删除的范围，再运行清理脚本。'], answer: '清理完成，删除了 214 个归档文件。',
    ask: { command: './cleanup-archive.ps1 -Days 30' } }],
];
// The video's turn on the dashboard: it works until the recording writes agentrix-release.
const VIDEO_TURN = { say: '悬停提示里加上环比变化', steps: ['我改一下悬停提示的数据来源。'], release: true, answer: '已完成：悬停提示显示本周与上周的环比变化。' };
const settles = turn => turn.answer && !turn.ask && !turn.release;
const demoRoot = 'C:\\AgentrixDemo';
const video = process.argv.includes('--video');
if (process.platform !== 'win32') throw new Error('The README fixtures require Windows and C:\\AgentrixDemo.');
if (video && !process.env.FFMPEG) throw new Error('Set FFMPEG to an ffmpeg executable to record the demo.');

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

// The demo's Claude Code, written into the run folder and started by node with its mode and arguments: in Claude Code's
// stream-json it plays the turn each request names. A version probe, Codex or a terminal goes to the offline fixture.
// Serialized on its own, so it uses nothing from this module.
function demoClaude(fixture, turns) {
  const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline'), { randomUUID } = require('node:crypto');
  const args = process.argv.slice(3);
  if (process.argv[2] !== 'claude' || args.includes('--version') || !args.some(arg => arg.startsWith('--input-format'))) return require(fixture);
  const model = 'claude-sonnet-5-5', session_id = randomUUID(), asked = new Map();
  const usage = { input_tokens: 2400, cache_read_input_tokens: 18600, cache_creation_input_tokens: 0, output_tokens: 48 };
  let cost = 0;
  const send = value => process.stdout.write(JSON.stringify(value) + '\n');
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const base = turn => ({ session_id, parent_tool_use_id: null, uuid: randomUUID(), user_message_uuid: turn.uuid });
  // Each message takes as long as its tokens would at about 80 per second, the speed the activity pane shows.
  const say = (turn, content) => pause(600).then(() => send({ ...base(turn), type: 'assistant',
    message: { id: randomUUID(), type: 'message', role: 'assistant', model, content, usage } }));
  async function answer(turn, text) {
    await say(turn, [{ type: 'text', text }]);
    cost += 0.04;
    send({ type: 'result', session_id, uuid: randomUUID(), subtype: 'success', terminal_reason: 'completed', is_error: false, result: text,
      user_message_uuid: turn.uuid, user_message_uuids: [turn.uuid], queued_turn_count: 0, total_cost_usd: cost, duration_ms: 48000, duration_api_ms: 41000,
      num_turns: 1, permission_denials: [], usage, modelUsage: { [model]: { inputTokens: 2400, outputTokens: 640, cacheReadInputTokens: 18600,
        cacheCreationInputTokens: 0, contextWindow: 200000 } } });
  }
  async function play(turn) {
    const script = turns[turn.message.content];
    if (!script) { process.stderr.write(`The README demo has no turn for: ${turn.message.content}\n`); process.exit(1); }
    for (const state of ['queued', 'started']) send({ type: 'command_lifecycle', command_uuid: turn.uuid, state, uuid: randomUUID(), session_id });
    send({ type: 'system', subtype: 'init', session_id, apiKeySource: 'ANTHROPIC_API_KEY', model, tools: ['Read', 'Edit', 'Write', 'Bash'], mcp_servers: [],
      permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.317', uuid: randomUUID() });
    for (const step of script.steps ?? []) {
      if (typeof step === 'string') { await say(turn, [{ type: 'text', text: step }]); continue; }
      const id = `toolu_demo_${randomUUID()}`, input = step.input.file_path ? { ...step.input, file_path: path.join(process.cwd(), step.input.file_path) } : step.input;
      await say(turn, [{ type: 'tool_use', id, name: step.tool, input }]);
      if (step.result === undefined) return;
      send({ ...base(turn), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: step.result, is_error: false }] } });
    }
    if (script.ask) {
      const request_id = randomUUID();
      asked.set(request_id, turn);
      return send({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: script.ask, tool_use_id: `toolu_demo_${randomUUID()}` } });
    }
    const release = path.join(process.cwd(), 'agentrix-release');
    while (script.release && !fs.existsSync(release)) await pause(100);
    if (script.release) fs.rmSync(release, { force: true });
    if (script.answer) await answer(turn, script.answer);
  }
  // Read as UTF-8: the requests are Chinese.
  process.stdin.setEncoding('utf8');
  const reader = readline.createInterface({ input: process.stdin });
  reader.on('line', line => {
    const message = JSON.parse(line);
    if (message.type === 'user') return void play(message);
    const allowed = message.type === 'control_response' && asked.get(message.response?.request_id);
    if (allowed) return void answer(allowed, turns[allowed.message.content].answer);
    if (message.type !== 'control_request') return;
    const mode = message.request?.subtype === 'set_permission_mode' && { mode: message.request.mode };
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: mode || { commands: [], models: [], agents: [],
      output_style: 'default', available_output_styles: ['default'], account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' }, hook_on_failure_supported: true, hooks_applied: true } } });
  });
  reader.on('close', () => process.exit(0));
}

// The demo Claude in place of the fixture's: AGENTRIX_FAKE_CLI names it, and claude.exe passes its input on byte for byte. The
// fixture's launcher re-encodes each line in the console's code page, which breaks a Chinese request's JSON.
async function demoClaudeEnvironment(work, env) {
  const cli = path.join(work, 'demo-claude.cjs'), source = path.join(work, 'demo-launcher.cs');
  const turns = Object.fromEntries([...TURNS.flat(), VIDEO_TURN].map(turn => [turn.say, turn]));
  await fs.writeFile(cli, `(${demoClaude})(${JSON.stringify(env.AGENTRIX_FAKE_CLI)}, ${JSON.stringify(turns)});\n`);
  const lines = 'string line; while ((line = Console.ReadLine()) != null) p.StandardInput.WriteLine(line);';
  const bytes = 'var stdin = Console.OpenStandardInput(); var buffer = new byte[65536]; int read; while ((read = stdin.Read(buffer, 0, buffer.Length)) > 0) '
    + '{ p.StandardInput.BaseStream.Write(buffer, 0, read); p.StandardInput.BaseStream.Flush(); }';
  const { source: launcher } = require('../tests/fixtures/claude-sdk-launcher.cjs');
  assert.ok(launcher.includes(lines), 'the fixture launcher still copies stdin line by line');
  await fs.writeFile(source, launcher.replace(lines, bytes));
  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(compiler, ['/nologo', '/target:exe', `/out:${path.join(work, 'bin', 'claude.exe')}`, source], { windowsHide: true });
  return { ...env, AGENTRIX_FAKE_CLI: cli };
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
      return (await window.webContents.capturePage()).toPNG().toString('base64');
    } finally { window.destroy(); }
  }, COUPON_PREVIEW);
  await fs.mkdir(path.join(shop, 'design'), { recursive: true });
  await fs.writeFile(path.join(shop, PICTURE), Buffer.from(png, 'base64'));
}

// Chromium's screencast of the overview and the storefront: every painted frame with its time, so motion plays back at its real
// speed. The dashboard takes a turn and finishes it (VIDEO_TURN works until agentrix-release appears in its folder).
async function recordDemo({ page, work, project, say, state, panel }) {
  const ffmpeg = process.env.FFMPEG, frames = path.join(work, 'frames');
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
    // The storefront opens on its conversation, then the overview comes back.
    await panel(0).getByRole('button', { name: `进入 ${project(0).name}`, exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.focus-mode') && !document.querySelector('[data-focus-motion]'));
    await page.mouse.move(800, 2);
    await page.waitForTimeout(3000);
    await page.getByRole('button', { name: '返回总览', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.focus-mode') && !document.querySelector('[data-focus-motion]'));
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
  const run = args => execFileSync(ffmpeg, ['-y', '-loglevel', 'error', ...args], { windowsHide: true });
  run(['-f', 'concat', '-safe', '0', '-i', path.join(work, 'frames.txt'), '-vf', 'fps=30,scale=1600:-2:flags=lanczos,format=yuv420p',
    '-c:v', 'libx264', '-crf', '20', '-preset', 'slow', '-movflags', '+faststart', path.join(images, 'demo.mp4')]);
  run(['-i', path.join(images, 'demo.mp4'), '-vf', 'fps=12,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=200:stats_mode=diff[p];'
    + '[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle', path.join(images, 'demo.gif')]);
  console.log(`Demo recorded: ${captured.length} frames`);
}

// The cards of the running app: what each holds, its element, and a message to its conversation as the reading view sends one.
function cardsOf(page, projects) {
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
      }
    }
  }
  return { state, panel, say, start, project: index => projects[index] };
}

// The overview: three cards at work (one stopped at a command to approve), two awaiting review, one finished and seen.
async function overviewShot(page, { panel, project }, shot) {
  const acknowledged = await page.evaluate(id => window.agentrix.acknowledge(id), project(2).id);
  assert.ok(acknowledged.ok);
  await waitFor(() => panel(2).locator('.status-badge.is-complete').isVisible(), 'dashboard acknowledged');
  for (const index of [0, 3, 5]) assert.ok(await panel(index).locator('.status-badge.is-working').isVisible(), `${names[index]} working`);
  for (const index of [1, 4]) assert.ok(await panel(index).locator('.status-badge.is-review').isVisible(), `${names[index]} awaiting review`);
  await panel(5).getByRole('button', { name: '允许本次', exact: true }).waitFor();
  // The title bar has only 总览 and 工作台.
  assert.deepEqual(await page.locator('.titlebar .home-nav button').allInnerTexts(), ['总览', '工作台']);
  await shot('overview.jpg');
}

// The storefront expanded, its Git change, then dictation over the payments card.
async function detailShots(application, page, { panel }, shot) {
  // The storefront, expanded: its laid-out answer and the picture it names, with the activity pane, while its tests run.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1600, 1040));
  await panel(0).getByRole('button', { name: '进入 商城前端', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.focus-mode') && !document.querySelector('[data-focus-motion]'));
  const reader = panel(0).locator('.reading-view');
  await reader.getByRole('heading', { name: '方案', exact: true }).waitFor();
  await reader.locator('table').waitFor();
  await waitFor(() => reader.locator('.file-card img').evaluate(image => image.complete && image.naturalWidth > 0), 'the answer shows its picture');
  assert.equal(await page.locator('.titlebar-tools').getByRole('group', { name: '显示方式', exact: true }).count(), 0, 'there is no reading / terminal switch');
  await page.locator('.activity-pane').waitFor();
  await shot('reading-view.jpg');

  // Git: the change, hunk by hunk.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1600, 900));
  await page.locator('.focus-sidebar .explorer-tabs').getByRole('button', { name: 'Git 历史', exact: true }).click();
  await page.locator('.git-panel').getByRole('button', { name: '已修改 src/pages/Checkout.tsx', exact: true }).click();
  const diff = page.locator('.git-diff-view');
  await diff.getByRole('listitem', { name: '第 1 处更改', exact: true }).waitFor();
  await diff.getByRole('button', { name: '保留 第 1 处', exact: true }).waitFor();
  assert.ok(await diff.getByRole('button', { name: '还原 第 1 处', exact: true }).isEnabled());
  assert.ok(await diff.locator('.git-line-added').filter({ hasText: '<CouponInput' }).isVisible());
  assert.ok(await diff.locator('.git-line-removed').filter({ hasText: 'const total = totalOf(cart)' }).isVisible());
  await page.locator('.git-history .git-commit-row').filter({ hasText: '结算页初版' }).waitFor();
  await shot('git-review.jpg');
  await diff.getByRole('button', { name: '关闭更改视图', exact: true }).click();
  await page.getByRole('button', { name: '返回总览', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.focus-mode') && !document.querySelector('[data-focus-motion]'));

  // Dictation over the payments card, from its message box.
  await panel(1).getByRole('textbox').click();
  assert.equal(await page.locator('.focus-mode').count(), 0, 'typing in a card keeps it small');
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
    await fs.writeFile(path.join(dataDir, 'workspace.json'), JSON.stringify({ version: 2, projects, settings: { startView: 'workspace', language: 'zh', theme: 'mono',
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
    const cards = cardsOf(page, projects);
    await cards.start();
    await overviewShot(page, cards, shot);
    await detailShots(application, page, cards, shot);
    console.log(`README screenshots written to ${images}`);

    if (video) await recordDemo({ page, work, ...cards });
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
