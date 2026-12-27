// scripts/bench-report.mjs without a window: what it counts from results.json and resources.json, and what the page says when data is missing.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let cli, data, charts, page, sample;
before(async () => {
  [cli, data, charts, page, sample] = await Promise.all(['bench-report.mjs', 'bench-report/data.mjs', 'bench-report/charts.mjs', 'bench-report/page.mjs', 'bench-report/sample.mjs']
    .map(name => import(pathToFileURL(path.join(__dirname, '..', 'scripts', name)).href)));
});

const folder = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-bench-report-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
};
const SENT = 1_797_000_000_000;
const role = (seat, from, to, more) => ({ seat, model: 'gpt-6.2-sol', family: 'GPT', startedAt: SENT + from, endedAt: SENT + to, inputTokens: 10, cachedTokens: 20, outputTokens: 30, ...more });
const result = (task, mode, elapsedMs, more = {}) => ({ task, mode, status: 'done', startedAt: SENT - 1000, sentAt: SENT, finishedAt: SENT + elapsedMs, elapsedMs, grade: { passed: 10, failed: 0 },
  team: { lead: { model: 'claude-opus-5-5', effort: 'medium' }, roles: [{ seat: 'developer', name: '开发', model: 'gpt-6.2-sol', effort: 'medium', fast: true }] },
  usage: { orchestrator: { seat: 'orchestrator', family: 'Claude', inputTokens: 100, cachedTokens: 200, outputTokens: 300 }, runs: mode === 'team' ? [role('developer', 1000, 60000)] : [] }, ...more });
function save(root, name, results, resources) {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, 'results.json'), JSON.stringify(results));
  if (resources) fs.writeFileSync(path.join(root, name, 'resources.json'), JSON.stringify(resources));
}
const at = (t, cli, extra = {}) => ({ t, rolesRunning: 0, system: { cpu: 50, memUsedMB: 1000 }, groups: { cli: { n: 1, cpu: cli, memMB: 100 }, driver: { n: 1, cpu: 900, memMB: 900 }, ...extra } });

test('a run counts once, other modes and dry runs stay out, and the command line refuses a missing folder', t => {
  const root = folder(t);
  save(root, 'a', result('1', 'solo', 60000)); save(root, 'b', result('1', 'team-same', 60000)); save(root, 'c', result('1', 'team', 60000, { dryRun: true }));
  const loaded = data.loadRuns([root, path.join(root, 'a')], root);
  assert.deepEqual([loaded.runs.length, loaded.otherModes], [1, 1]);
  assert.throws(() => cli.options([path.join(root, 'none'), '--out', 'x']), /找不到结果目录/);
  assert.throws(() => cli.options([root]), /--out/);
});

test('processor seconds, average and peak cover the work only, without the driver, and a hole is not filled in', () => {
  const resources = { version: 1, intervalMs: 1000, samples: [at(-1000, 800), at(0, 800), at(1000, 100), at(2000, 300), at(3000, null), at(4000, 200), at(5000, 800)], phases: [{ name: 'work', from: 0, to: 4000 }] };
  const stats = data.resourceStats(resources, 4000);
  assert.deepEqual([stats.cpuPeak, stats.cpuAverage, stats.cpuSeconds, stats.coverage, stats.memoryPeak], [300, 200, 6, .75, 100]);
});

test('a group that was never read is named and left out instead of counted as nothing', () => {
  const { rows, missing } = data.totals([at(0, 10, { main: { n: 1, cpu: null, memMB: 5 } }), at(1000, 20, { main: { n: 1, cpu: null, memMB: 5 } })], 'cpu');
  assert.deepEqual([missing, rows.map(row => row.total)], [['main'], [10, 20]]);
  assert.equal(data.totals([{ t: 0, groups: { cli: { cpu: null } } }], 'cpu').rows[0].total, null);
});

