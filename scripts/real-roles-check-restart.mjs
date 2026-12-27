// The scenes of real-roles-check.mjs that close and reopen the isolated app or change its mode: a role at work when the
// app closes (on Windows it ends with the app; elsewhere it lives on), the lead reading an earlier result by run id, and @ a role without conductor mode.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ownerSay, ownerEntry, runEnded, runStarted, leadIdle, leadMessages, visibleText, waitUntil, wordsOf, speakerSeat } from './real-roles-check-room.mjs';

const delivery = (entry, seat) => entry?.deliveries?.find(item => item.target?.seat === seat) ?? null;
const fileHas = async (ctx, name, words) => (await fs.readFile(path.join(ctx.project, name), 'utf8').catch(() => null))?.includes(words) ?? false;

// The processes started for one role run of this isolated instance: their command line names the run id or the temporary project folder.
function runProcesses(runId, project) {
  if (process.platform !== 'win32') {
    const lines = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).split('\n');
    return lines.filter(line => line.includes(runId) || line.includes(project)).map(line => Number.parseInt(line, 10)).filter(Boolean);
  }
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and ($_.CommandLine.Contains('${runId}')`
    + ` -or $_.CommandLine.Contains('${project.replaceAll("'", "''")}')) } | ForEach-Object { $_.ProcessId }`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true });
  return out.split(/\s+/).map(Number).filter(pid => pid && pid !== process.pid);
}

function endProcesses(pids) {
  for (const pid of pids) {
    try {
      if (process.platform === 'win32') execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else process.kill(pid, 'SIGKILL');
    } catch { /* Already gone with its parent's tree. */ }
  }
}

// One slow task to a writable role, then the app closes and reopens; `between` runs while it is closed.
async function slowRunAcrossRestart(ctx, rec, seat, name, file, seconds, between) {
  const text = `先运行命令等 ${seconds} 秒（powershell -NoProfile -Command "Start-Sleep ${seconds}"），再在 ${file} 里写一行 hello，然后用一句话回复我。`;
  await ownerSay(ctx, text, { to: [name] });
  const sent = delivery(await ownerEntry(ctx.room, text), seat);
  rec.check(`${name}开工`, !!await runStarted(ctx.room, sent?.runId), sent);
  await new Promise(resolve => setTimeout(resolve, 15000));
  await rec.step(`主人 @${name}：${text}，干活时关掉应用`, { state: { sent, run: sent?.runId && await ctx.room.run(sent.runId) } });
  await ctx.restart(async () => between?.(sent?.runId));
  return sent?.runId ?? null;
}

// On Windows every process ends with the app, so the result read after the restart is a run finished before it.
async function finishedRun(ctx) {
  const text = '在 f.txt 里写一行 hello，然后用一句话回复我。';
  await ownerSay(ctx, text, { to: ['开发'] });
  const sent = delivery(await ownerEntry(ctx.room, text), 'developer');
  return { id: sent?.runId ?? null, title: '关掉应用前开发完成并交回' };
}

async function restartScene(ctx, rec) {
  const endsWithApp = process.platform === 'win32';
  const first = endsWithApp ? await finishedRun(ctx)
    : { id: await slowRunAcrossRestart(ctx, rec, 'developer', '开发', 'f.txt', 60), title: '重开后还活着的开发继续并交回' };
  const kept = await runEnded(ctx.room, first.id, 300000);
  rec.check(first.title, kept && !kept.failure, kept && { state: kept.state, failure: kept.failure });
  rec.check('开发写了 f.txt', await fileHas(ctx, 'f.txt', 'hello'));
  await rec.step('等开发结束', { state: { run: kept } });

  let killed = [];
  const cut = await slowRunAcrossRestart(ctx, rec, 'backend', '后端', 'g.txt', 150, runId => {
    killed = runId ? runProcesses(runId, ctx.project) : [];
    endProcesses(killed);
  });
  if (endsWithApp) rec.check('关闭应用后后端的进程一个不剩', killed.length === 0, killed);
  else rec.check('关闭期间找到并结束了后端的进程', killed.length > 0, killed);
  const lost = await runEnded(ctx.room, cut, 180000);
  rec.check('项目记录：后端这次是应用重启时中断', lost?.failure?.reason === 'restart-interrupted', lost && { state: lost.state, failure: lost.failure });
  rec.check('界面显示“应用重启时中断”', await waitUntil(async () => (await visibleText(ctx.page)).includes('应用重启时中断'), { timeout: 30000 }));
  await rec.step('重开后看后端这次运行', { state: { run: lost } });

  const ask = `请用 role_result 读运行 ${first.id} 的结果，用一句话告诉我它做了什么。`;
  const at = await ownerSay(ctx, ask);
  const snap = await leadIdle(ctx.room, at, 300000), messages = leadMessages(snap);
  const tool = messages.find(m => (m.at ?? 0) >= at && /role_result/.test(m.text));
  rec.check('重开后总指挥按运行号调用了 role_result', !!tool, tool?.text.slice(0, 300));
  await rec.step('主人请总指挥按运行号读之前的结果：' + ask, { saw: messages.filter(m => m.kind === 'assistant-message').at(-1)?.text,
    state: { tool: tool?.text.slice(0, 600) } });
}

async function nativeMention(ctx, rec) {
  await ctx.setConductor(false);
  const routing = await ctx.room.routing();
  rec.check('路由已是不开指挥模式', routing?.conductor === false, routing?.conductor);
  await rec.step('关掉指挥模式并开一段新对话', { state: { conductor: routing?.conductor, lead: routing?.lead } });
  const text = '回答 ok。';
  const at = await ownerSay(ctx, text, { to: ['开发'] });
  const sent = delivery(await ownerEntry(ctx.room, text), 'developer');
  rec.check('开发被叫起来', !!sent && ['started', 'resumed', 'delivered'].includes(sent.status), sent);
  const run = await runEnded(ctx.room, sent?.runId);
  const words = (await ctx.room.entries()).filter(entry => speakerSeat(entry) === 'developer' && entry.at >= at).map(wordsOf).filter(Boolean);
  rec.check('开发回答了', words.length > 0, words);
  await rec.step('不开指挥模式时 @开发：' + text, { saw: words.join('\n---\n'), state: { sent, run } });
}

export const restartScenes = [
  { id: 's6', title: '角色干活时关掉再打开应用', expect: 'Windows 上角色随应用一起结束，其他系统上活着的角色继续并交回；被结束的显示“应用重启时中断”；总指挥按运行号读到之前的结果',
    run: restartScene },
  { id: 's7', title: '不开指挥模式时 @ 角色', expect: '角色能被叫起来并回答', run: nativeMention },
];
