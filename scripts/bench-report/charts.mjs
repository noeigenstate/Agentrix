// The report's figures as inline SVG. Each chart is a function of its width, so the page carries a wide and a phone drawing with the same text size.
import { GROUPS, NAMES, MODES, known, totals, workOf } from './data.mjs';

// The app's dark tokens (src/shared/styles/themes.css), so the report reads as part of it.
export const INK = { text: '#f2f2f2', soft: '#b5b5b5', faint: '#999999', line: '#2b2b2b', track: '#242424', edge: '#747474', ground: '#181818', warning: '#d8ae67' };
export const MODE_COLORS = { solo: '#b5b5b5', team: '#6b9bd6' };
export const GROUP_LOOK = { window: ['界面', '#4fb0b0'], graphics: ['显卡进程', '#9d8ff0'], main: ['主进程', '#d07aa3'], helpers: ['辅助进程', '#8f9bb0'],
  cli: ['Claude/Codex/Antigravity 程序', '#d4a253'], commands: ['启动的命令和测试', '#56b38e'] };
export const FAMILY_COLORS = { Claude: '#d97757', GPT: '#34d5a5', Gemini: '#6b9bd6', 其他: '#8f9bb0' };
export const NONE = '没有记录';
const SAMPLE_BAND = 28;

export const esc = value => String(value ?? '').replace(/[&<>"']/g, char => '&#' + char.charCodeAt(0) + ';');
// Close enough to place labels: a CJK character is as wide as the type, others a little over half.
export const textWidth = (text, size = 13) => [...String(text)].reduce((width, char) => width + (char.codePointAt(0) > 0x2e7f ? 1 : /[MW%@]/.test(char) ? .92 : .58), 0) * size;
export function fit(text, width, size = 13) {
  if (textWidth(text, size) <= width) return text;
  let cut = [...text];
  while (cut.length && textWidth(cut.join('') + '…', size) > width) cut = cut.slice(0, -1);
  return cut.join('') + '…';
}

const r = value => Math.round(value * 10) / 10;
const text = (x, y, value, { fill = INK.soft, size = 13, anchor = 'start', weight } = {}) =>
  `<text x="${r(x)}" y="${r(y)}" fill="${fill}" font-size="${size}" text-anchor="${anchor}"${weight ? ` font-weight="${weight}"` : ''}>${esc(value)}</text>`;
const rect = (x, y, width, height, fill, radius = 0) => `<rect x="${r(x)}" y="${r(y)}" width="${r(Math.max(0, width))}" height="${r(height)}" fill="${fill}"${radius ? ` rx="${radius}"` : ''}/>`;
const line = (x1, y1, x2, y2, stroke, width = 1) => `<line x1="${r(x1)}" y1="${r(y1)}" x2="${r(x2)}" y2="${r(y2)}" stroke="${stroke}" stroke-width="${width}"/>`;

// The drawing itself; made-up data is named inside it, so a figure cut out of the report still says so.
export function svg(width, { height, body }, { alt, sample }) {
  const top = sample ? SAMPLE_BAND : 0, words = '样例数据，不是实测';
  const badge = sample ? rect(width - textWidth(words, 12) - 20, 0, textWidth(words, 12) + 20, 22, '#33291a', 11) + text(width - 10, 15.5, words, { fill: INK.warning, size: 12, anchor: 'end' }) : '';
  return `<svg viewBox="0 0 ${width} ${Math.ceil(height + top)}" role="img" aria-label="${esc((sample ? '样例数据。' : '') + alt)}">${badge}<g transform="translate(0 ${top})">${body}</g></svg>`;
}

// Round steps from 0 that cover max, about count of them.
export function ticks(max, count = 4) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count, power = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].find(item => item * power >= raw * .999) * power;
  return Array.from({ length: Math.ceil(max / step - 1e-9) + 1 }, (_, index) => Number((index * step).toPrecision(10)));
}
const MINUTE_STEPS = [.5, 1, 2, 5, 10, 15, 20, 30, 60, 120, 240];
export function minuteTicks(ms, count = 6) {
  const minutes = ms / 60000, step = MINUTE_STEPS.find(item => minutes / item <= count) ?? Math.ceil(minutes / count / 60) * 60;
  return Array.from({ length: Math.floor(minutes / step + 1e-9) + 1 }, (_, index) => index * step);
}

