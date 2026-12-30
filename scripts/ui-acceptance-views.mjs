import fs from 'node:fs/promises';
import { members, narrow, nativeNotice, note, pictureFile, receipts, refusals, report, wake } from '../tests/fixtures/ui-acceptance.mjs';

const field = (name, selector, extra) => ({ name, selector, ...extra });
const label = (name, selector) => field(name, selector, { text: true });
const button = (name, selector) => field(name, selector, { text: true, button: true });
const check = (name, pass, detail = '') => ({ name, pass, detail });
const cardFor = (page, name) => page.locator('.team-member-main').filter({ has: page.getByText(name, { exact: true }) });
const markFor = status => status === 'idle' || status === 'unread' ? 'online' : status;
const colorFor = { online: '--success', working: '--running', awaiting: '--warning', stuck: '--danger' };

// pseudo: the colour of the element's ::before (a dot drawn before its words) in place of its own.
async function colorCheck(target, name, token, property = 'backgroundColor', pseudo = null) {
  const { actual, expected } = await target.evaluate((el, [token, prop, pseudo]) => {
    const canvas = document.createElement('canvas').getContext('2d');
    // Normalize CSS tokens and computed rgb() without changing the rendered tree.
    const normalized = value => { canvas.fillStyle = value; return canvas.fillStyle; };
    const style = getComputedStyle(el, pseudo);
    return { actual: normalized(style[prop]), expected: normalized(getComputedStyle(el).getPropertyValue(token).trim()) };
  }, [token, property, pseudo]);
  return check(name, actual === expected, actual + ' / ' + expected);
}

// Words that never arrived (layout B): the quiet grey, with the warning colour only on the dot before them.
const quietWarning = target => Promise.all([colorCheck(target, '未送达的话为灰字', '--text-2', 'color'),
  colorCheck(target, '未送达前的点为警示色', '--warning', 'backgroundColor', '::before')]);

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

