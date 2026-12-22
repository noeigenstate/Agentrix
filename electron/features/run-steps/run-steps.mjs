// A run's steps and progress, folded from the provider-neutral item.upsert events every CLI's translator emits.
// Pure: no files, no clock, no Electron. Main, the dispatch helper and the window share this one copy (code-standard 7).
// Steps carry structure only (act, phase, counts, names); the window builds the sentences with its own words.

// 'ask' (the retired owner-confirmation wait) is no longer folded; it stays so older saved steps and folds still read.
const PHASES = ['learn', 'research', 'edit', 'command', 'check', 'look', 'ask', 'report'];
const PHASE_OF = { read: 'learn', search: 'learn', list: 'learn', web: 'research', edit: 'edit', run: 'command', check: 'check',
  look: 'look', ask: 'ask', report: 'report', tool: 'command', say: null };
// Small acts in a row join one step; a command, a question, a message or a report always stands alone.
const MERGED = new Set(['read', 'search', 'list', 'web', 'edit', 'look']);
// Command phrases are electron/command-phrase.cjs's; a phrase not listed here is an ordinary command.
const PHRASE_ACT = { 读取文件: 'read', 搜索代码: 'search', 查看目录: 'list', '查看 Git 状态': 'list', 查看改动: 'list', 查看提交历史: 'list',
  访问网络: 'web', 写入文件: 'edit', 删除文件: 'edit', 新建文件或目录: 'edit', 移动或复制文件: 'edit',
  运行测试: 'check', 检查类型: 'check', 检查代码格式: 'check', 构建项目: 'check' };
// Tool names as the CLIs report them, lower case, an MCP prefix (mcp__server__) removed; null: not a step (plans).
const TOOL_ACT = new Map(Object.entries({ read: 'read', notebookread: 'read', view_file: 'read', read_file: 'read', view_file_outline: 'read',
  view_code_item: 'read', grep: 'search', glob: 'search', grep_search: 'search', find_by_name: 'search', codebase_search: 'search',
  ls: 'list', list_dir: 'list', websearch: 'web', webfetch: 'web', web_search: 'web', search_web: 'web', web_fetch: 'web',
  read_url_content: 'web', notebookedit: 'edit', todowrite: null, update_plan: null, enterplanmode: null, exitplanmode: null }));
// The role tools, under any server prefix (mcp__agentrix_role__x, mcp_agentrix_role_x, or x with its server apart).
const ROLE_READ = new Set(['memory_search', 'memory_get', 'my_task', 'task_board', 'file_history', 'check_result']);
const ROLE_TOOL_PHRASE = Object.freeze({
  start_roles: '同时安排角色', suggest_scope: '确认可改范围', waive_check: '跳过该项检查',
  long_wait: '等待耗时任务', reply_owner: '回复主人', propose_memory: '提交待核实记录', update_my_task: '更新任务状态',
});
const AGENTRIX_TOOL = /^(?:mcp__agentrix(?:_role)?__|mcp_agentrix(?:_role)?_|agentrix(?:_role)?\.)?([a-z_]+)$/;
const LOOK = /screenshot|browser|chrome|playwright|computer|preview/i;
const IMAGE = /\.(?:png|jpe?g|gif|webp)$/i;
const RUNNING = new Set(['in-progress', 'running', 'pending']);
const FINAL = new Set(['completed', 'failed', 'interrupted']);
const ITEMS = 20, PARTS = 50;

const text = value => typeof value === 'string' ? value : '';
const segments = path => path.split(/[\\/]/).filter(Boolean);
const baseName = path => segments(path).pop() || null;
const parentName = path => segments(path).at(-2) || null;
const unique = (values, limit = Infinity) => [...new Set(values.filter(Boolean))].slice(0, limit);
const rank = status => FINAL.has(status) ? 2 : RUNNING.has(status) ? 0 : 1;
// at is when the item happened (a translator may repeat its first time on every update); received orders the updates.
const versionOf = event => Number.isFinite(event.received) ? Math.max(event.received, event.at) : event.at;

