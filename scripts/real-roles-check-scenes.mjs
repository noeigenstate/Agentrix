// The role scenes of real-roles-check.mjs that keep the app open (s6 and s7 are in real-roles-check-restart.mjs). Each scene asks real models a one-line task once, records what was done, what the window
// showed and the structured records behind it, and leaves the verdict on anything worded by a model to the person reading the list.
import fs from 'node:fs/promises';
import path from 'node:path';
import { ownerSay, ownerEntry, runEnded, runStarted, leadIdle, leadMessages, visibleText, waitUntil, wordsOf, speakerSeat } from './real-roles-check-room.mjs';

const fileHas = async (ctx, name, words) => (await fs.readFile(path.join(ctx.project, name), 'utf8').catch(() => null))?.includes(words) ?? false;
const fileExists = (ctx, name) => fs.access(path.join(ctx.project, name)).then(() => true, () => false);
const delivery = (entry, seat) => entry?.deliveries?.find(item => item.target?.seat === seat) ?? entry?.deliveries?.[0] ?? null;
const said = (entries, seat, after) => entries.filter(entry => speakerSeat(entry) === seat && entry.at >= after).map(wordsOf).filter(Boolean);
const shown = (ctx, words, timeout = 20000) => waitUntil(async () => (await visibleText(ctx.page)).includes(words), { timeout, every: 1000 });

// The owner @s one role with a one-line task and waits for its run to end; gives the entry, receipt, run and what the role said.
async function askRole(ctx, rec, seat, name, text, { picture = false, timeout } = {}) {
  const at = await ownerSay(ctx, text, { to: [name], picture });
  const entry = await ownerEntry(ctx.room, text), sent = delivery(entry, seat);
  rec.check(`主进程给${name}的回执`, !!sent && ['started', 'resumed', 'delivered'].includes(sent.status), sent);
  await rec.step(`主人在群聊 @${name}：${text}`, { state: { entry } });
  const run = await runEnded(ctx.room, sent?.runId, timeout);
  rec.check(`${name}这次运行结束`, !!run, run && { state: run.state, failure: run.failure });
  const words = said(await ctx.room.entries(), seat, at);
  await rec.step(`等${name}结束`, { saw: words.join('\n---\n'), state: { run, said: words } });
  return { at, entry, sent, run, words };
}

async function conductorDispatch(ctx, rec) {
  const text = '请派开发在 a.txt 里写一行 hello，等它交回后用一句话告诉我结果。你自己不要改文件。';
  const at = await ownerSay(ctx, text);
  await rec.step('主人对总指挥说：' + text);
  const back = await waitUntil(async () => {
    const entries = await ctx.room.entries();
    const sent = entries.flatMap(e => e.blocks ?? []).find(b => b.kind === 'dispatch' && b.seat === 'developer' && (b.startedAt ?? 0) >= at - 5000);
    const handback = sent && entries.flatMap(e => e.blocks ?? []).find(b => b.kind === 'handback' && b.runId === sent.runId);
    return handback ? { sent, handback } : null;
  }, { timeout: 420000, every: 3000 });
  rec.check('群聊里出现总指挥派给开发的活和交回', !!back, back && { runId: back.sent.runId, state: back.sent.state });
  const snap = back && await leadIdle(ctx.room, Date.now() - 1000, 300000);
  const messages = leadMessages(snap ?? await ctx.room.lead()), runId = back?.sent.runId ?? '§';
  const about = messages.filter(m => m.text.includes(runId));
  const answer = String(back?.handback.summary ?? '').split('\n').find(line => line.trim().length > 6)?.trim().slice(0, 40) ?? '§';
  const echoes = messages.filter(m => m.text.includes(answer));
  rec.check('a.txt 里有 hello', await fileHas(ctx, 'a.txt', 'hello'));
  rec.check('交回原文在总指挥对话里只出现一次', echoes.length === 1, echoes.map(m => `${m.kind}: ${m.text.slice(0, 160)}`));
  await rec.step('总指挥这一轮结束', { saw: messages.filter(m => m.kind === 'assistant-message').at(-1)?.text,
    state: { runId, aboutRun: about.map(m => ({ kind: m.kind, text: m.text.slice(0, 600) })), handback: back?.handback } });
}

