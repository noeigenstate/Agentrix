// The usage in the right column's settings: a table of the accounts on a plan, and short rows for the rest. And the last line of the column, which opens it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss } = require('./helpers/css-rules.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const NOW = Date.now(), HOUR = 3600_000;
const win = (usedPercent, windowDurationMins, resetsAtMs = NOW + HOUR) => ({ usedPercent, windowDurationMins, resetsAtMs });
const plan = (limitsById, more) => ({ connection: { kind: 'subscription', active: true }, limits: { state: 'ok', observedAtMs: NOW, limitsById, ...more } });
const api = { connection: { kind: 'api', active: true }, limits: null };
function view(t, language = 'zh') {
  stubGlobals(t, { document: { documentElement: {} }, window: { agentrix: { nativeSession: {} } } });
  const load = rendererLoader({ '@phosphor-icons/react': { CaretRight: () => null }, './routing-store.ts': { followSeats: () => () => {} } }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/);
  load('src/shared/i18n.ts').applyLanguage(language);
  return load;
}
const terminal = { id: 't', agent: 'claude', cliActive: false, sessionId: null, prompts: [] };
function table(t, agents, more = {}, language) {
  const { SettingsUsage } = view(t, language)('src/features/agents/SettingsUsage.tsx');
  const html = renderToStaticMarkup(React.createElement(SettingsUsage, { terminal, projectId: 'p', read: { usage: { agents, apiRecords: true, todayUsdMicros: 1230000, monthUsdMicros: 12400000 }, error: null }, ...more }));
  const words = part => part.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return { html, head: [...html.matchAll(/<th scope="col">(.*?)<\/th>/g)].map(([, text]) => words(text)),
    rows: [...html.matchAll(/<tr>(<th scope="row"[\s\S]*?)<\/tr>/g)].map(([, row]) => [...row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map(([, cell]) => words(cell))),
    levels: [...html.matchAll(/<b data-level="(\w+)"/g)].map(([, level]) => level),
    more: [...html.matchAll(/<dt>([\s\S]*?)<\/dt><dd>([\s\S]*?)<\/dd>/g)].map(([, name, text]) => [words(name), words(text)]) };
}

test('each account and pool is a row with 5 hours and the week as columns, its figures coloured and the reset under them', t => {
  const agents = { claude: plan({ five_hour: { primary: win(38, 300) }, seven_day: { primary: win(85, 10080) }, seven_day_fable: { limitName: 'Fable 5.2', primary: win(50, 10080) } }),
    codex: plan({ codex: { primary: win(67, 300), secondary: win(42, 10080) } }), agy: plan({ gemini: { primary: win(12, 300) }, '3p': { primary: win(97, 300) } }) };
  const { head, rows, levels, more } = table(t, agents);
  assert.deepEqual(head, ['已用', '5 小时', '每周']);
  assert.deepEqual(rows.map(row => row.map(cell => cell.replace(/ \S*:\d\d 重置| \d+\/\d+.*重置/, ' R'))), [['Claude', '38% R', '85% R'], ['Claude Fable 5.2', '—', '50% R'],
    ['Antigravity Gemini 模型', '12% R', '—'], ['Antigravity 第三方模型', '97% R', '—'], ['Codex', '67% R', '42% R']]);
  assert.deepEqual(levels, ['low', 'high', 'mid', 'low', 'high', 'mid', 'low']);
  assert.deepEqual(more, []);
});

test('a model limit’s name has the whole of it in a tooltip; a row for all models has none', t => {
  const name = 'A model with a very long name that the narrow first column cannot hold';
  const { html } = table(t, { claude: plan({ seven_day: { primary: win(85, 10080) }, seven_day_long: { limitName: name, primary: win(50, 10080) } }) });
  assert.deepEqual([...html.matchAll(/<small title="([^"]*)">([^<]*)<\/small>/g)].map(([, title, text]) => [title, text]), [[name, name]]);
});

test('what no column holds stays as a short row: a limit of another length, run mode, API cost, not known, reached', t => {
  const { rows, more } = table(t, { claude: api, codex: plan({ m: { primary: win(40, 43200) } }) }, { terminal: { ...terminal, agent: 'codex', cliActive: true, sessionId: 'old' } });
  assert.deepEqual(rows, []);
  assert.deepEqual(more[0], ['Claude', 'API 花费 今天 $1.23 · 本月 $12.40']);
  assert.match(more[1].join(' '), /^Codex 通道 需用原生模式恢复 每月额度 40% .*重置$/);
  assert.deepEqual(table(t, {}).more.slice(0, 2), [['Claude', '额度 未知'], ['Codex', '额度 未知']]);
  const reached = table(t, { claude: plan({ five_hour: { primary: win(100, 300) } }, { state: 'rate_limited' }) });
  assert.match(reached.more[0].join(' '), /^Claude 额度 已限流，约 .+ 恢复$/);
});

test('a window that started over tells no old figure', t => {
  assert.deepEqual(table(t, { claude: plan({ five_hour: { primary: win(81, 300, NOW - 1) } }) }).rows, [['Claude', '未知 已到重置时间，等待更新', '—']]);
});

test('the last line names each account beside its mark, and its tooltip tells them by name; the style sheet shows the mark alone where the names have no room', t => {
  const { UsageFoot } = view(t, 'en')('src/features/agents/UsageFoot.tsx'), one = { a: { primary: win(100, 300) } };
  const html = renderToStaticMarkup(React.createElement(UsageFoot, { read: { usage: { agents: { claude: plan(one), codex: plan(one), agy: plan({ gemini: one.a }) } }, error: null },
    terminal, terminals: [terminal], info: null, open: false, onOpen() {} }));
  assert.match(html, /data-accounts="3"/); assert.match(html, /title="Claude · [^"]*\n[^"]*Antigravity · [^"]*\n[^"]*Codex · /);
  assert.deepEqual([...html.matchAll(/<svg class="[^"]*"[\s\S]*?<\/svg><span class="team-foot-name">([^<]+)<\/span> <b data-level="high">100%<\/b>/g)].map(([, name]) => name).sort(), ['Antigravity', 'Claude', 'Codex']);
  const css = readCss('src/features/agents/team-work.css'), many = '.team-foot-accounts:not([data-accounts="1"], [data-accounts="2"])', narrow = '@container team-foot (max-width: 299px)';
  assert.equal(css.rule('.team-foot')['white-space'], 'nowrap'); assert.equal(css.rule('.team-foot-accounts svg').display, 'none');
  assert.equal(css.rule(`${many} > span > svg`, narrow).display, 'block');
  const name = css.rule(`${many} .team-foot-name`, narrow); assert.deepEqual([name.position, name.display], ['absolute', undefined], 'out of sight, not out of the words read aloud');
});