// A list after its heading, in as many lines as the width needs.
function listLines(heading, list, width, size) {
  const lines = [heading];
  list.forEach((words, index) => {
    const piece = words + (index < list.length - 1 ? '、' : '');
    if (index && textWidth(lines.at(-1) + piece, size) > width) lines.push(piece); else lines[lines.length - 1] += piece;
  });
  return lines;
}

// One row per task with a solo and a team bar. row: { label, note?, verdict?, solo|team: { value, text, min?, max?, mark?, missed? } }. limit draws
// the full scale behind each bar, so what is left of the machine shows. missed: [{ value, text }] are rings beside the bar, named under the row.
export function pairBars(width, rows, { limit, tickText = String, tickList } = {}) {
  const wide = width > 600, texts = rows.flatMap(row => MODES.map(mode => row[mode].text)), size = wide ? 13 : 12;
  const valueWidth = Math.max(...texts.map(value => textWidth(value, size))) + 8, verdictWidth = wide ? Math.max(0, ...rows.map(row => textWidth(row.verdict ?? '') + 16)) : 0;
  const labelWidth = wide ? Math.max(...rows.map(row => Math.max(textWidth(row.label, 14), textWidth(row.note ?? '', 12)))) + 20 : 0, left = labelWidth + 36, right = width - valueWidth - verdictWidth - 8;
  const missedOf = item => item.missed ?? [];
  const top = limit ?? (Math.max(0, ...rows.flatMap(row => MODES.flatMap(mode => [row[mode].value ?? 0, row[mode].max ?? 0, ...missedOf(row[mode]).map(miss => miss.value)]))) || 1);
  const marks = tickList ?? ticks(top, wide ? 5 : 3), scale = Math.max(top, limit ?? marks.at(-1)), at = value => left + value / scale * (right - left);
  const head = wide ? 0 : 24, notesLeft = wide ? labelWidth : 0;
  const missedLines = (mode, missed) => missed.length ? listLines(`${NAMES[mode]}没全过 ${missed.length} 次：`, missed.map(miss => miss.text), width - notesLeft, 12) : [];
  const notes = rows.map(row => MODES.flatMap(mode => missedLines(mode, missedOf(row[mode]))));
  const starts = [0];
  for (const lines of notes) starts.push(starts.at(-1) + head + 56 + (lines.length ? lines.length * 18 + 4 : 0));
  const height = starts.at(-1) + 24;
  const grid = marks.filter(value => value <= scale).map(value => line(at(value), 0, at(value), height - 24, INK.line) + text(at(value), height - 6, tickText(value), { fill: INK.faint, size: 12, anchor: 'middle' })).join('');
  const bars = rows.map((row, index) => {
    const y = starts[index], middle = y + head + 24;
    return (index ? line(0, y - 4, width, y - 4, INK.line) : '')
      + text(0, wide ? middle + (row.note ? -4 : 5) : y + 16, row.label, { fill: INK.text, size: 14, weight: 600 })
      + (row.note ? text(wide ? 0 : textWidth(row.label, 14) + 12, wide ? middle + 14 : y + 16, row.note, { fill: INK.warning, size: 12 }) : '')
      + (row.verdict ? text(width, wide ? middle + 5 : y + 16, row.verdict, { fill: INK.text, size, anchor: 'end' }) : '')
      + MODES.map((mode, side) => {
        const item = row[mode], barY = y + head + 5 + side * 21, has = known(item.value);
        const span = has && known(item.min) && item.max > item.min ? line(at(item.min), barY + 8, at(item.max), barY + 8, INK.text, 1.5) + [item.min, item.max].map(value => line(at(value), barY + 4, at(value), barY + 12, INK.text, 1.5)).join('') : '';
        return text(labelWidth, barY + 12.5, NAMES[mode], { fill: INK.faint, size: 12 }) + (limit && has ? rect(left, barY, right - left, 16, INK.track, 3) : '')
          + (has ? rect(left, barY, Math.max(1.5, at(item.value) - left), 16, MODE_COLORS[mode], 3) : '') + span
          + (known(item.mark) ? line(at(item.mark), barY - 1, at(item.mark), barY + 17, INK.ground, 3) + line(at(item.mark), barY - 1, at(item.mark), barY + 17, INK.text, 1.5) : '')
          + missedOf(item).map(miss => `<circle cx="${r(at(miss.value))}" cy="${barY + 8}" r="4.5" fill="${INK.ground}" stroke="${INK.warning}" stroke-width="2"/>`).join('')
          + text(right + 8, barY + 12.5, item.text, { fill: has ? INK.text : INK.faint, size });
      }).join('')
      + notes[index].map((words, number) => rect(notesLeft, y + head + 50 + number * 18, width - notesLeft, 18, INK.ground)
        + text(notesLeft, y + head + 63 + number * 18, words, { fill: INK.warning, size: 12 })).join('');
  }).join('');
  return { height, body: grid + bars };
}