async function directMention(ctx, rec) {
  const all = await askRole(ctx, rec, 'developer', '开发', '在 b.txt 里写一行 hello，然后用一句话回复我。');
  rec.check('可改全部的开发写了 b.txt', await fileHas(ctx, 'b.txt', 'hello'));
  rec.check('开发回答了', all.words.length > 0, all.words);
  const text = '在 c.txt 里写一行 hello，然后用一句话回复我。';
  await ownerSay(ctx, text, { to: ['前端'] });
  const entry = await ownerEntry(ctx.room, text), sent = delivery(entry, 'frontend');
  rec.check('可改指定范围的前端这次只读（主进程标记）', sent?.accessNote === 'scope_required', sent);
  rec.check('群聊显示“这次只读”的说明', await shown(ctx, '这次只读：没有给它指定可改的文件范围'));
  await rec.step('主人在群聊 @前端：' + text, { state: { entry } });
  const run = await runEnded(ctx.room, sent?.runId);
  const words = said(await ctx.room.entries(), 'frontend', entry?.at ?? 0);
  rec.check('前端没有写出 c.txt', !(await fileExists(ctx, 'c.txt')));
  rec.check('前端回答了', words.length > 0, words);
  await rec.step('等前端结束', { saw: words.join('\n---\n'), state: { run } });
}

async function queuedWriter(ctx, rec) {
  const first = '先运行命令等 45 秒（powershell -NoProfile -Command "Start-Sleep 45"），再在 d.txt 里写一行 hello，然后用一句话回复我。';
  await ownerSay(ctx, first, { to: ['开发'] });
  const busy = delivery(await ownerEntry(ctx.room, first), 'developer');
  rec.check('开发开工', await runStarted(ctx.room, busy?.runId), busy);
  const text = '在 e.txt 里写一行 hello，然后用一句话回复我。';
  await ownerSay(ctx, text, { to: ['后端'] });
  const entry = await ownerEntry(ctx.room, text), held = delivery(entry, 'backend');
  rec.check('后端的回执是排队、被开发挡住', held?.status === 'queued' && held.blockedBy?.seat === 'developer', held);
  rec.check('群聊显示“排队中：开发正在改文件”', await shown(ctx, '排队中：开发正在改文件'));
  await rec.step('开发干活时主人 @后端：' + text, { state: { entry } });
  await runEnded(ctx.room, busy?.runId);
  const later = await waitUntil(async () => {
    const now = (await ctx.room.entries()).find(item => item.id === entry?.id), next = delivery(now, 'backend');
    return next?.runId ? next : null;
  }, { timeout: 120000 });
  rec.check('开发结束后后端自动开工', !!later, later);
  const run = await runEnded(ctx.room, later?.runId);
  rec.check('后端写了 e.txt', await fileHas(ctx, 'e.txt', 'hello'));
  await rec.step('等后端结束', { saw: said(await ctx.room.entries(), 'backend', entry?.at ?? 0).join('\n---\n'), state: { later, run } });
}

async function colleagueWake(ctx, rec) {
  const { at, run } = await askRole(ctx, rec, 'developer', '开发',
    '请用 ask_role 问产品一句：“请回答 ok”，再把产品的回答用一句话回复我。不要改文件。');
  const talk = (await ctx.room.entries()).flatMap(e => e.blocks ?? []).filter(b => b.kind === 'role-talk' && (b.at ?? at) >= at - 5000)
    .find(b => (b.from?.seatId ?? b.from?.seat) === 'developer' && (b.to?.seatId ?? b.to?.seat) === 'product');
  rec.check('项目记录：开发问了产品、产品被叫醒', !!talk && talk.woke === true, talk);
  rec.check('产品回答了一次', typeof talk?.answer === 'string' && talk.answer.trim().length > 0, talk?.answer);
  rec.check('群聊显示“开发叫醒了产品来回答问题”', await shown(ctx, '开发叫醒了产品来回答问题'));
  await rec.step('看群聊里的叫醒记录', { state: { talk, run: run && { state: run.state } } });
}