test('who is faster comes from the medians: under 5% apart is even, and meeting ranges are marked', () => {
  const side = (time, min = time, max = time, solved = 1) => ({ time, times: { min, max }, solved });
  assert.deepEqual(data.faster(side(200), side(100)), { winner: 'team', times: 2, overlap: false });
  assert.equal(data.faster(side(100), side(103)).winner, null);
  assert.equal(data.faster(side(200, 90, 210, 2), side(100, 80, 120, 2)).overlap, true);
  assert.equal(data.faster({ time: null }, side(1)), null);
});

const FAILED = { grade: { passed: 0, failed: 20 } };
test('only runs that passed every hidden test count for the time, the ratio, the total and as finished tasks', t => {
  const root = folder(t), cpu = seconds => ({ version: 1, intervalMs: 1000, samples: [at(0, 0), at(1000, seconds * 100)], phases: [{ name: 'work', from: 0, to: 1000 }],
    seen: { total: 1 }, afterQuit: { exitMs: null, checks: [] } });
  save(root, 'a', result('5', 'solo', 200000), cpu(4)); save(root, 'b', result('5', 'team', 100000), cpu(6)); save(root, 'c', result('5', 'team', 6000, FAILED), cpu(2));
  save(root, 'd', result('5', 'team', 7000, { grade: null })); save(root, 'e', result('5', 'team', null, { status: 'timeout' }), cpu(1));
  save(root, 'f', result('6', 'solo', 300000)); save(root, 'g', result('6', 'team', 9000, { grade: { passed: 19, failed: 1 } }), cpu(3));
  const tasks = data.byTask(data.loadRuns([root], root).runs), [five, six] = tasks;
  assert.deepEqual([five.team.time, five.team.times, five.team.solved], [100000, { min: 100000, max: 100000 }, 1]);
  assert.deepEqual(five.team.missed.map(run => run.elapsedMs).sort(), [6000, 7000]);
  assert.equal(data.faster(five.solo, five.team).times, 2);
  assert.deepEqual([five.team.cpuPerDone, six.team.cpuPerDone], [9, null]);
  assert.deepEqual([six.team.time, data.faster(six.solo, six.team)], [null, null]);
  assert.deepEqual(data.paired(tasks, side => side.time), { tasks: ['5'], solo: 200000, team: 100000 });
  assert.equal(five.team.typical.elapsedMs, 100000);
  const { lines, cautions } = page.conclusions(tasks);
  assert.match(lines[0], /两边都有的是 1 题，团队更快的有 1 题.*单兵合计 3 分 20 秒，团队 1 分 40 秒/);
  assert.ok(lines.includes('不给倍数的有 1 题：题 6 团队没有一次全过。'));
  assert.match(cautions.at(-1), /^3 次运行做完了.*题 5 团队 6 秒.*7 秒（没评分）.*题 6 团队 9 秒/);
  const html = page.reportHtml(tasks.flatMap(item => [...item.solo.runs, ...item.team.runs])), figure = html.match(/<figure id="time"[\s\S]*?<\/figure>/)[0];
  for (const words of ['团队没全过 2 次：', '团队没全过 1 次：9 秒', '不给倍数：团队没有一次全过', '只算隐藏测试全过的运行']) assert.ok(figure.includes(words), words);
  assert.equal(figure.match(/<circle/g).length, 6);
  assert.match(html, /没算进用时的运行[\s\S]*?>0\/20<[\s\S]*?>19\/20</);
});