// What stayed after quitting: a row per situation and group of ways to quit, with one bar for each version, all on one scale.
// rows: { label, note?, quits: [name], bars: [{ name, color, value, text }] }; a row without a label belongs to the situation above it. mark: a value to draw a line at.
export function leftBars(width, rows, { mark } = {}) {
  const wide = width > 600, size = wide ? 13 : 12, bars = rows.flatMap(row => row.bars), widest = (list, type) => Math.max(...list.map(words => textWidth(words, type)));
  const labelWidth = wide ? Math.max(widest(rows.map(row => row.label ?? ''), 14), widest(rows.map(row => row.note ?? ''), 12)) + 24 : 0, quitWidth = wide ? 216 : width, names = widest(bars.map(bar => bar.name), 12) + 10;
  const left = wide ? labelWidth + quitWidth + 24 + names : names, room = width - left - widest(bars.map(bar => bar.text), size) - 12, top = Math.max(1, ...bars.map(bar => bar.value));
  const markEnd = known(mark) ? mark / top * room : 0;
  let y = 0;
  const body = rows.map((row, index) => {
    const lines = listLines('', row.quits, quitWidth, 12), start = y + (index && row.label ? 8 : 0), head = wide ? 0 : (row.label ? 22 : 0) + lines.length * 18, barsHeight = row.bars.length * 21;
    y = start + Math.max(head + barsHeight, wide ? lines.length * 18 : 0) + 10;
    return (index && row.label ? line(0, start - 5, width, start - 5, INK.line) : '') + (row.label ? text(0, start + 15, row.label, { fill: INK.text, size: 14, weight: 600 }) : '')
      + (row.note ? text(wide ? 0 : textWidth(row.label, 14) + 12, start + (wide ? 34 : 15), row.note, { fill: INK.warning, size: 12 }) : '')
      + lines.map((words, number) => text(labelWidth, start + (wide || !row.label ? 14 : 36) + number * 18, words, { size: 12 })).join('')
      + row.bars.map((bar, number) => {
        const barY = start + head + 2 + number * 21, length = bar.value ? Math.max(2, bar.value / top * room) : 0;
        return text(left - names, barY + 12.5, bar.name, { fill: INK.faint, size: 12 }) + (length ? rect(left, barY, length, 16, bar.color, 3) : '')
          + text(left + (length || markEnd ? Math.max(length, markEnd) + 8 : 0), barY + 12.5, bar.text, { fill: INK.text, size });
      }).join('') + (markEnd ? line(left + markEnd, start + head, left + markEnd, start + head + barsHeight, INK.text, 1.5) : '');
  }).join('');
  return { height: y, body };
}

// Token use: three panels on their own scales, a row each for solo's lead, the team's lead and its roles, stacked by model family.
export function usageBars(width, { rows }, tokenText) {
  const wide = width > 600, gap = 32, panel = wide ? (width - gap * 2) / 3 : width, blocks = [['solo', 'lead', '单兵'], ['team', 'lead', '团队 总指挥'], ['team', 'role', '团队 角色']];
  const titles = [['inputTokens', '新输入'], ['cachedTokens', '重复读取（缓存）'], ['outputTokens', '输出']], height = 132, families = Object.keys(FAMILY_COLORS);
  const body = titles.map(([key, title], index) => {
    const x = wide ? index * (panel + gap) : 0, y = wide ? 0 : index * height;
    const amounts = blocks.map(([mode, who]) => families.map(family => rows.filter(row => row.mode === mode && row.who === who && row.family === family).reduce((all, row) => all + row[key], 0)));
    const sums = amounts.map(list => list.reduce((all, value) => all + value, 0)), left = x + 84, room = panel - 84 - Math.max(...sums.map(value => textWidth(tokenText(value)))) - 8, top = Math.max(...sums) || 1;
    return text(x, y + 16, title, { fill: INK.text, size: 14, weight: 600 }) + blocks.map(([, , label], row) => {
      const barY = y + 32 + row * 30;
      let from = left;
      return text(x, barY + 13, label, { size: 12 }) + amounts[row].map((value, family) => { const part = rect(from, barY, value / top * room, 18, FAMILY_COLORS[families[family]]); from += value / top * room; return part; }).join('')
        + text(from + 8, barY + 13.5, tokenText(sums[row]), { fill: INK.text });
    }).join('');
  }).join('');
  return { height: (wide ? height : height * 3) - 18, body };
}

