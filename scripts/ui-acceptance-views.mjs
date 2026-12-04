import fs from 'node:fs/promises';
import { codexPanelEvents, openCodexPanel } from './native-session-smoke.mjs';
import { members, nativeNotice, note, pictureFile, receipts, refusals } from '../tests/fixtures/ui-acceptance.mjs';

const field = (name, selector, extra) => ({ name, selector, ...extra });
const label = (name, selector) => field(name, selector, { text: true });
const button = (name, selector) => field(name, selector, { text: true, button: true });
const check = (name, pass, detail = '') => ({ name, pass, detail });
const cardFor = (page, name) => page.locator('.team-member-main').filter({ has: page.getByText(name, { exact: true }) });
const markFor = status => status === 'idle' || status === 'unread' ? 'online' : status;
const colorFor = { online: '--success', working: '--running', awaiting: '--warning', stuck: '--danger' };

async function colorCheck(target, name, token, property = 'backgroundColor') {
  const { actual, expected } = await target.evaluate((el, [token, prop]) => {
    const canvas = document.createElement('canvas').getContext('2d');
    // Normalize CSS tokens and computed rgb() without changing the rendered tree.
    const normalized = value => { canvas.fillStyle = value; return canvas.fillStyle; };
    const style = getComputedStyle(el);
    return { actual: normalized(style[prop]), expected: normalized(style.getPropertyValue(token).trim()) };
  }, [token, property]);
  return check(name, actual === expected, actual + ' / ' + expected);
}

async function mentions({ page, shot }) {
  const box = page.locator('.reading-composer textarea');
  await box.fill('@');
  try {
    for (const state of ['online', 'working', 'awaiting', 'stuck', 'offline']) {
      const row = page.locator('.reading-member.is-' + state).first();
      const mark = '.reading-member-dot, .reading-member-clock', icon = '.reading-member-mark > :first-child', name = ':scope > span:last-child';
      await row.scrollIntoViewIfNeeded();
      const extra = state === 'offline' ? [check('离线显示时钟', await row.locator('svg.reading-member-clock').count() === 1)]
        : [await colorCheck(row.locator(mark), '状态点颜色', colorFor[state])];
      await shot(state, row, [field('状态标记', mark), label('名字', name)], extra, { adjacent: [icon, name] });
    }
  } finally { await box.fill(''); }
}

async function directory({ app, page, shot }) {
  // Finish one call after the team is visible to reproduce a genuinely unread reply.
  await page.locator('.team-directory-list').waitFor();
  await app.evaluate(() => globalThis.uiAcceptanceUnread());
  for (const [seat, name, status, word] of members) {
    const card = cardFor(page, name), mark = '.team-member-dot, .team-member-clock';
    await card.scrollIntoViewIfNeeded();
    const extra = await card.evaluate((el, [status, word]) => {
      const li = el.closest('li'), preview = el.querySelector('.team-member-preview');
      return [{ name: '成员状态和原因', pass: li.classList.contains('is-' + status) && preview.textContent.includes(word), detail: preview.textContent }];
    }, [status, word]);
    const state = markFor(status);
    if (state !== 'offline') extra.push(await colorCheck(card.locator(mark), '状态点颜色', colorFor[state]));
    else extra.push(check('离线显示时钟', await card.locator('svg.team-member-clock').count() === 1));
    if (status === 'unread') extra.push(check('未读摘要加粗', await card.locator('.team-member-preview').evaluate(el => +getComputedStyle(el).fontWeight >= 600)));
    const fields = [field('状态标记', mark), label('名字', '.team-member-name'), label('摘要', '.team-member-preview')];
    if (await card.locator('.team-member-indicator').innerText()) fields.push(label('时间或待确认提示', '.team-member-indicator'));
    await shot(seat, card, fields, extra);
  }
}