test('tasks named in the notes keep out of the ratios but stay in one of the two totals, and the size a team pays off from is told', t => {
  const root = folder(t), file = path.join(root, 'notes.json'), sized = passed => ({ grade: { passed, failed: 0 } });
  for (const [task, tests, solo, team] of [['1', 10, 100000, 200000], ['2', 12, 100000, 20000], ['3', 20, 300000, 200000], ['4', 40, 600000, 200000]]) {
    save(root, task + 's', result(task, 'solo', solo, sized(tests))); save(root, task + 't', result(task, 'team', team, sized(tests)));
  }
  fs.writeFileSync(file, JSON.stringify({ about: '阶段 <报告>', excluded: { 2: '开工慢了。' } }));
  const { runs } = data.loadRuns([root], root), notes = data.loadNotes(file), tasks = data.byTask(runs, notes), { lines, cautions } = page.conclusions(tasks);
  assert.match(lines[0], /是 4 题，题 2 不拿来比快慢，其余 3 题里团队更快的有 2 题，单兵更快的有 1 题。.*是单兵的 1.8 倍；去掉题 2，团队的速度是单兵的 1.7 倍。/);
  assert.match(lines[1], /从题 3（20 条，单兵要 5 分 0 秒）开始团队明显更值：这 2 题全是团队更快，.*2.3 倍；各题从 1.5 倍 到 3 倍不等.*更小的题 1（最多 10 条）不值得；10 到 20 条之间没有能比的题/);
  assert.match(lines[2], /两边的总指挥相同（claude-opus-5-5 · medium），但团队的开发角色用的是另一家 GPT 的快速模型。.*分不开/);
  assert.deepEqual(cautions, ['每题两边都只跑了一轮，差别可能只是波动，只能当参考。', '题 2 不拿来比快慢：开工慢了。']);
  const html = page.reportHtml(runs, notes), figure = html.match(/<figure id="size"[\s\S]*?<\/figure>/)[0];
  assert.ok(html.includes('阶段 &#60;报告&#62;') && html.includes('去掉题 2后'));
  for (const words of ['不比快慢', '3 倍，省 6 分 40 秒', '0.5 倍，多花 1 分 40 秒']) assert.ok(figure.includes(words), words);
  assert.doesNotMatch(html, /NaN|undefined|Infinity/);
  assert.match(page.conclusions(data.byTask(runs.filter(run => run.task === '1'))).lines[1], /还看不出/);
});

test('tasks run three times stand apart from single ones, a named tie has no winner, and a trial shows every round', t => {
  const root = folder(t), old = path.join(root, 'old'), tried = path.join(root, 'tried'), sized = passed => ({ grade: { passed, failed: 0 } });
  for (const [task, tests, solo, team] of [['1', 10, [100000], [150000]], ['2', 20, [300000, 310000, 320000], [100000, 110000, 120000]], ['3', 30, [200000, 210000, 220000], [150000, 190000, 230000]], ['4', 90, [900000], [3000000]]]) {
    for (const [mode, times] of [['solo', solo], ['team', team]]) times.forEach((time, round) => save(old, task + mode + round, result(task, mode, time, { ...sized(tests), startedAt: SENT + round })));
  }
  save(tried, 'a', result('2', 'team', 130000, { grade: { passed: 19, failed: 1 } }));
  const { runs } = data.loadRuns([old], root), notes = { headline: '先说结论。', undecided: { 3: '各有胜负。' }, remarks: { 4: '等了一个角色。' }, trial: { title: '试过新规则', points: ['没有变快。'] } };
  const { lines, cautions } = page.conclusions(data.byTask(runs, notes), { remarks: notes.remarks });
  assert.match(lines[0], /跑满 3 轮的有 2 题：团队最慢的一轮也快过单兵最快的一轮的有 1 题（题 2）；分不出快慢的有 1 题（题 3）。/);
  assert.match(lines[1], /主要由题 4 决定，它一题就占团队的 87%/);
  assert.match(lines[2], /20 到 30 条之间，其中 1 题团队更快.*单兵更快的是题 1（10 条）、4（90 条）/);
  assert.deepEqual(cautions, ['题 1、4 两边都只跑了一轮，差别可能只是波动，只能当参考。', '题 3 分不出快慢：各有胜负。', '题 4：等了一个角色。']);
  const html = page.reportHtml(runs, { ...notes, trialRuns: data.loadRuns([tried], root).runs }), figure = id => html.match(new RegExp('<figure id="' + id + '"[\\s\\S]*?</figure>'))[0];
  assert.ok(html.includes('<p class="lead">先说结论。</p>') && html.includes('只看跑满 3 轮的 2 题'));
  assert.ok(!figure('time').includes('只跑 1 轮') && figure('time').includes('分不出快慢'));
  assert.ok(figure('time-few').includes('>只跑 1 轮<') && figure('size').includes('>只跑 1 轮<'));
  assert.ok(figure('trial').includes('2 分 10 秒，错 1 项'));
  assert.doesNotMatch(html, /NaN|undefined|Infinity/);
});

