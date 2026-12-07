'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const memoryDb = require('../electron/features/memory/db.cjs');
const memoryQuery = require('../electron/features/memory/query.cjs');
const ownerInputs = require('../electron/features/memory/owner-inputs.cjs');
const dispatchMemory = require('../electron/features/agents/dispatch-memory.cjs');
const { scrubText } = require('../electron/shared/privacy-scrub.cjs');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const REWORK_LOOKBACK_MS = 4 * HOUR_MS;
const DEFAULT_LOW_SAMPLE = 10;
const BRIEF_SAMPLE_LIMIT = 20;
const TOPIC_SAMPLE_LIMIT = 20;
const TOPIC_MIN_TASKS = 3;

const BROAD_GLOBS = new Set(['**', '*', 'src/**', 'electron/**', 'tests/**', 'scripts/**', 'integration/**']);
const SHARED_META_FILES = new Set(['scripts/affected-tests-map.json', 'package.json', 'electron/locales/en.json']);
const PLACEHOLDER_BUG_TITLES = new Set(['', 'incident', 'unknown', 'unreported']);
const HANDOFF_PLACEHOLDER_BUGS = new Set(['', 'unknown', 'incident', 'finding', 'unreported']);
const HANDOFF_ACTIVE = ['planned', 'queued', 'running', 'waiting', 'blocked', 'changes_requested', 'handed_back'];
const HANDOFF_CONV_LABELS = { owner_ask: 'Owner', orchestrator_reply: 'Orchestrator', session_input: '输入（发送者未证实）' };
const CONSOLIDATION_TABLES = ['memory_digests', 'memory_annotations', 'consolidation_state'];
const EXTRACTION_TABLES = ['memory_extractions', 'consolidation_runs'];
const POST_SWITCH_WINDOW = 10;
const CORRECTIVE_SIGNAL_RE = /不对|不要|不是说过|违反|又/;
const CORRECTIVE_KEYWORDS = ['不对', '不要', '不是说过', '违反', '又'];
const OWNER_DIRECTIVE_RE = /必须|不要|不能|禁止|以后|记住|改成|删掉|取消|缺陷|不对|错了|规则|要求|偏好|顺位|对比|数字|发版前|记得|根源|根上|言简意赅|刷屏|私聊|屏蔽|不要显示|不需要|先输出|每次|一律|统一/;
const ORCH_QUESTION_RE = /@主人|拍板|选项|选\s*[A-D]|方案|是否|建议|请确认|[?？]\s*$/;
const OWNER_CHITCHAT_RE = /^(?:好的?|行|嗯|ok|okay|继续|接着|收到|明白|了解|谢谢|辛苦|哈哈|测试|发布了吗|好了吗|完了吗|处理完了吗|还没处理完吗|进度如何|怎么样了|如何了|在吗|\/(?:status|usage|help|clear|compact)\b)[!！.。?？\s]*$/i;
const RETRY_PREFIX_RE = /^[（(](?:接着做|重新开始|放开范围|继续做|补派)/;
const FOLLOWUP_HINT_RE = /(?:收口|接缝|补齐.*(?:遗留|测试|降级|缺失)|刷新.*指纹|恢复.*预留|消除.*告警|更新为)/;
const PLANNED_PART_RE = /(?:第\s*[一二三四五六七八九十\d]+\s*份|P\d+(?:（[^）]*）)?\s*[:：])/;
const VERSION_RE = /\b(\d+\.\d+\.\d+)\b/;
const URL_RE = /\b(?:https?|ssh|file):\/\/\S+/gi;
const EN_TOPIC_STOP = new Set([
  'fix', 'test', 'tests', 'add', 'update', 'for', 'the', 'and', 'with', 'from', 'into', 'cjs', 'tsx', 'json',
  'src', 'electron', 'run', 'runs', 'use', 'not', 'when', 'after', 'before', 'new', 'old', 'all', 'only',
  'one', 'two', 'via', 'mode', 'file', 'files', 'check', 'checks', 'task', 'tasks', 'code', 'role', 'roles',
  'beta', 'rc', 'dev',
]);
const ZH_TOPIC_STOP = new Set([
  '修复', '优化', '排查', '只读', '独立', '审查', '补齐', '去掉', '加上', '更新', '支持', '处理', '问题',
  '改动', '测试', '验证', '设计', '方案', '完整', '自动', '不再', '已经', '没有', '可以', '应该', '需要',
  '一个', '一下', '这些', '这个', '那个', '以及', '或者', '并且', '如果', '时候', '之后', '之前', '里面',
  '上面', '下面', '相关', '所有', '全部', '其他', '进行', '实现', '增加', '删除', '修改', '调整', '避免',
  '防止', '确保', '确认', '检查', '统计', '脚本', '记录', '任务', '角色', '模型', '代码', '文件', '功能',
  '系统', '模块', '接口', '数据', '页面', '界面', '按钮', '显示', '提示', '状态', '方式', '内容', '信息',
  '结果', '原因', '情况', '地方', '部分', '项目', '工作', '当前', '现有', '原有', '新的', '默认', '直接',
  '重新', '继续', '接着', '开始', '结束', '完成', '失败', '成功', '通过', '报错', '异常', '正常', '统一',
  '保持', '保留', '允许', '禁止', '限制', '使用', '调用', '运行', '执行', '启动', '关闭', '打开', '切换',
  '返回', '输出', '输入', '读取', '写入', '保存', '加载', '刷新', '同步', '补派', '接着做', '重新开始',
  '放开范围', '核验', '收口', '遗留', '回归', '回答', '发现', '显示为', '改成', '改为', '变成', '还是',
  '不是', '就是', '不要', '不能', '无法', '导致', '造成', '引起', '出现', '存在', '缺失', '缺少', '多余',
  '正确', '错误', '无效', '有效', '空白', '为空', '不显示', '仍然', '一直', '同时', '一起', '分别', '各自',
  '对应', '按照', '根据', '关于', '对于', '由于', '因为', '所以', '但是', '而且', '然后', '旧的', '最新',
  '最近', '以后', '每次', '单个', '多个', '两条', '一条', '三条', '四条', '五条', '一组', '一份', '一处',
  '两处', '几个', '多少', '是否', '能否', '怎么', '为何', '什么', '哪里', '哪个', '哪些', '这样', '那样',
  '这里', '那里', '自己', '别人', '大家', '真正', '真实', '实际', '具体', '明确', '清晰', '简单', '复杂',
  '临时', '长期', '短期', '历史', '存量', '新增', '说明', '工具', '缺陷', '第一步', '第二步', '第三步',
  '第一期', '第二期', '第三期', '第四期',
]);
const ZH_SPLIT_RE = /[的了在和与及把将被给从到对向为以让使但而不就都也还又再仍只刚已正曾要会能可应须请按据由因所并或则便即才更最很太挺较极里中上下前后内外时]/;
const CORE_STOP_TOKENS = new Set([
  ...EN_TOPIC_STOP, ...ZH_TOPIC_STOP,
  '不需', '要这', '咱们', '我们', '你们', '发布', '测试', '版本',
]);

function parseJson(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  try {
    const value = JSON.parse(raw);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function hasNeedsDecision(raw) {
  const value = parseJson(raw, null);
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

function jsonItemCount(raw) {
  const value = parseJson(raw, null);
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object' && Number.isFinite(value.count)) return Math.max(0, value.count);
  return 0;
}

function parseTime(input, name = 'time') {
  if (typeof input === 'number' && Number.isFinite(input)) return Math.trunc(input);
  const text = String(input ?? '').trim();
  if (!text) throw new Error(`Invalid ${name}: empty`);
  if (/^\d{10,16}$/.test(text)) {
    const num = Number(text);
    return text.length === 10 ? num * 1000 : num;
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new Error(`Invalid ${name}: ${input}`);
  return ms;
}

function defaultDbPath(cwd = process.cwd()) {
  const dotGit = path.join(cwd, '.git');
  const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
  if (!stat) return path.join(cwd, '.agentrix', 'memory.db');
  let gitDir = dotGit;
  if (stat.isFile()) {
    const match = /^gitdir:\s*([^\r\n]+)/i.exec(fs.readFileSync(dotGit, 'utf8'));
    if (match) gitDir = path.resolve(cwd, match[1].trim());
  }
  const commonFile = path.join(gitDir, 'commondir');
  if (fs.existsSync(commonFile)) {
    const common = fs.readFileSync(commonFile, 'utf8').trim();
    if (common) gitDir = path.resolve(gitDir, common);
  }
  return path.join(gitDir, 'agentrix', 'memory.db');
}

function stepError(step, error) {
  if (error?.collabMetricsStep) return error;
  const detail = error?.message || String(error);
  const wrapped = new Error(`[collab-metrics] step ${step} failed: ${detail}`, { cause: error });
  wrapped.collabMetricsStep = step;
  if (error?.code !== undefined) wrapped.code = error.code;
  if (error?.errcode !== undefined) wrapped.errcode = error.errcode;
  return wrapped;
}

function runStep(step, fn) {
  try {
    return fn();
  } catch (error) {
    throw stepError(step, error);
  }
}

function openReadOnlyDb(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw stepError('open_db', new Error(`Memory database not found: ${dbPath}`));
  }
  let db;
  try {
    db = runStep('open_db', () => new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 }));
    // Keep SQLite temp B-trees and sorts in memory so read-only sandboxes never fail creating disk temp files.
    runStep('configure_db', () => db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;'));
    return Object.assign(db, { available: true, dbPath, readOnly: true });
  } catch (error) {
    try { db?.close(); } catch {}
    throw error;
  }
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function hasColumn(db, table, col) {
  if (!hasTable(db, table)) return false;
  return db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === col);
}

function withClock(nowMs, fn) {
  const realNow = Date.now;
  Date.now = () => nowMs;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

function resolveRepoRoot(db, explicitRoot) {
  if (explicitRoot !== undefined) return explicitRoot;
  if (!db?.dbPath || db.dbPath === ':memory:') return null;
  const dir = path.dirname(db.dbPath);
  if (path.basename(dir) === 'agentrix' && path.basename(path.dirname(dir)) === '.git') {
    return path.dirname(path.dirname(dir));
  }
  if (path.basename(dir) === '.agentrix') return path.dirname(dir);
  return null;
}

function makePathChecker(repoRoot) {
  const cache = new Map();
  const isMissing = relPath => {
    if (!repoRoot || typeof relPath !== 'string') return false;
    const norm = relPath.replaceAll('\\', '/').replace(/^\.\//, '').trim();
    if (!norm || /[*?<>|"]/.test(norm) || norm.startsWith('/') || /^[a-z]:/i.test(norm) || norm.includes('..')) {
      return false;
    }
    if (!cache.has(norm)) cache.set(norm, !fs.existsSync(path.join(repoRoot, norm)));
    return cache.get(norm);
  };
  return { repoRoot, enabled: Boolean(repoRoot), isMissing };
}

function hasMissingPath(text, extraPaths, pathChecker) {
  if (!pathChecker.enabled) return false;
  for (const p of extraPaths || []) {
    if (pathChecker.isMissing(p)) return true;
  }
  if (!text) return false;
  for (const p of extractPaths(String(text).replace(URL_RE, ' '))) {
    if (pathChecker.isMissing(p)) return true;
  }
  return false;
}

function round2(value) {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
}

function roundRate(num, den) {
  if (!den) return null;
  return Math.round((num / den) * 10000) / 10000;
}

function extractPaths(text) {
  if (!text) return new Set();
  const found = String(text).match(/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]+/g) || [];
  return new Set(found.map(item => item.replace(/^\.\//, '')));
}

function tokenizeTitle(text) {
  const cleaned = String(text || '').toLowerCase()
    .replace(/^[（(](?:接着做|重新开始|放开范围[^）)]*|继续做|补派)[）)]\s*/, '');
  const tokens = new Set();
  for (const word of cleaned.match(/[a-z0-9_.-]{2,}/g) || []) tokens.add(word);
  const cjk = cleaned.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i < cjk.length - 1; i++) tokens.add(cjk.slice(i, i + 2));
  return tokens;
}

function jaccard(left, right) {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return shared / (left.size + right.size - shared);
}

function normalizeSeat(seat) {
  const text = typeof seat === 'string' ? seat.trim() : '';
  return text || 'unknown';
}

function normalizeModel(observedModel) {
  const text = typeof observedModel === 'string' ? observedModel.trim() : '';
  return !text || text === 'unknown' ? 'unreported' : text;
}

function loadRunAuxiliary(db, runIds, taskIds) {
  const empty = {
    checksByRun: new Map(),
    scopeRuns: new Set(),
    oosFilesByRun: new Map(),
    firstStepByRun: new Map(),
    depsByTask: new Map(),
  };
  if (!runIds.length) return empty;
  const runList = JSON.stringify(runIds);
  const taskList = JSON.stringify(taskIds);

  if (hasTable(db, 'checks')) {
    const rows = db.prepare(`
      WITH latest AS (
        SELECT run_id, command, status, summary,
               row_number() OVER (PARTITION BY run_id, command ORDER BY recorded_at DESC, rowid DESC) AS rn
        FROM checks
        WHERE run_id IN (SELECT value FROM json_each(?)) AND status IN ('pass','fail','error')
      )
      SELECT run_id, command, status, summary FROM latest WHERE rn = 1
    `).all(runList);
    for (const row of rows) {
      if (!empty.checksByRun.has(row.run_id)) empty.checksByRun.set(row.run_id, []);
      empty.checksByRun.get(row.run_id).push(row);
    }
  }

  if (hasTable(db, 'task_events')) {
    const rows = db.prepare(`
      SELECT DISTINCT run_id FROM task_events
      WHERE evidence_kind='scope_violation' AND run_id IN (SELECT value FROM json_each(?))
    `).all(runList);
    for (const row of rows) empty.scopeRuns.add(row.run_id);
  }

  if (hasTable(db, 'changes') && hasTable(db, 'change_files')) {
    const rows = db.prepare(`
      SELECT c.run_id, f.file_path FROM changes c JOIN change_files f ON f.change_id=c.id
      WHERE c.run_id IN (SELECT value FROM json_each(?)) AND f.in_scope=0
    `).all(runList);
    for (const row of rows) {
      if (!empty.oosFilesByRun.has(row.run_id)) empty.oosFilesByRun.set(row.run_id, []);
      empty.oosFilesByRun.get(row.run_id).push(row.file_path);
    }
  }

  if (hasTable(db, 'run_steps')) {
    const rows = db.prepare(`
      SELECT run_id, min(at) AS first_at FROM run_steps
      WHERE run_id IN (SELECT value FROM json_each(?)) GROUP BY run_id
    `).all(runList);
    for (const row of rows) empty.firstStepByRun.set(row.run_id, row.first_at);
  }

  if (hasTable(db, 'task_deps')) {
    const rows = db.prepare(`
      SELECT task_id, depends_on_task_id, kind FROM task_deps
      WHERE kind IN ('follows','replaces') AND task_id IN (SELECT value FROM json_each(?))
    `).all(taskList);
    for (const row of rows) {
      if (!empty.depsByTask.has(row.task_id)) empty.depsByTask.set(row.task_id, []);
      empty.depsByTask.get(row.task_id).push(row);
    }
  }
  return empty;
}

function loadRuns(db, fromMs, toMs) {
  const rows = db.prepare(`
    SELECT r.id, r.task_id, r.seat, r.role_type, r.agent, r.requested_model, r.observed_model,
           r.origin_source, r.read_only, r.allow_globs_json, r.started_at, r.confirmed_at, r.ended_at,
           r.active_ms, r.end_reason, r.needs_decision_json, r.needs_approval_json,
           r.refused_json, r.unverified_json,
           t.title, t.status AS task_status, t.parent_task_id
    FROM runs r JOIN tasks t ON t.id = r.task_id
    WHERE coalesce(r.started_at, r.confirmed_at, r.ended_at) BETWEEN ? AND ?
    ORDER BY coalesce(r.started_at, r.confirmed_at, r.ended_at) ASC, r.id ASC
  `).all(fromMs - REWORK_LOOKBACK_MS, toMs);

  const aux = loadRunAuxiliary(db, rows.map(r => r.id), [...new Set(rows.map(r => r.task_id))]);
  return rows.map(row => enrichRun(row, aux));
}

function enrichRun(row, aux) {
  const anchor = row.started_at ?? row.confirmed_at ?? row.ended_at;
  const latestChecks = aux.checksByRun.get(row.id) || [];
  const failedChecks = latestChecks.filter(c => c.status === 'fail' || c.status === 'error');
  const globs = parseJson(row.allow_globs_json, []);
  const specGlobs = globs.filter(g => g && !BROAD_GLOBS.has(g));
  const literals = new Set(globs.filter(g => g && !g.includes('*')));
  const nd = hasNeedsDecision(row.needs_decision_json);
  const naCount = jsonItemCount(row.needs_approval_json);
  const refCount = jsonItemCount(row.refused_json);
  const unvCount = jsonItemCount(row.unverified_json);
  const oosFiles = aux.oosFilesByRun.get(row.id) || [];
  const scopeViolated = row.end_reason === 'scope' || aux.scopeRuns.has(row.id);
  const ended = row.ended_at != null;
  const abnormalEnd = ended && row.end_reason !== 'exit';
  const hasTail = abnormalEnd || failedChecks.length > 0 || nd || naCount > 0 || refCount > 0 || scopeViolated
    || ['waiting', 'changes_requested', 'failed', 'blocked'].includes(row.task_status);
  const tailText = [
    nd ? row.needs_decision_json : '',
    failedChecks.map(c => `${c.command} ${c.summary || ''}`).join(' '),
    oosFiles.join(' '),
  ].join(' ');
  return {
    ...row,
    seat: normalizeSeat(row.seat),
    model: normalizeModel(row.observed_model),
    anchor,
    ended,
    abnormalEnd,
    latestChecksCount: latestChecks.length,
    failedChecks,
    specGlobs,
    literals,
    nd,
    naCount,
    refCount,
    unvCount,
    oosFiles,
    scopeViolated,
    hasTail,
    firstStepAt: aux.firstStepByRun.get(row.id) ?? null,
    explicitDeps: aux.depsByTask.get(row.task_id) || [],
    tailPaths: extractPaths(tailText),
    titleTokens: tokenizeTitle(row.title),
  };
}

function matchExplicitRework(curr, priorRuns) {
  const depTargets = new Set(curr.explicitDeps.map(d => d.depends_on_task_id));
  for (let j = priorRuns.length - 1; j >= 0; j--) {
    const prev = priorRuns[j];
    if (!prev.ended || prev.ended_at > curr.anchor) continue;
    if (prev.task_id === curr.task_id) {
      return { prev, rule: 'explicit_link', matchedPaths: [], gapMs: curr.anchor - prev.ended_at };
    }
    if ((depTargets.has(prev.task_id) || curr.parent_task_id === prev.task_id) && prev.hasTail) {
      return { prev, rule: 'explicit_link', matchedPaths: [], gapMs: curr.anchor - prev.ended_at };
    }
  }
  return null;
}

function scoreHeuristicRework(prev, curr, gap) {
  if (!prev.hasTail) return null;
  const titleSim = jaccard(prev.titleTokens, curr.titleTokens);
  const sharedSpec = curr.specGlobs.filter(g => prev.specGlobs.includes(g));
  const globUnion = new Set([...prev.specGlobs, ...curr.specGlobs]).size;
  const globOverlap = globUnion ? sharedSpec.length / globUnion : 0;
  const exactPaths = [...prev.tailPaths].filter(p => curr.literals.has(p));
  const nonMetaPaths = exactPaths.filter(p => !SHARED_META_FILES.has(p));

  if (prev.abnormalEnd && gap <= REWORK_LOOKBACK_MS && (
    titleSim >= 0.35 || (RETRY_PREFIX_RE.test(curr.title) && (titleSim >= 0.18 || sharedSpec.length >= 1))
  )) {
    return { rule: 'retry_after_abnormal_end', score: 3 + titleSim + globOverlap, matchedPaths: exactPaths };
  }
  // A clean read-only investigation followed by implementation is planned workflow handoff, not rework.
  if (prev.read_only === 1 && !prev.abnormalEnd) return null;
  const isPlannedPart = PLANNED_PART_RE.test(curr.title) && !FOLLOWUP_HINT_RE.test(curr.title);
  if (isPlannedPart) return null;

  if ((prev.nd || prev.failedChecks.length > 0 || prev.scopeViolated) && gap <= 2 * HOUR_MS) {
    const strongPath = nonMetaPaths.length > 0 && (gap <= 45 * MINUTE_MS || titleSim >= 0.12);
    const metaHint = exactPaths.length > 0 && FOLLOWUP_HINT_RE.test(curr.title) && gap <= 30 * MINUTE_MS;
    if (strongPath || metaHint) {
      return {
        rule: 'scope_or_check_followup',
        score: 2 + titleSim + nonMetaPaths.length * 0.5 + (gap <= 15 * MINUTE_MS ? 0.5 : 0),
        matchedPaths: exactPaths,
      };
    }
  }
  if ((prev.nd || prev.failedChecks.length > 0) && gap <= 2 * HOUR_MS && (
    titleSim >= 0.35
    || (prev.nd && gap <= 30 * MINUTE_MS && titleSim >= 0.2)
    || (FOLLOWUP_HINT_RE.test(curr.title) && gap <= 45 * MINUTE_MS && (titleSim >= 0.1 || sharedSpec.length >= 1))
  )) {
    return { rule: 'tail_continuation', score: 1 + titleSim + globOverlap, matchedPaths: exactPaths };
  }
  return null;
}

function detectReworkDispatches(allRuns, fromMs, toMs) {
  const matches = new Map();
  const triggeredBy = new Set();
  for (let i = 0; i < allRuns.length; i++) {
    const curr = allRuns[i];
    if (curr.anchor < fromMs || curr.anchor > toMs) continue;
    const explicit = matchExplicitRework(curr, allRuns.slice(0, i));
    if (explicit) {
      matches.set(curr.id, explicit);
      triggeredBy.add(explicit.prev.id);
      continue;
    }
    let best = null;
    for (let j = i - 1; j >= 0; j--) {
      const prev = allRuns[j];
      if (!prev.ended || prev.ended_at > curr.anchor) continue;
      const gap = curr.anchor - prev.ended_at;
      if (gap > REWORK_LOOKBACK_MS) break;
      const candidate = scoreHeuristicRework(prev, curr, gap);
      if (candidate && (!best || candidate.score > best.score)) {
        best = { prev, rule: candidate.rule, score: candidate.score, matchedPaths: candidate.matchedPaths, gapMs: gap };
      }
    }
    if (best) {
      matches.set(curr.id, best);
      triggeredBy.add(best.prev.id);
    }
  }
  return { matches, triggeredBy };
}

function latencyStat(values, expectedTotal, lowSampleThreshold) {
  return {
    n: values.length,
    missing: expectedTotal - values.length,
    median: percentile(values, 50),
    p90: percentile(values, 90),
    low_sample: values.length < lowSampleThreshold,
  };
}

function summarizeGroup(runs, reworkMatches, triggeredBy, waitingCount, lowSampleThreshold) {
  const endedRuns = runs.filter(r => r.ended);
  const durations = endedRuns
    .filter(r => r.started_at != null && r.ended_at >= r.started_at)
    .map(r => r.ended_at - r.started_at);
  const startupConfirms = runs
    .filter(r => r.started_at != null && r.confirmed_at != null && r.confirmed_at >= r.started_at)
    .map(r => r.confirmed_at - r.started_at);
  const startupSteps = runs
    .filter(r => r.started_at != null && r.firstStepAt != null && r.firstStepAt >= r.started_at)
    .map(r => r.firstStepAt - r.started_at);

  const byRule = { explicit_link: 0, retry_after_abnormal_end: 0, scope_or_check_followup: 0, tail_continuation: 0 };
  let reworkCount = 0;
  for (const run of runs) {
    const hit = reworkMatches.get(run.id);
    if (!hit) continue;
    reworkCount++;
    byRule[hit.rule] = (byRule[hit.rule] || 0) + 1;
  }

  let firstPassCount = 0;
  let strictEmptyUnvCount = 0;
  let failedHandbackCount = 0;
  let checkedRunsCount = 0;
  for (const run of endedRuns) {
    if (run.latestChecksCount > 0) checkedRunsCount++;
    if (run.failedChecks.length > 0) failedHandbackCount++;
    const clean = run.end_reason === 'exit' && run.failedChecks.length === 0
      && !run.nd && run.naCount === 0 && run.refCount === 0 && !triggeredBy.has(run.id);
    if (clean) {
      firstPassCount++;
      if (run.unvCount === 0) strictEmptyUnvCount++;
    }
  }
  const scopeCount = runs.filter(r => r.scopeViolated).length;
  const low = n => n < lowSampleThreshold;

  return {
    runs_total: runs.length,
    runs_ended: endedRuns.length,
    low_sample_runs: low(runs.length),
    task_duration_ms: latencyStat(durations, endedRuns.length, lowSampleThreshold),
    startup_confirm_ms: latencyStat(startupConfirms, runs.length, lowSampleThreshold),
    startup_first_step_ms: latencyStat(startupSteps, runs.length, lowSampleThreshold),
    rework: { n: runs.length, count: reworkCount, rate: roundRate(reworkCount, runs.length), by_rule: byRule, low_sample: low(runs.length) },
    first_pass: {
      n: endedRuns.length,
      count: firstPassCount,
      rate: roundRate(firstPassCount, endedRuns.length),
      strict_empty_unverified_count: strictEmptyUnvCount,
      strict_empty_unverified_rate: roundRate(strictEmptyUnvCount, endedRuns.length),
      low_sample: low(endedRuns.length),
    },
    handback_failed_checks: {
      n: endedRuns.length,
      with_checks_n: checkedRunsCount,
      count: failedHandbackCount,
      rate: roundRate(failedHandbackCount, endedRuns.length),
      rate_among_checked: roundRate(failedHandbackCount, checkedRunsCount),
      low_sample: low(endedRuns.length),
    },
    scope_violations: { n: runs.length, count: scopeCount, low_sample: low(runs.length) },
    waiting_without_active_run: { in_window: waitingCount },
  };
}

function queryCiChecks(db, fromMs, toMs) {
  if (!hasTable(db, 'checks')) return [];
  const hasChanges = hasTable(db, 'changes');
  const subjectExpr = hasChanges
    ? "(SELECT h.commit_subject FROM changes h WHERE h.commit_sha=c.commit_sha AND h.change_kind IN ('commit','legacy_commit') ORDER BY h.recorded_at DESC LIMIT 1)"
    : 'NULL';
  return db.prepare(`
    SELECT c.id, c.commit_sha, c.ci_run_id, c.status, c.started_at, c.finished_at, c.recorded_at,
           coalesce(c.finished_at, c.started_at, c.recorded_at) AS event_at,
           ${subjectExpr} AS commit_subject
    FROM checks c
    WHERE c.source='ci_github' AND c.status IN ('pass','fail','error')
      AND coalesce(c.finished_at, c.started_at, c.recorded_at) BETWEEN ? AND ?
    ORDER BY event_at ASC, c.id ASC
  `).all(fromMs, toMs);
}

function computeCiReleaseCycles(db, fromMs, toMs, lowSampleThreshold) {
  const rows = queryCiChecks(db, fromMs, toMs);
  const releasesMap = new Map();
  let currentRelease = null;
  const episodes = [];
  let openEpisode = null;

  for (const row of rows) {
    const versionMatch = row.commit_subject ? VERSION_RE.exec(row.commit_subject) : null;
    if (versionMatch) currentRelease = versionMatch[1];
    const releaseKey = currentRelease || 'unversioned';
    if (!releasesMap.has(releaseKey)) {
      releasesMap.set(releaseKey, { version: releaseKey, fail_count: 0, pass_count: 0, first_fail_at: null, last_fail_at: null, green_after_fail_at: null });
    }
    const rel = releasesMap.get(releaseKey);
    const isFail = row.status === 'fail' || row.status === 'error';
    if (isFail) {
      rel.fail_count++;
      rel.first_fail_at ??= row.event_at;
      rel.last_fail_at = row.event_at;
      rel.green_after_fail_at = null;
      if (!openEpisode) openEpisode = { version: releaseKey, fail_count: 0, first_fail_at: row.event_at, green_at: null };
      openEpisode.fail_count++;
    } else {
      rel.pass_count++;
      if (rel.last_fail_at != null && rel.green_after_fail_at == null) rel.green_after_fail_at = row.event_at;
      if (openEpisode) {
        openEpisode.green_at = row.event_at;
        openEpisode.recovery_ms = row.event_at - openEpisode.first_fail_at;
        episodes.push(openEpisode);
        openEpisode = null;
      }
    }
  }
  if (openEpisode) episodes.push({ ...openEpisode, recovery_ms: null });

  const releases = [...releasesMap.values()].map(rel => ({
    version: rel.version,
    fail_count: rel.fail_count,
    pass_count: rel.pass_count,
    first_fail_at: rel.first_fail_at,
    green_after_fail_at: rel.green_after_fail_at,
    first_fail_to_pass_ms: rel.first_fail_at != null && rel.green_after_fail_at != null
      ? rel.green_after_fail_at - rel.first_fail_at : null,
  }));
  const resolvedRecoveries = episodes.map(ep => ep.recovery_ms).filter(ms => ms != null);
  const totalFails = rows.filter(r => r.status === 'fail' || r.status === 'error').length;

  return {
    total_ci_runs: rows.length,
    total_ci_fails: totalFails,
    release_count: releases.filter(r => r.version !== 'unversioned').length,
    low_sample: releases.length < lowSampleThreshold,
    releases,
    episodes: {
      n: episodes.length,
      resolved_n: resolvedRecoveries.length,
      low_sample: episodes.length < lowSampleThreshold,
      median_recovery_ms: percentile(resolvedRecoveries, 50),
      p90_recovery_ms: percentile(resolvedRecoveries, 90),
      items: episodes,
    },
  };
}

function computeWaitingNoise(db, fromMs, toMs) {
  const hasEvents = hasTable(db, 'task_events');
  const statusExpr = hasEvents
    ? 'coalesce((SELECT e.to_status FROM task_events e WHERE e.task_id=t.id AND e.occurred_at <= ? ORDER BY e.seq DESC LIMIT 1), t.status)'
    : 't.status';
  const params = hasEvents ? [toMs, toMs, toMs, toMs, toMs] : [toMs, toMs, toMs, toMs];
  const rows = db.prepare(`
    SELECT t.id, t.seat, t.archived, coalesce(t.created_at, t.updated_at) AS task_at,
           (SELECT r.observed_model FROM runs r
            WHERE r.task_id=t.id AND coalesce(r.started_at, r.confirmed_at, r.ended_at) <= ?
            ORDER BY coalesce(r.started_at, r.confirmed_at, r.ended_at) DESC, r.id DESC LIMIT 1) AS latest_model
    FROM tasks t
    WHERE coalesce(t.created_at, t.updated_at) <= ?
      AND ${statusExpr} = 'waiting'
      AND NOT EXISTS (
        SELECT 1 FROM runs r
        WHERE r.task_id=t.id AND coalesce(r.started_at, r.confirmed_at) <= ?
          AND (r.ended_at IS NULL OR r.ended_at > ?)
      )
  `).all(...params);

  const waitingBySeat = new Map();
  const waitingByModel = new Map();
  let inWindow = 0;
  let inWindowAll = 0;
  let openTotal = 0;
  for (const row of rows) {
    if (row.archived === 0) openTotal++;
    if (row.task_at < fromMs || row.task_at > toMs) continue;
    inWindowAll++;
    if (row.archived !== 0) continue;
    inWindow++;
    const seat = normalizeSeat(row.seat);
    const model = normalizeModel(row.latest_model);
    waitingBySeat.set(seat, (waitingBySeat.get(seat) || 0) + 1);
    waitingByModel.set(model, (waitingByModel.get(model) || 0) + 1);
  }
  return {
    waitingBySeat,
    waitingByModel,
    waiting: {
      in_window: inWindow,
      in_window_including_archived: inWindowAll,
      as_of_to_open_total: openTotal,
      as_of_to_including_archived: rows.length,
    },
  };
}

function computeEmptyIssueNoise(db, fromMs, toMs) {
  let bugsEmptyInWindow = 0;
  let bugsEmptyOpen = 0;
  let bugsPlaceholderInWindow = 0;
  let bugsPlaceholderOpen = 0;
  if (hasTable(db, 'bugs')) {
    const bugRows = db.prepare('SELECT id, title, description, status, created_at FROM bugs WHERE created_at <= ?').all(toMs);
    for (const bug of bugRows) {
      const titleTrim = String(bug.title ?? '').trim();
      const descTrim = String(bug.description ?? '').trim();
      const isEmpty = !titleTrim || !descTrim;
      const isPlaceholder = isEmpty || PLACEHOLDER_BUG_TITLES.has(titleTrim.toLowerCase());
      const inside = bug.created_at >= fromMs && bug.created_at <= toMs;
      const isOpen = bug.status === 'open' || bug.status === 'investigating';
      if (isEmpty && inside) bugsEmptyInWindow++;
      if (isEmpty && isOpen) bugsEmptyOpen++;
      if (isPlaceholder && inside) bugsPlaceholderInWindow++;
      if (isPlaceholder && isOpen) bugsPlaceholderOpen++;
    }
  }
  let timelineEmptyInWindow = 0;
  const timelineEmptyByKind = {};
  if (hasTable(db, 'timeline')) {
    const rows = db.prepare(`
      SELECT kind, count(*) AS n FROM timeline
      WHERE trim(coalesce(body, '')) = '' AND coalesce(occurred_at, recorded_at) BETWEEN ? AND ?
      GROUP BY kind ORDER BY kind ASC
    `).all(fromMs, toMs);
    for (const row of rows) {
      timelineEmptyByKind[row.kind] = row.n;
      timelineEmptyInWindow += row.n;
    }
  }
  return {
    bugs_empty_in_window: bugsEmptyInWindow,
    bugs_empty_as_of_to_open: bugsEmptyOpen,
    bugs_placeholder_in_window: bugsPlaceholderInWindow,
    bugs_placeholder_as_of_to_open: bugsPlaceholderOpen,
    timeline_empty_body_in_window: timelineEmptyInWindow,
    timeline_empty_body_by_kind: timelineEmptyByKind,
  };
}

function computeNoise(db, fromMs, toMs) {
  const { waitingBySeat, waitingByModel, waiting } = computeWaitingNoise(db, fromMs, toMs);
  const emptyIssues = computeEmptyIssueNoise(db, fromMs, toMs);
  return {
    waitingBySeat,
    waitingByModel,
    noise: {
      waiting_without_active_run: waiting,
      empty_issue_entries: emptyIssues,
    },
  };
}

function loadInvalidityContext(db, toMs) {
  const activeRunTaskIds = new Set();
  const staleWaitingTaskIds = new Set();
  const archivedTaskIds = new Set();
  if (hasTable(db, 'runs')) {
    for (const r of db.prepare('SELECT DISTINCT task_id FROM runs WHERE ended_at IS NULL').all()) {
      activeRunTaskIds.add(r.task_id);
    }
  }
  if (hasTable(db, 'tasks')) {
    for (const r of db.prepare('SELECT id, status, archived FROM tasks').all()) {
      if (r.archived === 1) archivedTaskIds.add(r.id);
      if (r.status === 'waiting' && !activeRunTaskIds.has(r.id)) staleWaitingTaskIds.add(r.id);
    }
  }
  const supersededBugIds = new Set();
  if (hasColumn(db, 'bugs', 'supersedes_id')) {
    for (const r of db.prepare('SELECT DISTINCT supersedes_id FROM bugs WHERE supersedes_id IS NOT NULL').all()) {
      supersededBugIds.add(r.supersedes_id);
    }
  }
  const supersededTimelineIds = new Set();
  if (hasColumn(db, 'timeline', 'supersedes_id')) {
    for (const r of db.prepare('SELECT DISTINCT supersedes_id FROM timeline WHERE supersedes_id IS NOT NULL').all()) {
      supersededTimelineIds.add(r.supersedes_id);
    }
  }
  const validFailedCheckIds = new Set();
  const validFailedCommands = new Set();
  if (hasTable(db, 'checks')) {
    const since = toMs - 7 * DAY_MS;
    const validChecks = hasColumn(db, 'checks', 'ci_job_name')
      ? withClock(toMs, () => memoryQuery.handoffFailedChecks(db, { since, limit: 10000 }).checks)
      : db.prepare(`
          SELECT c.id, c.command FROM checks c
          WHERE c.status IN ('fail','error') AND c.recorded_at >= ?
            AND NOT EXISTS (
              SELECT 1 FROM checks later WHERE later.command = c.command AND later.status = 'pass'
                AND (later.recorded_at > c.recorded_at OR (later.recorded_at = c.recorded_at AND later.rowid > c.rowid))
            )
        `).all(since);
    for (const c of validChecks) {
      validFailedCheckIds.add(c.id);
      validFailedCommands.add(c.command);
    }
  }
  const activeNegativeAnnotations = new Set();
  if (hasTable(db, 'memory_annotations')) {
    const rows = db.prepare(`
      SELECT entity_type, entity_id FROM memory_annotations
      WHERE status = 'active'
        AND annotation_kind IN ('stale_path','stale_waiting','placeholder_bug','superseded','duplicate_of')
    `).all();
    for (const r of rows) activeNegativeAnnotations.add(`${r.entity_type}:${r.entity_id}`);
  }
  return {
    activeRunTaskIds,
    staleWaitingTaskIds,
    archivedTaskIds,
    supersededBugIds,
    supersededTimelineIds,
    validFailedCheckIds,
    validFailedCommands,
    activeNegativeAnnotations,
  };
}

function isPlaceholderBugRow(bug, invCtx) {
  if (!bug) return false;
  const titleTrim = String(bug.title ?? '').trim();
  const descTrim = bug.description !== undefined ? String(bug.description ?? '').trim() : 'ok';
  return !titleTrim || [...titleTrim].length < 2 || HANDOFF_PLACEHOLDER_BUGS.has(titleTrim.toLowerCase())
    || !descTrim || (bug.id != null && invCtx.supersededBugIds.has(bug.id));
}

function clipText(value, max = 240) {
  if (!value) return '';
  const prefix = memoryDb.prefixBytes(String(value), max);
  return prefix === value ? value : memoryDb.prefixBytes(prefix, max - 3) + '…';
}

function clipSectionItems(title, entries, budget) {
  if (!entries.length || budget < 8) return { head: '', items: [], bytes: 0 };
  const head = memoryDb.prefixBytes(`## ${title}\n`, budget).trimEnd() + '\n';
  let remaining = budget - memoryDb.bytes(`## ${title}\n`);
  const items = [];
  for (const entry of entries) {
    if (remaining < 1) break;
    const line = entry.text;
    const text = memoryDb.prefixBytes(line + '\n', remaining);
    items.push({ ...entry, text });
    remaining -= memoryDb.bytes(text);
    if (text.length <= line.length) break;
  }
  if (items.length) items[items.length - 1].text = items.at(-1).text.trimEnd() + '\n';
  const secText = head + items.map(i => i.text).join('');
  return { head, items, bytes: memoryDb.bytes(secText) };
}

function clipConversationItems(dialogue, budget) {
  const head = '## Recent conversation\n';
  const messages = [];
  let remaining = budget - memoryDb.bytes(head);
  for (const row of dialogue) {
    const label = `### ${HANDOFF_CONV_LABELS[row.kind] || row.kind}\n`;
    const room = remaining - memoryDb.bytes(label) - 1;
    if (room < 4) break;
    const body = clipText(row.body, 900);
    if (messages.length && memoryDb.bytes(body) > room) break;
    const text = label + clipText(body, room) + '\n';
    messages.push({ kind: 'conversation', text });
    remaining -= memoryDb.bytes(text);
  }
  return messages.reverse();
}

function buildRawHandoffVariant(db, reader, toMs, folderLabel) {
  const budget = 16 * 1024 - 3;
  const rules = reader.listActiveRules();
  const board = reader.taskBoard({ status: [...HANDOFF_ACTIVE, 'verified', 'accepted'], include_done_limit: 5, lean: true });
  const bugs = db.prepare(
    "SELECT id, title, description, status, severity FROM bugs WHERE status IN ('open','investigating') ORDER BY updated_at DESC LIMIT 12",
  ).all();
  const bugsTotal = db.prepare("SELECT count(*) AS n FROM bugs WHERE status IN ('open','investigating')").get().n;
  const since = toMs - 7 * DAY_MS;
  const checks = db.prepare(
    "SELECT id, source, command, summary, commit_sha, recorded_at FROM checks WHERE status IN ('fail','error') AND recorded_at>=? ORDER BY recorded_at DESC LIMIT 12",
  ).all(since);
  const checksTotal = db.prepare("SELECT count(*) AS n FROM checks WHERE status IN ('fail','error') AND recorded_at>=?").get(since).n;
  const kinds = Object.keys(HANDOFF_CONV_LABELS);
  const ph = kinds.map(() => '?').join(',');
  const dialogue = db.prepare(`SELECT kind, body FROM timeline WHERE kind IN (${ph}) ORDER BY occurred_at DESC, seq DESC LIMIT 12`).all(...kinds);
  const convTotal = db.prepare(`SELECT count(*) AS n FROM timeline WHERE kind IN (${ph})`).get(...kinds).n;
  if (!(rules.length || board.tasks.length || bugs.length || checks.length || dialogue.length)) {
    return { bytes: 0, sections: [] };
  }
  const header = `# Project memory for ${clipText(folderLabel, 240)}\n`;
  const footer = 'Use memory_search, task_board or file_history for details.';
  let remaining = budget - memoryDb.bytes(header) - memoryDb.bytes(footer) - 1;
  const convItems = clipConversationItems(dialogue, Math.min(6 * 1024 - 380, remaining - 1));
  const recentStr = convItems.length ? '## Recent conversation\n' + convItems.map(i => i.text).join('') : '';
  if (recentStr) remaining -= memoryDb.bytes(recentStr) + 1;

  const taskTotal = Object.values(board.counts || {}).reduce((sum, n) => sum + n, 0);
  const specs = [
    {
      title: 'Owner rules', total: rules.length, cap: 3 * 1024 - 32,
      entries: rules.map(r => ({ kind: 'rule', text: `- ${clipText(r.title, 160)}: ${clipText(r.body, 1000)}` })),
    },
    {
      title: 'Tasks', total: taskTotal, cap: 4 * 1024 - 32,
      entries: board.tasks.map(t => ({ kind: 'task', taskId: t.id, text: `- ${t.id} | ${t.status} | ${t.title}` })),
    },
    {
      title: 'Open issues and failed checks', total: bugsTotal + checksTotal, cap: 3 * 1024 - 32,
      entries: [
        ...bugs.map(b => ({ kind: 'bug', bug: b, text: `- ${clipText(b.title)} | ${b.severity}` })),
        ...checks.map(c => ({ kind: 'check', check: c, text: `- ${clipText(c.command)} | ${clipText(c.summary)}` })),
      ],
    },
  ];
  const renderedSections = [];
  const markdownParts = [];
  for (const spec of specs) {
    const part = clipSectionItems(spec.title, spec.entries, Math.min(spec.cap, remaining - 2));
    if (part.items.length) {
      markdownParts.push(part.head + part.items.map(i => i.text).join(''));
      remaining -= part.bytes + 1;
    }
    if (spec.total > 0) {
      renderedSections.push({ title: spec.title, total: spec.total, candidateCount: spec.entries.length, items: part.items });
    }
  }
  if (convTotal > 0) {
    renderedSections.push({ title: 'Recent conversation', total: convTotal, candidateCount: dialogue.length, items: convItems });
  }
  const markdown = memoryDb.prefixBytes([header, ...markdownParts, recentStr, footer].filter(Boolean).join('\n'), budget).trimEnd();
  return { bytes: memoryDb.bytes(markdown), sections: renderedSections };
}

function buildFilteredHandoffVariant(db, reader, toMs, folderLabel) {
  const rendered = reader.buildHandoffContext({ folderLabel });
  const structured = reader.buildHandoffContext({ folderLabel, structured: true });
  const rules = reader.listActiveRules();
  const board = reader.taskBoard({
    status: [...HANDOFF_ACTIVE, 'verified', 'accepted'], include_done_limit: 5, lean: true, exclude_stale_waiting: true,
  });
  const { bugs, total: bugsTotal } = memoryQuery.handoffOpenBugs(db);
  const { checks, total: checksTotal } = memoryQuery.handoffFailedChecks(db, { since: toMs - 7 * DAY_MS });
  const kinds = Object.keys(HANDOFF_CONV_LABELS);
  const ph = kinds.map(() => '?').join(',');
  const convTotal = db.prepare(`SELECT count(*) AS n FROM timeline WHERE kind IN (${ph})`).get(...kinds).n;
  const byTitle = new Map((structured.sections || []).map(sec => [sec.title, sec.items || []]));

  const mapTasks = (byTitle.get('Tasks') || []).map(text => {
    const match = /^- ([^\s|]+)\s*\|/.exec(text);
    return { kind: 'task', taskId: match ? match[1] : null, text };
  });
  const mapIssues = (byTitle.get('Open issues and failed checks') || []).map((text, idx) => (
    idx < bugs.length ? { kind: 'bug', bug: bugs[idx], text } : { kind: 'check', check: checks[idx - bugs.length], text }
  ));
  const taskTotal = Object.values(board.counts || {}).reduce((sum, n) => sum + n, 0);
  const candidates = [
    { title: 'Owner rules', total: rules.length, items: (byTitle.get('Owner rules') || []).map(text => ({ kind: 'rule', text })) },
    { title: 'Tasks', total: taskTotal, items: mapTasks },
    { title: 'Open issues and failed checks', total: bugsTotal + checksTotal, items: mapIssues },
    { title: 'Recent conversation', total: convTotal, items: (byTitle.get('Recent conversation') || []).map(text => ({ kind: 'conversation', text })) },
  ];
  return {
    bytes: rendered.bytes || 0,
    sections: candidates.filter(s => s.total > 0),
  };
}

function scoreHandoffVariant(variant, invCtx, pathChecker, lowSampleThreshold) {
  const breakdown = { stale_waiting_tasks: 0, placeholder_bugs: 0, superseded_failed_checks: 0, missing_file_items: 0 };
  const seenCheckIds = new Set();
  const seenCheckCmds = new Set();
  let totalItems = 0;
  let invalidItems = 0;
  let omittedSections = 0;
  let droppedSections = 0;
  const sections = [];

  for (const sec of variant.sections) {
    const shown = sec.items.length;
    const dropped = sec.total > 0 && shown === 0;
    if (dropped) droppedSections++;
    if (sec.total > shown) omittedSections++;
    sections.push({ title: sec.title, shown, total: sec.total, dropped });

    for (const item of sec.items) {
      totalItems++;
      const staleWaiting = item.kind === 'task' && item.taskId != null && invCtx.staleWaitingTaskIds.has(item.taskId);
      const placeholderBug = item.kind === 'bug' && isPlaceholderBugRow(item.bug, invCtx);
      let supersededCheck = false;
      if (item.kind === 'check' && item.check) {
        const dup = seenCheckIds.has(item.check.id) || (item.check.source !== 'ci_github' && seenCheckCmds.has(item.check.command));
        supersededCheck = dup || !invCtx.validFailedCheckIds.has(item.check.id);
        seenCheckIds.add(item.check.id);
        if (item.check.command) seenCheckCmds.add(item.check.command);
      }
      const missingFile = hasMissingPath(item.text, null, pathChecker);
      if (staleWaiting) breakdown.stale_waiting_tasks++;
      if (placeholderBug) breakdown.placeholder_bugs++;
      if (supersededCheck) breakdown.superseded_failed_checks++;
      if (missingFile) breakdown.missing_file_items++;
      if (staleWaiting || placeholderBug || supersededCheck || missingFile) invalidItems++;
    }
  }
  const validItems = totalItems - invalidItems;
  return {
    handoff_bytes: variant.bytes,
    total_items: totalItems,
    valid_items: validItems,
    invalid_items: invalidItems,
    valid_item_rate: roundRate(validItems, totalItems),
    low_sample: totalItems < lowSampleThreshold,
    invalid_breakdown: breakdown,
    omitted_sections_count: omittedSections,
    dropped_sections_count: droppedSections,
    sections,
  };
}

function scoreLeadProjectContext(db, reader, toMs, folderLabel, invCtx, pathChecker, lowSampleThreshold) {
  const ctx = ownerInputs.readLeadProjectContext(db, reader, { folderLabel });
  if (!ctx?.available) return null;
  const { bugs } = memoryQuery.handoffOpenBugs(db);
  const { checks } = memoryQuery.handoffFailedChecks(db, { since: toMs - 7 * DAY_MS });
  const rawBytes = memoryDb.bytes(ctx.header + ctx.sections.map(s => (s.items.length ? s.head + s.items.join('') : '')).join('\n'));
  const mapped = ctx.sections.filter(s => s.total > 0).map(sec => ({
    title: sec.title,
    total: sec.total,
    items: sec.items.map((text, idx) => {
      if (sec.title === 'Tasks') {
        const m = /^- ([^\s|]+)\s*\|/.exec(text);
        return { kind: 'task', taskId: m ? m[1] : null, text };
      }
      if (sec.title === 'Open issues') return { kind: 'bug', bug: bugs[idx], text };
      if (sec.title === 'Failed checks') return { kind: 'check', check: checks[idx], text };
      return { kind: 'rule', text };
    }),
  }));
  return scoreHandoffVariant({ bytes: rawBytes, sections: mapped }, invCtx, pathChecker, lowSampleThreshold);
}

function computeHandoffQuality(db, toMs, invCtx, pathChecker, lowSampleThreshold, folderLabel) {
  const supported = hasTable(db, 'rules') && hasTable(db, 'tasks') && hasTable(db, 'bugs')
    && hasTable(db, 'checks') && hasTable(db, 'timeline')
    && hasColumn(db, 'bugs', 'supersedes_id') && hasColumn(db, 'checks', 'ci_job_name');
  if (!supported) {
    return { available: false, reason: 'minimal_schema', source: 'workspace' };
  }
  const reader = memoryQuery.createMemoryReader(db);
  return withClock(toMs, () => {
    const raw = scoreHandoffVariant(buildRawHandoffVariant(db, reader, toMs, folderLabel), invCtx, pathChecker, lowSampleThreshold);
    const filtered = scoreHandoffVariant(buildFilteredHandoffVariant(db, reader, toMs, folderLabel), invCtx, pathChecker, lowSampleThreshold);
    const leadProject = scoreLeadProjectContext(db, reader, toMs, folderLabel, invCtx, pathChecker, lowSampleThreshold);
    return {
      available: true,
      source: 'workspace (electron/features/memory/query.cjs + owner-inputs.cjs)',
      unfiltered_raw: raw,
      workspace_filtered: filtered,
      lead_project_context: leadProject,
      delta_filter_effect: {
        bytes_saved: raw.handoff_bytes - filtered.handoff_bytes,
        invalid_items_removed: raw.invalid_items - filtered.invalid_items,
        valid_item_rate_delta: raw.valid_item_rate != null && filtered.valid_item_rate != null
          ? Math.round((filtered.valid_item_rate - raw.valid_item_rate) * 10000) / 10000 : null,
      },
    };
  });
}

const BRIEF_STALE_PATH_HINT = ' (路径已失效)';
const BRIEF_DIGEST_KINDS = ['topic_summary', 'module_hotspot', 'issue_cluster'];
const BRIEF_DIGEST_PRIORITY = { topic_summary: 3, module_hotspot: 2, issue_cluster: 1 };
const BRIEF_FILTER_ANNOTATIONS = {
  check: ['duplicate_of', 'superseded'],
  bug: ['duplicate_of', 'superseded', 'placeholder_bug'],
  change: ['duplicate_of', 'superseded'],
  timeline: ['duplicate_of', 'superseded'],
};

function fitBriefItems(items, separator, limit) {
  let used = 0, count = 0;
  for (const item of items) {
    const size = memoryDb.bytes(item) + (count ? memoryDb.bytes(separator) : 0);
    if (used + size > limit) break;
    used += size;
    count++;
  }
  return items.slice(0, count);
}

function buildBriefSection(title, entries, limit) {
  const head = '## ' + title + '\n';
  const bodyLimit = limit - memoryDb.bytes(head);
  if (bodyLimit <= 0) return null;
  let used = 0, count = 0;
  for (const entry of entries) {
    const size = memoryDb.bytes(entry.text) + (count ? 1 : 0);
    if (used + size > bodyLimit) break;
    used += size;
    count++;
  }
  if (!count) return null;
  const items = entries.slice(0, count);
  return { title, items, markdown: head + items.map(item => item.text).join('\n') };
}

function briefFlatTitle(value, limit) {
  return memoryDb.prefixBytes(String(value).replace(/[\r\n]+/g, ' '), limit);
}

function hasActiveBriefAnnotation(db, entityType, kinds) {
  if (!kinds.length || !hasTable(db, 'memory_annotations')) return false;
  const marks = kinds.map(() => '?').join(',');
  return Boolean(db.prepare(
    `SELECT 1 FROM memory_annotations WHERE entity_type=? AND annotation_kind IN (${marks}) AND status='active' LIMIT 1`,
  ).get(entityType, ...kinds));
}

function activeBriefAnnotations(reader, entityType, ids, kinds) {
  const result = new Map();
  if (!ids.length || !kinds.length || typeof reader?.readAnnotations !== 'function') return result;
  const map = reader.readAnnotations(entityType, ids, kinds);
  if (!(map instanceof Map)) return result;
  for (const [id, kindMap] of map) {
    const active = new Set();
    for (const [kind, row] of kindMap) if (row.status === 'active') active.add(kind);
    if (active.size) result.set(id, active);
  }
  return result;
}

function formatBriefExtractionLine(item, maxBytes) {
  const flat = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const summary = flat(item.summary), quote = flat(item.verbatim_quote);
  if (!summary && !quote) return '';
  const prefix = item.authority === 'owner_said' ? '- [Owner] ' : '- [Fact] ';
  const prefixBytes = memoryDb.bytes(prefix);
  if (summary && quote) {
    const sep = ' — 「', close = '」';
    const room = maxBytes - prefixBytes - memoryDb.bytes(sep + close);
    if (room < 12) {
      const fallback = maxBytes - prefixBytes;
      return fallback >= 8 ? prefix + clipText(summary, fallback) : '';
    }
    const summaryBytes = memoryDb.bytes(summary), quoteBytes = memoryDb.bytes(quote);
    let summaryMax = Math.floor(room * 0.55), quoteMax = room - summaryMax;
    if (summaryBytes < summaryMax) quoteMax += summaryMax - summaryBytes;
    else if (quoteBytes < quoteMax) summaryMax += quoteMax - quoteBytes;
    return prefix + clipText(summary, summaryMax) + sep + clipText(quote, quoteMax) + close;
  }
  const room = maxBytes - prefixBytes;
  if (summary) return room >= 8 ? prefix + clipText(summary, room) : '';
  return room >= 10 ? prefix + '「' + clipText(quote, room - 6) + '」' : '';
}

function buildBriefExtractionsSection(reader, { seat, files, brief, small }, limit) {
  if (typeof reader?.listRelevantExtractions !== 'function') return null;
  const heading = 'Relevant owner notes & project facts';
  const sectionLimit = Math.min(small ? 320 : 700, limit);
  const bodyLimit = sectionLimit - memoryDb.bytes('## ' + heading + '\n');
  if (bodyLimit < 24) return null;
  const rows = reader.listRelevantExtractions({
    seat, files, brief, limit: small ? 2 : 12, ...(small ? { authority: 'owner_said' } : {}),
  });
  if (!Array.isArray(rows) || !rows.length) return null;
  const owner = [], facts = [];
  const ownerMax = small ? 2 : 3, factMax = small ? 0 : 2;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.authority === 'owner_said' && owner.length < ownerMax) owner.push(row);
    else if (!small && row.category === 'project_fact' && facts.length < factMax) facts.push(row);
    if (owner.length >= ownerMax && facts.length >= factMax) break;
  }
  const picked = [...owner, ...facts];
  if (!picked.length) return null;
  const perLine = Math.min(
    small ? 220 : 240,
    Math.max(72, Math.floor((bodyLimit - (picked.length - 1)) / picked.length)),
    bodyLimit,
  );
  const entries = picked
    .map(item => ({ kind: 'extraction', text: formatBriefExtractionLine(item, perLine) }))
    .filter(entry => entry.text);
  return buildBriefSection(heading, entries, sectionLimit);
}

function buildBriefTaskBoardSection(db, taskId) {
  const excludeStale = hasTable(db, 'memory_annotations')
    ? " AND NOT EXISTS (SELECT 1 FROM memory_annotations a WHERE a.entity_type='task' AND a.entity_id=t.id"
      + " AND a.annotation_kind IN ('stale_waiting','settled_task') AND a.status='active')"
    : '';
  const active = db.prepare("SELECT id,seat,status,title,coalesce((SELECT r.allow_globs_json FROM runs r WHERE r.task_id=t.id AND r.ended_at IS NULL "
    + "ORDER BY r.started_at DESC,r.rowid DESC LIMIT 1),t.allow_globs_json) AS scope FROM tasks t "
    + "WHERE id<>? AND archived=0 AND status IN ('planned','queued','running','waiting','blocked','changes_requested','handed_back')"
    + excludeStale + ' ORDER BY updated_at DESC,id DESC LIMIT 12').all(taskId);
  if (!active.length) return null;
  const entries = active.map(({ id, seat, status, title, scope }) => ({
    kind: 'task',
    taskId: id,
    status,
    text: '- ' + id + ' | ' + (seat ?? 'unassigned') + ' | ' + status + ' | '
      + fitBriefItems(parseJson(scope, []), ', ', 110).join(', ') + ' | ' + memoryDb.prefixBytes(title.replace(/\s+/g, ' '), 125),
  }));
  return buildBriefSection('Project tasks', entries, 1010);
}

function buildBriefHistoryEntries(db, reader, files, brief, taskId, limit) {
  const target = files.find(file => !/[*?]/.test(file));
  const changeAnnotated = target && hasActiveBriefAnnotation(db, 'change', BRIEF_FILTER_ANNOTATIONS.change);
  const rawHistory = target
    ? reader.fileHistory?.({ path: target, limit: Math.min(3, limit) + (changeAnnotated ? 4 : 0), include_checks: false, include_bugs: false })?.entries ?? []
    : [];
  const changeFlags = changeAnnotated ? activeBriefAnnotations(reader, 'change', rawHistory.map(row => row.change_id), BRIEF_FILTER_ANNOTATIONS.change) : null;
  const history = (changeFlags ? rawHistory.filter(row => !changeFlags.has(row.change_id)) : rawHistory).slice(0, Math.min(3, limit));
  if (history.length) return history.map(row => ({ kind: 'history', text: '- ' + target + ' | ' + memoryDb.prefixBytes(row.commit_subject ?? row.change_kind, 120) }));
  if (limit < 4) return [];
  const query = brief.match(/[\p{L}\d_.-]{3,}/gu)?.slice(0, 2).join(' ');
  const searchAnnotated = hasTable(db, 'memory_annotations') && (
    hasActiveBriefAnnotation(db, 'timeline', [...BRIEF_FILTER_ANNOTATIONS.timeline, 'stale_path'])
    || hasActiveBriefAnnotation(db, 'bug', [...BRIEF_FILTER_ANNOTATIONS.bug, 'stale_path'])
    || hasActiveBriefAnnotation(db, 'change', BRIEF_FILTER_ANNOTATIONS.change)
  );
  const rawMatches = query ? reader.search?.({ query, kinds: ['change', 'bug', 'timeline'], limit: searchAnnotated ? 6 : 2 })?.items ?? [] : [];
  const flags = new Map();
  if (searchAnnotated && rawMatches.length) {
    for (const type of ['change', 'bug', 'timeline']) {
      const ids = rawMatches.filter(item => item.entity_type === type).map(item => item.entity_id);
      if (!ids.length) continue;
      for (const [id, set] of activeBriefAnnotations(reader, type, ids, [...BRIEF_FILTER_ANNOTATIONS[type], 'stale_path'])) flags.set(type + ':' + id, set);
    }
  }
  const filtered = rawMatches.filter(item => {
    if (item.task_id === taskId) return false;
    const set = flags.get(item.entity_type + ':' + item.entity_id);
    return !set || !BRIEF_FILTER_ANNOTATIONS[item.entity_type]?.some(kind => set.has(kind));
  }).slice(0, 2);
  return filtered.map(item => {
    const stalePath = flags.get(item.entity_type + ':' + item.entity_id)?.has('stale_path');
    return {
      kind: 'history',
      timelineId: item.entity_type === 'timeline' ? item.entity_id : null,
      text: '- ' + memoryDb.prefixBytes(item.title, 120) + ' | ' + memoryDb.prefixBytes(item.snippet, stalePath ? 100 : 120) + (stalePath ? BRIEF_STALE_PATH_HINT : ''),
    };
  });
}

function buildBriefRelatedSection(db, reader, { taskId, files, brief, small }, limit) {
  const count = small ? 1 : 2;
  const checkAnnotated = hasActiveBriefAnnotation(db, 'check', BRIEF_FILTER_ANNOTATIONS.check);
  const rawFailures = reader.recentFailedChecks?.({ task_id: taskId, files, limit: checkAnnotated ? count + 6 : count, code_fingerprint: null })?.checks ?? [];
  const checkFlags = checkAnnotated ? activeBriefAnnotations(reader, 'check', rawFailures.map(item => item.id), BRIEF_FILTER_ANNOTATIONS.check) : null;
  const failures = checkFlags ? rawFailures.filter(item => !checkFlags.has(item.id)).slice(0, count) : rawFailures;

  const bugAnnotated = hasActiveBriefAnnotation(db, 'bug', BRIEF_FILTER_ANNOTATIONS.bug);
  const rawBugs = reader.protectedBugs?.({ files, limit: bugAnnotated ? count + 6 : count })?.bugs ?? [];
  const bugFlags = bugAnnotated ? activeBriefAnnotations(reader, 'bug', rawBugs.map(item => item.id), BRIEF_FILTER_ANNOTATIONS.bug) : null;
  const bugs = bugFlags ? rawBugs.filter(item => !bugFlags.has(item.id)).slice(0, count) : rawBugs;

  const seenText = new Set();
  const baseEntries = [];
  for (const item of failures) {
    const text = memoryQuery.formatBriefFailure(item);
    if (!seenText.has(text)) { seenText.add(text); baseEntries.push({ kind: 'check', checkId: item.id, command: item.command, text }); }
  }
  for (const bug of bugs) {
    const text = '- Fixed issue ' + memoryDb.prefixBytes(bug.title, 110) + ' | ' + memoryDb.prefixBytes(bug.protections.map(p => p.command).join(', '), 140);
    if (!seenText.has(text)) { seenText.add(text); baseEntries.push({ kind: 'bug', bugTitle: bug.title, text }); }
  }
  const digestCap = small ? (baseEntries.length < 2 ? 1 : 0) : Math.min(3, Math.max(0, 5 - baseEntries.length));
  const rawDigests = digestCap > 0 && files.length && typeof reader.listActiveDigests === 'function'
    ? (reader.listActiveDigests({ kinds: BRIEF_DIGEST_KINDS, paths: files, limit: Math.max(digestCap * 3, 9) }) || [])
    : [];
  const digests = [...rawDigests]
    .sort((a, b) => (BRIEF_DIGEST_PRIORITY[b.kind] ?? 0) - (BRIEF_DIGEST_PRIORITY[a.kind] ?? 0) || b.updated_at - a.updated_at)
    .slice(0, digestCap)
    .map(digest => {
      const flatBody = String(digest.body ?? '').replace(/\r?\n+/g, '; ').replace(/\s+/g, ' ').trim();
      const prefix = digest.kind === 'topic_summary' ? 'Topic' : digest.kind === 'module_hotspot' ? 'Module hotspot' : 'Issue cluster';
      const title = digest.kind === 'module_hotspot' ? digest.title.replace(/^Module hotspot:\s*/i, '') : digest.title;
      return { kind: 'digest', text: `- ${prefix} ${briefFlatTitle(title, 100)} | ${memoryDb.prefixBytes(flatBody, 140)}` };
    });
  const slotsLeft = 5 - baseEntries.length - digests.length;
  const history = !small && digests.length < 3 && slotsLeft > 0 ? buildBriefHistoryEntries(db, reader, files, brief, taskId, slotsLeft) : [];
  const section = buildBriefSection('Related checks and fixes', [...baseEntries, ...digests, ...history], Math.min(small ? 530 : 1010, limit));
  const exclude = section ? section.items.filter(item => item.timelineId).map(item => item.timelineId) : [];
  return { section, exclude };
}

function buildBriefFindingsSection(db, exclude, maxBytes) {
  const head = '## Recent role findings\n';
  const annotated = hasActiveBriefAnnotation(db, 'timeline', ['duplicate_of', 'superseded', 'stale_path']);
  const rows = annotated
    ? db.prepare(`SELECT t.id,t.body,EXISTS(SELECT 1 FROM memory_annotations a WHERE a.entity_type='timeline' AND a.entity_id=t.id
        AND a.annotation_kind='stale_path' AND a.status='active') AS stale_path
      FROM timeline t WHERE t.kind='role_finding' AND length(trim(t.body))>0
        AND NOT EXISTS(SELECT 1 FROM memory_annotations a WHERE a.entity_type='timeline' AND a.entity_id=t.id
          AND a.annotation_kind IN ('duplicate_of','superseded') AND a.status='active')
      ORDER BY t.occurred_at DESC,t.seq DESC LIMIT 6`).all().filter(row => !exclude.includes(row.id)).slice(0, 2)
    : db.prepare("SELECT id,body FROM timeline WHERE kind='role_finding' AND length(trim(body))>0 ORDER BY occurred_at DESC,seq DESC LIMIT 2")
      .all().filter(row => !exclude.includes(row.id));
  if (!rows.length) return null;
  const perLine = Math.min(360, Math.floor((maxBytes - memoryDb.bytes(head)) / rows.length) - 3);
  if (perLine < 8) return null;
  const hintBytes = memoryDb.bytes(BRIEF_STALE_PATH_HINT);
  const items = rows.map(row => {
    const flat = row.body.replace(/\s+/g, ' ').trim();
    const withHint = Boolean(row.stale_path) && perLine > hintBytes + 8;
    return { kind: 'finding', text: '- ' + clipText(flat, withHint ? perLine - hintBytes : perLine) + (withHint ? BRIEF_STALE_PATH_HINT : '') };
  });
  return { title: 'Recent role findings', items, markdown: head + items.map(item => item.text).join('\n') };
}

function buildBriefSections(db, reader, { runId, taskId, allow, small, briefText }) {
  const task = reader.getMyTask({ runId, taskId });
  if (!task || task.available === false) return [];
  const budget = small ? 1536 : 4096;
  const files = [...allow, ...(briefText.match(/[\p{L}\d_.-]+(?:\/[\p{L}\d_.-]+)+/gu) ?? [])];
  const footer = 'Use my_task, task_board, memory_search, file_history or check_result for details.';
  const scope = fitBriefItems(allow, ', ', 210).join(', ');
  const taskEntries = [
    { kind: 'your_task', text: `- ${task.task_id} | ${task.status} | ${briefFlatTitle(task.title, 175)}` },
    { kind: 'your_task', text: '- Allowed files ' + (allow.length ? scope || '(see my_task)' : '(no file changes)') },
    ...(task.parent_task_id ? [{ kind: 'your_task', text: '- Parent task ' + task.parent_task_id }] : []),
    ...task.depends_on.map(dep => ({
      kind: 'your_task',
      text: `- Depends on ${dep.id} | ${dep.status} | ${dep.latest_commit ?? 'commit unknown'} | ${briefFlatTitle(dep.title, 100)}`,
    })),
  ];
  const rules = reader.listActiveRules(files);
  const ruleLimit = small ? 640 : 1450;
  const ruleBodyLimit = ruleLimit - memoryDb.bytes('## Owner rules\n');
  const ruleEntries = Array.isArray(rules) ? rules.map(rule => ({
    kind: 'rule',
    text: memoryDb.prefixBytes('- ' + briefFlatTitle(rule.title, 150) + ': ' + memoryDb.prefixBytes(rule.body, 650), ruleBodyLimit).trimEnd(),
  })) : [];
  const sections = [
    buildBriefSection('Your task', taskEntries, small ? 510 : 1040),
    buildBriefSection('Owner rules', ruleEntries, ruleLimit),
    !small && buildBriefTaskBoardSection(db, taskId),
  ].filter(Boolean);
  const remaining = () => budget - memoryDb.bytes([...sections.map(sec => sec.markdown), '', footer].join('\n\n'));
  const related = buildBriefRelatedSection(db, reader, { taskId, files, brief: briefText, small }, remaining());
  if (related.section) sections.push(related.section);
  const findings = buildBriefFindingsSection(db, related.exclude, remaining());
  if (findings) sections.push(findings);
  const seat = task.run?.seat ?? task.seat ?? null;
  const extractions = buildBriefExtractionsSection(reader, { seat, files, brief: briefText, small }, remaining());
  if (extractions) {
    const insertAt = sections.findIndex(sec => sec.title !== 'Your task' && sec.title !== 'Owner rules');
    sections.splice(insertAt === -1 ? sections.length : insertAt, 0, extractions);
  }
  return sections;
}

function scoreBriefSections(sections, invCtx, pathChecker) {
  const counts = { total: 0, invalid: 0, dup: 0, invalidOrDup: 0 };
  const breakdown = { stale_waiting: 0, superseded_check: 0, placeholder_or_empty: 0, missing_file: 0, duplicate: 0 };
  if (!sections?.length) return { counts, breakdown };
  const seenLines = new Set();
  const seenBodies = new Set();
  const seenTaskIds = new Set();

  for (const sec of sections) {
    for (const item of sec.items) {
      const rawLine = item.text;
      if (!rawLine || !rawLine.startsWith('- ')) continue;
      counts.total++;
      const norm = rawLine.trim().replace(/\s+/g, ' ');
      const body = norm.slice(2).trim();
      const isTask = sec.title === 'Project tasks' && item.kind === 'task';
      const isDup = seenLines.has(norm)
        || (isTask && item.taskId != null && seenTaskIds.has(item.taskId))
        || ((sec.title === 'Related checks and fixes' || sec.title === 'Recent role findings') && body.length > 0 && seenBodies.has(body));
      seenLines.add(norm);
      if (body) seenBodies.add(body);
      if (isTask && item.taskId != null) seenTaskIds.add(item.taskId);

      const staleWaiting = Boolean(isTask && item.status === 'waiting' && invCtx.staleWaitingTaskIds.has(item.taskId));
      const supersededCheck = item.kind === 'check' && !invCtx.validFailedCommands.has(item.command);
      const placeholderEmpty = !body || /^-\s+\|/.test(rawLine)
        || (item.kind === 'bug' && HANDOFF_PLACEHOLDER_BUGS.has(String(item.bugTitle ?? '').trim().toLowerCase()));
      const checkPaths = sec.title !== 'Your task' && !(isTask && item.status === 'running');
      const missingFile = checkPaths && hasMissingPath(rawLine, null, pathChecker);

      const isInvalid = staleWaiting || supersededCheck || placeholderEmpty || missingFile;
      if (staleWaiting) breakdown.stale_waiting++;
      if (supersededCheck) breakdown.superseded_check++;
      if (placeholderEmpty) breakdown.placeholder_or_empty++;
      if (missingFile) breakdown.missing_file++;
      if (isDup) breakdown.duplicate++;
      if (isInvalid) counts.invalid++;
      if (isDup) counts.dup++;
      if (isInvalid || isDup) counts.invalidOrDup++;
    }
  }
  return { counts, breakdown };
}

function computeBriefQuality(db, fromMs, toMs, invCtx, pathChecker, lowSampleThreshold) {
  const supported = hasTable(db, 'rules') && hasTable(db, 'bug_protections') && hasTable(db, 'change_tasks')
    && hasTable(db, 'check_files') && hasTable(db, 'bug_files')
    && hasColumn(db, 'runs', 'brief_text') && hasColumn(db, 'runs', 'small');
  if (!supported) {
    return { available: false, reason: 'minimal_schema', source: 'workspace' };
  }
  const rows = db.prepare(`
    WITH latest AS (
      SELECT r.id AS run_id, r.task_id, r.allow_globs_json, r.small, r.brief_text,
             t.title, t.description, coalesce(r.started_at, r.confirmed_at, r.ended_at) AS at,
             row_number() OVER (PARTITION BY r.task_id ORDER BY coalesce(r.started_at, r.confirmed_at, r.ended_at) DESC, r.id DESC) AS rn
      FROM runs r JOIN tasks t ON t.id = r.task_id
      WHERE coalesce(r.started_at, r.confirmed_at, r.ended_at) BETWEEN ? AND ?
    )
    SELECT run_id, task_id, allow_globs_json, small, brief_text, title, description
    FROM latest WHERE rn = 1 ORDER BY at DESC, run_id DESC LIMIT ?
  `).all(fromMs, toMs, BRIEF_SAMPLE_LIMIT);

  const reader = memoryQuery.createMemoryReader(db);
  const memory = { db, reader };
  const byteList = [];
  const totals = { total: 0, invalid: 0, dup: 0, invalidOrDup: 0 };
  const breakdown = { stale_waiting: 0, superseded_check: 0, placeholder_or_empty: 0, missing_file: 0, duplicate: 0 };

  withClock(toMs, () => {
    for (const row of rows) {
      const allow = parseJson(row.allow_globs_json, []);
      const briefText = row.brief_text || row.description || row.title || '';
      const briefBuf = Buffer.from(briefText, 'utf8');
      const md = dispatchMemory.dispatchMemoryContext(
        memory, row.run_id, row.task_id, { allow, small: row.small === 1 }, briefBuf, () => {}, null,
      );
      byteList.push(Buffer.byteLength(md, 'utf8'));
      const sections = buildBriefSections(db, reader, {
        runId: row.run_id, taskId: row.task_id, allow, small: row.small === 1, briefText,
      });
      const scored = scoreBriefSections(sections, invCtx, pathChecker);
      totals.total += scored.counts.total;
      totals.invalid += scored.counts.invalid;
      totals.dup += scored.counts.dup;
      totals.invalidOrDup += scored.counts.invalidOrDup;
      for (const key of Object.keys(breakdown)) breakdown[key] += scored.breakdown[key];
    }
  });
  const n = rows.length;
  return {
    available: true,
    source: 'workspace (electron/features/agents/dispatch-memory.cjs)',
    n,
    low_sample: n < lowSampleThreshold,
    bytes: {
      n,
      median: percentile(byteList, 50),
      p90: percentile(byteList, 90),
      min: byteList.length ? Math.min(...byteList) : null,
      max: byteList.length ? Math.max(...byteList) : null,
      low_sample: n < lowSampleThreshold,
    },
    invalid_or_dup_lines_avg: n ? round2(totals.invalidOrDup / n) : null,
    invalid_lines_avg: n ? round2(totals.invalid / n) : null,
    dup_lines_avg: n ? round2(totals.dup / n) : null,
    total_lines_avg: n ? round2(totals.total / n) : null,
    invalid_or_dup_breakdown: breakdown,
    digest_hit_rate: null,
  };
}

function extractTaskTopicTerms(tasks) {
  const docFreq = new Map();
  const add = (term, id) => {
    if (!docFreq.has(term)) docFreq.set(term, new Set());
    docFreq.get(term).add(id);
  };
  for (const task of tasks) {
    const cleaned = String(task.title || '')
      .replace(/^[（(](?:接着做|重新开始|放开范围[^）)]*|继续做|补派)[）)]\s*/, '')
      .replace(/\b\d+\.\d+\.\d+(?:-[a-z0-9.]+)?\b/gi, ' ')
      .replace(/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]+/g, ' ');
    for (const w of cleaned.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) || []) {
      if (!EN_TOPIC_STOP.has(w) && !/^\d+$/.test(w)) add(w, task.id);
    }
    for (const chunk of cleaned.split(/[^\u4e00-\u9fff]+/).filter(Boolean)) {
      for (let part of chunk.split(ZH_SPLIT_RE).filter(s => s.length >= 2)) {
        while (part.length > 2 && ZH_TOPIC_STOP.has(part.slice(0, 2))) part = part.slice(2);
        while (part.length > 2 && ZH_TOPIC_STOP.has(part.slice(-2))) part = part.slice(0, -2);
        if (part.length < 2) continue;
        if (part.length <= 5 && !ZH_TOPIC_STOP.has(part)) add(part, task.id);
        if (part.length > 2) {
          for (let len = 2; len <= Math.min(4, part.length); len++) {
            for (let i = 0; i <= part.length - len; i++) {
              const sub = part.slice(i, i + len);
              if (!ZH_TOPIC_STOP.has(sub)) add(sub, task.id);
            }
          }
        }
      }
    }
  }
  const cands = [...docFreq.entries()]
    .filter(([, ids]) => ids.size >= TOPIC_MIN_TASKS)
    .map(([term, ids]) => ({ term, count: ids.size, ids }));
  const overlapRatio = (a, b, denom) => {
    let ov = 0;
    for (const id of a.ids) if (b.ids.has(id)) ov++;
    return ov / denom;
  };
  const kept = cands.filter(c => !cands.some(o => o.term.length > c.term.length && o.term.includes(c.term) && overlapRatio(c, o, c.ids.size) >= 0.6));
  kept.sort((a, b) => b.count - a.count || b.term.length - a.term.length || a.term.localeCompare(b.term));
  const selected = [];
  for (const cand of kept) {
    const dup = selected.some(s => (s.term.includes(cand.term) || cand.term.includes(s.term))
      && overlapRatio(cand, s, Math.min(cand.ids.size, s.ids.size)) >= 0.6);
    if (!dup) selected.push(cand);
    if (selected.length >= TOPIC_SAMPLE_LIMIT) break;
  }
  return selected.map(({ term, count }) => ({ term, task_count: count }));
}

function countSearchScatter(db, term) {
  const terms = String(term).trim().split(/\s+/).filter(Boolean);
  const fts = terms.length > 0 && terms.every(t => [...t].length >= 3);
  if (fts) {
    const match = terms.map(t => `"${t.replaceAll('"', '""')}"`).join(' AND ');
    return db.prepare('SELECT count(*) AS n FROM search_index WHERE search_index MATCH ?').get(match).n;
  }
  const where = [];
  const values = [];
  for (const t of terms) {
    const pat = '%' + t.replace(/[\\%_]/g, '\\$&') + '%';
    where.push("(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR paths LIKE ? ESCAPE '\\')");
    values.push(pat, pat, pat);
  }
  return db.prepare(`SELECT count(*) AS n FROM search_keys WHERE ${where.join(' AND ')}`).get(...values).n;
}

function isSearchItemStale(db, item, invCtx) {
  if (invCtx.activeNegativeAnnotations.has(`${item.entity_type}:${item.entity_id}`)) return true;
  if (item.entity_type === 'task') {
    return invCtx.staleWaitingTaskIds.has(item.entity_id) || invCtx.archivedTaskIds.has(item.entity_id);
  }
  if (item.entity_type === 'bug') {
    const row = db.prepare('SELECT id, title, description FROM bugs WHERE id=?').get(item.entity_id);
    return isPlaceholderBugRow(row, invCtx);
  }
  if (item.entity_type === 'check') {
    const row = db.prepare('SELECT id, status FROM checks WHERE id=?').get(item.entity_id);
    return Boolean(row && (row.status === 'fail' || row.status === 'error') && !invCtx.validFailedCheckIds.has(row.id));
  }
  if (item.entity_type === 'timeline') {
    if (invCtx.supersededTimelineIds.has(item.entity_id)) return true;
    const row = db.prepare('SELECT body FROM timeline WHERE id=?').get(item.entity_id);
    return Boolean(row && !String(row.body ?? '').trim());
  }
  if (item.entity_type === 'rule' && hasTable(db, 'rules')) {
    const row = db.prepare('SELECT status FROM rules WHERE id=?').get(item.entity_id);
    return Boolean(row && (row.status === 'superseded' || row.status === 'revoked'));
  }
  return false;
}

function computeSearchQuality(db, fromMs, toMs, invCtx, pathChecker, lowSampleThreshold) {
  if (!hasTable(db, 'search_keys') || !hasTable(db, 'search_index')) {
    return { available: false, reason: 'minimal_schema', source: 'workspace' };
  }
  const tasks = db.prepare('SELECT id, title FROM tasks WHERE coalesce(created_at, updated_at) BETWEEN ? AND ?').all(fromMs, toMs);
  const topics = extractTaskTopicTerms(tasks);
  const reader = memoryQuery.createMemoryReader(db);
  const scatters = [];
  let evalItems = 0;
  let validItems = 0;
  let digestHits = 0;
  let hasDigestField = false;
  const breakdown = { missing_file: 0, stale_or_expired: 0, duplicate: 0 };
  const details = [];

  for (const tp of topics) {
    const res = reader.search({ query: tp.term, limit: 10 });
    const scatter = countSearchScatter(db, tp.term);
    scatters.push(scatter);
    if (Array.isArray(res.digests)) {
      hasDigestField = true;
      if (res.digests.length > 0) digestHits++;
    }
    const top3 = (res.items || []).slice(0, 3);
    const seenTaskIds = new Set();
    const seenContent = new Set();
    let topicValid = 0;
    for (const item of top3) {
      evalItems++;
      const contentKey = `${String(item.title || '').trim()}|${String(item.snippet || '').trim()}`;
      const isDup = (item.task_id != null && seenTaskIds.has(item.task_id)) || seenContent.has(contentKey);
      if (item.task_id != null) seenTaskIds.add(item.task_id);
      seenContent.add(contentKey);
      const isMissing = hasMissingPath(`${item.title || ''} ${item.snippet || ''}`, item.paths, pathChecker);
      const isStale = isSearchItemStale(db, item, invCtx);
      if (isMissing) breakdown.missing_file++;
      if (isStale) breakdown.stale_or_expired++;
      if (isDup) breakdown.duplicate++;
      if (!isMissing && !isStale && !isDup) { validItems++; topicValid++; }
    }
    details.push({ term: tp.term, task_count: tp.task_count, mode: res.mode, scatter, top3_n: top3.length, top3_valid: topicValid });
  }
  return {
    available: true,
    source: 'workspace (electron/features/memory/query.cjs)',
    topics_n: topics.length,
    low_sample: topics.length < lowSampleThreshold,
    raw_scatter: {
      n: scatters.length,
      median: percentile(scatters, 50),
      p90: percentile(scatters, 90),
      low_sample: scatters.length < lowSampleThreshold,
    },
    top3: {
      evaluated_items: evalItems,
      valid_items: validItems,
      invalid_items: evalItems - validItems,
      valid_rate: roundRate(validItems, evalItems),
      low_sample: evalItems < lowSampleThreshold,
      invalid_breakdown: breakdown,
    },
    digest_coverage_rate: hasDigestField ? roundRate(digestHits, topics.length) : null,
    topics: details,
  };
}

function loadBugRegressions(db, runIds) {
  const byRun = new Map();
  if (!runIds.length || !hasTable(db, 'bug_regressions') || !hasTable(db, 'bugs')) return byRun;
  const rows = db.prepare(`
    SELECT br.run_id, br.bug_id, b.title FROM bug_regressions br
    LEFT JOIN bugs b ON b.id = br.bug_id
    WHERE br.run_id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(runIds));
  for (const row of rows) {
    if (!byRun.has(row.run_id)) byRun.set(row.run_id, []);
    byRun.get(row.run_id).push(row);
  }
  return byRun;
}

function extractReworkCauses(prev, curr, match, regressionsByRun) {
  const causes = new Map();
  for (const chk of prev.failedChecks) {
    const cmd = String(chk.command || '').trim().replace(/\s+/g, ' ');
    if (cmd) causes.set(`failed_check:${cmd}`, { kind: 'failed_check', signature: `failed_check:${cmd}`, label: cmd });
  }
  const scopePaths = prev.oosFiles.length
    ? prev.oosFiles
    : ((prev.scopeViolated || match.rule === 'scope_or_check_followup') && !prev.failedChecks.length ? match.matchedPaths : []);
  for (const filePath of scopePaths) {
    const norm = String(filePath || '').trim();
    if (norm) causes.set(`scope_violation:${norm}`, { kind: 'scope_violation', signature: `scope_violation:${norm}`, label: norm });
  }
  for (const reg of [...(regressionsByRun.get(prev.id) || []), ...(regressionsByRun.get(curr.id) || [])]) {
    const label = reg.title ? `${reg.title} (${reg.bug_id})` : reg.bug_id;
    causes.set(`bug_regression:${reg.bug_id}`, { kind: 'bug_regression', signature: `bug_regression:${reg.bug_id}`, label });
  }
  return [...causes.values()];
}

function computeRepeatRework(db, allRuns, windowRuns, reworkMatches, lowSampleThreshold) {
  const regressionsByRun = loadBugRegressions(db, allRuns.map(r => r.id));
  const causeBuckets = new Map();
  const unattributedByReason = {};
  let totalReworkRuns = 0;
  let attributedReworkRuns = 0;

  for (const run of windowRuns) {
    const match = reworkMatches.get(run.id);
    if (!match) continue;
    totalReworkRuns++;
    const causes = extractReworkCauses(match.prev, run, match, regressionsByRun);
    if (!causes.length) {
      const reason = match.prev.abnormalEnd ? `abnormal_end:${match.prev.end_reason || 'unknown'}` : match.rule;
      unattributedByReason[reason] = (unattributedByReason[reason] || 0) + 1;
      continue;
    }
    attributedReworkRuns++;
    for (const c of causes) {
      if (!causeBuckets.has(c.signature)) causeBuckets.set(c.signature, { ...c, runIds: new Set() });
      causeBuckets.get(c.signature).runIds.add(run.id);
    }
  }
  const allCauses = [...causeBuckets.values()]
    .map(({ runIds, ...rest }) => ({ ...rest, count: runIds.size, run_ids: [...runIds].sort() }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind) || a.signature.localeCompare(b.signature));
  const repeatCauses = allCauses.filter(c => c.count >= 2);
  const repeatRunIds = new Set();
  const byKind = { failed_check: 0, scope_violation: 0, bug_regression: 0 };
  for (const c of repeatCauses) {
    byKind[c.kind] = (byKind[c.kind] || 0) + c.count;
    for (const id of c.run_ids) repeatRunIds.add(id);
  }
  return {
    total_rework_runs: totalReworkRuns,
    attributed_rework_runs: attributedReworkRuns,
    unattributed_rework_runs: totalReworkRuns - attributedReworkRuns,
    unattributed_by_reason: unattributedByReason,
    repeat_causes_distinct: repeatCauses.length,
    repeat_cause_rework_runs: repeatRunIds.size,
    repeat_cause_occurrences: repeatCauses.reduce((sum, c) => sum + c.count, 0),
    repeat_cause_extra_reworks: repeatCauses.reduce((sum, c) => sum + (c.count - 1), 0),
    by_kind_repeat_occurrences: byKind,
    top_repeat_causes: repeatCauses.slice(0, 5),
    top_all_causes: allCauses.slice(0, 5),
    low_sample: totalReworkRuns < lowSampleThreshold,
    attributed_low_sample: attributedReworkRuns < lowSampleThreshold,
  };
}

function computeConsolidationLag(db, stateMap) {
  const hasTier1Cursors = Object.keys(stateMap).some(k => k.startsWith('tier1.cursor.'));
  if (hasTier1Cursors) {
    let lag = 0;
    const chkCur = Number(parseJson(stateMap['tier1.cursor.checks'], 0)) || 0;
    if (hasTable(db, 'checks')) lag += db.prepare('SELECT count(*) AS n FROM checks WHERE rowid > ?').get(chkCur).n;
    const tlCur = Number(parseJson(stateMap['tier1.cursor.timeline'], 0)) || 0;
    if (hasTable(db, 'timeline')) lag += db.prepare('SELECT count(*) AS n FROM timeline WHERE seq > ?').get(tlCur).n;
    for (const [table, tsExpr, key] of [
      ['bugs', 'updated_at', 'tier1.cursor.bugs'],
      ['tasks', 'updated_at', 'tier1.cursor.tasks'],
      ['runs', 'coalesce(ended_at, started_at, confirmed_at, 0)', 'tier1.cursor.runs'],
    ]) {
      if (!hasTable(db, table)) continue;
      const cur = parseJson(stateMap[key], { at: -1, id: '' });
      const at = Number.isFinite(Number(cur?.at)) ? Number(cur.at) : -1;
      const id = typeof cur?.id === 'string' ? cur.id : '';
      lag += db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${tsExpr} > ? OR (${tsExpr} = ? AND id > ?)`).get(at, at, id).n;
    }
    return lag;
  }
  const sources = [
    ['tasks', 'updated_at'], ['runs', 'coalesce(ended_at, started_at, confirmed_at)'],
    ['changes', 'recorded_at'], ['checks', 'recorded_at'],
    ['bugs', 'updated_at'], ['timeline', 'coalesce(occurred_at, recorded_at)'], ['rules', 'created_at'],
  ];
  const globalWmRaw = stateMap['watermark.tier1'] ?? stateMap.source_watermark ?? stateMap.watermark_at ?? stateMap.tier1_watermark_at;
  const globalWm = globalWmRaw != null && Number.isFinite(Number(globalWmRaw)) ? Number(globalWmRaw) : null;
  let lag = 0;
  for (const [table, tsExpr] of sources) {
    if (!hasTable(db, table)) continue;
    const perRaw = stateMap[`watermark:${table}`] ?? stateMap[`watermark_${table}`] ?? stateMap[`watermark.${table}`];
    const wm = perRaw != null && Number.isFinite(Number(perRaw)) ? Number(perRaw) : globalWm;
    lag += wm != null
      ? db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${tsExpr} > ?`).get(wm).n
      : db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  }
  return lag;
}

function computeConsolidationHealth(db) {
  const present = CONSOLIDATION_TABLES.filter(name => hasTable(db, name));
  if (!present.length) {
    return {
      available: false,
      note: 'Consolidation tables (memory_digests, memory_annotations, consolidation_state) do not exist yet.',
      digests_total: null,
      digests_active: null,
      digests_by_kind: {},
      digests_by_status: {},
      annotations_active_total: null,
      active_annotations_by_kind: {},
      lag_rows: null,
      rule_candidates: { active: 0, promoted: 0, dismissed: 0 },
      state: {},
    };
  }
  const digestsByKind = {};
  const digestsByStatus = {};
  let digestsTotal = 0;
  let digestsActive = 0;
  const ruleCandidates = { active: 0, promoted: 0, dismissed: 0 };
  if (hasTable(db, 'memory_digests')) {
    for (const r of db.prepare('SELECT kind, status, count(*) AS n FROM memory_digests GROUP BY kind, status').all()) {
      digestsTotal += r.n;
      digestsByStatus[r.status] = (digestsByStatus[r.status] || 0) + r.n;
      if (r.status === 'active') {
        digestsActive += r.n;
        digestsByKind[r.kind] = (digestsByKind[r.kind] || 0) + r.n;
      }
      if (r.kind === 'rule_candidate' && Object.hasOwn(ruleCandidates, r.status)) ruleCandidates[r.status] += r.n;
    }
  }
  const activeAnnotationsByKind = {};
  let annotationsActiveTotal = 0;
  if (hasTable(db, 'memory_annotations')) {
    for (const r of db.prepare("SELECT annotation_kind, count(*) AS n FROM memory_annotations WHERE status='active' GROUP BY annotation_kind").all()) {
      activeAnnotationsByKind[r.annotation_kind] = r.n;
      annotationsActiveTotal += r.n;
    }
  }
  const state = {};
  if (hasTable(db, 'consolidation_state')) {
    for (const r of db.prepare('SELECT key, value FROM consolidation_state ORDER BY key ASC').all()) state[r.key] = r.value;
  }
  return {
    available: true,
    note: present.length < CONSOLIDATION_TABLES.length ? `Partial consolidation tables present: ${present.join(', ')}` : null,
    digests_total: digestsTotal,
    digests_active: digestsActive,
    digests_by_kind: digestsByKind,
    digests_by_status: digestsByStatus,
    annotations_active_total: annotationsActiveTotal,
    active_annotations_by_kind: activeAnnotationsByKind,
    lag_rows: computeConsolidationLag(db, state),
    rule_candidates: ruleCandidates,
    state,
  };
}

function normalizeWs(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function safeExcerpt(text, max = 140) {
  return clipText(normalizeWs(scrubText(String(text || '')).text), max);
}

function loadTimelineWindow(db, { fromMs = null, toMs = null, kinds, ownerOnly = false } = {}) {
  if (!hasTable(db, 'timeline')) return [];
  const hasSpeaker = hasColumn(db, 'timeline', 'speaker_kind');
  const hasAgent = hasColumn(db, 'timeline', 'speaker_agent');
  const hasSession = hasColumn(db, 'timeline', 'provider_session_id');
  const hasMeta = hasColumn(db, 'timeline', 'metadata_json');
  const hasSup = hasColumn(db, 'timeline', 'supersedes_id');
  const cols = [
    'seq', 'id', 'kind', 'body', 'coalesce(occurred_at, recorded_at) AS at',
    hasSpeaker ? 'speaker_kind' : 'NULL AS speaker_kind',
    hasAgent ? 'speaker_agent' : 'NULL AS speaker_agent',
    hasSession ? 'provider_session_id' : 'NULL AS provider_session_id',
    hasMeta ? 'metadata_json' : "'{}' AS metadata_json",
  ];
  const where = [];
  const params = [];
  if (kinds?.length) {
    where.push(`kind IN (${kinds.map(() => '?').join(',')})`);
    params.push(...kinds);
  }
  if (ownerOnly && hasSpeaker) where.push("speaker_kind = 'owner'");
  if (fromMs != null) { where.push('coalesce(occurred_at, recorded_at) >= ?'); params.push(fromMs); }
  if (toMs != null) { where.push('coalesce(occurred_at, recorded_at) <= ?'); params.push(toMs); }
  if (hasSup) where.push('NOT EXISTS (SELECT 1 FROM timeline s WHERE s.supersedes_id = timeline.id)');
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return db.prepare(`SELECT ${cols.join(', ')} FROM timeline ${clause} ORDER BY at ASC, seq ASC`).all(...params);
}

function tokenizeOwnerText(text) {
  const cleaned = String(text || '').toLowerCase()
    .replace(URL_RE, ' ')
    .replace(/@[\w\u4e00-\u9fff-]+/g, ' ');
  const tokens = new Set();
  for (const w of cleaned.match(/[a-z0-9_.-]{2,}/g) || []) tokens.add(w);
  const cjk = cleaned.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i < cjk.length - 1; i++) tokens.add(cjk.slice(i, i + 2));
  const coreTokens = new Set();
  for (const t of tokens) {
    if (!CORE_STOP_TOKENS.has(t)) coreTokens.add(t);
  }
  return { tokens, coreTokens, hasDirective: OWNER_DIRECTIVE_RE.test(text || '') };
}

function matchPostSwitchRepeat(afterRow, beforeRows) {
  const a = afterRow._tok;
  if (a.tokens.size < 4) return null;
  let best = null;
  for (const before of beforeRows) {
    const b = before._tok;
    if (b.tokens.size < 4) continue;
    const sim = jaccard(a.tokens, b.tokens);
    let rule = null;
    if (sim >= 0.45) {
      rule = 'high_similarity';
    } else if (a.hasDirective && b.hasDirective && sim >= 0.12 && a.coreTokens.size >= 2 && b.coreTokens.size >= 2) {
      let shared = 0;
      for (const t of a.coreTokens) if (b.coreTokens.has(t)) shared++;
      const overlapMin = shared / Math.min(a.coreTokens.size, b.coreTokens.size);
      if (shared >= 3 || (shared >= 2 && overlapMin >= 0.4 && sim >= 0.2)) {
        rule = 'shared_core_requirement';
      }
    }
    if (!rule) continue;
    const rank = rule === 'high_similarity' ? 1 : 0;
    const better = !best || sim > best.sim || (sim === best.sim && (rank > best.rank || before.at > best.before.at));
    if (better) best = { rule, sim, rank, before };
  }
  return best;
}

function detectTerminalSwitches(rows) {
  const switches = [];
  let prevAgent = null;
  let prevSession = null;
  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    const agent = row.speaker_agent && row.speaker_agent !== 'unknown' ? row.speaker_agent : null;
    const session = row.provider_session_id || null;
    const agentChanged = Boolean(agent && prevAgent && agent !== prevAgent);
    const sessionChanged = Boolean(session && prevSession && session !== prevSession);
    if (agentChanged || sessionChanged) {
      switches.push({
        idx,
        at: row.at,
        from_agent: prevAgent,
        to_agent: agent || prevAgent,
        from_session_id: prevSession,
        to_session_id: session || prevSession,
        trigger: agentChanged ? 'agent_change' : 'session_change',
      });
    }
    if (agent) prevAgent = agent;
    if (session) prevSession = session;
  }
  return switches;
}

function computePostSwitchRepeatOwnerAsk(db, fromMs, toMs, lowSampleThreshold) {
  if (!hasTable(db, 'timeline') || (!hasColumn(db, 'timeline', 'speaker_agent') && !hasColumn(db, 'timeline', 'provider_session_id'))) {
    return { available: false, reason: 'minimal_schema' };
  }
  const hasSpeaker = hasColumn(db, 'timeline', 'speaker_kind');
  const rows = loadTimelineWindow(db, { toMs, kinds: ['owner_ask', 'orchestrator_reply'] });
  const byTerminal = new Map();
  for (const row of rows) {
    const meta = parseJson(row.metadata_json, {});
    const term = meta.terminalId || meta.terminal_id || '(default)';
    if (!byTerminal.has(term)) byTerminal.set(term, []);
    byTerminal.get(term).push(row);
  }
  const switchSummaries = [];
  const examples = [];
  let evaluatedTotal = 0;
  let repeatCount = 0;
  const isOwnerAsk = r => r.kind === 'owner_ask' && (!hasSpeaker || r.speaker_kind === 'owner');
  for (const [terminalId, list] of [...byTerminal.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const switches = detectTerminalSwitches(list);
    for (let s = 0; s < switches.length; s++) {
      const sw = switches[s];
      if (sw.at < fromMs || sw.at > toMs) continue;
      const endIdx = s + 1 < switches.length ? switches[s + 1].idx : list.length;
      const beforeAsks = list.slice(0, sw.idx).filter(isOwnerAsk);
      const afterAsks = list.slice(sw.idx, endIdx).filter(isOwnerAsk).slice(0, POST_SWITCH_WINDOW);
      for (const r of beforeAsks) r._tok ??= tokenizeOwnerText(r.body);
      for (const r of afterAsks) r._tok ??= tokenizeOwnerText(r.body);
      let swRepeats = 0;
      for (const ask of afterAsks) {
        const hit = matchPostSwitchRepeat(ask, beforeAsks);
        if (!hit) continue;
        swRepeats++;
        if (examples.length < 10) {
          examples.push({
            terminal_id: terminalId,
            switch_at: sw.at,
            from_agent: sw.from_agent,
            to_agent: sw.to_agent,
            trigger: sw.trigger,
            match_rule: hit.rule,
            similarity: round2(hit.sim),
            after_id: ask.id,
            after_at: ask.at,
            after_excerpt: safeExcerpt(ask.body),
            before_id: hit.before.id,
            before_at: hit.before.at,
            before_excerpt: safeExcerpt(hit.before.body),
          });
        }
      }
      evaluatedTotal += afterAsks.length;
      repeatCount += swRepeats;
      switchSummaries.push({
        terminal_id: terminalId,
        at: sw.at,
        from_agent: sw.from_agent,
        to_agent: sw.to_agent,
        trigger: sw.trigger,
        evaluated_asks: afterAsks.length,
        repeat_count: swRepeats,
      });
    }
  }
  switchSummaries.sort((a, b) => a.at - b.at || a.terminal_id.localeCompare(b.terminal_id));
  const switchesCount = switchSummaries.length;
  return {
    available: true,
    switches_count: switchesCount,
    post_switch_asks_evaluated: evaluatedTotal,
    repeat_count: repeatCount,
    avg_repeats_per_switch: switchesCount ? round2(repeatCount / switchesCount) : null,
    repeat_rate: roundRate(repeatCount, evaluatedTotal),
    low_sample: switchesCount < lowSampleThreshold,
    switches: switchSummaries,
    examples,
  };
}

function computeOwnerRequirementViolationRate(db, fromMs, toMs, windowRuns, lowSampleThreshold) {
  const runsN = windowRuns.length;
  const rows = loadTimelineWindow(db, {
    fromMs, toMs, ownerOnly: true,
    kinds: ['owner_stop', 'owner_ask', 'owner_intervention', 'owner_acceptance'],
  });
  let ownerStopCount = 0;
  let correctiveSpeechCount = 0;
  const byKeyword = Object.fromEntries(CORRECTIVE_KEYWORDS.map(k => [k, 0]));
  const examples = [];
  for (const row of rows) {
    if (row.kind === 'owner_stop') {
      ownerStopCount++;
      if (examples.length < 10) {
        examples.push({ kind: row.kind, id: row.id, at: row.at, matched_keywords: ['owner_stop'], excerpt: safeExcerpt(row.body) });
      }
      continue;
    }
    const text = String(row.body || '');
    if (!CORRECTIVE_SIGNAL_RE.test(text)) continue;
    correctiveSpeechCount++;
    const matched = CORRECTIVE_KEYWORDS.filter(k => text.includes(k));
    for (const k of matched) byKeyword[k]++;
    if (examples.length < 10) {
      examples.push({ kind: row.kind, id: row.id, at: row.at, matched_keywords: matched, excerpt: safeExcerpt(text) });
    }
  }
  const totalEvents = ownerStopCount + correctiveSpeechCount;
  return {
    runs_n: runsN,
    low_sample: runsN < lowSampleThreshold,
    total_events: totalEvents,
    owner_stop_count: ownerStopCount,
    corrective_speech_count: correctiveSpeechCount,
    per_100_runs: runsN > 0 ? round2((totalEvents / runsN) * 100) : null,
    stop_per_100_runs: runsN > 0 ? round2((ownerStopCount / runsN) * 100) : null,
    corrective_per_100_runs: runsN > 0 ? round2((correctiveSpeechCount / runsN) * 100) : null,
    by_keyword: byKeyword,
    examples,
  };
}

function classifyOwnerPrefilter(row, prevOrchBody) {
  const body = normalizeWs(row?.body);
  if (!body) return { keep: false, reason: 'empty_body' };
  if (row.kind === 'owner_stop' || row.kind === 'owner_intervention') return { keep: true, reason: 'stop_or_intervention' };
  if (prevOrchBody && ORCH_QUESTION_RE.test(normalizeWs(prevOrchBody))) return { keep: true, reason: 'reply_to_question' };
  if (OWNER_DIRECTIVE_RE.test(body)) return { keep: true, reason: 'directive_signal' };
  const stripped = body.replace(URL_RE, '').replace(/```[\s\S]*?```/g, '').trim();
  if ([...stripped].length > 20) return { keep: true, reason: 'substantive_length' };
  if (body.startsWith('/') || OWNER_CHITCHAT_RE.test(body)) return { keep: false, reason: 'chitchat_or_slash' };
  if ([...stripped].length <= 16) return { keep: false, reason: 'short_non_directive' };
  return { keep: true, reason: 'default_keep' };
}

function readSourceText(db, sourceType, sourceId, cache) {
  const key = `${sourceType}:${sourceId}`;
  if (cache.has(key)) return cache.get(key);
  let text = null;
  if (sourceType === 'timeline' && hasTable(db, 'timeline')) {
    const row = db.prepare('SELECT body FROM timeline WHERE id = ?').get(sourceId);
    text = row ? String(row.body ?? '') : null;
  } else if (sourceType === 'run' && hasTable(db, 'runs')) {
    const hasAns = hasColumn(db, 'runs', 'answer_text');
    const hasFnd = hasColumn(db, 'runs', 'findings_json');
    const cols = [hasAns ? 'answer_text' : 'NULL AS answer_text', hasFnd ? 'findings_json' : 'NULL AS findings_json', 'unverified_json'];
    const row = db.prepare(`SELECT ${cols.join(', ')} FROM runs WHERE id = ?`).get(sourceId);
    text = row ? [row.answer_text, row.findings_json, row.unverified_json].filter(Boolean).join('\n') : null;
  } else if (sourceType === 'task' && hasTable(db, 'tasks')) {
    const row = db.prepare('SELECT title, description FROM tasks WHERE id = ?').get(sourceId);
    text = row ? [row.title, row.description].filter(Boolean).join('\n') : null;
  } else if (sourceType === 'bug' && hasTable(db, 'bugs')) {
    const row = db.prepare('SELECT title, description FROM bugs WHERE id = ?').get(sourceId);
    text = row ? [row.title, row.description].filter(Boolean).join('\n') : null;
  }
  cache.set(key, text);
  return text;
}

function verifyVerbatimAnchor(db, row, sourceCache) {
  const quote = normalizeWs(row.verbatim_quote);
  if (!quote) return false;
  if (!row.source_type || !row.source_id) return true;
  const tableMap = { timeline: 'timeline', run: 'runs', task: 'tasks', bug: 'bugs' };
  const targetTable = tableMap[row.source_type];
  if (!targetTable || !hasTable(db, targetTable)) return true;
  const sourceText = readSourceText(db, row.source_type, row.source_id, sourceCache);
  if (sourceText == null) return false;
  const normRaw = normalizeWs(sourceText);
  const normScrubbed = normalizeWs(scrubText(sourceText).text);
  return normScrubbed.includes(quote) || normRaw.includes(quote);
}

function computePrefilterStats(db, fromMs, toMs) {
  if (hasTable(db, 'consolidation_state')) {
    const rows = db.prepare("SELECT key, value FROM consolidation_state WHERE key LIKE 'extract.prefilter%'").all();
    const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
    const parsed = parseJson(map['extract.prefilter_stats'], null);
    if (parsed && Number.isFinite(parsed.dropped) && Number.isFinite(parsed.total)) {
      return { dropped: parsed.dropped, total: parsed.total, rate: roundRate(parsed.dropped, parsed.total), source: 'consolidation_state' };
    }
    const dropped = Number(map['extract.prefilter.dropped']);
    const kept = Number(map['extract.prefilter.kept']);
    if (Number.isFinite(dropped) && Number.isFinite(kept)) {
      return { dropped, total: dropped + kept, rate: roundRate(dropped, dropped + kept), source: 'consolidation_state' };
    }
  }
  const tl = loadTimelineWindow(db, {
    fromMs, toMs,
    kinds: ['owner_ask', 'owner_intervention', 'owner_stop', 'owner_acceptance', 'orchestrator_reply'],
  });
  const hasSpeaker = hasColumn(db, 'timeline', 'speaker_kind');
  let prevOrch = null;
  let total = 0;
  let dropped = 0;
  for (const row of tl) {
    if (row.kind === 'orchestrator_reply') { prevOrch = row.body; continue; }
    if (hasSpeaker && row.speaker_kind !== 'owner') continue;
    total++;
    if (!classifyOwnerPrefilter(row, prevOrch).keep) dropped++;
    prevOrch = null;
  }
  return { dropped, total, rate: roundRate(dropped, total), source: 'deterministic_prefilter' };
}

function queryExtractionRows(db, fromMs, toMs) {
  const opt = col => (hasColumn(db, 'memory_extractions', col) ? col : `NULL AS ${col}`);
  const cols = [
    'id', opt('category'), opt('authority'), opt('status'), opt('title'), opt('summary'),
    opt('verbatim_quote'), opt('source_type'), opt('source_id'), opt('source_at'), opt('created_at'),
  ];
  const hasCreated = hasColumn(db, 'memory_extractions', 'created_at');
  const hasSourceAt = hasColumn(db, 'memory_extractions', 'source_at');
  const timeExpr = hasCreated && hasSourceAt ? 'coalesce(created_at, source_at)' : (hasCreated ? 'created_at' : (hasSourceAt ? 'source_at' : null));
  if (timeExpr && fromMs != null && toMs != null) {
    return db.prepare(`SELECT ${cols.join(', ')} FROM memory_extractions WHERE ${timeExpr} IS NULL OR ${timeExpr} BETWEEN ? AND ? ORDER BY id ASC`).all(fromMs, toMs);
  }
  return db.prepare(`SELECT ${cols.join(', ')} FROM memory_extractions ORDER BY id ASC`).all();
}

function queryConsolidationRunStats(db, fromMs, toMs) {
  const hasStatus = hasColumn(db, 'consolidation_runs', 'status');
  const hasIn = hasColumn(db, 'consolidation_runs', 'input_tokens');
  const hasOut = hasColumn(db, 'consolidation_runs', 'output_tokens');
  const cols = [
    'job_kind', 'started_at',
    hasStatus ? 'status' : "'succeeded' AS status",
    hasIn ? 'input_tokens' : 'NULL AS input_tokens',
    hasOut ? 'output_tokens' : 'NULL AS output_tokens',
  ];
  const rows = db.prepare(`SELECT ${cols.join(', ')} FROM consolidation_runs WHERE started_at BETWEEN ? AND ? ORDER BY started_at ASC`).all(fromMs, toMs);
  const byKind = {};
  let extractCalls = 0;
  let skippedCalls = 0;
  let tokensSum = 0;
  let hasTokens = false;
  for (const r of rows) {
    const kind = r.job_kind || 'unknown';
    byKind[kind] = (byKind[kind] || 0) + 1;
    const isExtract = kind === 'extract_owner' || kind === 'extract_role';
    if (r.status === 'skipped') { if (isExtract) skippedCalls++; continue; }
    if (isExtract) extractCalls++;
    const tok = (Number(r.input_tokens) || 0) + (Number(r.output_tokens) || 0);
    if (r.input_tokens != null || r.output_tokens != null) { hasTokens = true; tokensSum += tok; }
  }
  const days = Math.max(1, (toMs - fromMs) / DAY_MS);
  return {
    all_runs_total: rows.length,
    calls_total: extractCalls,
    skipped_calls: skippedCalls,
    calls_per_day: round2(extractCalls / days),
    calls_by_job_kind: byKind,
    tokens_per_day: hasTokens ? Math.round(tokensSum / days) : null,
  };
}

// Model consolidation ("dream") runs: counts only, from each run's operation log, to compare the layer before and after.
function queryModelConsolidationStats(db, fromMs, toMs) {
  if (!hasColumn(db, 'consolidation_runs', 'detail_json')) return null;
  const rows = db.prepare(`SELECT status, detail_json FROM consolidation_runs
    WHERE job_kind='consolidate_tier2' AND started_at BETWEEN ? AND ? ORDER BY started_at ASC`).all(fromMs, toMs);
  const stats = {
    runs: rows.length, succeeded: 0, failed: 0, skipped: 0, items_before: 0, items_after: 0,
    merges: 0, supersessions: 0, corrections: 0, closed_commitments: 0, drops: 0, rejected_operations: 0,
  };
  for (const row of rows) {
    if (row.status in stats) stats[row.status]++;
    let detail = null;
    try { detail = JSON.parse(row.detail_json || 'null'); } catch {}
    if (!detail || row.status !== 'succeeded') continue;
    const items = counts => (Number(counts?.extractions) || 0) + (Number(counts?.digests) || 0);
    stats.items_before += items(detail.before);
    stats.items_after += items(detail.after);
    const applied = detail.applied || {};
    stats.merges += Number(applied.merge) || 0;
    stats.supersessions += Number(applied.supersede) || 0;
    stats.corrections += (Number(applied.correct) || 0) + (Number(applied.absolute_date) || 0);
    stats.closed_commitments += Number(applied.close_commitment) || 0;
    stats.drops += Number(applied.drop) || 0;
    stats.rejected_operations += Object.values(detail.rejected || {}).reduce((sum, n) => sum + (Number(n) || 0), 0);
  }
  return stats;
}

function scanExtractionRows(db, fromMs, toMs) {
  const rows = queryExtractionRows(db, fromMs, toMs);
  const sourceCache = new Map();
  const byAuthority = {};
  const byStatus = {};
  const leakByKind = {};
  let verbatimPassed = 0;
  let leakCount = 0;
  let leakRows = 0;
  let retracted = 0;
  let promoted = 0;
  for (const row of rows) {
    const auth = row.authority || 'unknown';
    const st = row.status || 'unknown';
    byAuthority[auth] = (byAuthority[auth] || 0) + 1;
    byStatus[st] = (byStatus[st] || 0) + 1;
    if (st === 'retracted') retracted++;
    if (st === 'promoted') promoted++;
    if (verifyVerbatimAnchor(db, row, sourceCache)) verbatimPassed++;
    const text = [row.title, row.summary, row.verbatim_quote].filter(Boolean).join('\n');
    const entries = Object.entries(scrubText(text).findings);
    if (entries.length) {
      leakRows++;
      for (const [k, v] of entries) { leakCount += v; leakByKind[k] = (leakByKind[k] || 0) + v; }
    }
  }
  return {
    total: rows.length, byAuthority, byStatus, verbatimPassed,
    leakCount, leakRows, leakByKind, retracted, promoted,
  };
}

function computeExtractionIntegrity(db, fromMs, toMs, lowSampleThreshold) {
  const present = EXTRACTION_TABLES.filter(name => hasTable(db, name));
  if (!present.length) {
    return {
      available: false,
      note: 'Extraction tables (memory_extractions, consolidation_runs) do not exist yet.',
      extractions_total: null, extractions_by_authority: {}, extractions_by_status: {},
      verbatim_anchor_rate: null, verbatim_checked_n: 0, verbatim_passed_n: 0,
      secret_leak_count: null, secret_leak_rows: 0, secret_leak_by_kind: {},
      retraction_rate: null, retracted_count: 0, promotion_rate: null, promoted_count: 0,
      prefilter_drop_rate: null, prefilter_dropped: null, prefilter_total: null, prefilter_source: null,
      calls_total: null, skipped_calls: null, calls_per_day: null, calls_by_job_kind: {}, tokens_per_day: null,
      model_consolidation: null, low_sample: true,
    };
  }
  const hasExt = hasTable(db, 'memory_extractions');
  const hasRuns = hasTable(db, 'consolidation_runs');
  const ext = hasExt ? scanExtractionRows(db, fromMs, toMs) : null;
  const pf = hasExt ? computePrefilterStats(db, fromMs, toMs) : { dropped: null, total: null, rate: null, source: null };
  const runStats = hasRuns ? queryConsolidationRunStats(db, fromMs, toMs) : {
    calls_total: null, skipped_calls: null, calls_per_day: null, calls_by_job_kind: {}, tokens_per_day: null,
  };
  return {
    available: true,
    note: present.length < EXTRACTION_TABLES.length ? `Partial extraction tables present: ${present.join(', ')}` : null,
    extractions_total: ext ? ext.total : null,
    extractions_by_authority: ext ? ext.byAuthority : {},
    extractions_by_status: ext ? ext.byStatus : {},
    verbatim_anchor_rate: ext ? roundRate(ext.verbatimPassed, ext.total) : null,
    verbatim_checked_n: ext ? ext.total : 0,
    verbatim_passed_n: ext ? ext.verbatimPassed : 0,
    secret_leak_count: ext ? ext.leakCount : null,
    secret_leak_rows: ext ? ext.leakRows : 0,
    secret_leak_by_kind: ext ? ext.leakByKind : {},
    retraction_rate: ext ? roundRate(ext.retracted, ext.total) : null,
    retracted_count: ext ? ext.retracted : 0,
    promotion_rate: ext ? roundRate(ext.promoted, ext.total) : null,
    promoted_count: ext ? ext.promoted : 0,
    prefilter_drop_rate: pf.rate,
    prefilter_dropped: pf.dropped,
    prefilter_total: pf.total,
    prefilter_source: pf.source,
    calls_total: runStats.calls_total,
    skipped_calls: runStats.skipped_calls,
    calls_per_day: runStats.calls_per_day,
    calls_by_job_kind: runStats.calls_by_job_kind,
    tokens_per_day: runStats.tokens_per_day,
    model_consolidation: hasRuns ? queryModelConsolidationStats(db, fromMs, toMs) : null,
    low_sample: ext ? ext.total < lowSampleThreshold : true,
  };
}

function computeExtractionQuality(db, fromMs, toMs, windowRuns, lowSampleThreshold) {
  return {
    post_switch_repeat_owner_ask: runStep('extraction.post_switch_repeat_owner_ask', () => computePostSwitchRepeatOwnerAsk(db, fromMs, toMs, lowSampleThreshold)),
    owner_requirement_violation_rate: runStep('extraction.owner_requirement_violation_rate', () => computeOwnerRequirementViolationRate(db, fromMs, toMs, windowRuns, lowSampleThreshold)),
    extraction_integrity: runStep('extraction.integrity', () => computeExtractionIntegrity(db, fromMs, toMs, lowSampleThreshold)),
  };
}

function computeRoleResultReads(db, fromMs, toMs, lowSampleThreshold) {
  if (!hasTable(db, 'run_facts')) {
    return {
      available: false,
      note: 'run_facts table does not exist yet.',
      total_reads: 0, found_count: 0, not_found_count: 0, not_found_rate: null,
      empty_count: 0, found_empty_count: 0, empty_or_not_found_count: 0,
      empty_rate: null, found_empty_rate: null, empty_or_not_found_rate: null,
      non_empty_count: 0, distinct_runs: 0, by_source: {}, low_sample: true,
    };
  }
  const rows = db.prepare(`
    SELECT run_id, occurred_at, fact_json FROM run_facts
    WHERE type = 'role-result-read' AND occurred_at BETWEEN ? AND ?
    ORDER BY occurred_at ASC, rowid ASC
  `).all(fromMs, toMs);
  let foundCount = 0;
  let notFoundCount = 0;
  let emptyCount = 0;
  let foundEmptyCount = 0;
  let emptyOrNotFoundCount = 0;
  let nonEmptyCount = 0;
  const runIds = new Set();
  const bySource = {};
  for (const row of rows) {
    const fact = parseJson(row.fact_json, null);
    if (!fact || typeof fact !== 'object') continue;
    runIds.add(row.run_id);
    const found = fact.found === true;
    const empty = fact.empty === true;
    const source = typeof fact.source === 'string' && fact.source.trim() ? fact.source.trim() : 'unknown';
    bySource[source] = (bySource[source] || 0) + 1;
    if (found) foundCount++;
    else notFoundCount++;
    if (empty) emptyCount++;
    if (found && empty) foundEmptyCount++;
    if (!found || empty) emptyOrNotFoundCount++;
    if (found && !empty) nonEmptyCount++;
  }
  const total = foundCount + notFoundCount;
  return {
    available: true,
    note: null,
    total_reads: total,
    found_count: foundCount,
    not_found_count: notFoundCount,
    not_found_rate: roundRate(notFoundCount, total),
    empty_count: emptyCount,
    found_empty_count: foundEmptyCount,
    empty_or_not_found_count: emptyOrNotFoundCount,
    empty_rate: roundRate(emptyCount, total),
    found_empty_rate: roundRate(foundEmptyCount, foundCount),
    empty_or_not_found_rate: roundRate(emptyOrNotFoundCount, total),
    non_empty_count: nonEmptyCount,
    distinct_runs: runIds.size,
    by_source: bySource,
    low_sample: total < lowSampleThreshold,
  };
}

function pickEvenly(items, target) {
  if (!items.length || target <= 0) return [];
  if (items.length <= target) return [...items];
  const picked = [];
  for (let i = 0; i < target; i++) {
    picked.push(items[Math.floor((i * items.length) / target)]);
  }
  return picked;
}

function buildSourceContext(db, row, sourceCache) {
  if (!row.source_type || !row.source_id) return { source_excerpt: '', context_before: null, context_after: null };
  if (row.source_type === 'timeline' && hasTable(db, 'timeline')) {
    const cur = db.prepare('SELECT seq, kind, body FROM timeline WHERE id = ?').get(row.source_id);
    if (!cur) return { source_excerpt: '', context_before: null, context_after: null };
    const prev = db.prepare("SELECT kind, body FROM timeline WHERE seq < ? AND kind IN ('owner_ask','orchestrator_reply','owner_intervention','owner_stop') ORDER BY seq DESC LIMIT 1").get(cur.seq);
    const next = db.prepare("SELECT kind, body FROM timeline WHERE seq > ? AND kind IN ('owner_ask','orchestrator_reply','owner_intervention','owner_stop') ORDER BY seq ASC LIMIT 1").get(cur.seq);
    return {
      source_excerpt: safeExcerpt(cur.body, 280),
      context_before: prev ? `[${prev.kind}] ${safeExcerpt(prev.body, 180)}` : null,
      context_after: next ? `[${next.kind}] ${safeExcerpt(next.body, 180)}` : null,
    };
  }
  const raw = readSourceText(db, row.source_type, row.source_id, sourceCache);
  return { source_excerpt: raw ? safeExcerpt(raw, 280) : '', context_before: null, context_after: null };
}

function collectPrefilterDropped(db, { fromMs, toMs, extractedSourceIds }) {
  const tl = loadTimelineWindow(db, {
    fromMs, toMs,
    kinds: ['owner_ask', 'owner_intervention', 'owner_stop', 'owner_acceptance', 'orchestrator_reply'],
  });
  const hasSpeaker = hasColumn(db, 'timeline', 'speaker_kind');
  const droppedPool = [];
  let prevOrch = null;
  for (const row of tl) {
    if (row.kind === 'orchestrator_reply') { prevOrch = row.body; continue; }
    if (hasSpeaker && row.speaker_kind !== 'owner') continue;
    const verdict = classifyOwnerPrefilter(row, prevOrch);
    if (!verdict.keep && !extractedSourceIds.has(row.id)) {
      droppedPool.push({
        id: row.id,
        kind: row.kind,
        at: row.at,
        drop_reason: verdict.reason,
        excerpt: safeExcerpt(row.body, 220),
        context_before: prevOrch ? `[orchestrator_reply] ${safeExcerpt(prevOrch, 180)}` : null,
      });
    }
    prevOrch = null;
  }
  return droppedPool;
}

function sampleExtractions(db, { count = 30, fromMs = null, toMs = null } = {}) {
  const ownerTarget = Math.ceil(count / 2);
  const roleTarget = Math.floor(count / 2);
  const droppedTarget = Math.max(1, Math.min(20, Math.round((count * 2) / 3)));
  if (!hasTable(db, 'memory_extractions')) {
    return {
      available: false,
      note: 'Extraction table (memory_extractions) does not exist yet; cannot generate review sample.',
      requested: count, owner_target: ownerTarget, role_target: roleTarget, dropped_target: droppedTarget,
      owner_extractions: [], role_extractions: [], prefilter_dropped: [],
    };
  }
  const rows = queryExtractionRows(db, fromMs, toMs)
    .sort((a, b) => (a.source_at ?? a.created_at ?? 0) - (b.source_at ?? b.created_at ?? 0) || String(a.id).localeCompare(String(b.id)));
  const ownerPool = [];
  const rolePool = [];
  const extractedSourceIds = new Set();
  for (const r of rows) {
    if (r.source_id) extractedSourceIds.add(r.source_id);
    const isOwner = r.authority === 'owner_said' || String(r.category || '').startsWith('owner_');
    (isOwner ? ownerPool : rolePool).push(r);
  }
  const sourceCache = new Map();
  const mapExt = r => ({
    id: r.id, category: r.category, authority: r.authority, status: r.status,
    title: safeExcerpt(r.title, 120), summary: safeExcerpt(r.summary, 200),
    verbatim_quote: safeExcerpt(r.verbatim_quote, 200),
    source_type: r.source_type, source_id: r.source_id, source_at: r.source_at ?? r.created_at ?? null,
    ...buildSourceContext(db, r, sourceCache),
  });
  const droppedPool = collectPrefilterDropped(db, { fromMs, toMs, extractedSourceIds });
  return {
    available: true, note: null, requested: count,
    owner_target: ownerTarget, role_target: roleTarget, dropped_target: droppedTarget,
    owner_pool_size: ownerPool.length, role_pool_size: rolePool.length, dropped_pool_size: droppedPool.length,
    owner_extractions: pickEvenly(ownerPool, ownerTarget).map(mapExt),
    role_extractions: pickEvenly(rolePool, roleTarget).map(mapExt),
    prefilter_dropped: pickEvenly(droppedPool, droppedTarget),
  };
}

function formatSampleExtractionsMarkdown(sample) {
  const lines = ['# Extraction Quality Human Review Sample'];
  if (!sample.available) {
    lines.push('', `> Unavailable: ${sample.note}`);
    return lines.join('\n');
  }
  lines.push(
    '',
    `- Requested: ${sample.requested} (owner ${sample.owner_extractions.length}/${sample.owner_target},`
      + ` role ${sample.role_extractions.length}/${sample.role_target},`
      + ` prefilter_dropped ${sample.prefilter_dropped.length}/${sample.dropped_target})`,
    '- Scoring: Precision = accurate / reviewed_extractions (target >= 85%); Miss rate = missed_important / reviewed_dropped (target < 5%).',
  );
  const renderExtGroup = (heading, items) => {
    lines.push('', `## ${heading} (${items.length})`);
    if (!items.length) { lines.push('- (none)'); return; }
    items.forEach((item, idx) => {
      lines.push(
        `### ${idx + 1}. [${item.category || '-'} / ${item.authority || '-'} / ${item.status || '-'}] ${item.id}`,
        `- Check: [ ] 准确  [ ] 有误`,
        `- Summary: ${item.summary || item.title || '-'}`,
        `- Verbatim quote: 「${item.verbatim_quote || '-'}」`,
        `- Source: ${item.source_type || '-'}:${item.source_id || '-'}`,
        ...(item.context_before ? [`- Context before: ${item.context_before}`] : []),
        ...(item.source_excerpt ? [`- Source excerpt: ${item.source_excerpt}`] : []),
        ...(item.context_after ? [`- Context after: ${item.context_after}`] : []),
      );
    });
  };
  renderExtGroup('Owner Extractions', sample.owner_extractions);
  renderExtGroup('Role / Project Extractions', sample.role_extractions);
  lines.push('', `## Pre-filter Dropped Entries (${sample.prefilter_dropped.length})`);
  if (!sample.prefilter_dropped.length) {
    lines.push('- (none)');
  } else {
    sample.prefilter_dropped.forEach((item, idx) => {
      lines.push(
        `### ${idx + 1}. [${item.kind} / ${item.drop_reason}] ${item.id}`,
        `- Check: [ ] 应丢弃  [ ] 漏提`,
        ...(item.context_before ? [`- Context before: ${item.context_before}`] : []),
        `- Excerpt: ${item.excerpt || '(empty)'}`,
      );
    });
  }
  return lines.join('\n');
}

