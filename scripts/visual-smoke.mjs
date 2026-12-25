import { testRun } from './test-output.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { _electron as electron } from 'playwright-core';
import { waitFor } from './wait.mjs';
import { startConversation } from '../tests/helpers/desktop-task-fixture.mjs';
import { offlineDesktopEnvironment } from './native-session-smoke.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { initMemoryTestGit } = require('../tests/helpers/memory-test-repo.cjs');
const output = await testRun('visual');
const profile = path.join(output, 'profile'), home = path.join(output, 'codex-home');
const names = ['界面开发', '文档整理', '本地工具', '服务接口', '数据处理', '工具项目'];
const projects = names.map((name, index) => ({ id: randomUUID(), name, path: path.join(output, name), unread: index === 1 ? 1 : 0, lastCompletedAt: index === 1 ? Date.now() - 60000 : null, restore: { terminal: false, codex: false } }));
// The offline Claude CLI's WAIT turn works until this file appears in the project folder (tests/fixtures/claude-sdk-cli.cjs).
const release = () => fs.writeFile(path.join(projects[0].path, 'agentrix-release'), '');
for (const directory of [profile, home, ...projects.map(project => project.path)]) await fs.mkdir(directory, { recursive: true });
for (const project of projects) initMemoryTestGit(project.path);
await fs.writeFile(path.join(projects[0].path, 'README.md'), '# 清晰的工作区\n\n保留文字、代码和状态的层次。\n');
await fs.writeFile(path.join(profile, 'workspace.json'), JSON.stringify({ version: 2, projects, settings: { language: 'zh', uiZoom: 100, notifications: false, sound: false, closeToTray: false, restoreSessions: false, fontSize: 14 } }));
const env = { ...await offlineDesktopEnvironment(output), AGENTRIX_DATA_DIR: profile, CODEX_HOME: home };
const packaged = process.argv.includes('--packaged');
let app, page;
const state = async () => (await page.evaluate(() => window.agentrix.getState())).value;
const panel = index => page.locator(`[data-project-id="${projects[index].id}"]`);
const terminalIds = projects.map(project => project.id);
const split = index => panel(index).locator(`[data-terminal-id="${terminalIds[index]}"]`);
const send = (index, text) => page.evaluate(async ({ id, text }) => {
  const pane = (await window.agentrix.getState()).value.projects.flatMap(project => project.terminals).find(terminal => terminal.id === id);
  return window.agentrix.nativeSession.send(id, pane.nativeRuntimeSessionId, crypto.randomUUID(), text);
}, { id: terminalIds[index], text });
const working = async index => { assert.equal((await send(index, 'WAIT')).ok, true); };
const breathing = index => panel(index).evaluate(node => node.getAnimations({ subtree: true }).filter(animation => animation.animationName === 'signal-breathe').length);
async function checkContrast() {
  // Hide only body content in this isolated profile so the screenshot measures the actual
  // composited ground without glyphs or the cursor.
  const selector = '.project-panel:not(.has-unread, .round-complete, .has-error) .panel-terminal-area';
  const mask = await page.addStyleTag({ content: `${selector} > * { visibility: hidden !important; }` });
  try {
    const areas = await page.locator(selector).evaluateAll(nodes => nodes.map(node => {
      const box = node.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    }));
    assert.ok(areas.length >= 2, 'contrast covers working and resting cards');
    const screenshot = await page.screenshot({ path: path.join(output, 'grey-body-contrast.png') });
    const contrasts = await page.evaluate(async ({ png, areas }) => {
      const image = new Image(); image.src = `data:image/png;base64,${png}`; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      const scaleX = image.width / innerWidth, scaleY = image.height / innerHeight;
      const linear = channel => { const value = channel / 255; return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4; };
      return areas.map(box => {
        let brightest = 0;
        // Exclude the status edge and rounded corners; this is the terminal reading surface.
        for (let y = Math.ceil((box.y + 12) * scaleY); y < Math.floor((box.y + box.height - 12) * scaleY); y++) {
          for (let x = Math.ceil((box.x + 12) * scaleX); x < Math.floor((box.x + box.width - 12) * scaleX); x++) {
            const p = (y * image.width + x) * 4;
            brightest = Math.max(brightest, .2126 * linear(pixels[p]) + .7152 * linear(pixels[p + 1]) + .0722 * linear(pixels[p + 2]));
          }
        }
        // The terminal foreground is #f2f2f2: light ink, so its worst ground is the brightest one.
        const ink = .2126 * linear(242) + .7152 * linear(242) + .0722 * linear(242);
        return (Math.max(ink, brightest) + .05) / (Math.min(ink, brightest) + .05);
      });
    }, { png: screenshot.toString('base64'), areas });
    // The ground behind the text is the card's own #262626, so the ink clears 3:1 by a wide margin.
    console.log(`Grey ink contrast with the brightest ground per card: ${contrasts.map(value => value.toFixed(2)).join(', ')}`);
    assert.ok(contrasts.every(value => value >= 3), `white ink stays legible over the brightest ground: ${contrasts.map(value => value.toFixed(2)).join(', ')}`);
    await fs.writeFile(path.join(output, 'grey-contrast.json'), JSON.stringify(contrasts, null, 2));
  } finally { await mask.evaluate(node => node.remove()); }
}
const errors = [];
try {
  app = await electron.launch({ executablePath: packaged ? path.join(root, 'release/win-unpacked/Agentrix.exe') : require('electron'), args: packaged ? [] : [root], cwd: root, env });
  page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1600, 900));
  await page.waitForSelector('.project-panel');
  assert.equal((await state()).settings.theme, 'mono');
  for (let index = 0; index < 4; index++) {
    // Seed conversations without expanding or acknowledging the restored unread card, which keeps a plain shell:
    // submitting a shell command would acknowledge its restored completion.
    if (index === 1) {
      assert.equal((await page.evaluate(id => window.agentrix.startTerminal(id), projects[index].id)).ok, true);
      continue;
    }
    terminalIds[index] = await startConversation(page, projects[index].id, waitFor);
    await split(index).locator('.reading-view').waitFor();
  }
  assert.equal(await page.locator('.app-shell.focus-mode').count(), 0, 'visual grid checks start in overview');
  // A round of the first card's conversation works until the test releases it.
  await working(0);
  await waitFor(async () => panel(0).getAttribute('data-status').then(status => status === 'working'), 'working lifecycle reaches UI');
  await page.evaluate(() => document.activeElement?.blur()); await page.mouse.move(2, 2);
  assert.equal(await page.locator('.panel-edge-light').count(), 0, 'old decorative strips are removed');
  assert.equal(await panel(0).evaluate(node => getComputedStyle(node).animationName), 'none', 'the text surface is not animated');
  // A working turn draws no edge, steadily. Nothing flashes until completion.
  const liveSamples = [];
  for (const mode of ['normal', 'hover', 'input-focus']) {
    if (mode === 'hover') await panel(0).locator('.panel-header').hover();
    if (mode === 'input-focus') { await split(0).locator('.reading-view textarea').focus(); await page.mouse.move(2, 2); }
    const samples = await split(0).evaluate(async node => {
      const edge = node.closest('.project-panel').querySelector('.panel-signal'), text = node.querySelector('.reading-view');
      const values = [];
      for (let index = 0; index < 12; index++) {
        values.push({ edgeShadow: getComputedStyle(edge).boxShadow, text: { opacity: getComputedStyle(text).opacity, color: getComputedStyle(text).color, animation: getComputedStyle(text).animationName } });
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      return values;
    });
    for (const sample of samples) {
      assert.deepEqual(sample, samples[0], `${mode}: working lights and reading surface stay steady`);
      assert.equal(sample.edgeShadow, 'none', `${mode}: a working card draws no edge`);
      assert.equal(sample.text.opacity, '1'); assert.equal(sample.text.animation, 'none');
    }
    liveSamples.push({ mode, samples });
  }
  assert.equal(await breathing(0), 0, 'a working turn does not flash');
  await page.evaluate(() => document.activeElement?.blur()); await page.mouse.move(2, 2);
  assert.equal((await state()).projects[1].unread, 1, 'the restored completion has not been acknowledged');
  assert.equal(await panel(1).evaluate(node => node.classList.contains('has-unread') && !node.classList.contains('attention-active')), true, 'the old completion is unread beyond the fresh attention window');
  assert.equal(await breathing(1), 1, 'an old unread completion keeps breathing until it is viewed');
  assert.equal(await breathing(2), 0, 'ready shell stays quiet');
  await page.screenshot({ path: path.join(output, 'grey-working.png') });
  // Every card is one flat #202020 pane with radius 16 (workspace.css): no blur, no shadow, no gradient, and the header band is no fill of its own.
  const pane = await panel(0).evaluate(node => { const style = getComputedStyle(node); return { filter: style.backdropFilter, color: style.backgroundColor, image: style.backgroundImage, shadow: style.boxShadow, radius: style.borderRadius }; });
  assert.deepEqual(pane, { filter: 'none', color: 'rgb(32, 32, 32)', image: 'none', shadow: 'none', radius: '16px' }, `a card is one flat grey pane: ${JSON.stringify(pane)}`);
  const inner = await panel(0).evaluate(node => [node.querySelector('.panel-header')].map(part => {
    const style = getComputedStyle(part);
    return { backdrop: style.backdropFilter, fill: style.backgroundColor, image: style.backgroundImage, shadow: style.boxShadow, margin: style.margin };
  }));
  for (const part of inner) assert.deepEqual([part.backdrop, part.fill, part.image, part.shadow, part.margin], ['none', 'rgba(0, 0, 0, 0)', 'none', 'none', '0px'], `the header is no band of its own: ${JSON.stringify(inner)}`);
  await page.screenshot({ path: path.join(output, `grey.png`) });
  assert.equal(await panel(0).locator('.status-badge').innerText(), '正在处理');
  const chips = await page.locator('.panel-index').evaluateAll(nodes => nodes.map(node => ({ background: getComputedStyle(node).backgroundColor, color: getComputedStyle(node).color, weight: getComputedStyle(node).fontWeight })));
  assert.ok(chips.every(chip => chip.background === 'rgba(0, 0, 0, 0)' && chip.color === 'rgb(153, 153, 153)' && chip.weight === '400'),
    `the numbers are quiet grey words: ${JSON.stringify(chips)}`);
  assert.equal(await breathing(2), 0, `Catalina: ready shell stays quiet`);
  await checkContrast();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 2, mobile: false });
  await page.screenshot({ path: path.join(output, 'grey-3840x2160.png') });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 560, deviceScaleFactor: 1, mobile: false });
  await page.waitForFunction(() => innerWidth === 820);
  const compact = await page.locator('.panel-header').evaluateAll(headers => headers.map(header => {
    const bounds = header.getBoundingClientRect(), name = header.querySelector('.panel-name').getBoundingClientRect();
    return { titleWidth: name.width, inside: [...header.children].filter(child => getComputedStyle(child).display !== 'none').every(child => { const box = child.getBoundingClientRect(); return box.left >= bounds.left && box.right <= bounds.right + 1; }), metaSize: getComputedStyle(header.querySelector('.status-badge')).fontSize };
  }));
  await page.screenshot({ path: path.join(output, 'compact-820x560.png') });
  assert.ok(compact.every(card => card.inside && card.titleWidth >= 70 && parseFloat(card.metaSize) >= 11), JSON.stringify(compact));
  const compactEdges = await page.evaluate(() => {
    const top = document.querySelector('.titlebar').getBoundingClientRect();
    return { top: top.top, left: top.left, right: top.right, width: innerWidth, height: innerHeight };
  });
  assert.ok([compactEdges.top, compactEdges.left, compactEdges.right - compactEdges.width].every(gap => Math.abs(gap) < 1), `compact bars meet viewport edges within DPI rounding: ${JSON.stringify(compactEdges)}`);
  await panel(3).locator('.panel-terminal-area').click({ position: { x: 40, y: 50 } });
  await page.keyboard.type('DRAFT_STAYS_SMALL'); assert.equal(await page.locator('.app-shell.focus-mode').count(), 0);
  await cdp.send('Emulation.clearDeviceMetricsOverride'); await cdp.detach();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1600, 900));
  await panel(0).getByRole('button', { name: `进入 ${names[0]}`, exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
  await page.screenshot({ path: path.join(output, 'focused-explorer.png') });
  await page.getByRole('button', { name: '返回总览', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.app-shell.focus-mode') && !document.querySelector('[data-focus-motion]'));
  await release();
  await waitFor(async () => panel(0).evaluate(node => node.classList.contains('attention-active')), 'a new completion lights its card');
  // A finished round not yet seen breathes a white glow (its opacity only), a soft vignette from the edge inward with no hard line, until it is viewed.
  assert.equal(await breathing(0), 1, 'a fresh finished round breathes its glow');
  const lit = await panel(0).evaluate(node => ({ edge: getComputedStyle(node.querySelector('.panel-signal')).boxShadow, dot: node.querySelector('.status-dot').getAnimations().length }));
  assert.ok(lit.edge.endsWith(' 0px 0px 32px 2px inset') && !lit.edge.includes('rgb('), `a soft white glow, not a ring: ${lit.edge}`);
  assert.equal(lit.dot, 0, 'the dot stays still');
  const text = await split(0).locator('.reading-view').evaluate(node => ({ opacity: getComputedStyle(node).opacity, animation: getComputedStyle(node).animationName }));
  assert.deepEqual(text, { opacity: '1', animation: 'none' }, 'the conversation text itself never pulses');
  const completed = (await state()).projects[0].lastCompletedAt;
  await page.screenshot({ path: path.join(output, 'fresh-completion.png') });
  // A rerender through a settings change must not restart an old alert.
  await page.evaluate(() => window.agentrix.settings({ fontSize: 16 }));
  assert.equal(await breathing(0), 1); assert.equal((await state()).projects[0].lastCompletedAt, completed);
  await page.evaluate(id => window.agentrix.acknowledge(id), projects[0].id);
  await waitFor(async () => panel(0).evaluate(node => node.classList.contains('round-complete')), 'viewed automatic round becomes plain: no edge');
  assert.equal(await breathing(0), 0);
  assert.equal(await panel(0).locator('.status-badge').innerText(), '本轮已完成');
  assert.equal(await panel(0).locator('.panel-signal').evaluate(node => getComputedStyle(node).boxShadow), 'none', 'a round-complete card draws no edge');
  await page.screenshot({ path: path.join(output, 'automatic-completion.png') });
  await panel(0).locator('.panel-terminal-area').click({ position: { x: 40, y: 50 } });
  assert.equal(await page.locator('.app-shell.focus-mode').count(), 0, 'a finished card does not expand on terminal clicks');
  await working(0);
  await waitFor(async () => panel(0).getAttribute('data-status').then(status => status === 'working'), 'a new submitted turn is working');
  assert.equal(await breathing(0), 0, 'working again stays steady');
  await release();
  await waitFor(async () => panel(0).evaluate(node => node.classList.contains('attention-active')), 'the next finished turn lights its card');
  // A finished card not yet seen breathes its glow only with motion on; "off" and "system" under reduced motion keep it a still glow.
  const setMotion = async mode => { await page.evaluate(mode => window.agentrix.settings({ focusAnimation: mode }), mode); await page.waitForFunction(mode => document.documentElement.dataset.motion === mode, mode); };
  for (const [preference, mode] of [['no-preference', 'smooth'], ['reduce', 'smooth'], ['reduce', 'system'], ['no-preference', 'off'], ['no-preference', 'smooth']]) {
    await page.emulateMedia({ reducedMotion: preference });
    await setMotion(mode);
    const still = mode === 'off' || mode === 'system' && preference === 'reduce';
    assert.equal(await breathing(0), still ? 0 : 1, `${still ? 'no breathing' : 'breathing'} with ${mode} motion and ${preference}`);
  }
  await page.screenshot({ path: path.join(output, 'finished-steady.png') });
  assert.deepEqual(errors, []);
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ packaged, liveSamples, compact, compactEdges, errors }, null, 2));
  console.log(`PASS: no working edge, ink contrast on the card grey, a breathing white glow until a completion is viewed and no edge after, quiet idle, flat grey cards, high DPI, compact controls, explorer and preserved small-card input. Screenshots: ${output}`);
} catch (error) {
  console.error(error);
  if (page) {
    await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    console.error('Visual test viewport:', await page.evaluate(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio })).catch(() => null));
  }
  throw error;
} finally {
  // Release a round still working and exit only this isolated profile's shells before Electron tears down ConPTY handles.
  await release();
  if (app) {
    try {
      if (page && !page.isClosed()) {
        const active = (await state()).projects.flatMap(project => project.terminals).filter(terminal => terminal.sessionId && terminal.status !== 'exited');
        for (const terminal of active) await page.evaluate(id => window.agentrix.writeTerminal(id, '\x03exit\r'), terminal.id);
        await waitFor(async () => (await state()).projects.flatMap(project => project.terminals).every(terminal => !terminal.sessionId || terminal.status === 'exited'), 'visual fixture shells exited');
        console.log('PASS: isolated visual task and terminal processes exited before closing the app');
      }
    } finally { await app.close(); }
  }
}