test('missing or malformed notes are refused', t => {
  const root = folder(t), file = path.join(root, 'notes.json');
  assert.throws(() => cli.options([root, '--out', 'x', '--notes', file]), /找不到说明文件/);
  for (const [text, words] of [['{', /读不了/], ['null', /内容不对/], ['[]', /内容不对/], ['{"exclude":{}}', /内容不对/], ['{"excluded":{"1":""}}', /内容不对/], ['{"undecided":[]}', /内容不对/], ['{"trial":{"title":"甲"}}', /内容不对/]]) {
    fs.writeFileSync(file, text);
    assert.throws(() => data.loadNotes(file), words);
  }
});

test('a task without a comparison says which side is missing what', t => {
  const root = folder(t);
  save(root, 'a', result('1', 'solo', 9000, FAILED)); save(root, 'b', result('1', 'team', 9000, FAILED)); save(root, 'c', result('2', 'solo', 9000));
  save(root, 'd', result('3', 'solo', null, { status: 'error' })); save(root, 'e', result('3', 'team', 9000, { grade: null }));
  const { lines } = page.conclusions(data.byTask(data.loadRuns([root], root).runs));
  assert.match(lines[0], /没有一题两边都有隐藏测试全过的运行/);
  assert.equal(lines[1], '不给倍数的有 3 题：题 1 单兵和团队都没有一次全过；题 2 团队没有运行；题 3 单兵没有做完，团队没有评分。');
});

test('the version comes from the results, the given one fills a gap, and mixed versions are pointed out', t => {
  const root = folder(t), text = (...targets) => page.reportHtml(data.loadRuns(targets.map(name => path.join(root, name)), root).runs, { appVersion: '1.0.0' }).match(/软件版本<\/dt><dd>(.*?)<\/dd>/)[1];
  save(root, 'a', result('1', 'solo', 60000, { app: { version: '1.7.3', path: 'C:\\x.exe', packaged: true } })); save(root, 'b', result('1', 'team', 60000));
  save(root, 'c', result('1', 'team', 60000, { app: { version: '1.7.3', path: 'x', packaged: false } }));
  assert.deepEqual([text('a'), text('b')], ['1.7.3', '1.0.0']);
  assert.equal(text('a', 'b', 'c'), '1.7.3：1 次；1.0.0：1 次；1.7.3（从源代码运行）：1 次。注意：这些运行的软件版本不完全相同。');
});

test('usage keeps the lead and the roles apart by family, over tasks both modes recorded', t => {
  const root = folder(t);
  save(root, 'a', result('1', 'solo', 60000)); save(root, 'b', result('1', 'team', 60000)); save(root, 'c', result('2', 'team', 60000));
  const usage = data.usageRows(data.byTask(data.loadRuns([root], root).runs));
  assert.deepEqual(usage.tasks, ['1']);
  assert.deepEqual(usage.rows.map(row => [row.mode, row.who, row.family, row.outputTokens]), [['solo', 'lead', 'Claude', 300], ['team', 'lead', 'Claude', 300], ['team', 'role', 'GPT', 30]]);
});