const stepPath = (points, x, y, end) => points.map((point, index) => (index ? 'H' + r(x(point.t)) + 'V' : 'M' + r(x(point.t)) + ' ') + r(y(point.n))).join('') + 'H' + r(x(end));

// Role runs over time, one lane per seat (more when its runs overlap), with the number at work at once above them.
export function gantt(width, { lanes, steps, most, end }) {
  const wide = width > 600, left = wide ? 128 : 88, lane = 24, strip = 40, plot = strip + 16, bottom = plot + lanes.length * lane, x = t => left + Math.min(1, Math.max(0, t / end)) * (width - left - 12);
  const marks = minuteTicks(end, wide ? 8 : 4), up = n => strip - n / most * (strip - 8), counts = [{ t: 0, n: 0 }, ...steps];
  const outline = stepPath(counts, x, up, end);
  return { height: bottom + 26, body: marks.map(value => line(x(value * 60000), 0, x(value * 60000), bottom, INK.line) + text(x(value * 60000), bottom + 18, value ? value + ' 分' : '0', { fill: INK.faint, size: 12, anchor: 'middle' })).join('')
    + text(0, 20, '同时工作', { size: 12 }) + text(left - 8, 14, most, { fill: INK.faint, size: 12, anchor: 'end' }) + text(left - 8, strip + 4, '0', { fill: INK.faint, size: 12, anchor: 'end' })
    + `<path d="${outline}V${strip}H${r(x(0))}Z" fill="${INK.track}"/><path d="${outline}" fill="none" stroke="${INK.soft}" stroke-width="1.5"/>`
    + lanes.map((row, index) => {
      const y = plot + index * lane;
      return line(left, y, width - 12, y, INK.line) + text(0, y + 17, fit(row.name, left - 12, 12), { size: 12 })
        + row.bars.map(bar => rect(x(bar.from), y + 5, Math.max(2, x(bar.to) - x(bar.from) - 1), 14, FAMILY_COLORS[bar.family] ?? FAMILY_COLORS.其他, 3)).join('');
    }).join('') };
}

// At most limit points: each the average of the samples in its slice of time; a slice without a readable sample stays a hole.
export function thin(rows, limit) {
  if (rows.length <= limit) return rows;
  const from = rows[0].t, span = (rows.at(-1).t - from) / limit || 1, slices = Array.from({ length: limit }, () => []);
  for (const row of rows) slices[Math.min(limit - 1, Math.floor((row.t - from) / span))].push(row);
  return slices.map((slice, index) => {
    const read = slice.filter(row => row.parts), t = from + (index + .5) * span;
    if (!read.length) return { t, parts: null, total: null };
    const parts = Object.fromEntries(Object.keys(read[0].parts).map(group => [group, read.reduce((all, row) => all + row.parts[group], 0) / read.length]));
    return { t, parts, total: Object.values(parts).reduce((all, value) => all + value, 0) };
  });
}

// The unbroken stretches of a series; a sample nobody could read breaks it.
function stretches(rows) {
  const out = [[]];
  for (const row of rows) if (row.parts) out.at(-1).push(row); else if (out.at(-1).length) out.push([]);
  return out.filter(list => list.length);
}

const PHASES = { open: '打开', work: '做题', settle: '收尾', quit: '退出' };