function collectDataGaps(db, windowRuns, extras = {}) {
  const gaps = [];
  const missingStart = windowRuns.filter(r => r.started_at == null).length;
  if (missingStart > 0) {
    gaps.push(`detached_runs_missing_started_at: ${missingStart}/${windowRuns.length} runs lack started_at (record started_at at dispatch creation)`);
  }
  const hasSteps = windowRuns.some(r => r.firstStepAt != null);
  if (windowRuns.length > 0 && !hasSteps) {
    gaps.push('startup_first_step_missing: run_steps not recorded for this window; startup uses confirmed_at - started_at');
  } else if (windowRuns.some(r => r.firstStepAt == null)) {
    gaps.push('startup_first_step_partial: run_steps only recorded after run_steps_since; older runs use confirmed_at - started_at');
  }
  const hasExplicitLinks = windowRuns.some(r => r.parent_task_id != null || r.explicitDeps.length > 0);
  if (windowRuns.length > 0 && !hasExplicitLinks) {
    gaps.push('rework_explicit_link_missing: tasks.parent_task_id and task_deps are unpopulated; rework uses deterministic heuristic matching');
  }
  if (!extras.pathCheckerEnabled) {
    gaps.push('repo_root_unavailable: missing-file path checks skipped because repoRoot could not be resolved');
  }
  if (hasTable(db, 'bug_regressions') && db.prepare('SELECT count(*) AS n FROM bug_regressions').get().n === 0) {
    gaps.push('bug_regressions_empty: bug_regressions table has 0 rows; bug-recurrence repeat rework cannot be measured yet');
  }
  if (extras.repeatRework && extras.repeatRework.unattributed_rework_runs > 0) {
    gaps.push(
      `rework_unattributed_causes: ${extras.repeatRework.unattributed_rework_runs}/${extras.repeatRework.total_rework_runs}`
      + ' rework runs have no failed check, out-of-scope file, or bug_regression record (mostly abnormal exits or free-text needs_decision)',
    );
  }
  if (extras.consolidationHealth && !extras.consolidationHealth.available) {
    gaps.push('consolidation_tables_absent: memory_digests, memory_annotations and consolidation_state do not exist yet');
  }
  if (extras.extractionQuality?.extraction_integrity && !extras.extractionQuality.extraction_integrity.available) {
    gaps.push('extraction_tables_absent: memory_extractions and consolidation_runs do not exist yet');
  }
  if (extras.roleResultReads && !extras.roleResultReads.available) {
    gaps.push('role_result_reads_table_absent: run_facts table does not exist yet');
  } else if (windowRuns.length > 0 && extras.roleResultReads?.total_reads === 0) {
    gaps.push('role_result_reads_empty: no role-result-read facts recorded in this window');
  }
  gaps.push('unverified_mixes_exclusions: finish_role.verification.unverified mixes rule-excluded checks (GUI/CI) with leftovers for other roles');
  gaps.push('checks_missing_phase_flag: checks lacks pre-fix/negative-control vs post-fix flag, so TDD pre-fix failures appear as failed checks');
  gaps.push('ci_github_missing_metadata: checks(source=ci_github) has NULL ci_job_name and no workflow-event/release-tag field');
  return gaps;
}