test('the timeline names seats, opens a lane for an overlap and counts who worked at once', () => {
  const runs = [role('developer', 0, 100), role('developer', 50, 150), role('developer#2', 100, 200), role('qa', 0, 1, { endedAt: '未知' })];
  const line = data.timeline({ results: result('1', 'team', 300, { usage: { runs } }) });
  assert.deepEqual(line.lanes.map(lane => lane.name), ['开发', '', '开发 2']);
  assert.deepEqual([line.most, line.untimed, line.average], [2, 1, 1.5]);
});

test('a leftover is the same process only with the same start time, and the last look decides', () => {
  const left = (pid, startedAt, group = 'cli') => ({ pid, startedAt, group });
  const found = data.leftovers({ resources: { afterQuit: { checks: [{ afterMs: 9, left: [left(1, 20), left(3, 1, 'driver')] }, { afterMs: 1, left: [left(1, 10), left(1, 20)] }] } } });
  assert.deepEqual([found.items.length, found.stayed, found.lastCheck], [2, 1, 9]);
  assert.equal(data.leftovers({ resources: null }), null);
});

test('without resources the page says so, names a failed run left out and shows no owner folder', t => {
  const root = folder(t);
  save(root, 'a', result('1', 'solo', 600000)); save(root, 'b', result('1', 'team', 6000, { grade: { passed: 0, failed: 20 } }));
  save(root, 'c', result('2', 'solo', null, { status: 'error', error: 'C:\\Users\\someone\\x <b>' }));
  const html = page.reportHtml(data.loadRuns([root], root).runs);
  for (const words of ['没有记录：这些运行没有系统资源数据', '没有记录：没有退出后的进程检查', '没有算进用时、倍数和合计', '&#60;home&#62;\\x &#60;b&#62;']) assert.ok(html.includes(words), words);
  assert.doesNotMatch(html, /someone|NaN|undefined|Infinity|样例|<(?:link|script|img)|https?:/);
});