// 停止 for one member: the question in the window's head and in the card's menu. Nothing is stopped here.
async function memberStop({ page, shot }) {
  const [, name] = members.find(([, , status]) => status === 'working'), card = cardFor(page, name), focused = () => page.evaluate(() => document.activeElement.textContent.trim());
  await card.click();
  const head = page.locator('.member-window-head');
  await shot('head', head, [field('停止', '.member-window-stop > button'), field('操作按钮', '.member-window-actions')]);
  await head.locator('.member-window-stop > button').click();
  await shot('head-asked', head, [label('名字', '.member-window-who b'), label('问题', '.member-window-stop [role="group"] > span'), button('停止', '.member-window-stop button:nth-of-type(1)'),
    button('取消', '.member-window-stop button:nth-of-type(2)')], [check('焦点在取消', await focused() === '取消')]);
  await page.keyboard.press('Escape');
  const kept = await head.isVisible() && await head.locator('.member-window-stop [role="group"]').count() === 0;
  await head.locator('[data-close]').click();
  await card.click({ button: 'right' });
  const menu = page.locator('.team-menu');
  await menu.getByRole('menuitem', { name: '停止', exact: true }).click();
  await shot('menu-asked', menu, [label('问题', '.team-menu-ask')], [check('焦点在取消', await focused() === '取消'), check('Esc 只收回窗口里的问题', kept)]);
  await page.keyboard.press('Escape');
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

// A report card's type (layout B): a point's own bold words are the shared semibold, never heavier than the conclusion, and the conclusion is the
// only text at the card's largest size.
async function reportType(item) {
  const type = await item.evaluate(el => {
    const lead = el.querySelector('.room-report-lead'), card = el.querySelector('.reading-step.is-report > .reading-step-body'), style = node => getComputedStyle(node);
    const bold = [...el.querySelectorAll('.room-report-points :is(strong, b)')].map(node => +style(node).fontWeight);
    const size = parseFloat(style(lead).fontSize);
    const larger = [...card.querySelectorAll('*')].filter(node => !lead.contains(node) && node.checkVisibility() && node.textContent.trim()
      && parseFloat(style(node).fontSize) >= size).map(node => node.className || node.tagName);
    return { bold, lead: +style(lead).fontWeight, strong: +style(el).getPropertyValue('--fw-strong'), larger };
  });
  return [check('要点小标题是共用半粗、不比结论重', type.bold.length > 0 && type.bold.every(weight => weight === type.strong && weight <= type.lead), type.bold.join(',')),
    check('卡片里只有结论是最大字号', type.larger.length === 0, type.larger.join('、'))];
}

// The workbench's frame (layout B): the composer ends where your message and the report card end, the conversation is the raised panel's colour (not the
// canvas), and the sidebar's first line is a grey regular "Project:" before the project's name in the strong weight and the main ink.
async function workbenchFrame(page) {
  const frame = await page.evaluate(() => {
    const box = selector => document.querySelector(selector)?.getBoundingClientRect(), style = selector => getComputedStyle(document.querySelector(selector));
    const token = name => getComputedStyle(document.querySelector('.focus-sidebar')).getPropertyValue(name).trim();
    const paint = value => { const canvas = document.createElement('canvas').getContext('2d'); canvas.fillStyle = value; return canvas.fillStyle; };
    const label = style('.explorer-title-label'), name = style('.explorer-title-name');
    return { composer: box('.reading-composer')?.right, card: box('.reading-step.is-report > .reading-step-body')?.right, bubble: box('.reading-user')?.right,
      view: paint(style('.reading-view').backgroundColor), panel: paint(style('.main-workspace').backgroundColor), canvas: paint(style('.app-shell').backgroundColor),
      label: [paint(label.color), +label.fontWeight], name: [paint(name.color), +name.fontWeight], ink: [paint(token('--text-3')), paint(token('--text-1'))] };
  });
  const { composer, card, bubble } = frame;
  return [check('输入框右边缘与汇报卡片、你的消息对齐', Math.abs(composer - card) < 1 && Math.abs(composer - bubble) < 1, [composer, card, bubble].map(Math.round).join(' / ')),
    check('对话区是浮起面板的颜色', frame.view === frame.panel && frame.view !== frame.canvas, `${frame.view} / ${frame.panel} / ${frame.canvas}`),
    check('“Project:” 灰色常规，项目名深色半粗', frame.label[0] === frame.ink[0] && frame.label[1] === 400 && frame.name[0] === frame.ink[1] && frame.name[1] === 600,
      JSON.stringify([frame.label, frame.name]))];
}

// A role's report as the lead's reply is drawn: its opening, the tags of its checks, the rest of its words unfolded, the decision it leaves, and its picture as a thumbnail. None of
// 完成状态, 改动摘要 or 详细说明 is drawn.
async function results({ page, shot }) {
  // The member list arrives a moment after the reload; the whole-window shots show it.
  await page.locator('.team-member-main').first().waitFor();
  const opening = page.locator('[data-room-entry="run:report"] .room-report-lead');
  await wheelIntoView(page, opening);
  await shot('opening', opening, [label('结论', '')], [
    check('结论下是检查小标签', (await page.locator('[data-room-entry="run:report"] .room-report-lead + .reading-proof .soft-tag').allInnerTexts()).map(text => text.trim()).join(' ') === '3 项检查通过 1 项检查没通过'),
  ]);
  const item = page.locator('[data-room-entry="run:report"]'), body = item.locator('.room-report');
  const points = body.locator('.room-report-points');
  const lead = body.locator('.room-report-lead');
  await wheelIntoView(page, lead);
  await shot('long', body, [label('结论', '.room-report-lead'), label('第一条', '.room-report-points li:first-child')], [
    check('结论加大半粗', await lead.evaluate(el => +getComputedStyle(el).fontWeight === 600 && parseFloat(getComputedStyle(el).fontSize) === 18)),
    check('汇报和总指挥的回答一样没有底色', await item.locator('.reading-step.is-report > .reading-step-body').evaluate(el => getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)')),
    check('汇报每一行对齐名字', await item.evaluate(el => { const left = el.querySelector('.room-who').getBoundingClientRect().left;
      return [...el.querySelectorAll('.room-report-lead, .room-report-points')]
        .every(node => Math.abs(node.getBoundingClientRect().left - left) < 1); })),
    check('全部要点直接显示', await points.locator('li').evaluateAll(all => all.filter(el => el.checkVisibility()).length) === report.points),
    check('没有完成状态、改动摘要、详细说明折叠区', !/完成状态|改动摘要|详细说明/.test(await item.innerText()) && await item.locator('[aria-expanded]').count() === 0),
    check('列表和总指挥一样有圆点和缩进', await points.locator('li').first().evaluate(li => getComputedStyle(li, '::before').display !== 'none'
      && getComputedStyle(li, '::before').width === '4px' && parseFloat(getComputedStyle(li.parentElement).paddingLeft) === 20)),
    check('名字旁没有灰字，用时和改动在悬停提示里', await item.locator('.room-report-meta').count() === 0
      && /^查看过程 · 用时 \S+ · 2 个文件改动$/.test(await item.locator('.room-who').getAttribute('title')), await item.locator('.room-who').getAttribute('title')),
    check('文件路径显示短名字', (await body.locator('.reading-path-short').allInnerTexts()).join(' ') === `${report.shot} ${report.page}`),
    ...await reportType(item), ...await workbenchFrame(page),
  ]);
  const decide = body.locator('.room-report-decide'), labelBox = decide.locator('.room-report-decide-label'), words = decide.locator('.room-report-decide-text');
  await decide.scrollIntoViewIfNeeded();
  await shot('decision', decide, [label('待决定标签', '.room-report-decide-label'), label('待决定的事', '.room-report-decide-text')], [
    check('待决定的事和其余件数', (await decide.innerText()).replace(/\s+/g, '') === `待总指挥决定另有${report.decisions - 1}件${report.decision}`, await decide.innerText()),
    await colorCheck(words, '待决定的事为警示色', '--warning', 'color'),
    check('待决定一行没有底框', await decide.evaluate(el => getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)')),
    check('标签和内容在同一行开始', await labelBox.evaluate(el => el.getBoundingClientRect().bottom) > await words.evaluate(el => el.getBoundingClientRect().top)),
  ]);
  const thumb = body.locator('.file-card.is-thumb'), picture = thumb.locator('img');
  await thumb.scrollIntoViewIfNeeded();
  await picture.waitFor({ timeout: 10000 });
  await page.waitForFunction(() => document.querySelector('[data-room-entry="run:report"] .file-card.is-thumb img')?.complete);
  await shot('thumbnail', body.locator('.file-cards'), [field('截图缩略图', '.file-card.is-thumb'), button('报告页短名字', '.file-card.is-link .file-card-name')], [
    check('截图显示成小缩略图', await thumb.evaluate(el => el.getBoundingClientRect().width <= 100) && await picture.evaluate(el => el.naturalWidth > 0)),
    check('报告页是一行短名字', (await body.locator('.file-card.is-link').innerText()).trim() === report.page),
  ]);
  await thumb.locator('button').click();
  const popup = page.locator('.file-popup.is-picture');
  const opened = await popup.locator('img').waitFor({ timeout: 8000 }).then(() => true, () => false);
  await shot('thumbnail-open', popup, [label('图片名', '.file-popup-head strong')], [
    check('点开缩略图放大显示', opened && await popup.locator('img').evaluate(el => el.getBoundingClientRect().width > 200)),
    check('弹窗标题是截图名', (await popup.locator('.file-popup-head strong').innerText()).trim() === report.shot)]);
  await page.keyboard.press('Escape');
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

// What the box holds: the words, the picture and the member they go to.
async function composerHolds(page, words) {
  const box = page.locator('.reading-composer textarea');
  return { words: await box.inputValue() === words, picture: await page.locator('.reading-attachments .reading-user-image img').count() === 1,
    target: await page.locator('.reading-mention-target').filter({ hasText: '产品' }).count() === 1 };
}

// The message a role refused waits whole among the unsent ones, once, with the box left empty; 取回 (takeBack) brings all of it into the box again.
async function waitsUnsent(page, words) {
  const item = page.locator('.reading-outbox li');
  await item.waitFor();
  const held = await composerHolds(page, ''), said = await item.locator('.reading-notice-text').innerText(), about = await item.locator(':scope > span:not(.reading-notice-text)').innerText();
  return [check('整条在未发送的消息里，只有一份', await item.count() === 1 && said === words && about === '发给 产品 · 1 张图片', said + ' / ' + about),
    check('输入框已清空', held.words && !held.picture && !held.target, JSON.stringify(held))];
}
async function takeBack(page, words) {
  await page.locator('.reading-outbox').getByRole('button', { name: '取回', exact: true }).click();
  await page.locator('.reading-outbox').waitFor({ state: 'detached' });
  const held = await composerHolds(page, words);
  return check('取回后文字、图片和收件人都回到输入框', held.words && held.picture && held.target, JSON.stringify(held));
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
  const unsent = [label('未发送的原文', '.reading-outbox .reading-notice-text'), label('收件人和图片', '.reading-outbox li > span:not(.reading-notice-text)'),
    button('取回', '.reading-outbox button')];

  const thrown = await sendAs('thrown'), outbox = page.locator('.reading-outbox li');
  await outbox.filter({ hasText: refusals.thrown }).waitFor();
  const reasonCount = await page.evaluate(why => document.body.innerText.split(why).length - 1, refusals.thrown);
  const noOverlayError = await page.locator('.native-error, .error-toast').count() === 0;
  await shot('refused', page.locator('body'), [label('拒收原因', '.reading-outbox .reading-notice-why'), ...unsent, field('输入框', '.reading-composer textarea')],
    [thrown, ...await waitsUnsent(page, words), check('没有留下发出的气泡', await page.locator('.reading-room-sent').count() === 0),
      check('拒收原因只在窗口内出现一次', reasonCount === 1, reasonCount + ' 次'),
      check('没有多余的 .native-error 或 .error-toast', noOverlayError),
      await standsAbove(page, '.reading-composer', '.reading-outbox')]);

  const back = await takeBack(page, words), failed = await sendAs('failed'), lost = page.locator('.reading-room-sent.is-undelivered');
  await lost.waitFor();
  await lost.scrollIntoViewIfNeeded();
  const reason = lost.locator('.reading-undelivered small');
  await shot('undelivered', lost, [field('图片', '.reading-user-image img'), label('收件人', '.reading-room-mark'), label('未送达原因', '.reading-undelivered small')],
    [back, failed, ...await waitsUnsent(page, words), check('气泡上没有重新发送', await lost.getByRole('button', { name: '重新发送' }).count() === 0),
      check('显示主进程给的原因', (await reason.innerText()).trim() === '未送达：' + refusals.failed, await reason.innerText()),
      ...await quietWarning(reason)]);

  const again = await takeBack(page, words), taken = await sendAs(null), bubble = page.locator('.reading-room-sent:not(.is-undelivered)');
  await bubble.locator('small[role=status]').filter({ hasText: '已送达' }).waitFor();
  await bubble.scrollIntoViewIfNeeded();
  const held = await composerHolds(page, '');
  await shot('sent', bubble, [field('图片', '.reading-user-image img'), label('收件人', '.reading-room-mark'), label('原文', 'p'), label('送达状态', 'small[role=status]')],
    [again, taken, check('没有留下未发送的消息', await page.locator('.reading-outbox').count() === 0),
      check('图片已显示', await bubble.locator('.reading-user-image img').evaluate(img => img.complete && img.naturalWidth > 0)),
      check('送达状态', (await bubble.locator('small[role=status]').innerText()).trim() === '已送达'),
      check('输入框已清空', held.words && !held.picture && !held.target, JSON.stringify(held))]);
}

// A conversation that has just opened is still on its way to its end: measured before that, a message looks in view and then scrolls off.
async function openedAtEnd(page, locator) {
  await locator.waitFor();
  await page.waitForFunction(() => { const feed = document.querySelector('.reading-scroll'); return feed.scrollHeight - feed.clientHeight - feed.scrollTop <= 1; });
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

// The owner's recorded messages, each with main's receipt for every role it went to; the words stay as written. Waiting for an offline role and queued
// behind another role read in the neutral status colour; 撤回 on the waiting one asks main to take it back for that role.
async function receiptsView({ app, page, shot }) {
  await openedAtEnd(page, page.locator('[data-room-entry="fixture:room:owner:' + receipts[0].id + '"] .room-said'));
  for (const sent of receipts) {
    const item = page.locator('[data-room-entry="fixture:room:owner:' + sent.id + '"] .room-said'), text = item.locator('p');
    await wheelIntoView(page, item);
    const words = await text.innerText(), status = item.locator(':scope > small[role=status]'), failed = item.locator('.reading-undelivered small');
    const fields = [label('收件人', '.reading-room-to'), label('原文', 'p')];
    const extra = [check('原文不带未送达', words.trim().endsWith(sent.text) && !words.includes('未送达'), words)];
    if (sent.status) {
      fields.push(label('送达状态', ':scope > small[role=status]'));
      extra.push(check('送达状态', (await status.innerText()).trim() === sent.status, await status.innerText()), await colorCheck(status, '送达状态为中性色', '--text-3', 'color'));
    } else extra.push(check('没有送达的角色时不写送达', await status.count() === 0));
    if (sent.withdraw) {
      const withdraw = item.locator('.reading-receipt-actions button');
      fields.push(button('撤回', '.reading-receipt-actions button'));
      extra.push(check('等上线的留言旁有撤回', (await withdraw.innerText()).trim() === '撤回'));
      await withdraw.click();
      const asked = await app.evaluate(() => globalThis.uiAcceptanceActions.filter(([channel]) => channel === 'room:withdraw'));
      extra.push(check('撤回请求发给主进程', asked.some(([, , , messageId, target]) => messageId === 'owner:' + sent.id && target?.seat === sent.withdraw), JSON.stringify(asked)));
    } else extra.push(check('没有等上线的角色时没有撤回', await item.locator('.reading-receipt-actions').count() === 0));
    if (sent.failed) {
      fields.push(label('未送达原因', '.reading-undelivered small'));
      extra.push(check('未送达及原因', (await failed.innerText()).trim() === sent.failed, await failed.innerText()), ...await quietWarning(failed));
    } else extra.push(check('全部送达时没有警示', await failed.count() === 0));
    await shot(sent.id, item, fields, extra);
  }
}

// A role woke an idle colleague to ask it something: one quiet line of who asked whom, its 查看 opening the asked role's window, Esc giving focus back.
async function wakeView({ page, shot }) {
  // The member list loads with the room: wait for it so the picture shows the whole window.
  await page.locator('.team-directory-list').waitFor();
  const line = page.locator('[data-room-entry="wake:' + wake.askId + '"] .room-wake'), view = line.getByRole('button', { name: '查看', exact: true });
  await wheelIntoView(page, line);
  const said = (await line.innerText()).replace(/\s+/g, ' ').trim(), expected = `${wake.from[1]}叫醒了${wake.to[1]}来回答问题 查看`;
  const row = await shot('line', line, [label('叫醒说明', ''), button('查看', 'button')], [check('写明谁叫醒了谁', said === expected, said),
    await colorCheck(line, '说明为灰色的安静一行', '--text-2', 'color'), check('不写问题原文', !said.includes(wake.question)),
    check('铃铛在头像那一列、说明在名字那一列', await page.evaluate(id => {
      const row = document.querySelector(`[data-room-entry="wake:${id}"]`), node = document.querySelector('.reading-step.is-agent .reading-node');
      const name = document.querySelector('.reading-step.is-agent:not(.is-report) .reading-step-label'), box = el => el.getBoundingClientRect();
      const mark = box(row.querySelector('.room-wake-mark')), line = box(row.querySelector('.room-wake'));
      return Math.abs(mark.left + mark.width / 2 - (box(node).left + box(node).width / 2)) < 1 && Math.abs(line.left - box(name).left) < 1;
    }, wake.askId))]);
  await view.click();
  const head = page.locator('.member-window-head');
  const opened = await head.getByText(wake.to[1], { exact: true }).waitFor().then(() => true, () => false);
  row.checks.push(check('查看打开被叫醒角色的窗口', opened));
  await page.keyboard.press('Escape');
  await head.waitFor({ state: 'detached' });
  row.checks.push(check('关闭窗口后焦点回到查看', await view.evaluate(el => el === document.activeElement)));
}

// What overflows a box sideways: each visible element whose right edge passes the box's, by its class.
const sideways = locator => locator.evaluate(el => {
  const right = el.getBoundingClientRect().right + 1;
  return [...el.querySelectorAll('*')].filter(node => node.checkVisibility() && node.getBoundingClientRect().right > right).map(node => node.className || node.tagName);
});

// The role's report (layout B) in a column about 420 wide: nothing runs out of it sideways, and the picture stays a small thumbnail.
async function narrowReport({ page, shot }) {
  const item = page.locator('[data-room-entry="run:report"]'), body = item.locator('.room-report');
  await page.locator('.team-directory-list').waitFor();
  await item.evaluate((el, width) => { el.style.width = width + 'px'; }, narrow.width);
  await body.locator('.file-card.is-thumb img').waitFor({ timeout: 10000 });
  await page.waitForFunction(() => document.querySelector('[data-room-entry="run:report"] .file-card.is-thumb img')?.complete);
  await wheelIntoView(page, body.locator('.room-report-lead'));
  const fields = [label('结论', '.room-report-lead'), label('待决定', '.room-report-decide')];
  const fitted = async () => { const out = await sideways(item); return check('没有内容横向超出 ' + narrow.width + ' 宽', !out.length, out.join('、')); };
  const width = await item.evaluate(el => el.getBoundingClientRect().width);
  await shot('narrow', item, fields, [await fitted(), check('列宽', Math.abs(width - narrow.width) <= 1, width.toFixed(1))]);
  const thumb = body.locator('.file-card.is-thumb'), size = await thumb.evaluate(el => { const b = el.getBoundingClientRect(); return [b.width, b.height]; });
  await wheelIntoView(page, thumb);
  await shot('narrow-thumbnail', body.locator('.file-cards'), [field('截图缩略图', '.file-card.is-thumb'), button('报告页短名字', '.file-card.is-link .file-card-name')],
    [await fitted(), check('缩略图不撑高', size[0] <= 100 && size[1] <= narrow.thumbHeight, size.map(n => n.toFixed(0)).join(' × '))]);
}

// Where the app's message stands against a chat input: above it with a gap, inside the window.
async function standsAbove(page, input, message = '.error-toast') {
  const { toast, box, height } = await page.evaluate(([selector, message]) => {
    const of = el => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; };
    return { toast: of(document.querySelector(message)), box: of(document.querySelector(selector)), height: innerHeight };
  }, [input, message]);
  const gap = box.top - toast.bottom;
  return check('提示在输入框上方并留出间距', gap >= 8 && toast.top >= 0 && toast.bottom <= height, '间距 ' + gap.toFixed(1) + ' 像素');
}

// An error from main while the lead's native session is open (the fixture's lead is one): the app's message stands above the box, also after the box
// grows to four lines.
async function nativeNoticeView({ app, page, shot }) {
  const { value } = await page.evaluate(() => window.agentrix.getState()), terminalId = value.projects[0].terminals[0].id;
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

// The other windows the shared sizes reach (layout B): the overview grid and a small card, Settings, a file's preview and the team and model dialog, each
// looked at for what a shared size can break (nothing runs out sideways, the main words whole). A click inside a small card's conversation leaves the
// grid as it is: only the header, the waiting action and the expand button open a project.
async function otherWindows({ page, shot }) {
  const fits = async (name, locator) => { const out = await sideways(locator); return check(name + '没有内容横向超出', !out.length, [...new Set(out)].join('、')); };
  await page.locator('.home-nav button[aria-label="返回总览"]').click();
  await page.waitForFunction(() => !document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
  const card = page.locator('.project-panel').first(), talk = card.locator('.reading-scroll');
  const talking = await talk.count() > 0;
  if (talking) await talk.click({ position: { x: 24, y: 24 } });
  await shot('overview', card, [label('项目名', '.panel-name')], [await fits('总览小卡片', card),
    check('在小卡片对话里点击不展开项目', talking && await page.locator('.app-shell.focus-mode').count() === 0, talking ? '' : '小卡片里没有对话')]);
  await page.locator('.titlebar-brand').click();
  await page.getByRole('menuitem', { name: /^设置/ }).click();
  const settings = page.locator('.settings-dialog.settings-paned');
  await shot('settings', settings, [label('设置标题', '.settings-brand h2'), label('分类', '.settings-nav')], [await fits('设置', settings)]);
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  await page.locator('.home-nav button', { hasText: '工作台' }).click();
  await page.waitForFunction(() => document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
  await page.locator('.explorer-tabs button[aria-label="资源管理器"]').click();
  await page.locator('.tree-row', { hasText: report.page }).click();
  const preview = page.locator('.file-preview');
  await shot('file-preview', preview, [label('文件路径', '.file-preview-toolbar > span')], [await fits('文件预览', preview)]);
  await page.locator('.explorer-tabs button[aria-label="Agent"]').click();
  await page.locator('.team-config').click();
  const team = page.locator('.seats-dialog');
  await shot('team', team, [], [await fits('团队与模型', team)]);
}

// The text column's width the conversation is drawn at in a panel this wide: 800px up to about 950px, then 84% of the panel, at most 1200px, and never
// past the panel's own side margins (left, the space beside the column on each side).
export const columnWidth = (panel, left, gutter = 6) => Math.min(panel - 2 * gutter - 2 * left, Math.min(1200, Math.max(800, panel * 0.84)));

// Resize the app's window to this content size and wait until the page has it (a display smaller than asked keeps what it can give).
async function resizeTo(app, page, width, height) {
  await app.evaluate(({ BrowserWindow }, [width, height]) => { const win = BrowserWindow.getAllWindows()[0]; win.unmaximize(); win.setContentSize(width, height); }, [width, height]);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForTimeout(400);
}

// The room's conversation at one window width: the column follows columnWidth, the message box spans it and stands equally far from both sides of the
// panel, your message and the report card end where the box ends, and nothing runs out of the panel sideways.
async function columnAt(page, shot, state) {
  const panel = page.locator('.reading-view').filter({ has: page.locator('[data-room-entry="run:report"]') });
  // The panel settles after the pane's toggle or a resize: wait until its width holds for 300ms.
  for (let i = 0; i < 20 && !await panel.evaluate(el => new Promise(resolve => { const w = el.getBoundingClientRect().width; setTimeout(() => resolve(el.getBoundingClientRect().width === w), 300); })); i++);
  const m = await panel.evaluate(view => {
    const box = selector => view.querySelector(selector).getBoundingClientRect(), probe = Object.assign(document.createElement('div'), { style: 'position:absolute;width:var(--reading-left)' });
    view.append(probe);
    const left = probe.getBoundingClientRect().width;
    probe.remove();
    const p = view.getBoundingClientRect(), content = box('.reading-content'), composer = box('.reading-composer');
    return { panel: p.width, left, column: content.width, contentLeft: content.left, contentRight: content.right, composerLeft: composer.left, composerRight: composer.right,
      gapLeft: composer.left - p.left, gapRight: p.right - composer.right, card: box('.reading-step.is-report > .reading-step-body').right, bubble: box('.reading-user').right,
      window: innerWidth, page: document.documentElement.scrollWidth,
      pane: !!document.querySelector('.activity-pane')?.checkVisibility(), toast: [...document.querySelectorAll('.error-toast')].map(el => el.textContent).join('、') };
  });
  const expected = columnWidth(m.panel, m.left), out = await sideways(panel), near = (a, b) => Math.abs(a - b) <= 1, px = n => n.toFixed(1);
  const row = await shot(state, panel, [field('输入框', '.reading-composer'), field('发送按钮', '.reading-send')], [
    check('文字栏宽度符合规则', near(m.column, expected), '面板 ' + px(m.panel) + ' · 文字栏 ' + px(m.column) + ' · 应为 ' + px(expected)),
    check('输入框左右边缘与文字栏对齐', near(m.composerLeft, m.contentLeft) && near(m.composerRight, m.contentRight),
      [m.composerLeft, m.contentLeft, m.composerRight, m.contentRight].map(px).join(' / ')),
    check('输入框到面板两边距离相等', near(m.gapLeft, m.gapRight), px(m.gapLeft) + ' / ' + px(m.gapRight)),
    check('汇报卡片、你的消息右边缘与输入框对齐', near(m.card, m.composerRight) && near(m.bubble, m.composerRight), [m.composerRight, m.card, m.bubble].map(px).join(' / ')),
    check('没有内容横向超出', !out.length && m.page <= m.window, [...new Set(out)].join('、') + (m.page > m.window ? ' 页面宽 ' + m.page : '')),
    check('没有报错提示', !m.toast, m.toast),
  ]);
  row.viewport = await page.evaluate(() => [innerWidth, innerHeight]);
  row.panel = m.panel;
  return { row, pane: m.pane };
}

// The column at the window's width with the activity pane hidden and shown (its toggle in the title bar). A 1024 wide window is measured as it is; any
// other run widens the window to about 1600 and then 2560 (or the most the display gives) and puts the window back afterwards.
async function readingWidth({ app, page, shot }) {
  await page.locator('[data-room-entry="run:report"]').waitFor();
  const before = await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; return { bounds: win.getBounds(), maximized: win.isMaximized() }; });
  const small = await page.evaluate(() => innerWidth === 1024), toggle = page.locator('.activity-toggle');
  const shown = () => page.locator('.app-shell.focus-mode .project-panel.has-activity').count().then(Boolean);
  const setPane = async open => {
    if (await shown() !== open) await toggle.click();
    await page.waitForFunction(open => !!document.querySelector('.app-shell.focus-mode .project-panel.has-activity') === open, open);
  };
  try {
    for (const width of small ? [1024] : [1600, 2560]) {
      if (!small) await resizeTo(app, page, width, 900);
      for (const open of [false, true]) {
        await setPane(open);
        const { row, pane } = await columnAt(page, shot, 'w' + width + (open ? '-pane' : ''));
        row.checks.push(check('窗口宽 ' + width, Math.abs(row.viewport[0] - width) <= 1, row.viewport.join('×')), check(open ? '活动栏显示' : '活动栏隐藏', pane === open));
        if (open) row.checks.push(check('额度卡片显示', await page.locator('.activity-pane .activity-card').first().isVisible()));
      }
    }
  } finally {
    await setPane(false).catch(() => {});
    if (!small) await app.evaluate(({ BrowserWindow }, { bounds, maximized }) => { const win = BrowserWindow.getAllWindows()[0]; win.setBounds(bounds); if (maximized) win.maximize(); }, before);
  }
}

export const views = { mentions, directory, 'member-window': memberWindow, 'member-stop': memberStop, stuck, memory, results, routing, 'picture-mention': pictureMention, receipts: receiptsView,
  'native-notice': nativeNoticeView, wake: wakeView, 'narrow-report': narrowReport, 'other-windows': otherWindows, 'reading-width': readingWidth };