// One metric over time, solo above team on the same two scales, stacked by process group, with the phases and the roles at work above each.
// The drawing ends with the last phase: the looks taken after the app quit are the leftovers' table, not a curve.
// panels: { solo|team: { resources, elapsedMs, title } | null }
export function resourceCurves(width, panels, { key, divide, tickText }) {
  const wide = width > 600, left = wide ? 72 : 56, right = width - 12, plotHeight = wide ? 170 : 130, limit = Math.floor((right - left) / 2);
  const drawn = ({ samples, phases }) => { const last = phases?.at(-1)?.to; return known(last) ? samples.filter(sample => sample.t <= last) : samples; };
  const series = Object.fromEntries(MODES.filter(mode => panels[mode]).map(mode => [mode, thin(totals(drawn(panels[mode].resources), key).rows, limit)]));
  const all = Object.values(series).flat(), from = Math.min(0, ...all.map(row => row.t)), to = Math.max(1, ...all.map(row => row.t));
  const marks = ticks(Math.max(0, ...all.map(row => (row.total ?? 0) / divide)), 3), top = marks.at(-1) * divide;
  const x = t => left + (t - from) / (to - from) * (right - left), minutes = minuteTicks(to, wide ? 8 : 4);
  let y = 0;
  const parts = MODES.map(mode => {
    const panel = panels[mode], start = y;
    let out = text(0, start + 16, NAMES[mode], { fill: INK.text, size: 14, weight: 600 }) + (panel ? '' : text(44, start + 16, NONE, { fill: INK.faint }));
    if (!panel) { y += 40; return out; }
    out += text(44, start + 16, panel.title, { size: wide ? 13 : 12 });
    const { resources, elapsedMs } = panel, rows = series[mode], phases = resources.phases?.length ? resources.phases : [{ name: 'work', ...workOf(resources, elapsedMs) }];
    const phaseY = start + 30;
    out += phases.filter(phase => known(phase.from) && known(phase.to)).map(phase => {
      const x1 = x(Math.max(from, phase.from)), x2 = x(Math.min(to, phase.to)), name = PHASES[phase.name] ?? phase.name;
      return rect(x1, phaseY, Math.max(1, x2 - x1 - 1), 16, phase.name === 'work' ? '#393939' : INK.track, 2) + (textWidth(name, 12) + 8 <= x2 - x1 ? text((x1 + x2) / 2, phaseY + 12.5, name, { size: 12, anchor: 'middle' }) : '');
    }).join('');
    y = phaseY + 26;
    const roles = drawn(resources).map(sample => ({ t: sample.t, n: sample.rolesRunning })), most = Math.max(0, ...roles.map(item => item.n ?? 0));
    if (most) {
      const base = y + 30, up = n => base - n / most * 24, changes = roles.filter((item, index) => known(item.n) && item.n !== roles[index - 1]?.n), outline = stepPath(changes, x, up, roles.at(-1).t);
      out += text(0, y + 21, '角色', { size: 12 }) + text(left - 8, y + 12, most, { fill: INK.faint, size: 12, anchor: 'end' }) + text(left - 8, base + 3, '0', { fill: INK.faint, size: 12, anchor: 'end' })
        + `<path d="${outline}V${base}H${r(x(changes[0].t))}Z" fill="${INK.track}"/><path d="${outline}" fill="none" stroke="${INK.soft}" stroke-width="1.5"/>`;
      y = base + 14;
    }
    const base = y + plotHeight, at = value => base - value / top * (plotHeight - 6);
    out += marks.map(value => line(left, at(value * divide), right, at(value * divide), INK.line) + text(left - 8, at(value * divide) + 4, tickText(value), { fill: INK.faint, size: 12, anchor: 'end' })).join('');
    const runs = stretches(rows);
    if (!runs.length) out += text((left + right) / 2, base - plotHeight / 2, NONE, { fill: INK.faint, anchor: 'middle' });
    for (const run of runs) {
      const floor = run.map(() => 0);
      for (const group of GROUPS.filter(name => name in run[0].parts)) {
        const under = run.map((row, index) => `${r(x(row.t))} ${r(at(floor[index]))}`), over = run.map((row, index) => `${r(x(row.t))} ${r(at(floor[index] += row.parts[group]))}`);
        out += `<path d="M${over.join('L')}L${under.reverse().join('L')}Z" fill="${GROUP_LOOK[group][1]}"/>`;
      }
    }
    out += minutes.map(value => text(x(value * 60000), base + 18, value ? value + ' 分' : '0', { fill: INK.faint, size: 12, anchor: 'middle' }) + line(x(value * 60000), base, x(value * 60000), base + 4, INK.edge)).join('');
    y = base + 44;
    return out;
  }).join('');
  return { height: y - 16, body: parts };
}