function groupByKey(runs, keyFn, reworkMatches, triggeredBy, waitingMap, lowSampleThreshold) {
  const buckets = new Map();
  for (const run of runs) {
    const key = keyFn(run);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(run);
  }
  const result = {};
  for (const key of [...buckets.keys()].sort()) {
    result[key] = summarizeGroup(buckets.get(key), reworkMatches, triggeredBy, waitingMap.get(key) || 0, lowSampleThreshold);
  }
  return result;
}

function computeMetrics(db, { fromMs, toMs, lowSampleThreshold = DEFAULT_LOW_SAMPLE, repoRoot, folderLabel } = {}) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
    throw new Error('Invalid time window: require finite fromMs <= toMs');
  }
  const resolvedRoot = resolveRepoRoot(db, repoRoot);
  const pathChecker = makePathChecker(resolvedRoot);
  const label = folderLabel ?? (resolvedRoot ? path.basename(resolvedRoot) : 'project');

  const allRuns = runStep('load_runs', () => loadRuns(db, fromMs, toMs));
  const windowRuns = allRuns.filter(r => r.anchor >= fromMs && r.anchor <= toMs);
  const { matches: reworkMatches, triggeredBy } = runStep('detect_rework', () => detectReworkDispatches(allRuns, fromMs, toMs));
  const { waitingBySeat, waitingByModel, noise } = runStep('compute_noise', () => computeNoise(db, fromMs, toMs));
  const invCtx = runStep('load_invalidity_context', () => loadInvalidityContext(db, toMs));

  const overall = summarizeGroup(
    windowRuns, reworkMatches, triggeredBy, noise.waiting_without_active_run.in_window, lowSampleThreshold,
  );
  const by_seat = groupByKey(windowRuns, r => r.seat, reworkMatches, triggeredBy, waitingBySeat, lowSampleThreshold);
  const by_model = groupByKey(windowRuns, r => r.model, reworkMatches, triggeredBy, waitingByModel, lowSampleThreshold);
  const ci_releases = runStep('compute_ci_releases', () => computeCiReleaseCycles(db, fromMs, toMs, lowSampleThreshold));
  const handoff_quality = runStep('compute_handoff_quality', () => computeHandoffQuality(db, toMs, invCtx, pathChecker, lowSampleThreshold, label));
  const brief_quality = runStep('compute_brief_quality', () => computeBriefQuality(db, fromMs, toMs, invCtx, pathChecker, lowSampleThreshold));
  const search_quality = runStep('compute_search_quality', () => computeSearchQuality(db, fromMs, toMs, invCtx, pathChecker, lowSampleThreshold));
  const repeat_rework = runStep('compute_repeat_rework', () => computeRepeatRework(db, allRuns, windowRuns, reworkMatches, lowSampleThreshold));
  const consolidation_health = runStep('compute_consolidation_health', () => computeConsolidationHealth(db));
  const extraction_quality = runStep('compute_extraction_quality', () => computeExtractionQuality(db, fromMs, toMs, windowRuns, lowSampleThreshold));
  const role_result_reads = runStep('compute_role_result_reads', () => computeRoleResultReads(db, fromMs, toMs, lowSampleThreshold));

  const allReworkExamples = windowRuns
    .filter(r => reworkMatches.has(r.id))
    .map(r => {
      const m = reworkMatches.get(r.id);
      return {
        rule: m.rule,
        run_id: r.id,
        seat: r.seat,
        model: r.model,
        title: r.title,
        prev_run_id: m.prev.id,
        prev_title: m.prev.title,
        prev_end_reason: m.prev.end_reason,
        gap_ms: m.gapMs,
        matched_paths: m.matchedPaths,
      };
    });
  const rework_examples = allReworkExamples.slice(0, 30);

  return {
    schema_version: 2,
    window: {
      from_ms: fromMs,
      to_ms: toMs,
      from_iso: new Date(fromMs).toISOString(),
      to_iso: new Date(toMs).toISOString(),
      low_sample_threshold: lowSampleThreshold,
    },
    overall,
    by_seat,
    by_model,
    ci_releases,
    noise,
    handoff_quality,
    brief_quality,
    search_quality,
    repeat_rework,
    consolidation_health,
    extraction_quality,
    role_result_reads,
    rework_examples,
    data_gaps: runStep('collect_data_gaps', () => collectDataGaps(db, windowRuns, {
      pathCheckerEnabled: pathChecker.enabled,
      repeatRework: repeat_rework,
      consolidationHealth: consolidation_health,
      extractionQuality: extraction_quality,
      roleResultReads: role_result_reads,
    })),
  };
}