// memory_remember and memory_recall are retired; they stay so older conversations and stored steps still read as memory lines.
const MEMORY_TOOLS = new Map([['memory_remember', 'remember'], ['memory_recall', 'recall']]);
const MEMORY_SERVERS = ['agentrix', 'agentrix_role'];
const MEMORY_NAMES = new Map(MEMORY_SERVERS.flatMap(server => [...MEMORY_TOOLS].flatMap(([tool, call]) =>
  [`mcp__${server}__${tool}`, `${server}.${tool}`, `mcp_${server}_${tool}`].map(name => [name, call]))));
const memoryCallOf = (name, server) => (server ? MEMORY_SERVERS.includes(server) && MEMORY_TOOLS.get(name) : MEMORY_NAMES.get(name)) || null;
function noteField(value, limit) {
  const note = text(value).trim();
  return note.length > limit ? Array.from(note).slice(0, limit).join('') : note || undefined;
}

// An MCP result can be plain JSON, text blocks, or a result envelope containing either.
function memoryResultOf(value, depth = 0) {
  if (depth >= 8 || !value) return null;
  if (typeof value === 'string') {
    const payload = value.replace(/^Script \w+\r?\nWall time [\d.]+ seconds\r?\nOutput:\r?\n/, '');
    try { return memoryResultOf(JSON.parse(payload), depth + 1); } catch { return null; }
  }
  if (Array.isArray(value)) {
    for (const part of value) {
      const result = memoryResultOf(part, depth + 1);
      if (result) return result;
    }
    return null;
  }
  if (typeof value !== 'object' || value.isError === true) return null;
  if (Array.isArray(value.content)) return memoryResultOf(value.content, depth + 1);
  if (typeof value.key === 'string' || typeof value.summary === 'string' || typeof value.updated === 'boolean') return value;
  return typeof value.text === 'string' ? memoryResultOf(value.text, depth + 1) : null;
}

function memoryFieldsOf(call, input, output, field) {
  if (!call) return null;
  const result = memoryResultOf(output), key = field(result?.key, 80) ?? field(input?.key, 80);
  if (call === 'recall') return { call, ...(key && { key }) };
  const summary = field(result?.summary, 240) ?? field(input?.summary, 240);
  return { call, ...(key && { key }), ...(summary && { summary }), updated: result?.updated === true };
}

function memoryNoteOf(name, server, input, output) {
  const fields = memoryFieldsOf(memoryCallOf(name, server), input, output, noteField);
  if (fields?.call !== 'remember') return fields;
  const body = noteField(input?.text, 8000), quote = noteField(input?.quote, 3000);
  return { ...fields, ...(body && { text: body }), ...(quote && { quote }) };
}

function stepMemoryOf(content, input, redact) {
  const call = memoryCallOf(text(content.name) || text(content.tool), content.server);
  // Scrub the whole field before cutting it, then scrub again if folding whitespace exposed a credential.
  const field = (value, limit) => {
    const cleaned = redact(text(value)), line = cleaned.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ');
    return noteField(line === cleaned ? line : redact(line), limit);
  };
  const memory = memoryFieldsOf(call, input, content.output, field);
  return memory?.key && (memory.call === 'recall' || memory.summary) ? memory : null;
}

function settingsOf(options = {}) {
  if (typeof options.redact !== 'function') throw new TypeError('run-steps needs options.redact, the text redactor (see redact.cjs)');
  const { redact, areaOf = parentName, limit = 300, textLimit = 240 } = options;
  // Redaction before the cut, so a secret is never left half visible; one line, within the limit.
  const shown = value => {
    const line = redact(text(value)).replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
    return !line ? null : line.length <= textLimit ? line : `${line.slice(0, textLimit - 1)}…`;
  };
  return { redact, shown, area: path => path ? shown(areaOf(path)) : null, limit, itemLimit: limit * 4 };
}