async function memberWindow({ app, page, shot }) {
  for (const [seat, name, status] of members.filter(([seat, , status]) => ['working', 'idle', 'awaiting', 'offline'].includes(status) || seat === 'architect')) {
    if (status === 'stuck') {
      await app.evaluate(() => globalThis.uiAcceptanceStuckRun());
      await page.locator('.room-run-line').filter({ hasText: '核对卡住成员' }).click();
    } else await cardFor(page, name).click();
    const head = page.locator('.member-window-head'), mark = '.member-window-avatar .member-window-dot, .member-window-clock';
    await head.getByText(name, { exact: true }).waitFor();
    const state = markFor(status), extra = [check('标题栏状态', await head.locator('.member-window-avatar.is-' + state).count() === 1)];
    if (state !== 'offline') extra.push(await colorCheck(head.locator(mark), '标题栏状态点颜色', colorFor[state]));
    await shot(seat, head, [field('状态标记', mark), label('名字', '.member-window-who b'), label('状态说明', '.member-window-status'), field('操作按钮', '.member-window-actions')], extra);
    await head.locator('[data-close]').click();
  }
}

async function stuck({ app, page, shot }) {
  const dialog = page.locator('dialog.stuck-dialog'), actions = ['再等等', '结束这次任务', '结束并让它接着做'];
  const channels = ['agents:wait-stuck-role', 'agents:stop', 'room:stop-and-resume'];
  for (const [seat, name, , why] of members.filter(([, , status]) => status === 'stuck')) {
    const card = cardFor(page, name);
    await card.click();
    const fields = [label('标题', 'h2'), label('卡住原因', '.is-bad'), ...actions.map((action, i) => button(action, i === 0 ? '.dialog-footer > button' : '.stuck-actions button:nth-child(' + i + ')'))];
    const extra = [check('卡住原因符合预期', (await dialog.locator('.is-bad').innerText()).includes(why))];
    // Photograph the open dialog first. The keyboard and the three actual clicks are checked against the same captured state.
    const result = await shot(seat, dialog, fields, extra);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    result.checks.push(check('Esc 关闭弹窗', true));
    const focus = await card.evaluate(el => ({ returned: el === document.activeElement, target: document.activeElement?.className || document.activeElement?.tagName }));
    await shot(seat + '-esc', card, [label('成员名字', '.team-member-name'), field('状态点', '.team-member-dot')],
      [check('关闭后键盘焦点回到成员', focus.returned, focus.target)]);
    for (const [i, action] of actions.entries()) {
      await card.click();
      const before = await app.evaluate(() => globalThis.uiAcceptanceActions.length);
      await dialog.getByRole('button', { name: action, exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
      const record = await app.evaluate((_e, i) => globalThis.uiAcceptanceActions.slice(i), before);
      const target = i === 1 ? 'dispatch:' + seat : seat;
      result.checks.push(check(action + '点击生效', record.length === 1 && record[0][0] === channels[i] && record[0].at(-1) === target));
    }
  }
}

async function memory({ page, shot }) {
  const group = page.locator('.reading-memory .reading-tools'), head = group.locator('button');
  const caption = '已记住：' + note.key + ' — ' + note.summary;
  const fields = [label('记忆标题', '.reading-tools-head span:last-of-type'), field('展开箭头', '.reading-tools-caret')];
  await head.scrollIntoViewIfNeeded();
  await shot('collapsed', group, fields, [check('显示键和说明', (await head.innerText()).trim() === caption && await head.getAttribute('aria-expanded') === 'false')]);
  await head.click();
  await group.locator('.reading-memory-note').scrollIntoViewIfNeeded();
  const detail = await group.locator('.reading-memory-note').innerText();
  await shot('expanded', group, [...fields, label('记忆正文', '.reading-memory-note p'), label('原话', 'blockquote')], [check('展开正文和原话', detail.includes(note.text) && detail.includes(note.quote))]);
  await head.click();
}

async function results({ page, shot }) {
  const group = page.locator('.room-checks'), passed = '.room-checks-passed', failed = '.room-checks-failed';
  await group.scrollIntoViewIfNeeded();
  await shot('counts', group, [label('通过数', passed), label('失败数', failed)], [
    check('通过和失败次数', (await group.innerText()).trim() === '检查通过 3、失败 1'),
    await colorCheck(group.locator(passed), '通过为绿色', '--success-text', 'color'), await colorCheck(group.locator(failed), '失败为红色', '--danger', 'color'),
  ]);
}

async function routing({ page, shot }) {
  await page.locator('.team-config').click();
  const dialog = page.locator('.seats-dialog');
  await dialog.locator('[data-pick="developer"]').click();
  const tier = page.locator('[data-fast-tiers="developer"]');
  const choices = ['false', 'true', 'ultrafast'];
  const fields = [label('速度标题', ':scope > span'), ...choices.map((id, i) => button(['关', '快速', '极速'][i], '[data-pop-fast="' + id + '"]'))];
  for (const id of choices) {
    await tier.locator('[data-pop-fast="' + id + '"]').click();
    const selected = await tier.locator('[aria-pressed=true]').getAttribute('data-pop-fast');
    await shot('speed-' + id, tier, fields, [check('只选中指定速度', selected === id && await tier.getByRole('button').count() === 3)]);
  }
  await page.keyboard.press('Escape');
  await dialog.locator('[data-pick="orchestrator"]').click();
  const control = page.locator('[data-fast="orchestrator"]');
  for (const expected of [false, true]) {
    if (await control.getAttribute('aria-checked') !== String(expected)) await control.click();
    await shot('switch-' + expected, control, [button('快速开关', '')], [check('开关状态', await control.getAttribute('aria-checked') === String(expected)),
      check('无极速选项', await page.locator('[data-fast-tiers="orchestrator"]').count() === 0)]);
  }
}

// The owner pastes the fixture picture into the box: a paste event the page makes with its own data, so the system clipboard is never read.
async function pastePicture(page, box) {
  const svg = await fs.readFile(pictureFile, 'utf8');
  await box.evaluate(async (el, svg) => {
    const image = new Image(), canvas = Object.assign(document.createElement('canvas'), { width: 160, height: 120 });
    image.src = 'data:image/svg+xml;base64,' + btoa(svg);
    await image.decode();
    const draw = canvas.getContext('2d');
    draw.fillStyle = '#f4c542'; draw.fillRect(0, 0, 160, 120); draw.drawImage(image, 30, 10, 100, 100);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png')), data = new DataTransfer();
    data.items.add(new File([blob], 'fixture.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, svg);
}

// What the box still holds after a send: the words, the picture and the member it goes to.
async function composerHolds(page, words) {
  const box = page.locator('.reading-composer textarea');
  return { words: await box.inputValue() === words, picture: await page.locator('.reading-attachments .reading-user-image img').count() === 1,
    target: await page.locator('.reading-mention-target').filter({ hasText: '产品' }).count() === 1 };
}

// One message with a picture to one role, three times: main refuses it, main's receipt says the role never got it, main takes it.
async function pictureMention({ app, page, shot }) {
  const box = page.locator('.reading-composer textarea'), words = '请看这张截图里的按钮。';
  await pastePicture(page, box);
  await page.locator('.reading-attachments .reading-user-image img').waitFor();
  await box.fill('@');
  await page.locator('.reading-member').filter({ hasText: '产品' }).click();
  await page.locator('.reading-mention-target').filter({ hasText: '产品' }).waitFor();
  await box.fill(words);
  const sendAs = async refusal => {
    const before = await app.evaluate((_e, refusal) => { globalThis.uiAcceptanceRefusal = refusal; return globalThis.uiAcceptanceSends.length; }, refusal);
    await page.locator('.reading-send').click();
    const sent = await app.evaluate(async (_e, before) => {
      for (let i = 0; i < 100 && globalThis.uiAcceptanceSends.length === before; i++) await new Promise(resolve => setTimeout(resolve, 50));
      return globalThis.uiAcceptanceSends.slice(before);
    }, before);
    const [input] = sent, image = input?.images?.[0] ?? '';
    return check('请求带着图片和收件人', sent.length === 1 && input.images.length === 1 && /^data:image\/png;base64,.{100}/.test(image)
      && JSON.stringify(input.targets) === '[{"seat":"product"}]' && input.text === words, sent.length + ' 次 · ' + image.slice(0, 22) + ' · ' + JSON.stringify(input?.targets));
  };
  const kept = held => check('文字、图片和收件人留在输入框', held.words && held.picture && held.target, JSON.stringify(held));

  const thrown = await sendAs('thrown'), toast = page.locator('.error-toast');
  await toast.filter({ hasText: refusals.thrown }).waitFor();
  await page.waitForFunction(words => document.querySelector('.reading-composer textarea')?.value === words, words);
  await shot('refused', page.locator('body'), [label('拒收原因', '.error-toast span'), field('附加的图片', '.reading-attachments .reading-user-image'),
    label('收件人', '.reading-mention-target'), field('输入框', '.reading-composer textarea')],
  [thrown, kept(await composerHolds(page, words)), check('没有留下发出的气泡', await page.locator('.reading-room-sent').count() === 0),
    await standsAbove(page, '.reading-composer')]);
  await toast.getByRole('button').click();

  const failed = await sendAs('failed'), lost = page.locator('.reading-room-sent.is-undelivered');
  await lost.waitFor();
  await page.waitForFunction(words => document.querySelector('.reading-composer textarea')?.value === words, words);
  await lost.scrollIntoViewIfNeeded();
  const reason = lost.locator('.reading-undelivered small');
  await shot('undelivered', lost, [field('图片', '.reading-user-image img'), label('收件人', '.reading-room-mark'), label('未送达原因', '.reading-undelivered small')],
    [failed, kept(await composerHolds(page, words)), check('显示主进程给的原因', (await reason.innerText()).trim() === '未送达：' + refusals.failed, await reason.innerText()),
      await colorCheck(reason, '未送达为警示色', '--warning', 'color')]);

  const taken = await sendAs(null), bubble = page.locator('.reading-room-sent:not(.is-undelivered)');
  await bubble.locator('small[role=status]').filter({ hasText: '已送达' }).waitFor();
  await bubble.scrollIntoViewIfNeeded();
  const held = await composerHolds(page, '');
  await shot('sent', bubble, [field('图片', '.reading-user-image img'), label('收件人', '.reading-room-mark'), label('原文', 'p'), label('送达状态', 'small[role=status]')],
    [taken, check('图片已显示', await bubble.locator('.reading-user-image img').evaluate(img => img.complete && img.naturalWidth > 0)),
      check('送达状态', (await bubble.locator('small[role=status]').innerText()).trim() === '已送达'),
      check('输入框已清空', held.words && !held.picture && !held.target, JSON.stringify(held))]);
}

// The conversation follows its newest step until the reader scrolls by hand (useStickToBottom), so an earlier message is brought into view by the
// mouse wheel over the conversation, as the owner would.
async function wheelIntoView(page, locator) {
  const feed = page.locator('.reading-scroll'), area = await feed.boundingBox();
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  for (let i = 0; i < 10; i++) {
    const offset = await locator.evaluate((el, area) => {
      const b = el.getBoundingClientRect();
      return b.top >= area.y && b.bottom <= area.y + area.height ? 0 : b.top + b.height / 2 - (area.y + area.height / 2);
    }, area);
    if (!offset) return;
    await page.mouse.wheel(0, offset);
    await page.waitForTimeout(200);
  }
  throw new Error('滚轮没能把消息滚进视野');
}

// The owner's recorded messages, each with main's receipt for every role it went to; the words stay as written.
async function receiptsView({ page, shot }) {
  for (const sent of receipts) {
    const item = page.locator('[data-room-entry="fixture:room:owner:' + sent.id + '"] .room-said'), text = item.locator('p');
    await wheelIntoView(page, item);
    const words = await text.innerText(), status = item.locator(':scope > small[role=status]'), failed = item.locator('.reading-undelivered small');
    const fields = [label('收件人', '.reading-room-to'), label('原文', 'p')];
    const extra = [check('原文不带未送达', words.trim().endsWith(sent.text) && !words.includes('未送达'), words)];
    if (sent.status) {
      fields.push(label('送达状态', ':scope > small[role=status]'));
      extra.push(check('送达状态', (await status.innerText()).trim() === sent.status, await status.innerText()));
    } else extra.push(check('没有送达的角色时不写送达', await status.count() === 0));
    if (sent.failed) {
      fields.push(label('未送达原因', '.reading-undelivered small'));
      extra.push(check('未送达及原因', (await failed.innerText()).trim() === sent.failed, await failed.innerText()), await colorCheck(failed, '未送达为警示色', '--warning', 'color'));
    } else extra.push(check('全部送达时没有警示', await failed.count() === 0));
    await shot(sent.id, item, fields, extra);
  }
}

// Where the app's message stands against a chat input: above it with a gap, inside the window.
async function standsAbove(page, input) {
  const { toast, box, height } = await page.evaluate(selector => {
    const of = el => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; };
    return { toast: of(document.querySelector('.error-toast')), box: of(document.querySelector(selector)), height: innerHeight };
  }, input);
  const gap = box.top - toast.bottom;
  return check('提示在输入框上方并留出间距', gap >= 8 && toast.top >= 0 && toast.bottom <= height, '间距 ' + gap.toFixed(1) + ' 像素');
}

// An error from main while a native session is open: the app's message stands above the box, also after the box grows to four lines.
// The native session is opened by the session events main sends; this terminal stays native until the next reload.
async function nativeNoticeView({ app, page, shot }) {
  const { value } = await page.evaluate(() => window.agentrix.getState()), project = value.projects[0], terminalId = project.terminals[0].id;
  const emit = events => app.evaluate(({ BrowserWindow }, list) => { for (const item of list) BrowserWindow.getAllWindows()[0].webContents.send('native:event', item); }, events);
  await app.evaluate(() => globalThis.uiAcceptanceNative(true));
  try { await nativeNoticeShots(page, app, shot, emit, project.id, terminalId); } finally { await app.evaluate(() => globalThis.uiAcceptanceNative(false)); }
}

async function nativeNoticeShots(page, app, shot, emit, projectId, terminalId) {
  await openCodexPanel(emit, codexPanelEvents(projectId, terminalId));
  const input = '[data-terminal-id="' + terminalId + '"] .reading-view[data-native-session] .reading-composer', box = page.locator(input + ' textarea');
  await box.waitFor({ timeout: 15000 });
  await app.evaluate(({ BrowserWindow }, text) => BrowserWindow.getAllWindows()[0].webContents.send('app:error', text), nativeNotice.error);
  const toast = page.locator('.error-toast');
  await toast.filter({ hasText: nativeNotice.error }).waitFor();
  const fields = [label('错误提示', '.error-toast span'), field('关闭提示', '.error-toast button'), field('输入框', input), field('发送按钮', input + ' .reading-send')];
  await shot('native', page.locator('body'), fields, [await standsAbove(page, input)]);
  await box.fill(nativeNotice.lines.join('\n'));
  await page.waitForFunction(selector => document.querySelector(selector).scrollHeight > 72, input + ' textarea');
  await shot('native-tall', page.locator('body'), fields, [await standsAbove(page, input)]);
  await box.fill('');
  await toast.getByRole('button').click();
}

export const views = { mentions, directory, 'member-window': memberWindow, stuck, memory, results, routing, 'picture-mention': pictureMention, receipts: receiptsView,
  'native-notice': nativeNoticeView };