function fmtDuration(ms) {
  if (ms == null) return '-';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = ms / 60_000;
  return mins < 120 ? `${mins.toFixed(1)}m` : `${(mins / 60).toFixed(2)}h`;
}

function fmtPct(rate, n, low) {
  if (rate == null) return `-(n=${n})`;
  const pct = `${(rate * 100).toFixed(1)}%`;
  return `${pct}(n=${n}${low ? '*' : ''})`;
}

function fmtLatency(stat) {
  if (!stat.n) return `-(n=0*)`;
  return `${fmtDuration(stat.median)}/${fmtDuration(stat.p90)}(n=${stat.n}${stat.low_sample ? '*' : ''})`;
}

function renderGroupTable(title, entries) {
  const header = ['Group', 'Runs', 'Dur p50/p90', 'Start p50/p90', 'Rework', '1st-Pass', 'FailChk', 'Scope', 'Wait'];
  const rows = entries.map(([label, g]) => [
    label,
    `${g.runs_total}${g.low_sample_runs ? '*' : ''}`,
    fmtLatency(g.task_duration_ms),
    fmtLatency(g.startup_confirm_ms),
    fmtPct(g.rework.rate, g.rework.n, g.rework.low_sample),
    fmtPct(g.first_pass.rate, g.first_pass.n, g.first_pass.low_sample),
    fmtPct(g.handback_failed_checks.rate, g.handback_failed_checks.n, g.handback_failed_checks.low_sample),
    `${g.scope_violations.count}`,
    `${g.waiting_without_active_run.in_window}`,
  ]);
  const widths = header.map((col, idx) => Math.max(col.length, ...rows.map(r => r[idx].length)));
  const fmtRow = cols => '| ' + cols.map((c, idx) => c.padEnd(widths[idx])).join(' | ') + ' |';
  const sep = '|-' + widths.map(w => '-'.repeat(w)).join('-|-') + '-|';
  return [`### ${title}`, fmtRow(header), sep, ...rows.map(fmtRow)].join('\n');
}

