// Measure the live app-server question in both themes, with the same isolated fixture as the interaction smoke.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { testRun } from './test-output.mjs';
import { withGuiLock } from './gui-lock.mjs';
import { runNativeQuestion } from './native-question-smoke.mjs';

const output = await testRun('question-appearance');
const THEMES = ['mono', 'light'];
const SIZES = [14, 13, 12], WEIGHTS = [400, 600], SPACING = [0, 2, 4, 8, 12, 16, 24, 32];
const LEVELS = ['.reading-question-title', '.reading-choice-label b', '.reading-question-input input'];

// The text levels of a card: every element that owns a text node, with its class, computed size, weight and family.
const measureCard = question => [...question.querySelectorAll('*')].filter(node => [...node.childNodes].some(child => child.nodeType === 3 && child.textContent.trim()))
  .map(node => { const style = getComputedStyle(node); return { selector: node.tagName.toLowerCase() + (node.classList[0] ? '.' + node.classList[0] : ''), size: parseFloat(style.fontSize), weight: Number(style.fontWeight), color: style.color }; });

// The named levels: the computed size and weight of each element the live question provides.
const measureLevels = selectors => selectors.flatMap(selector => [...document.querySelectorAll(selector)].map(node => ({ selector, size: parseFloat(getComputedStyle(node).fontSize), weight: Number(getComputedStyle(node).fontWeight) })));

// File cards in the three places they stand: the reading page and the home review card.
const FILE_CARDS = `<div class="file-cards"><div class="file-card is-markdown"><button class="file-card-view"><span class="file-card-empty"><span>doc</span>没有可显示的画面</span></button><button class="file-card-name">notes.md</button></div><div class="file-card is-html"><button class="file-card-view"><div class="file-card-doc">text</div></button><button class="file-card-name">page.html</button></div></div>`;
const measureFileCards = markup => {
  const host = document.querySelector('.reading-scroll'), box = document.createElement('div');
  box.id = 'file-card-probe'; box.innerHTML = `<div class="probe-page">${markup}</div><section class="review-block probe-review"><h4>产出物</h4>${markup}</section>`;
  host.append(box);
  const spacing = style => ['gap', 'rowGap', 'columnGap', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'].map(name => [name, parseFloat(style[name]) || 0]);
  const rows = [];
  for (const where of ['.probe-page', '.probe-review']) {
    const parent = box.querySelector(where), cards = parent.querySelector('.file-cards'), empty = parent.querySelector('.file-card-empty'), name = parent.querySelector('.file-card-name'), doc = parent.querySelector('.file-card-doc');
    rows.push({ where, cards: spacing(getComputedStyle(cards)), empty: spacing(getComputedStyle(empty)), emptySize: parseFloat(getComputedStyle(empty).fontSize), name: spacing(getComputedStyle(name)), nameSize: parseFloat(getComputedStyle(name).fontSize), nameWeight: Number(getComputedStyle(name).fontWeight), doc: spacing(getComputedStyle(doc)) });
  }
  return rows;
};

async function inspectQuestion({ page, question, composer, dir }) {
  const levels = await question.evaluate(measureCard), named = await page.evaluate(measureLevels, LEVELS);
  for (const { selector, size, weight } of [...levels, ...named]) {
    assert.ok(SIZES.includes(size) && WEIGHTS.includes(weight), selector + ' uses the question text scale');
  }
  const height = await composer.evaluate(node => node.getBoundingClientRect().height);
  const files = await page.evaluate(measureFileCards, FILE_CARDS);
  for (const row of files) {
    for (const part of ['cards', 'empty', 'name', 'doc']) assert.ok(row[part].every(([, value]) => SPACING.includes(value)), row.where + ' file card spacing');
    assert.ok(row.emptySize >= 12);
    assert.equal(row.nameWeight, 600);
  }
  await page.screenshot({ path: path.join(dir, 'file-cards.png') });
  await page.evaluate(() => document.getElementById('file-card-probe').remove());
  const widths = [], cdp = await page.context().newCDPSession(page);
  try {
    for (const [width, height] of [[1800, 1200], [900, 820], [820, 600]]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await page.waitForFunction(width => innerWidth === width, width);
      const rect = await question.boundingBox();
      assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width + 1, 'the live question fits the viewport');
      await page.screenshot({ path: path.join(dir, `question-${width}x${height}.png`) });
      widths.push(width);
    }
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.detach();
  }
  await fs.writeFile(path.join(dir, 'appearance.json'), JSON.stringify({ levels, named, composerHeight: height, files, widths }, null, 2));
}

await withGuiLock('question-appearance', async () => {
  for (const theme of THEMES) await runNativeQuestion(theme, output, inspectQuestion);
});
console.log('PASS: native question and file-card appearance in both themes. Evidence: ' + output);