function inputOf(content) {
  if (content.input && typeof content.input === 'object') return content.input;
  try { const value = JSON.parse(text(content.input)); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
}

// { act, phrase } of an item, or null when it is no step (the brief, thinking, plans, a discarded message). A message
// still empty is kept hidden (act null): it holds its place in time until its text comes.
function actOf(kind, content, path) {
  if (kind === 'agent-message') return content.discarded ? null : { act: text(content.text).trim() ? 'say' : null, phrase: null };
  if (kind === 'file-change') return { act: 'edit', phrase: null };
  if (kind === 'web') return { act: 'web', phrase: null };
  if (kind === 'command') {
    const phrase = text(content.phrase) || null, act = PHRASE_ACT[phrase] || 'run';
    return { act, phrase: act === 'run' || act === 'check' ? phrase : null };
  }
  if (kind !== 'tool') return null;
  const name = text(content.name) || text(content.tool), bare = name.replace(/^mcp__.*__/, '');
  const agentrix = !content.server || MEMORY_SERVERS.includes(content.server);
  const agentrixName = agentrix ? AGENTRIX_TOOL.exec(name.toLowerCase())?.[1] : null;
  if (agentrixName === 'finish_role') return { act: 'report', phrase: null };
  if (agentrixName === 'reply_owner') return { act: 'say', phrase: ROLE_TOOL_PHRASE.reply_owner };
  if (agentrixName && ROLE_READ.has(agentrixName)) return { act: 'read', phrase: null };
  if (agentrixName && Object.hasOwn(ROLE_TOOL_PHRASE, agentrixName)) return { act: 'tool', phrase: ROLE_TOOL_PHRASE[agentrixName] };
  const known = TOOL_ACT.get(bare.toLowerCase());
  if (LOOK.test(name) || known === 'read' && IMAGE.test(path)) return { act: 'look', phrase: null };
  if (known !== undefined) return known && { act: known, phrase: null };
  return { act: 'tool', phrase: bare || null };
}

// Passed and failed counts from the summary at the end of a test run's output (node --test, vitest, jest, pytest, mocha).
function testCounts(output) {
  const tail = text(output).slice(-4000);
  const last = pattern => { const all = [...tail.matchAll(pattern)]; return all.length ? Number(all.at(-1)[1]) : null; };
  // Capital "Tests" only: node's own "ℹ tests 12" line counts tests, not passes.
  const summary = [...tail.matchAll(/^.*\b(?:Tests?:?\s+\d|\d+ (?:passed|failed)\b.*\bin [\d.]+m?s\b).*$/gm)].at(-1)?.[0];
  if (summary) {
    const count = word => Number(new RegExp(`(\\d+) ${word}`).exec(summary)?.[1] ?? 0);
    return { passed: count('passed'), failed: count('failed') };
  }
  const passed = last(/^\s*(?:#|ℹ)\s*pass\s+(\d+)\s*$/gm) ?? last(/^\s*(\d+) passing\b/gm);
  const failed = last(/^\s*(?:#|ℹ)\s*fail\s+(\d+)\s*$/gm) ?? last(/^\s*(\d+) failing\b/gm);
  return passed === null && failed === null ? { passed: null, failed: null } : { passed: passed ?? 0, failed: failed ?? 0 };
}

// A check is told apart by its phrase and the files the command names ("运行测试 a.test.cjs"), never by full paths.
function checkOf(phrase, command, output, settings) {
  const targets = unique(text(command).split(/\s+/).map(token => token.replace(/^["']|["']$/g, ''))
    .filter(token => !token.startsWith('-') && /[\\/]|\.\w+$/.test(token)).map(baseName));
  return { key: settings.shown([phrase, ...targets].join(' ')) || '', ...testCounts(output) };
}

function statusOf(act, status, exitCode, check) {
  if (RUNNING.has(status)) return 'running';
  if (act !== 'run' && act !== 'check') return status === 'failed' || status === 'interrupted' ? 'failed' : 'done';
  if (Number.isInteger(exitCode)) return exitCode === 0 && !(check?.failed > 0) ? 'ok' : 'failed';
  if (status === 'failed' || status === 'interrupted' || check?.failed > 0) return 'failed';
  return status === 'completed' ? 'ok' : 'done';
}

function pathsOf(kind, content, input) {
  if (kind === 'file-change' && Array.isArray(content.changes)) return content.changes.map(change => text(change?.path)).filter(Boolean);
  const path = text(content.path) || text(input.file_path) || text(input.path);
  return path ? [path] : [];
}

function domainOf(url) {
  try { return new URL(url).hostname || null; } catch { return null; }
}

// One item (one itemId) as the latest event that is not older than what is known says.
function itemOf(id, event, settings, current) {
  const content = event.content && typeof event.content === 'object' ? event.content : {};
  const input = inputOf(content), paths = pathsOf(event.kind, content, input);
  const found = actOf(event.kind, content, paths[0] || '');
  if (!found) return null;
  const { act, phrase: rawPhrase } = found, phrase = settings.shown(rawPhrase), domain = act === 'web' ? domainOf(text(input.url)) : null;
  const check = act === 'check' ? checkOf(phrase, content.command, content.output, settings) : null;
  const status = statusOf(act, event.status, content.exitCode, check);
  const memory = act === 'tool' && event.status === 'completed' ? stepMemoryOf(content, input, settings.redact) : null;
  const said = act === 'say' || act === 'report' ? text(content.text) || text(input.answer) || text(input.text) : '';
  const detail = act === 'run' || act === 'check' ? content.command : act === 'web' ? input.query || input.url : act === 'search' ? input.pattern : '';
  return { id, at: Math.min(event.at, current?.at ?? Infinity), v: [versionOf(event), rank(event.status)], act, phrase, check, status,
    endedAt: status === 'running' ? null : versionOf(event), area: act === 'web' ? settings.shown(domain) : settings.area(paths[0]),
    files: (domain ? [domain] : paths.map(baseName)).map(settings.shown).filter(Boolean), said: settings.shown(said), detail: settings.shown(detail),
    ...(memory && { memory }) };
}

// Items stay ordered by start time, equal times in arrival order.
function place(items, item) {
  const at = items.findLastIndex(other => other.at <= item.at) + 1;
  return { items: [...items.slice(0, at), item, ...items.slice(at)], index: at };
}

function upsert(fold, event, settings) {
  const id = text(event.itemId);
  if (!id || !Number.isFinite(event.at)) return null;
  const index = fold.items.findLastIndex(item => item.id === id), current = fold.items[index];
  const version = versionOf(event);
  if (!current && fold.floor !== null && version <= fold.floor) return null;
  const newer = !current || version > current.v[0] || version === current.v[0] && rank(event.status) > current.v[1];
  // An older update arriving late changes nothing but an earlier start.
  const item = newer ? itemOf(id, event, settings, current) : event.at < current.at ? { ...current, at: event.at } : undefined;
  if (item === undefined || !item && !current) return null;
  if (item && item.at === current?.at) return { items: fold.items.with(index, item), index };
  const rest = current ? fold.items.filter((_, at) => at !== index) : fold.items;
  if (!item) return { items: rest, index };
  const placed = place(rest, item);
  return { items: placed.items, index: Math.min(placed.index, current ? index : Infinity) };
}

// After the run ends, an unfinished item is no longer running, and with no finish_role call the last message is the report.
function shownItems(items, ended) {
  if (ended === null) return items;
  const report = items.some(item => item.act === 'report') ? -1 : items.findLastIndex(item => item.act === 'say');
  return items.map((item, index) => {
    const settled = item.status === 'running' ? { ...item, status: 'done', endedAt: ended } : item;
    return index === report ? { ...settled, act: 'report' } : settled;
  });
}

function stepOf(parts) {
  const first = parts[0], statuses = parts.map(part => part.status);
  const status = parts.length === 1 ? first.status : statuses.includes('running') ? 'running' : statuses.includes('failed') ? 'failed' : 'done';
  return { id: first.id, at: first.at, endedAt: status === 'running' ? null : Math.max(...parts.map(part => part.endedAt ?? part.at)),
    act: first.act, phase: PHASE_OF[first.act], status, count: parts.length, area: first.area, phrase: first.phrase, check: first.check,
    items: unique(parts.flatMap(part => part.files), ITEMS), said: first.said, detail: parts.findLast(part => part.detail)?.detail ?? null,
    ...(first.memory && { memory: first.memory }) };
}

// Steps from the item at `from` on; the steps before the one holding the item ahead of it are kept as they are.
function regroup(fold, from) {
  const keep = fold.ended !== null ? 0 : Math.max(0, fold.starts.findLastIndex(start => start <= Math.max(0, from - 1)));
  const steps = fold.steps.slice(0, keep), starts = fold.starts.slice(0, keep), items = shownItems(fold.items, fold.ended);
  for (let index = starts.length ? fold.starts[keep] : 0, parts = []; index <= items.length; index++) {
    const item = items[index], last = parts.at(-1);
    if (item && !item.act) continue;
    if (item && last && MERGED.has(item.act) && item.act === last.act && item.area === last.area && parts.length < PARTS) { parts.push(item); continue; }
    if (parts.length) steps.push(stepOf(parts));
    if (item) { starts.push(index); parts = [item]; }
  }
  return { ...fold, steps, starts };
}

// Over the limit, the earliest steps go and are counted; a late update to one of their items is then ignored.
function bound(fold, settings) {
  let { items, steps, starts, omitted, floor } = fold;
  while (steps.length > settings.limit || items.length > settings.itemLimit && steps.length > 1) {
    const cut = starts[1] ?? items.length;
    floor = Math.max(floor ?? -Infinity, ...items.slice(0, cut).map(item => item.v[0]));
    items = items.slice(cut); steps = steps.slice(1); starts = starts.slice(1).map(start => start - cut); omitted++;
  }
  return { ...fold, items, steps, starts, omitted, floor };
}

const emptyFold = () => ({ steps: [], omitted: 0, items: [], starts: [], floor: null, ended: null });

// One event into the fold: a new fold, the given one untouched; the same event twice changes nothing.
function foldEvent(fold, event, options) {
  const settings = settingsOf(options);
  const change = event?.type === 'item.upsert' ? upsert(fold, event, settings)
    : event?.type === 'run.end' && fold.ended === null && Number.isFinite(event.at) ? { items: fold.items, ended: event.at, index: 0 } : null;
  if (!change) return fold;
  const { index, ...next } = change;
  return bound(regroup({ ...fold, ...next }, index), settings);
}

const foldSteps = (events, options, fold = emptyFold()) => events.reduce((state, event) => foldEvent(state, event, options), fold);

// An AgentEvent as a step event (null for other types). A live one also says when it arrived, which orders the updates
// of a translator that repeats an item's first time; a replayed one has only its recorded time.
function stepEvent(event) {
  if (event?.type !== 'item.upsert' || !event.itemId) return null;
  const { kind, status, content } = event.payload;
  return { type: 'item.upsert', itemId: event.itemId, at: event.occurredAtMs ?? event.receivedAtMs, kind, status, content,
    ...(!event.replay && Number.isFinite(event.receivedAtMs) && { received: event.receivedAtMs }) };
}

const ENTRY_TOOLS = { read: 'Read', search: 'Grep', web: 'WebSearch', agent: 'Agent', skill: 'Skill' };
// The reading view's entries of an in-conversation sub-agent ({ id, at, role, text } or { role: 'tool', tool }) as steps.
function stepsFromEntries(entries, options) {
  const events = entries.flatMap(entry => {
    if (!entry?.id || !Number.isFinite(entry.at)) return [];
    const base = { type: 'item.upsert', itemId: entry.id, at: entry.at };
    if (entry.role === 'assistant') return [{ ...base, kind: 'agent-message', status: 'completed', content: { text: entry.text } }];
    const tool = entry.role === 'tool' && entry.tool;
    if (!tool) return [];
    const status = tool.failed ? 'failed' : tool.done ? 'completed' : 'in-progress';
    if (tool.kind === 'command') return [{ ...base, kind: 'command', status, content: { command: tool.target, phrase: tool.phrase } }];
    if (tool.kind === 'edit') return [{ ...base, kind: 'file-change', status, content: { changes: (tool.written || []).map(path => ({ path })) } }];
    const parts = tool.kind === 'mcp' ? text(tool.target).split(' · ') : [];
    const server = parts.length > 1 ? parts[0] : undefined;
    const name = ENTRY_TOOLS[tool.kind] || (parts.length > 1 ? parts.at(-1) : text(tool.tool));
    return [{ ...base, kind: 'tool', status, content: { name, ...(server && { server }), ...(tool.kind === 'read' && { path: tool.target }) } }];
  });
  return foldSteps(events, options).steps;
}

function countsOf(steps, result) {
  const sum = act => steps.filter(step => step.act === act).reduce((total, step) => total + step.count, 0);
  // Named files once each; a step that names none (a read by command) counts its acts.
  const distinct = act => {
    const own = steps.filter(step => step.act === act);
    return new Set(own.flatMap(step => step.items)).size + own.filter(step => !step.items.length).reduce((total, step) => total + step.count, 0);
  };
  const latest = new Map(steps.filter(step => step.check).map(step => [step.check.key, step.status === 'failed']));
  // What was recorded for a finished run wins; where nothing was, the count its steps gave while it ran stays.
  const recorded = result ? result.checks.passed + result.checks.failed : 0;
  const checks = recorded ? [recorded, result.checks.failed] : [latest.size, [...latest.values()].filter(Boolean).length];
  return [['edited', result?.edited || distinct('edit')], ['checks', ...checks], ['looked', sum('look')], ['researched', sum('web')],
    ['read', distinct('read')], ['commands', sum('run') + sum('tool')]]
    .filter(([, value]) => value > 0).slice(0, 3).map(([key, value, failed = 0]) => ({ key, value, failed }));
}

// Where a run stands: the phases it actually went through in first-seen order (report last), the current one, the
// stretches in time order, and up to three counts. A live run with no report yet ends with the report as its goal.
function progressOf(steps, { live, failed, result = null }) {
  const marks = new Map(), stretches = [];
  steps.forEach((step, index) => {
    const open = stretches.at(-1);
    if (!step.phase) { if (open) open.to = index; return; }
    if (!marks.has(step.phase)) marks.set(step.phase, { phase: step.phase, state: 'passed', steps: 0, visits: 0 });
    const mark = marks.get(step.phase);
    mark.steps++;
    if (open?.phase === step.phase) open.to = index;
    else stretches.push({ phase: step.phase, visit: ++mark.visits, from: index, to: index });
  });
  const current = live ? steps.findLast(step => step.phase)?.phase ?? null : null;
  if (current) marks.get(current).state = 'now';
  const stopped = !live && failed ? steps.findLast(step => step.phase && step.phase !== 'report')?.phase : null;
  if (stopped) marks.get(stopped).state = 'stopped';
  const phases = [...marks.values()].sort((a, b) => (a.phase === 'report') - (b.phase === 'report'));
  if (live && !marks.has('report')) phases.push({ phase: 'report', state: 'end', steps: 0, visits: 0 });
  return { phases, current, stretches, counts: countsOf(steps, result), latest: steps.at(-1)?.id ?? null };
}

export { PHASES, emptyFold, foldEvent, foldSteps, stepEvent, stepsFromEntries, testCounts, progressOf, memoryCallOf, memoryNoteOf };