function fmtHandoffLine(label, v) {
  const b = v.invalid_breakdown;
  return `- ${label}: bytes=${v.handoff_bytes}, items=${v.total_items}${v.low_sample ? '*' : ''},`
    + ` invalid=${v.invalid_items} (stale_wait=${b.stale_waiting_tasks}, placeholder_bug=${b.placeholder_bugs},`
    + ` superseded_chk=${b.superseded_failed_checks}, missing_file=${b.missing_file_items}),`
    + ` valid=${fmtPct(v.valid_item_rate, v.total_items, v.low_sample)},`
    + ` omitted_sections=${v.omitted_sections_count} (dropped=${v.dropped_sections_count})`;
}

function formatExtractionQualityLines(eq) {
  if (!eq) return [];
  const lines = ['', '### Extraction Quality'];
  const ps = eq.post_switch_repeat_owner_ask;
  if (!ps?.available) {
    lines.push(`- Post-switch repeat owner asks: unavailable (${ps?.reason || 'missing'})`);
  } else {
    lines.push(
      `- Post-switch repeat owner asks: repeats=${ps.repeat_count}, switches=${ps.switches_count}${ps.low_sample ? '*' : ''},`
        + ` avg/switch=${ps.avg_repeats_per_switch ?? '-'}, evaluated_asks=${ps.post_switch_asks_evaluated}`,
    );
    for (const ex of ps.examples.slice(0, 5)) {
      lines.push(`  - [${ex.match_rule} sim=${ex.similarity}] ${ex.from_agent}->${ex.to_agent}: "${ex.after_excerpt}" ~= "${ex.before_excerpt}"`);
    }
  }
  const vr = eq.owner_requirement_violation_rate;
  if (vr) {
    lines.push(
      `- Owner stop/correction rate: ${vr.per_100_runs ?? '-'}/100 runs`
        + ` (total=${vr.total_events}: stop=${vr.owner_stop_count}, corrective=${vr.corrective_speech_count},`
        + ` runs=${vr.runs_n}${vr.low_sample ? '*' : ''})`,
    );
  }
  const ei = eq.extraction_integrity;
  if (ei) {
    if (!ei.available) {
      lines.push(`- Extraction layer integrity: unavailable (${ei.note})`);
    } else {
      lines.push(
        `- Extraction layer integrity: total=${ei.extractions_total ?? '-'}${ei.low_sample ? '*' : ''},`
          + ` verbatim=${fmtPct(ei.verbatim_anchor_rate, ei.verbatim_checked_n, ei.low_sample)},`
          + ` secret_leaks=${ei.secret_leak_count ?? '-'},`
          + ` retracted=${fmtPct(ei.retraction_rate, ei.extractions_total ?? 0, ei.low_sample)},`
          + ` promoted=${fmtPct(ei.promotion_rate, ei.extractions_total ?? 0, ei.low_sample)},`
          + ` prefilter_drop=${fmtPct(ei.prefilter_drop_rate, ei.prefilter_total ?? 0, (ei.prefilter_total ?? 0) < 10)},`
          + ` calls/day=${ei.calls_per_day ?? '-'}`,
      );
      const mc = ei.model_consolidation;
      if (mc?.runs) {
        lines.push(
          `- Model consolidation: runs=${mc.runs} (ok=${mc.succeeded}, failed=${mc.failed}, skipped=${mc.skipped}),`
            + ` items ${mc.items_before}->${mc.items_after}, merges=${mc.merges}, supersessions=${mc.supersessions},`
            + ` corrections=${mc.corrections}, closed=${mc.closed_commitments}, drops=${mc.drops}, rejected=${mc.rejected_operations}`,
        );
      }
    }
  }
  return lines;
}