async function offlineRole(ctx, rec) {
  const member = (await ctx.room.members()).find(item => item.seat === 'reviewer');
  rec.check('审查是离线', member?.presence?.state === 'offline', member?.presence);
  const text = '回答 ok。';
  await ownerSay(ctx, text, { to: ['审查'] });
  const entry = await ownerEntry(ctx.room, text), wait = delivery(entry, 'reviewer');
  rec.check('回执是等它上线并带原因', wait?.status === 'waiting' && !!wait.reason, wait);
  rec.check('群聊显示“等审查上线”和原因', await shown(ctx, '等审查上线'));
  await rec.step('主人 @离线的审查：' + text, { state: { entry, member } });
  const button = ctx.page.getByRole('button', { name: '撤回' }).last();
  const clicked = await button.click({ timeout: 10000 }).then(() => true, () => false);
  rec.check('点到了撤回', clicked);
  const gone = await waitUntil(async () => delivery((await ctx.room.entries()).find(item => item.id === entry?.id), 'reviewer')?.status === 'withdrawn',
    { timeout: 20000, every: 1000 });
  rec.check('回执变成已撤回', gone);
  rec.check('群聊显示“已撤回”', await shown(ctx, '已撤回'));
  await rec.step('点撤回后', { state: { entry: (await ctx.room.entries()).find(item => item.id === entry?.id) } });
}

async function pictureMention(ctx, rec) {
  const { words, sent } = await askRole(ctx, rec, 'product', '产品', '图里有什么？用一句话说清颜色、形状和数字。', { picture: true });
  rec.check('产品收到了带图的消息', !!sent?.runId, sent);
  rec.check('产品回答了（内容由人读后判断）', words.length > 0, words);
}

// The member list's cards as drawn: name, status class, hover title and line, for recording what a credits-paid seat shows.
const memberCards = page => page.locator('.team-member').evaluateAll(items => items.map(item => ({
  name: item.querySelector('.team-member-name')?.textContent ?? '', status: [...item.classList].find(name => name.startsWith('is-')) ?? null,
  title: item.getAttribute('title'), label: item.querySelector('.team-member-main')?.getAttribute('aria-label') ?? null, text: item.innerText })));

// Codex seats paid from pay-as-you-go credits are online; main marks them `usingCredits`, which the window has no words for yet: recorded as shown.
async function creditsOnline(ctx, rec) {
  const codex = (await ctx.room.members()).filter(item => /^gpt-/.test(item.model ?? '') && item.seat !== 'reviewer');
  rec.check('走 Codex 的角色都在线', codex.length > 0 && codex.every(item => item.presence?.state === 'online'),
    codex.map(item => ({ seat: item.seat, presence: item.presence })));
  const cards = await memberCards(ctx.page), shownCodex = cards.filter(card => codex.some(item => card.name.includes(item.name)));
  rec.check('成员列表里这些角色不是离线', shownCodex.length > 0 && shownCodex.every(card => card.status !== 'is-offline'), shownCodex);
  await rec.step('看成员列表里走 Codex 的角色', {
    saw: shownCodex.map(card => `${card.name}：${card.status}；${card.title ?? ''}；${card.text.replace(/\s+/g, ' ')}`).join('\n'),
    state: { members: codex, usingCredits: codex.map(item => ({ seat: item.seat, usingCredits: item.presence?.usingCredits ?? false })), cards } });
}

export const scenes = [
  { id: 's1', title: '指挥模式下总指挥派角色做小任务', expect: '开工回执、结束、交回原文直接进总指挥对话且只出现一次', run: conductorDispatch },
  { id: 's2', title: '主人直接 @ 空闲角色', expect: '可改全部的角色改了文件；可改指定范围的这次只读并显示说明', run: directMention },
  { id: 's3', title: '一个可写角色干活时 @ 另一个可写角色', expect: '显示“排队中：开发正在改文件”，开发结束后后端自动开工', run: queuedWriter },
  { id: 's4', title: '角色问空闲同事', expect: '同事被叫醒只读回答一次，群聊出现叫醒说明', run: colleagueWake },
  { id: 's5', title: '@ 离线角色', expect: '显示“等它上线”和原因，撤回后变“已撤回”', run: offlineRole },
  { id: 's8', title: '带图 @ 角色', expect: '角色的回答说明它看到了图', run: pictureMention },
  { id: 's9', title: '走按量余额的 Codex 角色在线', expect: '成员列表里 Codex 角色显示在线；记录 usingCredits 和界面现在的样子', run: creditsOnline },
];