test('every figure drawn from sample resources says so inside its drawing, wide and phone', t => {
  const root = folder(t);
  for (const mode of ['solo', 'team']) { const results = result('1', mode, 60000); save(root, mode, results, sample.sampleResources(results, { leftover: mode === 'team' })); }
  const html = page.reportHtml(data.loadRuns([root], root).runs), figures = html.match(/<figure[\s\S]*?<\/figure>/g).filter(item => /id="(cpu|memory|headroom|exit)/.test(item));
  assert.equal(figures.length, 7);
  for (const item of figures) assert.equal(item.match(/>样例数据，不是实测</g).length, 2);
  assert.match(html, /一直没退/);
  assert.doesNotMatch(html, /NaN|undefined|Infinity/);
});

const quitRow = (situation, quit, before, after = [0, 0]) => ({ situation, quit, before: { n: before[0], memMB: before[1] }, after: { n: after[0], memMB: after[1] } });
test('ways of quitting that left the same count share a row, and what left nothing is only named', () => {
  const { left, clean } = data.quitGroups([quitRow('甲', '托盘退出', [5, 94]), quitRow('甲', '强行结束', [5, 93]), quitRow('乙', '托盘退出', [0, 0]), quitRow('乙', '强行结束', [2, 38]), quitRow('丙', '托盘退出', [0, 0])]);
  assert.deepEqual(left.map(item => [item.situation, ...item.groups.map(group => [group.before, group.after, group.rows.length])]), [['甲', [5, 0, 2]], ['乙', [2, 0, 1]]]);
  assert.deepEqual(clean, ['丙']);
});

test('the quitting test has its own section only when given, in plain words, and tells a leftover after the fix', t => {
  const root = folder(t), file = path.join(root, 'quit.json');
  save(root, 'a', result('1', 'solo', 60000));
  const write = quitCompare => {
    const { page: out, figures } = cli.writeReport({ targets: [root], out: path.join(root, 'out'), appVersion: null, quitCompare });
    return { html: fs.readFileSync(out, 'utf8'), figures };
  };
  assert.doesNotMatch(write(null).html, /修复后/);
  const rows = [quitRow('终端用 Start-Process 另起的程序', '托盘退出', [1, 19]), quitRow('终端用 Start-Process 另起的程序', '关机消息', [3, 60]), quitRow('Claude 的 MCP 服务', '托盘退出', [0, 0])];
  fs.writeFileSync(file, JSON.stringify(rows));
  const { html, figures } = write(file), section = html.slice(html.indexOf('<h2>退出后还剩什么'));
  assert.ok(figures.includes('quit-compare'));
  for (const words of ['托盘退出，剩 1 个，19 MB；关机（模拟），剩 3 个，60 MB', '修复后，3 项测量都没有留下进程', '不是同一组数', '修复随测试版 1.7.4-beta.1 发布', '空转的小程序', '没有真的关机', '只在 Windows 上测过',
    '两版都没有留下进程的情形：Claude 接的外部工具', '没有测全 2 种退出方式的情形：Claude 接的外部工具（只测了托盘退出）。']) assert.ok(section.includes(words), words);
  assert.doesNotMatch(section, /Start-Process|MCP|NaN|undefined|Infinity/);
  fs.writeFileSync(file, JSON.stringify([...rows, quitRow('甲', '托盘退出', [2, 20], [1, 9])]));
  assert.match(write(file).html, /4 项测量里还有 1 项留下进程，最多 1 个/);
});

test('a missing or malformed quitting file is refused', t => {
  const root = folder(t), file = path.join(root, 'quit.json');
  assert.throws(() => cli.options([root, '--out', 'x', '--quit-compare', file]), /找不到退出对照文件/);
  assert.equal(cli.options([root, '--out', 'x']).quitCompare, null);
  for (const [text, words] of [['{', /读不了/], ['[]', /内容不对/], ['[{"situation":"甲","quit":"乙","before":{"n":1}}]', /内容不对/]]) {
    fs.writeFileSync(file, text);
    assert.throws(() => data.loadQuitCompare(file), words);
  }
});

test('a value keeps clear of the line drawn at one, and a quarter step is not rounded away', t => {
  const { body } = charts.leftBars(340, [{ label: '甲', quits: ['乙'], bars: [{ name: '丙', color: '#fff', value: 1, text: '短' }, { name: '丙', color: '#fff', value: 4, text: '长' }] }], { mark: 2 });
  assert.ok(Number(body.match(/x="([\d.]+)"[^>]*>短</)[1]) > Number(body.match(/<line x1="([\d.]+)"/)[1]));
  const root = folder(t), results = result('1', 'solo', 60000), resources = sample.sampleResources(results);
  save(root, 'a', results, { ...resources, afterQuit: { exitMs: 700, checks: [{ afterMs: 30001, left: [] }] } });
  save(root, 'b', result('1', 'team', 60000), { ...resources, afterQuit: { exitMs: 700, checks: [{ afterMs: 30004, left: [] }] } });
  const html = page.reportHtml(data.loadRuns([root], root).runs);
  assert.match(html.match(/<figure id="exit"[\s\S]*?<\/figure>/)[0], />0.25 秒<[\s\S]*>0.75 秒</);
  assert.match(html, /（退出后 30 秒）/);
});

test('scales are round and cover the data, and thinning averages without bridging a hole', () => {
  assert.deepEqual([charts.ticks(7), charts.ticks(0)], [[0, 2, 4, 6, 8], [0, 1]]);
  const rows = [1, 3, null, null].map((total, t) => ({ t, total, parts: total && { cli: total } }));
  assert.deepEqual(charts.thin(rows, 2).map(row => row.total), [2, null]);
  assert.deepEqual([page.duration(59999), page.duration(3723000), page.tokenText(386000)], ['1 分 0 秒', '1 小时 2 分', '38.6 万']);
});