function formatMemoryQualityTables(report) {
  const lines = [];
  const hq = report.handoff_quality;
  if (hq?.available) {
    lines.push('', `### Handoff Quality (${hq.source})`);
    lines.push(fmtHandoffLine('Unfiltered raw (pre-filter)', hq.unfiltered_raw));
    lines.push(fmtHandoffLine('Workspace filtered', hq.workspace_filtered));
    if (hq.lead_project_context) lines.push(fmtHandoffLine('Lead switch project context', hq.lead_project_context));
  }
  const bq = report.brief_quality;
  if (bq?.available) {
    lines.push(
      '',
      `### Brief Context Quality (n=${bq.n}${bq.low_sample ? '*' : ''})`,
      `- Bytes p50/p90: ${bq.bytes.median ?? '-'}B / ${bq.bytes.p90 ?? '-'}B (min=${bq.bytes.min ?? '-'}B, max=${bq.bytes.max ?? '-'}B)`,
      `- Invalid/dup lines avg: ${bq.invalid_or_dup_lines_avg ?? '-'} (invalid=${bq.invalid_lines_avg ?? '-'}, dup=${bq.dup_lines_avg ?? '-'}, total_avg=${bq.total_lines_avg ?? '-'})`,
    );
  }
  const sq = report.search_quality;
  if (sq?.available) {
    const ib = sq.top3.invalid_breakdown;
    lines.push(
      '',
      `### Search Quality (topics=${sq.topics_n}${sq.low_sample ? '*' : ''})`,
      `- Raw scatter p50/p90: ${sq.raw_scatter.median ?? '-'} / ${sq.raw_scatter.p90 ?? '-'}`,
      `- Top-3 valid rate: ${fmtPct(sq.top3.valid_rate, sq.top3.evaluated_items, sq.top3.low_sample)}`
        + ` (missing_file=${ib.missing_file}, stale=${ib.stale_or_expired}, dup=${ib.duplicate})`,
    );
  }
  const rr = report.repeat_rework;
  if (rr) {
    lines.push(
      '',
      `### Repeat Rework by Cause (rework_runs=${rr.total_rework_runs}${rr.low_sample ? '*' : ''},`
        + ` attributed=${rr.attributed_rework_runs}${rr.attributed_low_sample ? '*' : ''},`
        + ` repeat_runs=${rr.repeat_cause_rework_runs}, distinct_repeat_causes=${rr.repeat_causes_distinct})`,
    );
    if (rr.top_repeat_causes.length) {
      for (const c of rr.top_repeat_causes) lines.push(`- [${c.kind}] ${c.label}: ${c.count} reworks`);
    } else {
      lines.push('- (no cause repeated >= 2 times in window)');
    }
  }
  const ch = report.consolidation_health;
  if (ch) {
    lines.push('', '### Consolidation Health');
    if (!ch.available) lines.push(`- unavailable: ${ch.note}`);
    else lines.push(`- digests=${ch.digests_active}/${ch.digests_total}, active_annotations=${ch.annotations_active_total}, lag_rows=${ch.lag_rows}`);
  }
  lines.push(...formatExtractionQualityLines(report.extraction_quality));
  const rrr = report.role_result_reads;
  if (rrr) {
    lines.push('', '### Role Result Reads');
    if (!rrr.available) {
      lines.push(`- unavailable: ${rrr.note}`);
    } else {
      const sources = Object.entries(rrr.by_source).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([k, v]) => `${k}=${v}`).join(', ');
      lines.push(
        `- Calls: total=${rrr.total_reads}${rrr.low_sample ? '*' : ''} (runs=${rrr.distinct_runs}),`
          + ` non_empty=${rrr.non_empty_count}, found_empty=${rrr.found_empty_count}, not_found=${rrr.not_found_count},`
          + ` empty_or_not_found=${rrr.empty_or_not_found_count} (${fmtPct(rrr.empty_or_not_found_rate, rrr.total_reads, rrr.low_sample)}),`
          + ` empty_rate=${fmtPct(rrr.empty_rate, rrr.total_reads, rrr.low_sample)},`
          + ` not_found_rate=${fmtPct(rrr.not_found_rate, rrr.total_reads, rrr.low_sample)}`,
      );
      if (sources) lines.push(`- By source: ${sources}`);
    }
  }
  return lines;
}

function formatTable(report) {
  const lines = [
    `Window: ${report.window.from_iso} -> ${report.window.to_iso} (* means n < ${report.window.low_sample_threshold}, no conclusion)`,
    '',
    renderGroupTable('Overall', [['ALL', report.overall]]),
    '',
    renderGroupTable('By Seat', Object.entries(report.by_seat)),
    '',
    renderGroupTable('By Model', Object.entries(report.by_model)),
    '',
    `### CI Pre-Release (releases=${report.ci_releases.releases.length}${report.ci_releases.low_sample ? '*' : ''},`
      + ` fails=${report.ci_releases.total_ci_fails},`
      + ` episodes=${report.ci_releases.episodes.n}${report.ci_releases.episodes.low_sample ? '*' : ''},`
      + ` ep_recovery p50/p90=${fmtDuration(report.ci_releases.episodes.median_recovery_ms)}`
      + `/${fmtDuration(report.ci_releases.episodes.p90_recovery_ms)})`,
    ...(report.ci_releases.releases.length
      ? report.ci_releases.releases.map(r => `- ${r.version}: fails=${r.fail_count}, passes=${r.pass_count}, first-fail-to-pass=${fmtDuration(r.first_fail_to_pass_ms)}`)
      : ['- (no ci_github records in window)']),
    '',
    '### Noise',
    `- Waiting without active run: in_window=${report.noise.waiting_without_active_run.in_window}`
      + ` (incl_archived=${report.noise.waiting_without_active_run.in_window_including_archived}),`
      + ` as_of_to_open=${report.noise.waiting_without_active_run.as_of_to_open_total}`,
    `- Empty issue entries: bugs_empty(in_window=${report.noise.empty_issue_entries.bugs_empty_in_window},`
      + ` open=${report.noise.empty_issue_entries.bugs_empty_as_of_to_open}),`
      + ` bugs_placeholder(in_window=${report.noise.empty_issue_entries.bugs_placeholder_in_window},`
      + ` open=${report.noise.empty_issue_entries.bugs_placeholder_as_of_to_open}),`
      + ` timeline_empty_body(in_window=${report.noise.empty_issue_entries.timeline_empty_body_in_window})`,
    ...formatMemoryQualityTables(report),
  ];
  if (report.rework_examples.length) {
    lines.push('', `### Rework Examples (showing ${Math.min(6, report.rework_examples.length)} of ${report.rework_examples.length})`);
    for (const ex of report.rework_examples.slice(0, 6)) {
      lines.push(`- [${ex.rule}] ${ex.prev_title} -> ${ex.title} (gap=${fmtDuration(ex.gap_ms)})`);
    }
  }
  return lines.join('\n');
}

function parseArgs(argv, nowMs = Date.now()) {
  const opts = { format: 'both', lowSampleThreshold: DEFAULT_LOW_SAMPLE };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--from') opts.fromMs = parseTime(next(), '--from');
    else if (arg === '--to') opts.toMs = parseTime(next(), '--to');
    else if (arg === '--days') {
      const days = Number(next());
      if (!Number.isFinite(days) || days <= 0) throw new Error('Invalid --days');
      opts.days = days;
    } else if (arg === '--db') opts.dbPath = next();
    else if (arg === '--repo-root') opts.repoRoot = next();
    else if (arg === '--format') {
      const fmt = next();
      if (!['both', 'table', 'json'].includes(fmt)) throw new Error(`Invalid --format: ${fmt}`);
      opts.format = fmt;
    } else if (arg === '--json-out') opts.jsonOut = next();
    else if (arg === '--low-sample') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1) throw new Error('Invalid --low-sample');
      opts.lowSampleThreshold = n;
    } else if (arg === '--sample-extractions') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1) throw new Error('Invalid --sample-extractions');
      opts.sampleExtractions = n;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (opts.help) return opts;
  if (opts.days != null) {
    opts.toMs ??= nowMs;
    opts.fromMs ??= opts.toMs - Math.round(opts.days * DAY_MS);
  }
  if (!opts.sampleExtractions && (opts.fromMs == null || opts.toMs == null)) {
    throw new Error('Specify --from and --to (or --days)');
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  const opts = runStep('parse_args', () => parseArgs(argv));
  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/collab-metrics.cjs --from <ms|ISO> --to <ms|ISO>'
      + ' [--days <n>] [--db <path>] [--format both|table|json] [--json-out <file>]'
      + ' [--low-sample <n>] [--sample-extractions <n>]\n',
    );
    return 0;
  }
  const dbPath = opts.dbPath || runStep('resolve_db_path', () => defaultDbPath());
  const db = openReadOnlyDb(dbPath);
  try {
    if (opts.sampleExtractions) {
      const sample = runStep('sample_extractions', () => sampleExtractions(db, {
        count: opts.sampleExtractions,
        fromMs: opts.fromMs ?? null,
        toMs: opts.toMs ?? null,
      }));
      const json = JSON.stringify(sample, null, 2);
      runStep('write_output', () => {
        if (opts.jsonOut) fs.writeFileSync(opts.jsonOut, json + '\n', 'utf8');
        process.stdout.write((opts.format === 'json' ? json : formatSampleExtractionsMarkdown(sample)) + '\n');
      });
      return 0;
    }
    const repoRoot = opts.repoRoot !== undefined ? opts.repoRoot : (opts.dbPath ? undefined : process.cwd());
    const report = computeMetrics(db, { ...opts, repoRoot });
    const json = JSON.stringify(report, null, 2);
    runStep('write_output', () => {
      if (opts.jsonOut) fs.writeFileSync(opts.jsonOut, json + '\n', 'utf8');
      if (opts.format === 'json') process.stdout.write(json + '\n');
      else if (opts.format === 'table') process.stdout.write(formatTable(report) + '\n');
      else process.stdout.write(formatTable(report) + '\n\n' + json + '\n');
    });
    return 0;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  classifyOwnerPrefilter,
  computeBriefQuality,
  computeCiReleaseCycles,
  computeConsolidationHealth,
  computeExtractionIntegrity,
  computeExtractionQuality,
  queryModelConsolidationStats,
  computeHandoffQuality,
  computeMetrics,
  computeNoise,
  computeOwnerRequirementViolationRate,
  computePostSwitchRepeatOwnerAsk,
  computeRepeatRework,
  computeRoleResultReads,
  computeSearchQuality,
  defaultDbPath,
  detectReworkDispatches,
  extractTaskTopicTerms,
  formatSampleExtractionsMarkdown,
  formatTable,
  main,
  openReadOnlyDb,
  parseArgs,
  parseTime,
  percentile,
  sampleExtractions,
};
