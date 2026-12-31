const { randomUUID } = require('node:crypto');
const { isNativeError, isMap, isSet } = require('node:util/types');
const { createEventStream } = require('../native-session/events.cjs');
const { createNormalizer } = require('./normalize.cjs');
const { TokenRates } = require('../agents/token-rate.cjs');
const { agentSettings } = require('../agents/agent-settings.cjs');
const { workerOf } = require('../cli-adapters/workers.cjs');
const { routingOwned, routingPatch } = require('../agents/agent-command.cjs');
const { refusedCommand } = require('../agents/refused-commands.cjs');
const { createRequests } = require('./requests.cjs');
const { createPolicy, isResearcher, isManager } = require('./policy.cjs');
const { ownAgentsOff } = require('../agent-projection/own-agents.cjs');
const { billingIdentityError, startupFailure, endedWords, LIMIT_MESSAGES } = require('./identity.cjs');
const { apiErrorKind } = require('../../conversation-record.cjs');
const { UNSENT, replyFailure, withReset } = require('./failure-words.cjs');
const { stderrCollector } = require('../agents/start-failure.cjs');
const { inputQueue, queryOptions, ultracodeOn, ownAgentRefusal, turnState, bypassAsks, ownerAsks, ownerMode, ownerPermissions, localRoot, openQuery, readBillingIdentity } = require('./query.cjs');
const { turnResult, tokensOf, hasModelReply } = require('./result.cjs');
const { rateLimits, refusalReason } = require('./limits.cjs');
const { snapshotOf } = require('./usage.cjs');
const { claudeCommands, repositoryCommands } = require('./commands.cjs');
const { runShell, remoteShell } = require('./shell.cjs');
const { sessionHistory, savedItems, createOlderPages, replayStart } = require('./history.cjs');
const { panelCommand, answer: panelAnswer, createTally, initFacts } = require('./panel.cjs');
const { claudeSubagentFolder } = require('./transcript-folder.cjs');
const { openRemote, remoteTranscript, remoteFailure } = require('./remote.cjs');
const { checkedVersion } = require('./executable.cjs');
const { startWorkerProcess } = require('./worker-process.cjs');
const { startLocalProcess } = require('./owner-process.cjs');
const { createProcessTracker, evaluateParkable } = require('./park-state.cjs');
// How long a plan usage read waits for the CLI's answer (local reads the usage URL within 5 s; the channel adds its round trip).
const PLAN_USAGE_TIMEOUT = 10000, SHELL_DELTA_MS = 50, USAGE_THROTTLE_MS = 750, STOP_RESULT_TIMEOUT_MS = 750, PARK_PROBE_TIMEOUT_MS = 2000, ACTIVITY_MS = 2000;
// The SDK kills a CLI that will not leave about 7 s after its query was closed.
const CLI_EXIT_TIMEOUT_MS = 10000;
const LIMIT_TERMINALS = new Set(['blocking_limit', 'rapid_refill_breaker', 'api_error']);
const SECRET_MARKER = '<secret>', PENDING_PLAIN_LIMIT = 4, MAX_TOJSON_DEPTH = 8, SECRET_SYNC_MS = 1000;

const ULTRACODE_NOTICES = {
  conductor: '总指挥模式不使用 Ultracode：它会运行 Claude 自己的工作流，而这里的每个助手都是团队角色。',
  unsupported: '当前 Claude 模型或版本不支持 Ultracode，本对话未启用。',
  unconfirmed: '未能切换 Ultracode，消息已照常发送；发送下一条消息时会再试一次。',
};

// Why Claude Code sends a request again, by its own error names; the HTTP status tells the rest (null: no answer came).
const RETRY_CAUSES = { rate_limit: 'Claude 请求达到速率限制。', overloaded: 'Claude 服务繁忙。', authentication_failed: 'Claude 身份验证失败。' };
function retryCause({ error, error_status: status, no_response: noResponse }) {
  if (noResponse) return 'Claude 服务没有及时响应。';
  if (Object.hasOwn(RETRY_CAUSES, error)) return RETRY_CAUSES[error];
  if (status === null) return '无法连接 Claude 服务。';
  return error === 'server_error' || status >= 500 ? 'Claude 服务暂时出错。' : 'Claude 请求失败。';
}
// The seat's depth, or null for none: 'default' leaves it to the model.
const depthOf = effort => effort && effort !== 'default' ? effort : null;

const modelBase = model => model.replace(/(?:\[(?:1m|fast)\]|-\d{8})+$/gi, '');
// Whether the model Claude Code names is the chosen one: the same without its context or date suffix, or what a chosen alias stands for.
function sameModel(actual, wanted) {
  const [ran, asked] = [actual, wanted].map(modelBase);
  if (ran === asked || asked === 'default') return true;
  return workerOf('claude').routingVerdict({ model: ran, effort: null, fast: null }, { model: asked }) === 'ok';
}
// How the chosen seat differs from what was last seen to run: one report for each of speed, depth and model that differs.
// `fallback`: the model that took over after a refusal, and the sentence that says so.
function routeGaps({ model, effort: chosen, fast }, runs, fallback) {
  const effort = depthOf(chosen);
  const off = { model: !!model && !!runs.model && !sameModel(runs.model, model), effort: !!effort && !!runs.effort && runs.effort !== effort };
  const speed = typeof fast === 'boolean' && typeof runs.fast === 'boolean' && fast !== runs.fast;
  const label = (name, level) => [name, off.effort && level].filter(Boolean).join(' · ');
  const notice = off.model && fallback && sameModel(runs.model, fallback.model) ? fallback.notice
    : `设置的是 ${label(model, effort)}，实际运行的是 ${label(runs.model, runs.effort)}。`;
  return [speed && { reason: fast ? 'fast_unsupported' : 'fast_mismatch' }, off.effort && { reason: 'effort_mismatch', notice },
    off.model && { reason: 'model_mismatch', notice }].filter(Boolean);
}

function cleanValue(value, clean, seen = null, jsonDepth = 0) {
  if (typeof value === 'string') return clean(value);
  if (!value || typeof value !== 'object') return value;
  if (seen?.has(value)) return seen.get(value);
  if (typeof value.toJSON === 'function') {
    if (jsonDepth >= MAX_TOJSON_DEPTH) return null;
    const map = seen || new WeakMap();
    map.set(value, null);
    let json;
    try { json = value.toJSON(); } catch { return null; }
    if (json !== value) {
      const cleaned = cleanValue(json, clean, map, jsonDepth + 1);
      map.set(value, cleaned);
      return cleaned;
    }
    map.delete(value);
  }
  const map = seen || new WeakMap();
  if (Array.isArray(value)) {
    const next = new Array(value.length);
    map.set(value, next);
    for (let i = 0; i < value.length; i++) next[i] = cleanValue(value[i], clean, map, jsonDepth);
    return next;
  }
  const next = {};
  map.set(value, next);
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const item = value[key];
    if (item === undefined) continue;
    const cleanKey = clean(key), cleanItem = cleanValue(item, clean, map, jsonDepth);
    if (cleanKey === '__proto__') Object.defineProperty(next, cleanKey, { value: cleanItem, enumerable: true, writable: true, configurable: true });
    else next[cleanKey] = cleanItem;
  }
  return next;
}

function overlapsMarker(token) {
  if (token.includes(SECRET_MARKER)) return false;
  if (SECRET_MARKER.includes(token)) return true;
  for (let i = 1; i < SECRET_MARKER.length && i < token.length; i++) {
    if (token.endsWith(SECRET_MARKER.slice(0, i)) || token.startsWith(SECRET_MARKER.slice(-i))) return true;
  }
  return false;
}

function orderSecretGroups(byLength, markerOverlap) {
  const all = [...byLength.entries()].sort((a, b) => b[0] - a[0]);
  if (!markerOverlap) return all;
  const superGroups = [], restGroups = [];
  for (const [length, keys] of all) {
    const sup = keys.filter(key => key.includes(SECRET_MARKER));
    const rest = keys.filter(key => !key.includes(SECRET_MARKER));
    if (sup.length) superGroups.push([length, sup]);
    if (rest.length) restGroups.push([length, rest]);
  }
  return [...superGroups, [SECRET_MARKER.length, [SECRET_MARKER]], ...restGroups];
}

function buildSecretGroups(secrets) {
  const plainByLen = new Map(), allByLen = new Map(), seenPlain = new Set(), seenAll = new Set(), rawKeys = [];
  let plainOverlap = false, allOverlap = false, hasEscaped = false;
  const addTo = (map, seen, token, onOverlap) => {
    if (!token || seen.has(token)) return;
    seen.add(token);
    if (overlapsMarker(token)) onOverlap();
    const list = map.get(token.length) || [];
    list.push(token);
    map.set(token.length, list);
  };
  for (const key of secrets) {
    rawKeys.push(key);
    if (typeof key !== 'string' || !key) continue;
    addTo(plainByLen, seenPlain, key, () => { plainOverlap = true; });
    addTo(allByLen, seenAll, key, () => { allOverlap = true; });
    const escaped = JSON.stringify(key).slice(1, -1);
    if (escaped !== key) {
      hasEscaped = true;
      addTo(allByLen, seenAll, escaped, () => { allOverlap = true; });
      const doubleEscaped = JSON.stringify(escaped).slice(1, -1);
      if (doubleEscaped !== escaped) addTo(allByLen, seenAll, doubleEscaped, () => { allOverlap = true; });
    }
  }
  const plainGroups = orderSecretGroups(plainByLen, plainOverlap);
  const allGroups = hasEscaped ? orderSecretGroups(allByLen, allOverlap) : plainGroups;
  return { rawKeys, plainGroups, allGroups, hasEscaped };
}

function scanSecrets(raw, groups, holdTail) {
  if (!groups.length || !raw) return { ready: raw, pending: '', matched: [], bound: raw ? raw.length : 0 };
  const matched = [];
  let bound = raw.length;
  for (const [length, keys] of groups) {
    const hasPrev = matched.length > 0, next = hasPrev ? [] : matched;
    let m = 0, pos = 0;
    const fillGap = end => {
      while (pos + length <= end) {
        let best = -1;
        for (let i = 0; i < keys.length; i++) {
          const idx = raw.indexOf(keys[i], pos);
          if (idx >= 0 && idx + length <= end && (best < 0 || idx < best)) best = idx;
        }
        if (best < 0) break;
        next.push([best, best + length]);
        pos = best + length;
      }
    };
    if (hasPrev) {
      while (m < matched.length && matched[m][0] < bound) {
        fillGap(matched[m][0]); next.push(matched[m]); pos = matched[m][1]; m++;
      }
    }
    fillGap(bound);
    if (holdTail) {
      let nextBound = bound;
      const start = Math.max(pos, bound - length + 1);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i], first = key[0];
        let p = start;
        while (p < nextBound) {
          p = raw.indexOf(first, p);
          if (p < 0 || p >= nextBound) break;
          const uncertain = p + length <= raw.length ? raw.startsWith(key, p) : key.startsWith(raw.slice(p));
          if (uncertain) { nextBound = p; break; }
          p++;
        }
      }
      bound = nextBound;
    }
    if (hasPrev) {
      matched.length = 0;
      for (let i = 0; i < next.length; i++) if (next[i][1] <= bound) matched.push(next[i]);
    } else if (bound < raw.length && matched.length) {
      while (matched.length && matched[matched.length - 1][1] > bound) matched.pop();
    }
  }
  if (!matched.length) return { ready: bound === raw.length ? raw : raw.slice(0, bound), pending: bound === raw.length ? '' : raw.slice(bound), matched, bound };
  let ready = '', cursor = 0;
  for (const [start, end] of matched) { ready += raw.slice(cursor, start) + SECRET_MARKER; cursor = end; }
  return { ready: ready + raw.slice(cursor, bound), pending: bound === raw.length ? '' : raw.slice(bound), matched, bound };
}

function cleanJsonString(raw, fallback, cleanText) {
  const trimmed = raw.trim();
  const isContainer = trimmed.startsWith('{') && trimmed.endsWith('}') || trimmed.startsWith('[') && trimmed.endsWith(']');
  const isString = !isContainer && trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"');
  if (!isContainer && !isString) return fallback;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return fallback; }
  if (isString) {
    if (typeof parsed !== 'string') return fallback;
    const inner = parsed.trim();
    if (!(inner.startsWith('{') && inner.endsWith('}') || inner.startsWith('[') && inner.endsWith(']'))) return fallback;
    const next = cleanText(parsed);
    return next === parsed ? raw : JSON.stringify(next);
  }
  let changed = false;
  const cleaned = cleanValue(parsed, text => {
    const next = cleanText(text);
    if (next !== text) changed = true;
    return next;
  });
  if (!changed) return raw;
  const serialized = JSON.stringify(cleaned);
  try { if (JSON.stringify(JSON.parse(fallback)) === serialized) return fallback; } catch {}
  return serialized;
}

// Single-pass secret redactor and streaming splitter. Overlapping secrets always match longest first
// (leftmost on equal length), so chunked streaming and full-text redaction agree.
function createSecretCleaner(secrets, refresh = null) {
  let compiled = null;
  const getCompiled = () => {
    refresh?.();
    if (compiled && compiled.rawKeys.length === secrets.size) {
      let same = true;
      for (let i = 0; i < compiled.rawKeys.length; i++) if (!secrets.has(compiled.rawKeys[i])) { same = false; break; }
      if (same) return compiled;
    }
    return compiled = buildSecretGroups(secrets);
  };
  const pickGroups = (active, raw) => active.hasEscaped && raw.indexOf('\\') >= 0 ? active.allGroups : active.plainGroups;
  const cleanWith = (value, active) => {
    if (!active.plainGroups.length || typeof value !== 'string' || !value) return value;
    const scanned = scanSecrets(value, pickGroups(active, value), false);
    return scanned.ready === value ? value : cleanJsonString(value, scanned.ready, text => cleanWith(text, active));
  };
  const clean = value => typeof value !== 'string' || !value ? value : cleanWith(value, getCompiled());
  clean.split = raw => !raw ? { ready: raw, pending: '', matched: [], bound: 0 } : scanSecrets(raw, pickGroups(getCompiled(), raw), true);
  clean.finishPending = (raw, abort = false) => {
    if (!raw) return '';
    const active = getCompiled();
    if (!active.plainGroups.length) return raw;
    return abort && raw.length > PENDING_PLAIN_LIMIT ? SECRET_MARKER : cleanWith(raw, active);
  };
  clean.value = value => {
    const active = getCompiled();
    return active.plainGroups.length ? cleanValue(value, text => cleanWith(text, active)) : value;
  };
  return clean;
}

function maskUrl(value, visit) {
  const raw = value.href, cleaned = visit(raw);
  let copy;
  try { copy = new URL(cleaned); } catch { return cleaned; }
  let changed = cleaned !== raw;
  const cleanPart = text => {
    if (!text) return text;
    try {
      const decoded = decodeURIComponent(text), next = visit(decoded);
      return next === decoded ? text : next;
    } catch { return visit(text); }
  };
  for (const field of ['username', 'password', 'pathname', 'hash']) {
    const next = cleanPart(copy[field]);
    if (next !== copy[field]) { copy[field] = next; changed = true; }
  }
  const params = [...copy.searchParams.entries()];
  if (params.length) {
    let paramsChanged = false;
    const nextParams = params.map(([k, v]) => {
      const nk = visit(k), nv = visit(v);
      if (nk !== k || nv !== v) paramsChanged = true;
      return [nk, nv];
    });
    if (paramsChanged) {
      copy.search = '';
      for (const [k, v] of nextParams) copy.searchParams.append(k, v);
      changed = true;
    }
  }
  return changed ? copy : value;
}

// An error with every secret masked in its message, stack, causes and other fields. An error may be frozen and its stack is text
// already made, so what holds a secret is copied, keeping its class, name, code and cycles; one without any is returned itself.
function maskError(error, clean) {
  const copies = new Map();
  let masked = false;
  const copyProps = (source, target, keys) => {
    for (const key of keys) {
      let item;
      try { item = source[key]; } catch { continue; }
      if (item === undefined && !Object.hasOwn(source, key)) continue;
      const enumerable = Object.prototype.propertyIsEnumerable.call(source, key);
      Object.defineProperty(target, visit(key), { value: visit(item), enumerable, writable: true, configurable: true });
    }
  };
  const visit = value => {
    if (typeof value === 'string') {
      const text = clean(value);
      if (text !== value) masked = true;
      return text;
    }
    if (!value || typeof value !== 'object') return value;
    if (copies.has(value)) return copies.get(value);
    const proto = Object.getPrototypeOf(value), list = Array.isArray(value), plain = proto === null || proto === Object.prototype;
    if (!list && !plain) {
      if (value instanceof URL || Object.prototype.toString.call(value) === '[object URL]' && typeof value.href === 'string') {
        const keys = Reflect.ownKeys(value);
        let copy = maskUrl(value, visit);
        if (keys.length && typeof copy === 'object') {
          if (copy === value) copy = new URL(value.href);
          copies.set(value, copy);
          copyProps(value, copy, keys);
        } else copies.set(value, copy);
        return copy;
      }
      if (isMap(value)) {
        const copy = proto === Map.prototype ? new Map() : Object.setPrototypeOf(new Map(), proto);
        copies.set(value, copy);
        for (const [k, v] of Map.prototype.entries.call(value)) Map.prototype.set.call(copy, visit(k), visit(v));
        copyProps(value, copy, Reflect.ownKeys(value));
        return copy;
      }
      if (isSet(value)) {
        const copy = proto === Set.prototype ? new Set() : Object.setPrototypeOf(new Set(), proto);
        copies.set(value, copy);
        for (const item of Set.prototype.values.call(value)) Set.prototype.add.call(copy, visit(item));
        copyProps(value, copy, Reflect.ownKeys(value));
        return copy;
      }
    }
    const failure = !list && !plain && (isNativeError(value) || typeof value.message === 'string');
    if (!list && !plain && !failure) return value;
    const copy = list ? [] : failure ? Object.setPrototypeOf(new Error(), proto) : Object.create(proto);
    copies.set(value, copy);
    if (list) { for (const item of value) copy.push(visit(item)); return copy; }
    // A class may keep these on its prototype (a DOMException does), where a copy cannot read them.
    copyProps(value, copy, new Set([...Reflect.ownKeys(value), ...failure ? ['name', 'message', 'code', 'stack'] : []]));
    return copy;
  };
  const copy = visit(error);
  return masked ? copy : error;
}

// Coalesces !command stdout/stderr bursts into ~50ms incremental deltas with cross-chunk secret redaction.
function createShellDeltas(itemId, timers, publish, clean) {
  let rawPending = '', readyPending = '', emitted = '', timer = null, sent = 0, done = false;
  const resolveTail = abort => {
    if (!rawPending) return '';
    if (typeof clean?.finishPending === 'function') return clean.finishPending(rawPending, abort);
    return abort && rawPending.length > PENDING_PLAIN_LIMIT ? SECRET_MARKER : clean ? clean(rawPending) : rawPending;
  };
  const emitReady = () => {
    if (!readyPending) return;
    const text = readyPending; readyPending = '';
    emitted += text;
    publish('item.delta', { channel: 'output', text }, { itemId });
  };
  const flush = () => {
    if (timer) { timers.clearTimeout(timer); timer = null; }
    if (!done) emitReady();
  };
  return {
    push({ delta, stdout, stderr, combined } = {}, onOutput) {
      if (done) return;
      const full = combined ?? (typeof stdout === 'string' || typeof stderr === 'string' ? (stdout || '') + (stderr || '') : null);
      const text = typeof delta === 'string' ? delta : full !== null ? full.slice(sent) : '';
      if (full !== null) onOutput(full);
      if (!text) return;
      sent += text.length;
      if (full === null) onOutput(null, text);
      const raw = rawPending + text;
      if (typeof clean?.split === 'function') {
        const { ready, pending } = clean.split(raw);
        rawPending = pending;
        if (ready) readyPending += ready;
      } else {
        rawPending = '';
        readyPending += clean ? clean(raw) : raw;
      }
      if (readyPending && !timer) { timer = timers.setTimeout(flush, SHELL_DELTA_MS); timer?.unref?.(); }
    },
    stop({ flushPending = false, abort = false } = {}) {
      const tail = resolveTail(abort);
      const finalText = emitted + readyPending + tail;
      if (!done) {
        const hadTimer = !!timer;
        if (timer) { timers.clearTimeout(timer); timer = null; }
        if (flushPending) { readyPending += tail; emitReady(); }
        else if (!hadTimer && tail) { readyPending = tail; emitReady(); }
      }
      done = true; rawPending = ''; readyPending = '';
      return finalText;
    },
  };
}

// Why this computer's Claude Code cannot run the session, in the words its start says.
function cliFailure(error) {
  const message = error?.outdated ? 'Claude Code 版本过低，请升级到 2.1.317 或更高'
    : error?.unverified ? 'Claude Code 检查没有通过，无法通过 API 运行'
      : error?.code === 'native_cli_required' ? '未找到原生 Claude Code，无法通过 API 运行' : 'Claude API 会话无法启动。';
  return error?.code === 'native_cli_required' ? Object.assign(new Error(message), { code: error.code, beforeInput: true }) : startupFailure(error);
}
async function waitWithin(task, milliseconds, timers = globalThis) {
  let timer;
  try {
    await Promise.race([task, new Promise(resolve => {
      timer = timers.setTimeout(resolve, milliseconds);
      timer?.unref?.();
    })]);
  } finally { timers.clearTimeout(timer); }
}
// How long a message may wait to learn which account is signed in.
const ACCOUNT_READ_MS = 2000;
async function waitValue(task, milliseconds, timers = globalThis) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = timers.setTimeout(() => reject(new Error('timeout')), milliseconds);
      timer?.unref?.();
    })]);
  } finally { timers.clearTimeout(timer); }
}
// What a role shows of its work for the stuck check (agents/member-stuck.cjs), in the fields every CLI's role reports: its process, its
// turn, whether a command or only background work runs and when it last got on. Every message counts, thinking included, except the CLI's
// own heartbeats for a running tool. Messages alone are told at most every ACTIVITY_MS. A turn the CLI had queued starts with its first
// event, before the session begins it with the first whole reply.
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']), HEARTBEATS = new Set(['tool_progress', 'keep_alive']);
function createActivity(report, now) {
  const commands = new Set();
  let current = null, inTurn = null, told = {}, toldAt = -Infinity;
  const tell = evidence => { toldAt = now(); told = { ...told, ...evidence }; report(evidence); };
  const startsTurn = message => !message.parent_tool_use_id && !message.isSidechain && (['assistant', 'stream_event'].includes(message.type)
    || message.type === 'system' && ['init', 'thinking_tokens'].includes(message.subtype));
  const turnStarted = () => {
    if (inTurn) return;
    const at = now();
    inTurn = true;
    tell({ confirmedAt: at, turnStartedAt: at, lastMessageAt: at, commandRunning: commands.size > 0 });
  };
  return {
    process(cli) {
      current = cli;
      tell({ workerPid: cli.pid, processExitedAt: null, turnEndedAt: null, lastMessageAt: now() });
      void cli.ended.then(() => { if (current === cli) tell({ processExitedAt: now() }); });
    },
    turnStarted,
    turnEnded(turnOutcome, backgroundRunning) {
      const at = now();
      inTurn = false;
      commands.clear();
      tell({ turnEndedAt: at, turnOutcome, lastMessageAt: at, commandRunning: false, backgroundRunning });
    },
    message(event, backgroundRunning) {
      const { type, isReplay, message } = event;
      if (isReplay === true || HEARTBEATS.has(type)) return;
      if (inTurn === false && startsTurn(event)) turnStarted();
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        if (type === 'assistant' && block?.type === 'tool_use' && COMMAND_TOOLS.has(block.name)) commands.add(block.id);
        else if (block?.type === 'tool_result') commands.delete(block.tool_use_id);
      }
      const commandRunning = commands.size > 0, changed = commandRunning !== told.commandRunning || backgroundRunning !== told.backgroundRunning;
      if (changed || now() - toldAt >= ACTIVITY_MS) tell({ lastMessageAt: now(), commandRunning, backgroundRunning });
    },
  };
}

function createClaudeSession(spec, emit, dependencies) {
  // `executableVersion(file)`: what the check that resolved this computer's CLI read of its version (executable.cjs checkedVersion).
  const { loadSdk, resolveExecutable, executableVersion = checkedVersion, credentials, usage, now = Date.now, timers = globalThis, audit, runCommand = runShell,
    onCost = () => {}, observe = () => {}, onSession = () => {}, shellStopTimeoutMs = 3000 } = dependencies;
  // What this session saw of its route, told to the resolver with the generation its query began in.
  const billingOf = run => run.key ? 'api' : 'subscription';
  // What a query saw is told with the route it ran on: the saved key's refusal moves sessions to the sign-in, the sign-in's stops them.
  // An owner's turn the saved key refused (it is not valid, or its account cannot pay) closes the key's route: `keyRefused` says
  // that turn is to be carried on with the sign-in (leftKey). The refused query itself may be gone by then.
  function failed(code, error, run) {
    const open = dependencies.takesKey?.() === true;
    observe({ kind: 'failure', code, message: error?.message, observed: run.generation, via: billingOf(run) });
    if (open && run.key && spec.owner !== 'dispatch' && !dependencies.takesKey()) keyRefused = true;
  }
  // A query on another credential than a new one would take: the key was saved, replaced or cleared, or the saved key's
  // route closed or opened again (a busy query keeps its route until its turn ends).
  const keyChanged = run => run.keyVersion !== dependencies.credentialVersion?.();
  const outdated = run => keyChanged(run) || !run.busy && !!run.key !== (dependencies.takesKey?.() ?? !!run.key);
  // The account and billing a message sent now goes out on, as the owner sees it. The host tells which account is signed in.
  const accountNow = () => ({ billing: `${dependencies.credentialVersion?.()}:${dependencies.takesKey?.()}`, signIn: spec.accountScope?.() ?? null });
  // The account Claude Code is signed in with now, as the opaque name the quota readings carry (agent-usage.cjs readClaudeAccountCache):
  // Claude Code's own record of its last sign-in, read again each time. The SDK's accountInfo() keeps the account its process started
  // with. Null when the saved key pays, on a server, or when it cannot be told in time (a home folder that hangs): then nothing is compared.
  let accountId = null;
  async function accountScope() {
    let read = null;
    if (spec.kind !== 'ssh' && !dependencies.takesKey?.()) try { read = await waitValue(dependencies.readAccount?.(spec.env), ACCOUNT_READ_MS, timers); } catch { }
    return accountId = read?.connection?.scopeId ?? null;
  }
  // What a message is sent under. No send waits for the read, and only one that waited for something (`waited`) is compared later.
  function accountAtSend() {
    const account = { ...accountNow(), own: null, waited: false };
    if (spec.owner !== 'dispatch') account.read = accountScope().then(own => { account.own = own; });
    return account;
  }
  const waitsFor = (account, task) => { account.waited = true; return task; };
  async function accountAtRelease(items) {
    if (spec.owner === 'dispatch' || !items?.length) return null;
    await Promise.all(items.map(({ account }) => account.read));
    return accountScope();
  }
  const stream = createEventStream(spec, emit, now), secrets = new Set();
  const sent = new Map(), results = new Set(), internalIds = new Set();
  let active, opening, preparing, closing, sdk, executable, version = null, release = false, starting = false, started = false, closed = false, stopping = false;
  let providerId = spec.providerSessionId || null, state = 'starting', turnId = null, turnInputId = null;
  let apiObservedAt = null, limits = null, resultCost = 0, observedModel = null, initialRoutingSent = false;
  let routingGeneration = 0, routing = null, deferring = null;
  // What was last seen to run under the chosen seat: a difference stays told, across a parked query too, until the chosen value is seen.
  let seenRoute = {}, lastRoute = null, fallback = null;
  // The cause of the retry the owner sees now, until output resumes, its turn ends or another error takes its place.
  let retryTold = null;
  const toldUltracode = new Set();
  let providerFailure = null, shellAbort = null, routeTold = null, keyRefused = false;
  let hadQuery = false, parked = false, parking = null, waking = null, wakeOrder = null, wakeFailure = null;
  // The owner's stops so far, and the sends not answered yet: a stop takes back what was waiting when it came.
  let stops = 0, sending = 0, shellWaiting = false;
  // The messages sent so far and not settled yet, which the next one waits for, and why the last start for a message failed.
  let order = null, startFailure = null;
  let resumable = Boolean(spec.providerSessionId), lastConnection = null, cachedModels = null;
  const commandCache = { list: null, fromEvent: false, slash: null, terminal: null };
  // An SSH project's channel to the server (remote.cjs), whose Claude Code runs every query of this session.
  let remote = null;
  // The CLI process on this computer that was started last (owner-process.cjs, worker-process.cjs). It can outlive its query.
  let cli = null;
  // CLIs that left to rest while the conversation went on: what they started ends when it closes or its model changes.
  const rested = [];
  const endRested = () => { for (const { cli: gone } of rested.splice(0)) void gone.endKept(); };
  // The commands last listed, with the repository's own: one of those runs even under a name Agentrix refuses.
  let knownCommands = [];
  // Whether the CLI runs as root, on the server or on this computer (query.cjs queryOptions).
  let root = false;
  // Settings → Claude Code 权限 now, for the owner's session (a role keeps its role policy).
  // The Researcher asks nothing but its questions, whatever Settings say (policy.cjs isResearcher).
  const permissionsOf = () => isResearcher(spec) ? 'ask' : ownerPermissions(dependencies.permissions?.() ?? spec.permissions);
  const remoteAbort = new AbortController();
  const shellControllers = new Set();
  // A stopped command whose end never arrives (a server that lost the close) must not hold up the query and the channel behind it.
  async function stopShells(foregroundOnly = false) {
    const jobs = [...shellControllers].filter(job => !foregroundOnly || !job.returned);
    for (const job of jobs) job.abort.abort();
    await waitWithin(Promise.allSettled(jobs.map(async job => { try { await job.task; } finally { await job.closed; } })), shellStopTimeoutMs);
    for (const job of jobs) {
      job.stop?.();
      shellControllers.delete(job);
    }
  }
  let secretVersion = null, secretSyncedAt = -Infinity;
  function syncSecret(force = false) {
    if (typeof credentials?.read !== 'function') return;
    const version = dependencies.secretVersion ? dependencies.secretVersion() : dependencies.credentialVersion?.();
    if (version !== undefined) {
      if (version === secretVersion) return;
    } else if (!force && now() - secretSyncedAt < SECRET_SYNC_MS) return;
    try {
      const saved = credentials.read();
      if (saved) secrets.add(saved);
      if (version !== undefined) secretVersion = version;
      secretSyncedAt = now();
    } catch {}
  }
  const unlistenSecret = dependencies.onSecret?.(key => { if (typeof key === 'string' && key) secrets.add(key); });
  const shells = new Map(), clean = createSecretCleaner(secrets, syncSecret);
  function cleanError(error) {
    syncSecret(true);
    return secrets.size ? maskError(error, clean) : error;
  }
  const cleanAbort = raw => {
    syncSecret();
    if (!secrets.size || typeof raw !== 'string' || !raw) return raw;
    const { ready, pending } = clean.split(raw);
    return ready + clean.finishPending(pending, true);
  };
  const rates = new TokenRates('claude'), tally = createTally(clean);
  let rateUsage = { input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null, contextWindow: null, costUsdMicros: null, costEstimated: null };
  let lastUsageAt = -Infinity, usageTimer = null, usagePending = false;
  let replaying = false;
  const clearUsageTimer = () => { if (usageTimer) { timers.clearTimeout(usageTimer); usageTimer = null; } usagePending = false; };
  const publish = (type, payload, extra) => {
    if (type === 'usage.updated') rateUsage = payload;
    if (type === 'error') retryTold = payload.willRetry ? payload.message : null;
    // Only a session that holds a secret has one to mask: without one the payload goes on as it is, never changed here.
    let cleaned = clean.value(payload);
    if (type === 'item.upsert' && cleaned.kind === 'user-message' && cleaned.content && !cleaned.content.internal
      && internalIds.has(cleaned.content.clientMessageId || extra?.itemId)) {
      cleaned = { ...cleaned, content: { ...cleaned.content, internal: true } };
    }
    return stream.publish(type, cleaned, replaying ? { ...extra, silent: true } : extra);
  };
  // The helper of an SSH project's role runs on its server, where no stuck check asks.
  const activity = spec.owner === 'dispatch' && spec.kind !== 'ssh' ? createActivity(evidence => publish('worker.activity', evidence), now) : null;
  const setState = (next, reason = null) => { state = next; publish('session.state', { state, reason }); tellUltracode(); };
  const requests = createRequests({ publish, isActive: () => turnId !== null || !!shellAbort, state: next => { if (!closed && !stopping) setState(next); }, clean,
    translate: dependencies.translate });
  const captureReply = emit.captureReply && ((itemId, update) => emit.captureReply(turnId, itemId, update));
  const normalize = createNormalizer(publish, clean, captureReply, spec.kind !== 'ssh'), policy = createPolicy(spec, audit);
  function replayedModel(history) {
    for (let i = history.length - 1; i >= 0; i--) {
      const message = history[i];
      if (message?.type !== 'assistant' || message.parent_tool_use_id || message.isSidechain) continue;
      const model = agentSettings(null, 'claude', message)?.model;
      if (model) return model;
    }
    return null;
  }
  const declaredRoute = () => ({ model: spec.model || null, effort: spec.effort || null, fast: spec.fast ?? null });
  const publishRoute = route => { lastRoute = route; publish('routing.updated', route); };
  function tellFallback(notice) {
    initialRoutingSent = true;
    const { declared, effective, observed } = lastRoute ?? { declared: declaredRoute(),
      effective: { model: spec.model || null, effort: null, fast: null }, observed: { model: null, effort: null, fast: null } };
    publish('routing.updated', { declared, effective, observed, reason: 'model_fallback', notice });
  }
  function publishSeatRouting(historyModel = null) {
    if (closed || stopping || active?.initialized || routing) return;
    const declaredModel = spec.model || null, effectiveModel = declaredModel || historyModel;
    if (!effectiveModel) return;
    // A seat may name a family (opus): the history holds the release that answered.
    const own = !declaredModel || historyModel === declaredModel || historyModel?.startsWith(`claude-${declaredModel}-`);
    const observedHistory = historyModel && own ? historyModel : null;
    if (observedHistory) {
      if (initialRoutingSent && observedModel === observedHistory) return;
      observedModel = observedHistory;
    } else if (initialRoutingSent) return;
    initialRoutingSent = true;
    publishRoute({
      declared: declaredRoute(),
      effective: { model: effectiveModel, effort: null, fast: null },
      observed: { model: observedHistory, effort: null, fast: null }, reason: null,
    });
  }
  function publishRouting(run, observed) {
    if (routing || run.routingGeneration !== routingGeneration || observed === run.routingObserved) return;
    run.routingObserved = observed;
    const { model, effort, fast } = observed;
    tellRouting(run, { model, effort, fast });
  }
  // `run.confirmed`: the seat Claude Code took over while it ran. What neither it nor a report confirmed is null.
  function tellRouting(run, observed) {
    const effective = {};
    for (const key of ['model', 'effort', 'fast']) {
      effective[key] = observed[key] ?? run?.confirmed?.[key] ?? null;
      if (observed[key] != null) seenRoute[key] = observed[key];
    }
    const declared = declaredRoute();
    const gaps = routeGaps(spec, { ...effective, ...seenRoute }, fallback);
    for (const gap of gaps.length ? gaps : [{ reason: null }]) publishRoute({ declared, effective, observed, ...gap });
  }
  // Why the owner's Ultracode is not in use, each reason once, on the route report as its own sentence. The window ends such a
  // sentence as a turn begins or a report agrees, so it waits for idle, for a resumed history's report and for a standing difference.
  function tellUltracode() {
    const unsure = active?.ultracodeUnsure === true;
    if (!unsure && spec.ultracode !== true || spec.owner === 'dispatch' || closed || stopping || turnId || routing || state !== 'idle') return;
    if (lastRoute ? lastRoute.notice : providerId) return;
    const why = unsure ? 'unconfirmed' : ownAgentsOff(spec) ? 'conductor' : active?.ultracodeRefused ? 'unsupported' : null;
    if (!why || toldUltracode.has(why)) return;
    toldUltracode.add(why);
    tellFallback(ULTRACODE_NOTICES[why]);
  }
  const clearRetry = () => { if (retryTold) publish('error', { code: 'provider_error', message: '', retryable: false, willRetry: false, stage: 'turn' }); };
  // What Claude Code did by itself, told to the owner. A role's end reads every error as why it failed, so a role is told none.
  function tellCli(run, message) {
    // A new request of the turn: it went on from the refusal, which may have been a helper's.
    if (message.event?.type === 'message_start' && !message.parent_tool_use_id) run.modelRefusal = null;
    if (message.type === 'stream_event' || message.type === 'assistant' && !message.error && message.message?.model !== '<synthetic>') return clearRetry();
    if (message.type !== 'system' || run.interruptedInputs) return;
    if (message.subtype === 'model_refusal_fallback') return tellModelFallback(run, message);
    if (spec.owner === 'dispatch') return;
    const tell = (code, text) => publish('error', { code, message: text, retryable: false, willRetry: false, stage: 'turn' });
    if (message.subtype === 'api_retry') {
      const cause = retryCause(message);
      if (cause !== retryTold) publish('error', { code: 'provider_error', message: cause, retryable: true, willRetry: true, stage: 'turn' });
    } else if (message.subtype === 'model_refusal_no_fallback') {
      run.modelRefusal = `${message.original_model} 拒绝了这次请求，没有其他模型接手。`;
      tell('model_refusal', run.modelRefusal);
    } else if (message.subtype === 'permission_denied' && !run.deniedCalls.has(message.tool_use_id)) {
      run.deniedCalls.add(message.tool_use_id);
      tell('permission_denied', `Claude Code 自动拒绝了 ${message.tool_name} 操作，没有执行。`);
    }
  }
  // A refused request that another model answered. For the session it stands as the difference from the chosen model; for a
  // sub-agent (scope 'local') it is one sentence, which must not take the place of a difference that stands.
  function tellModelFallback(run, { scope, original_model: refused, fallback_model: model }) {
    if (routing || run.routingGeneration !== routingGeneration) return;
    if (scope !== 'local') {
      fallback = { model, notice: `${refused} 拒绝了这次请求，已改用 ${model}。` };
      publishRouting(run, { effort: null, fast: null, ...run.routingObserved, model });
    }
    if (!lastRoute?.notice) tellFallback(scope === 'local' ? `${refused} 拒绝了助手的请求，已由 ${model} 回答。` : fallback.notice);
  }
  // A model or version without Ultracode takes the setting and ignores it; only this answer of Claude Code says so. The SDK does
  // not document the method, and nothing is said where it is missing or does not know.
  async function checkUltracode(run) {
    if (!run.ultracode || typeof run.query.getSettings !== 'function') return;
    const generation = routingGeneration, settings = await run.query.getSettings().catch(() => null);
    if (active !== run || !run.ultracode || generation !== routingGeneration || settings?.applied?.ultracode !== false) return;
    run.ultracodeRefused = true; tellUltracode();
  }
  function ultracodeTaken(run) {
    Object.assign(run, { ultracodeRefused: false, ultracodeUnsure: false });
    toldUltracode.delete('unconfirmed');
  }
  const ultracodeSettled = run => !run.ultracodeChange && run.ultracode === ultracodeOn(spec);
  // Sends the mode's Ultracode where another was sent last: Claude Code takes settings in the order they come, so `run.ultracode`
  // is the last one sent and only the newest answer counts. Refused or late, the value is unknown (null) and goes again before the
  // next message. A query that did not take it over ends if idle, and the next message opens another; a seat change keeps its own.
  function sendUltracode(run) {
    const ultracode = ultracodeOn(spec);
    if (run.closing || run.ultracode === ultracode) return;
    run.ultracode = ultracode;
    const answer = (async () => waitValue(run.query.applyFlagSettings({ ultracode }), spec.rpcTimeoutMs || 8000, timers))();
    const change = run.ultracodeChange = answer.then(() => true, () => false).then(taken => {
      if (run.ultracodeChange !== change) return;
      run.ultracodeChange = null;
      if (taken) { ultracodeTaken(run); void checkUltracode(run); return; }
      run.ultracode = null;
      if (active === run && !run.busy && !run.background.size && !routing) cancelQuery(run, 'path_changed');
    });
  }
  // Until the query has the mode's Ultracode or an answer failed. True where a seat change came between: it is asked again after it.
  async function followMode(run) {
    while (!run.closing && !routing && !ultracodeSettled(run)) {
      sendUltracode(run);
      await run.ultracodeChange;
      if (run.ultracode === null) break;
    }
    return !!routing;
  }
  // A message's turn to follow the mode, behind the ones that came before it, for no longer than one change may take.
  const ultracodeTurn = (run, ahead) => waitValue(ahead ? ahead.then(() => followMode(run)) : followMode(run), spec.rpcTimeoutMs || 8000, timers)
    .catch(() => false);
  async function applyMode() {
    if (preparing) await preparing.catch(() => {});
    do {
      while (routing) await routing.catch(() => {});
      if (active) await followMode(active);
    } while (routing);
  }
  // A reply names the model that wrote it, without the context suffix the session's own report may carry.
  function observeReply(run, message) {
    const before = run.routingObserved, seen = agentSettings(before, 'claude', message);
    const model = before?.model && seen?.model && sameModel(seen.model, before.model) ? before.model : seen?.model;
    if (seen === before || before && ['effort', 'fast'].every(key => seen[key] === before[key]) && model === before.model) return;
    publishRouting(run, { ...seen, model });
  }
  // The effort a turn really ran with, as Claude Code's hooks tell it: it is what the window then shows.
  function observeEffort(run, level) {
    if (closed || stopping || active !== run || run.closing || run.interruptedInputs) return;
    publishRouting(run, agentSettings(run.routingObserved, 'claude', { type: 'system', subtype: 'init', effort: level }));
  }
  // Stop belongs to the whole query and carries no user_message_uuid. After a switch, only Claude Code's
  // prompt_id shared with UserPromptSubmit can tie it to this turn, even after the first new reply arrives.
  function bindStopPrompt(run, hooks) {
    let prompt;
    hooks.UserPromptSubmit = [{ hooks: [async input => {
      run.process.observeHook(input);
      if (!input.agent_id && turnId && !routing && !run.interruptedInputs) prompt = { id: input.prompt_id, turnId, generation: routingGeneration };
      return {};
    }] }];
    const [stop] = hooks.Stop[0].hooks;
    hooks.Stop[0].hooks[0] = async input => {
      run.process.observeHook(input);
      if (run.rerouted && (!input.prompt_id || input.prompt_id !== prompt?.id || turnId !== prompt.turnId || routingGeneration !== prompt.generation)) return {};
      return stop(input);
    };
  }
  // What a park has to know of the process, asked only of a session that can be parked: the folder after each tool, which these
  // hooks name (Claude Code 2.1.358 sends no CwdChanged), and the settings' own hook commands (hook_started, hook_response).
  function watchProcess(run, options) {
    if (spec.owner === 'dispatch' || spec.kind === 'ssh') return;
    options.includeHookEvents = true;
    for (const name of ['PostToolUse', 'PostToolBatch']) {
      const inner = options.hooks[name]?.[0].hooks[0];
      options.hooks[name] = [{ hooks: [async (input, ...rest) => { run.process.observeHook(input); return inner ? inner(input, ...rest) : {}; }] }];
    }
  }
  // `reason`: why a message comes back, in words for the owner.
  function receipt(id, status, reason) {
    if (!sent.has(id) || sent.get(id) === status) return;
    sent.set(id, status); publish('input.receipt', { clientMessageId: id, status, ...(reason && { reason }) });
  }
  // Why a message that was not sent comes back: the error that stopped it when it speaks to the owner, else what the session is now.
  function whyUnsent(error) {
    if (error?.code === 'interrupted') return UNSENT.stopped;
    if (closed || stopping) return UNSENT.closed;
    if (error?.beforeInput) return error.message;
    return canContinue() ? UNSENT.failed : UNSENT.unavailable;
  }
  // The inputs a frame says its turn took, in the order it took them: the whole batch (`user_message_uuid` is its last), then
  // any folded in. A turn this session has not begun yet (its first frames come before the reply that begins it) holds them
  // until it begins, so each input is told as taken inside the turn that took it, never the one before.
  const untold = [];
  const pendingInput = id => ['queued', 'delivered'].includes(sent.get(id));
  const messageInputIds = message => [...message.user_message_uuids || [], ...message.user_message_uuid ? [message.user_message_uuid] : []];
  function consumed(run, message) {
    if (message.parent_tool_use_id || message.isSidechain) return;
    for (const id of messageInputIds(message)) {
      if (run.returned.has(id)) continue;
      if (run.interruptedInputs && !run.interruptedInputs.has(id)) continue;
      const read = { id, answered: isModelOutput(message) };
      if (turnId) tellRead(read);
      else untold.push(read);
    }
  }
  const isModelOutput = ({ type, message, event }) => ['assistant', 'stream_event'].includes(type) && (message ?? event?.message)?.model !== '<synthetic>';
  // As the session closes, Claude Code may name a message it has just picked up, in an init or the result of the turn it cut off, and have
  // written it nowhere. Only what the model puts out for it says then that it was read.
  function tellRead({ id, answered }) { if (answered || !stopping) receipt(id, 'consumed'); }
  function tellConsumed() { untold.splice(0).forEach(tellRead); }
  function hasStreamStartOutput(message) {
    if (message.type !== 'stream_event' || message.event?.type !== 'content_block_start') return false;
    const text = message.event.content_block?.text ?? message.event.content_block?.thinking;
    return typeof text === 'string' && text.trim().length > 0;
  }
  function replyOwner(run, keys, foreign, currentOwner) {
    const prior = keys.find(key => run.replyOwners.has(key) && run.replyOwners.get(key) !== turnId);
    const owner = foreign ? null : prior !== undefined ? run.replyOwners.get(prior) : currentOwner;
    for (const key of keys) {
      if (!key || run.replyOwners.has(key)) continue;
      run.replyOwners.set(key, owner);
      if (run.replyOwners.size > 2000) run.replyOwners.delete(run.replyOwners.keys().next().value);
    }
    return owner;
  }
  const besidesReply = message => message.error || message.isMeta || message.is_meta || message.isCompactSummary || message.local_command_run;
  // An internal notice that started this turn is read once this turn emits model output or a tool call,
  // even without user_message_uuid; late output from earlier turns, other inputs, or pre-delivery never counts.
  function observeTurnReply(run, message) {
    if (message.parent_tool_use_id || message.isSidechain) return;
    if (message.type !== 'assistant' && message.type !== 'stream_event') return;
    const ids = messageInputIds(message);
    const foreign = ids.length > 0 && (!turnInputId || !ids.includes(turnInputId));
    const currentOwner = !foreign && turnId && (!turnInputId || !internalIds.has(turnInputId) || sent.get(turnInputId) === 'delivered') ? turnId : null;
    const canConsume = () => !!turnId && !!turnInputId && internalIds.has(turnInputId)
      && sent.get(turnInputId) === 'delivered' && (!run.interruptedInputs || run.interruptedInputs.has(turnInputId));
    if (message.type === 'stream_event') {
      const event = message.event;
      if (event?.type === 'message_start') {
        const owner = replyOwner(run, [event.message?.id, message.uuid].filter(Boolean), foreign, currentOwner);
        run.stream = { owner, synthetic: event.message?.model === '<synthetic>' || !!message.error };
        return;
      }
      if (event?.type === 'message_stop') { run.stream = null; return; }
      if (!run.stream || run.stream.synthetic || foreign || besidesReply(message) || run.stream.owner !== turnId || !canConsume()) return;
      if (hasModelReply(message) || hasStreamStartOutput(message)) receipt(turnInputId, 'consumed');
      return;
    }
    const owner = replyOwner(run, [message.message?.id, message.uuid].filter(Boolean), foreign, currentOwner);
    if (owner !== turnId || !canConsume()) return;
    if (!besidesReply(message) && hasModelReply(message)) receipt(turnInputId, 'consumed');
  }
  function unreadAfter(message, scope = null) {
    const ids = messageInputIds(message);
    if (!ids.length) return [];
    const ack = new Set(ids), keys = [...sent.keys()];
    let last = -1;
    for (let i = keys.length - 1; i >= 0; i--) if (ack.has(keys[i])) { last = i; break; }
    return last >= 0 ? keys.slice(last + 1).filter(id => (!scope || scope.has(id)) && pendingInput(id)) : [];
  }
  // What Claude Code announced as started is read by the turn that ends, also where its result names no message (a turn that failed
  // in its setup). A message after the ones the result names may be the next turn's: it stays for that one. A stop settles its own.
  function settleStarted(run, message) {
    if (run.interruptedInputs || stopping) return;
    const later = new Set(unreadAfter(message));
    for (const id of run.startedInputs) {
      if (later.has(id)) continue;
      run.startedInputs.delete(id);
      if (pendingInput(id)) receipt(id, 'consumed');
    }
  }
  const publishRateUsage = (at = now()) => { clearUsageTimer(); lastUsageAt = at; publish('usage.updated', rateUsage); };
  function scheduleRateUsage(message, at) {
    if (message.type === 'stream_event' && message.event?.type === 'message_start') return;
    const elapsed = Math.max(0, at - lastUsageAt);
    if (elapsed >= USAGE_THROTTLE_MS) return publishRateUsage(at);
    usagePending = true;
    if (!usageTimer) {
      usageTimer = timers.setTimeout(() => {
        usageTimer = null;
        if (usagePending && !closed && !stopping && turnId) publishRateUsage(now());
        else usagePending = false;
      }, USAGE_THROTTLE_MS - elapsed);
      usageTimer?.unref?.();
    }
  }
  function begin(origin, clientMessageId) {
    turnId = randomUUID(); turnInputId = clientMessageId ?? null; stream.turn(turnId);
    rates.nativeBegin(now());
    clearUsageTimer(); lastUsageAt = -Infinity;
    rateUsage = { ...rateUsage, round: null };
    publish('turn.started', { origin, clientMessageId }); activity?.turnStarted(); setState('running');
    tellConsumed();
  }
  function endTurn(outcome) {
    if (usagePending) publishRateUsage();
    else clearUsageTimer();
    clearRetry();
    publish('turn.completed', outcome);
    activity?.turnEnded(outcome.status, active?.background.size > 0);
    rates.nativeEnd(); turnId = null; turnInputId = null; stream.turn(null);
  }
  function beginReply(run, message) {
    // Only the CLI's acknowledgement of a waiting owner message can arm completion. Background replies can arrive first.
    const owner = !stopping && spec.owner !== 'dispatch' && !run.interruptedInputs && untold.findLast(({ id }) => pendingInput(id) && !internalIds.has(id))?.id;
    if (!owner && message.type === 'result') return tellConsumed();
    run.busy = true;
    begin(owner ? 'user' : 'automatic', owner || message.user_message_uuid || null);
  }
  const canContinue = () => dependencies.canContinue?.() !== false;
  function providerBlocked(internal = false) {
    if (!providerFailure) return null;
    if (spec.owner !== 'dispatch' && dependencies.providerReady?.()) { providerFailure = null; return null; }
    if (internal) return { status: 'rejected', reason: providerFailure.code };
    throw providerFailure;
  }
  function stopSubagents(run, { keep = null, keepTools = null, at = now() } = {}) {
    // These starts already reached the host. Their cached bindings can end them even after fresh callbacks lose ownership.
    if (!keep) run.activeSubagents.clear();
    else for (const id of [...run.activeSubagents]) {
      const toolUseId = run.subagents.get(id)?.signal?.toolUseId;
      if (!keep.has(id) && !(toolUseId && keepTools?.has(toolUseId))) run.activeSubagents.delete(id);
    }
    const children = [...run.subagents].filter(([id, { signal }]) => !keep?.has(id) && !(signal.toolUseId && keepTools?.has(signal.toolUseId)));
    for (const [id] of children) run.subagents.delete(id);
    for (const [, { signal, binding }] of children) {
      try { void Promise.resolve(spec.onSubagent({ ...signal, kind: 'stop', outcome: 'killed', transcriptPath: null, at: Math.max(at, signal.at) }, binding)).catch(() => {}); }
      catch { }
    }
  }
  function cancelQuery(run, reason) {
    if (run.closing) return;
    run.closing = reason;
    stopSubagents(run);
    run.queue.close(); run.abort.abort();
    try { run.query.close(); } catch { }
  }
  // Only a query with no background tasks is renewed: one with tasks keeps its credential, and the session's messages
  // and automatic turns go on with it until they finish; its next turn end (pump) or next message then renews it.
  const renewable = run => !run.busy && outdated(run) && !run.background.size;
  async function renewCredentials(run) {
    cancelQuery(run, 'credentials_changed'); await run.task;
  }
  // Stop covers only inputs already sent when it was pressed. Its result can arrive after more sends.
  function markInterrupted(run, expand = false) {
    if (!run.interruptedInputs) {
      // What waits in the session (afterDrop) never reached this query, so its stop says nothing of it.
      const waiting = new Set(run.afterDrop?.map(item => item.clientMessageId));
      run.interruptedInputs = new Set([...sent.keys()].filter(id => !waiting.has(id)));
      run.interruptedAt = now();
      run.stopResultTimedOut = null;
    } else if (expand) for (const id of sent.keys()) run.interruptedInputs.add(id);
  }
  // A plain stop has Claude Code drop the messages it has not read, so its query and the background work in it go on. Its answer lists
  // them, and the pump waits for it (`recalling`). A Claude Code that cannot do it (an older one on a server) takes a plain interrupt.
  function interruptQuery(run, recall) {
    if (!recall || !run.recallsQueue) return run.query.interrupt();
    const settled = run.query.interrupt({ cancelQueued: true }).then(answer => settleDropped(run, answer?.cancelled || []));
    run.recalling = settled.catch(() => {});
    return settled;
  }
  // What Claude Code dropped comes back at once; whatever else was sent before the stop is settled by the turn's result as ever. With no
  // turn under way and nothing left to start one, no result follows (Claude Code 2.1.332): the stop is over with this answer.
  function settleDropped(run, cancelled) {
    if (closed || run.closing) return;
    const dropped = cancelled.filter(pendingInput), ownTurn = dropped.includes(turnInputId);
    for (const id of dropped) { receipt(id, 'rejected', stopping ? UNSENT.closed : UNSENT.stopped); run.returned.add(id); }
    run.recallAnswered = !!run.interruptedInputs;
    if (!dropped.length || run.underWay || turnId && !ownTurn) return;
    // close() settles the rest.
    if (stopping) { run.stoppedResult?.resolve(); return; }
    const waiting = new Set(run.afterDrop?.map(item => item.clientMessageId));
    if ([...sent.keys()].some(id => pendingInput(id) && !waiting.has(id))) return;
    for (const id of run.shellInputs || []) delete shells.get(id)?.reject;
    if (ownTurn) endTurn(turnResult({}, { interrupted: true }));
    clearTurn(run);
    run.busy = false; run.strayEnd = true;
    const items = sameAccountOnly(run.afterDrop?.splice(0) || []);
    if (!run.background.size && (outdated(run) || !canContinue() || spec.owner === 'dispatch' && !items.length)) cancelQuery(run, 'path_changed');
    if (items.length) deliverLater(items);
    else setState(requests.size() ? 'waiting' : 'idle');
    run.stoppedResult?.resolve(); run.stoppedResult = null;
  }
  // A result that comes although the stop's answer had settled everything: it names only what came back, or, once at most and before
  // Claude Code starts another message (`strayEnd`), nothing at all. Its usage counts, but it ends no turn.
  function endsNothing(run, message) {
    if (!run.returned.size || run.returned.has(turnInputId)) return false;
    const ids = messageInputIds(message);
    return ids.length ? ids.every(id => run.returned.has(id)) : run.strayEnd && (!turnId || pendingInput(turnInputId));
  }
  // What a query keeps of one turn, or of a stop, and drops with its end.
  function clearTurn(run) {
    Object.assign(run, { turnInputs: [], shellInputs: null, modelReplied: false, executed: false, synthetic: false, quotaRejected: false,
      interruptedInputs: null, interruptedAt: null, stopResultTimedOut: null, stream: null, turnEnded: false, limitCandidate: null, limitReason: null,
      limitMessage: null, modelRefusal: null, refusedReply: null, compactionStarted: false, compactFailure: null, dropQueue: false,
      recalling: null, recallAnswered: false, underWay: false });
    run.turn.clear(); run.deniedCalls.clear();
  }
  // Wait for the stopped turn's result while another input, or an unread internal notice that started this turn, is still pending.
  const hasPendingStopInput = run => !!run.interruptedInputs
    && [...run.interruptedInputs].some(id => pendingInput(id) && (id !== turnInputId || internalIds.has(id)));
  // Bound waiting for an interrupted turn's result so unresponsive turns fall through to shutdown once,
  // without hanging forever or repeating the same grace inside close().
  async function waitStopResult(run, result, timeoutMs = STOP_RESULT_TIMEOUT_MS) {
    if (run.stoppedResult !== result || run.stopResultTimedOut === result) return;
    const remaining = run.interruptedAt == null ? timeoutMs : timeoutMs - (now() - run.interruptedAt);
    if (remaining <= 0) {
      if (run.stoppedResult === result) run.stopResultTimedOut = result;
      return;
    }
    let settled = false;
    await waitWithin(result.promise.then(() => { settled = true; }), remaining);
    if (!settled && run.stoppedResult === result) run.stopResultTimedOut = result;
  }
  async function routingSettled() { while (routing) await routing.catch(() => {}); }
  async function interrupt({ keepQueue = true } = {}) {
    if (!observing) {
      waking = null;
      if (opening && !opening.closing) {
        cancelQuery(opening, 'interrupted');
        opening = null;
        preparing = null;
      }
    }
    const run = active, waiting = state === 'waiting' || requests.holding();
    const busy = run && !run.closing && (run.busy || turnId);
    const end = !keepQueue && busy ? run.stoppedResult ??= Promise.withResolvers() : null;
    if (busy) {
      if (!keepQueue && run.afterDrop?.length) rejectDeferred(run.afterDrop.splice(0), UNSENT.stopped);
      markInterrupted(run, !keepQueue);
      if (!keepQueue) run.dropQueue = true;
    }
    requests.cancel();
    const shellsStopped = stopShells(true);
    if (busy || waiting && run && !run.closing) {
      try { await interruptQuery(run, !keepQueue && busy && hasPendingStopInput(run)); }
      catch (error) { if (end && run.stoppedResult === end) run.stopResultTimedOut = end; throw error; }
    }
    await shellsStopped;
    if (end) await waitStopResult(run, end, hasPendingStopInput(run) ? (spec.rpcTimeoutMs > 0 ? spec.rpcTimeoutMs : 8000) : STOP_RESULT_TIMEOUT_MS);
  }
  // No turn runs and only background work is left, with what it asks the owner: a new seat reaches the query without a stop.
  const onlyBackground = () => !!active && !active.closing && !active.busy && !turnId && active.background.size > 0
    && requests.every(agentId => active.background.has(agentId));
  // The SDK acknowledges interrupt before it emits the final result. Keep the accounting reader alive until then.
  async function stopForRouting(run) {
    const end = run && !run.closing && (run.busy || turnId) ? run.stoppedResult ??= Promise.withResolvers() : null;
    let stopped = false;
    const task = Promise.all([interrupt(), end?.promise]).then(() => { stopped = true; });
    task.catch(() => {});
    await waitWithin(task, spec.rpcTimeoutMs || 8000);
    if (!stopped) throw new Error('interrupt_timeout');
  }
  // The query's stream is over. A text still in this session's own queue never left the app and comes back as not sent; one handed to
  // Claude Code may have been read. A role's stays unknown either way: its run resumes with what is unread, but not with what came back.
  const givesBack = spec.owner !== 'dispatch';
  function settleLost(reason) {
    settleInterrupted([...sent.keys()], new Set(), givesBack, reason);
  }
  function rejectDeferred(items, reason) {
    for (const item of items) if (sent.get(item.clientMessageId) === 'queued') receipt(item.clientMessageId, 'rejected', reason);
  }
  // What waited goes out only on the account and billing the owner saw when sending, and comes back otherwise. Nobody saw one for a
  // notice or a role's message. `own`: the account read for this release (accountAtRelease). `rebilled`: see handleQueryFailure.
  const accountCounts = internal => !internal && spec.owner !== 'dispatch';
  function sameAccount(account, own, rebilled = null) {
    const { billing, signIn } = accountNow(), same = (was, is) => !was || !is || was === is;
    const billed = account.billing === billing || rebilled?.from === account.billing && rebilled.to === billing;
    return billed && same(account.signIn, signIn) && same(account.own, own);
  }
  function sameAccountOnly(items, own = null) {
    return items.filter(item => {
      if (!accountCounts(item.internal) || sameAccount(item.account, own)) return true;
      rejectDeferred([item], UNSENT.account);
      return false;
    });
  }
  // Pre-stop inputs still in JS queue or strictly after the turn's acknowledged inputs were never read by the model.
  // Delivered inputs without acknowledgement proof stay uncertain (unknown) so callers never replay possibly read work.
  function settleInterrupted(interrupted, unreadSet, drop, reason) {
    tellConsumed();
    for (const id of interrupted) {
      const status = sent.get(id);
      if (status !== 'queued' && status !== 'delivered') continue;
      if (unreadSet.has(id) && !drop) continue;
      if (drop && (unreadSet.has(id) || status === 'queued')) receipt(id, 'rejected', reason);
      else receipt(id, 'unknown');
    }
  }
  function pushDeferred(run, items) {
    sendUltracode(run);
    for (const item of items) {
      if (!pendingInput(item.clientMessageId)) continue;
      (run.turnInputs ||= []).push(item.turnInput);
      if (item.shell) { run.executed = true; (run.shellInputs ||= new Set()).add(item.clientMessageId); }
      run.queue.push({ ...item.payload, session_id: providerId || '' });
    }
  }
  // Hands what waited to the query there is then, or to a new one; what is sent meanwhile stays behind it.
  function deliverLater(items) {
    const prev = deferring;
    const task = (async () => { if (prev) await prev; await deliverDeferred(items); })().finally(() => { if (deferring === task) deferring = null; });
    deferring = task;
  }
  async function deliverDeferred(items) {
    const stopsBefore = stops;
    try {
      while (routing) await routing;
      if (closed || stopping || !canContinue()) throw new Error('rejected');
      if (active?.closing) await active.task;
      if (providerBlocked(true)) throw providerFailure;
      if (closed || stopping || !canContinue()) throw new Error('rejected');
      if (!active) await openCli(false);
      const own = await accountAtRelease(items);
      if (stops !== stopsBefore) throw Object.assign(new Error('本轮已中断。'), { code: 'interrupted' });
      if (closed || stopping || !active || active.closing || !canContinue()) throw new Error('rejected');
      const run = active, going = sameAccountOnly(items, own);
      if (!going.length && !run.busy) setState(requests.size() ? 'waiting' : 'idle');
      for (const item of going) {
        if (!pendingInput(item.clientMessageId)) continue;
        const waits = run.busy && spec.owner !== 'dispatch';
        if (!run.busy) run.generation = dependencies.generation?.();
        run.busy = true;
        if (!turnId && !waits) begin(item.internal ? 'automatic' : 'user', item.clientMessageId);
        pushDeferred(run, [item]);
      }
    } catch (error) {
      rejectDeferred(items, whyUnsent(error));
      if (!closed && !stopping && !active?.busy && !['failed', 'disconnected', 'stopped'].includes(state)) setState('idle');
    }
  }
  function observeInit(run, message) {
    if (routing || message.isReplay || run.routingGeneration !== routingGeneration) return;
    const fast = message.fast_mode_state === 'on' ? true : message.fast_mode_state === 'off' ? false : null;
    run.model = observedModel = message.model || null;
    publishRouting(run, { model: run.model, effort: run.routingObserved?.effort ?? null, fast });
  }
  function unavailable(message, run) {
    if (message.parent_tool_use_id || message.isSidechain) return;
    const account = run.key ? null : accountId, sameAccount = !account || !limits?.accountScopeId || limits.accountScopeId === account;
    const observed = rateLimits(message, sameAccount ? limits : null, spec.scopeId || spec.runtimeSessionId, now(), billingOf(run));
    if (observed) {
      limits = account ? { ...observed, accountScopeId: account } : observed; publish('limits.updated', limits);
      if (observed.notice && message.type !== 'rate_limit_event') run.limitCandidate = observed.notice;
    }
    if (message.type === 'assistant' && typeof message.error === 'string') run.refusedReply = message;
    // A key revoked mid-session (or a sign-in that expired) leaves the route unavailable until it is fixed.
    if (message.error === 'authentication_failed') {
      failed('invalid_key', null, run);
      publish('limits.updated', { scopeId: spec.scopeId || spec.runtimeSessionId, billingRoute: billingOf(run), observedAtMs: now(),
        state: 'unavailable', limitsById: {}, resetCredits: null, ordinaryUsageAllowed: null, source: 'invalid_key' });
    }
    // A warning or a retry is only an observation. The CLI owns retries; only its final refusal stops input.
    const hardLimit = message.type === 'result' && ['blocking_limit', 'rapid_refill_breaker'].includes(message.terminal_reason);
    if (message.type !== 'result' || (message.is_error !== true && !hardLimit)) return;
    const candidate = !run.interruptedInputs && (!message.terminal_reason || LIMIT_TERMINALS.has(message.terminal_reason)) ? run.limitCandidate : null;
    const terminalNotice = hardLimit
      ? { code: 'rate_limited', resetsAtMs: limits?.notice?.resetsAtMs ?? null,
        message: limits?.notice?.code === 'rate_limited' ? limits.notice.message : LIMIT_MESSAGES.rate_limited } : null;
    const notice = observed?.notice || candidate || terminalNotice;
    if (!notice) return;
    run.limitReason = refusalReason(notice.code); run.limitMessage = notice.message; run.quotaRejected = true;
    providerFailure = Object.assign(new Error(withReset(notice.message, notice.resetsAtMs, now())), { code: run.limitReason, beforeInput: true });
    // A role's own credits refusal on the sign-in is not the owner's to wait out; on the key it moves everyone to the sign-in.
    if (run.key || spec.owner !== 'dispatch' || run.limitReason !== 'credits_exhausted') failed(run.limitReason, providerFailure, run);
    publish('error', { code: notice.code, message: notice.message, retryable: false, willRetry: false, stage: 'turn' });
  }
  function observeBackground(run, message) {
    if (message.type !== 'system') return;
    if (message.subtype === 'background_tasks_changed') {
      run.background = new Map(message.tasks.map(task => [task.task_id, task.run_id]));
      run.backgroundTools = new Map(message.tasks.filter(task => typeof task.tool_use_id === 'string').map(task => [task.task_id, task.tool_use_id]));
    } else if (['task_started', 'task_updated', 'task_notification'].includes(message.subtype)) {
      const previous = run.background.get(message.task_id);
      if (previous && (!message.run_id || message.run_id < previous)) return;
      if (message.subtype === 'task_notification' || message.patch?.is_backgrounded === false
        || ['completed', 'failed', 'stopped'].includes(message.patch?.status)) { run.background.delete(message.task_id); run.backgroundTools.delete(message.task_id); }
      else if (message.subtype === 'task_started' && message.is_backgrounded !== false || message.patch?.is_backgrounded === true) {
        run.background.set(message.task_id, message.run_id);
        if (typeof message.tool_use_id === 'string') run.backgroundTools.set(message.task_id, message.tool_use_id);
      }
    } else return;
    setState(state);
  }
  function reportSubagent(run, kind, input, toolUseId) {
    const at = now();
    const id = typeof input?.agent_id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(input.agent_id) ? input.agent_id : null;
    if (input) run.process.observeHook(input);
    // Counted by the id as it came: one that cannot be shown runs all the same.
    if (kind === 'start') run.activeSubagents.add(input?.agent_id);
    else run.activeSubagents.delete(input?.agent_id);
    // Folder discovery is asynchronous. Keep start/stop order and recheck ownership after that read.
    return run.subagentReports = (run.subagentReports || Promise.resolve()).then(async () => {
      const current = () => !closed && !stopping && !run.closing && active === run && run.initialized && input?.session_id === providerId;
      if (typeof spec.onSubagent !== 'function' || !current() || !id
        || input.agent_type != null && typeof input.agent_type !== 'string') return;
      const folder = await claudeSubagentFolder(spec, providerId, input.transcript_path);
      if (!current()) return;
      const signal = { kind, terminalId: spec.terminalId, agentId: id, agentType: (input.agent_type ?? '').trim(),
        transcriptPath: kind === 'stop' && typeof input.agent_transcript_path === 'string' ? input.agent_transcript_path : null,
        toolUseId: typeof toolUseId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(toolUseId) ? toolUseId : null, at };
      const binding = { runtimeSessionId: spec.runtimeSessionId, providerSessionId: providerId, folder };
      if (kind === 'start') run.subagents.set(signal.agentId, { signal, binding });
      await spec.onSubagent(signal, binding);
      if (kind === 'stop') run.subagents.delete(signal.agentId);
    }).catch(() => {});
  }
  function streamFailure(run, next, code, message) {
    normalize.flushPending();
    normalize.settleTools(run.interruptedInputs ? 'interrupted' : 'unknown');
    publish('error', { code, message, retryable: false, willRetry: false, stage: 'runtime' });
    requests.cancel();
    if (run.afterDrop?.length) rejectDeferred(run.afterDrop.splice(0), message);
    settleLost(message);
    if (turnId) endTurn({ ...turnResult({}, { interrupted: !!run.interruptedInputs }), ...(!run.interruptedInputs && { message }) });
    setState(next, code);
  }
  // What the CLI wrote to stderr, which the SDK's error holds only for a process the SDK started itself. A server's stays there.
  const outputOf = run => spec.kind === 'ssh' ? undefined : { stderr: run.stderr.text(), key: run.key };
  async function pump(run) {
    let idle = false, deferred = [];
    try {
      for await (const message of run.query) {
        if (closed || run.closing) break;
        // Only a fresh prompt reopens stream observations on a reused query: the CLI says it has started one before that turn's init.
        const prompted = message.type === 'command_lifecycle' && message.state === 'started' ? message.command_uuid : message.user_message_uuid;
        if (prompted && !run.returned.has(prompted)) run.strayEnd = false;
        if (message.type === 'command_lifecycle' && prompted && pendingInput(prompted)) run.startedInputs.add(prompted);
        if (!routing && !message.isReplay && run.routingGeneration !== routingGeneration
          && run.turnInputs?.some(input => input.clientMessageId === prompted)) run.routingGeneration = routingGeneration;
        if (message.type === 'system' && !message.parent_tool_use_id) {
          if (message.subtype === 'init') {
            run.recallsQueue = Array.isArray(message.capabilities) && message.capabilities.includes('interrupt_cancel_queued_v1');
            run.slashCommands = Array.isArray(message.slash_commands) ? message.slash_commands : null;
            run.terminalCommands = Array.isArray(message.terminal_slash_commands) ? message.terminal_slash_commands : null;
            commandCache.slash = run.slashCommands; commandCache.terminal = run.terminalCommands;
          } else if (message.subtype === 'commands_changed' && Array.isArray(message.commands)) {
            run.commands = message.commands; commandCache.list = message.commands; commandCache.fromEvent = true;
          } else if (message.subtype === 'session_writes_lost' && Array.isArray(message.lost) && message.lost.includes('transcript')
            && (!Array.isArray(message.transcript_session_ids) || message.transcript_session_ids.includes(providerId))) {
            resumable = false;
          }
        }
        if (message.type === 'system' && message.subtype === 'init' && !message.parent_tool_use_id) {
          if (run.key && message.apiKeySource !== 'ANTHROPIC_API_KEY') throw billingIdentityError(message.apiKeySource);
          run.initialized = true; run.init = initFacts(message, clean); providerId = message.session_id; stream.provider(providerId);
          apiObservedAt = now();
          lastConnection = connection();
          onSession(providerId);
          observeInit(run, message);
        }
        observeBackground(run, message);
        run.process.observeStream(message);
        activity?.message(message, run.background.size > 0);
        if (!run.initialized) {
          if (['assistant', 'result'].includes(message.type)) throw billingIdentityError(null, { messageType: message.type });
          // Startup status/auth/rate-limit notices carry no execution or billing evidence.
          continue;
        }
        if (message.isReplay === true) {
          if (!run.woken) normalize(message, { live: true });
          continue;
        }
        // A session that closes shows no more of the turn, but what the model still answers was sent.
        if (stopping && (message.type !== 'result' || message.parent_tool_use_id)) { consumed(run, message); continue; }
        tellCli(run, message);
        if (!message.parent_tool_use_id && !message.isSidechain) {
          if (['assistant', 'stream_event'].includes(message.type) || message.type === 'system' && message.subtype === 'init') run.underWay = true;
          if (message.type === 'assistant' && message.message?.model !== '<synthetic>') observeReply(run, message);
          if (message.type === 'system' && message.subtype === 'status' && message.status === 'compacting') run.compactionStarted = true;
          // The CLI's failed automatic compact is a synthetic error reply. The
          // ordinary transcript filter omits those; retain its reason only for
          // an explicitly observed compact followed by a failed final result.
          if (run.compactionStarted && message.type === 'assistant' && message.error && message.message?.model === '<synthetic>') {
            // Masked before it is cut: a secret cut short is no longer recognized.
            run.compactFailure = apiErrorKind(message) ? replyFailure(message, { key: run.key, remote: !!remote })
              : clean((Array.isArray(message.message.content) ? message.message.content : [])
                .filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')).slice(0, 2000);
          }
        }
        consumed(run, message);
        if (message.type !== 'result') unavailable(message, run);
        if (message.type === 'assistant' && message.message?.model !== '<synthetic>'
          || message.type === 'stream_event' || message.type === 'user' && Array.isArray(message.message?.content) && message.message.content.some(block => block.type === 'tool_result')) run.executed = true;
        if (message.type === 'assistant' && !message.parent_tool_use_id && message.message?.model === '<synthetic>') run.synthetic = true;
        if (message.error === 'billing_error' && message.message?.model === '<synthetic>') run.billingRejected = true;
        if (hasModelReply(message)) {
          run.modelReplied = true;
          // Clear a rate-limit candidate only after a completed non-error assistant reply, not a single streamed delta.
          if (message.type === 'assistant' && !message.isSidechain && !message.error) run.limitCandidate = run.refusedReply = null;
        }
        if (message.type === 'assistant' && !message.parent_tool_use_id && message.message?.usage) {
          run.lastUsage = tokensOf(message.message.usage); run.lastModel = message.message.model;
        }
        if (!turnId && !message.parent_tool_use_id && (message.type === 'assistant' || message.type === 'result')) {
          if (message.type === 'assistant' && !canContinue()) {
            if (!run.background.size) { cancelQuery(run, 'path_changed'); break; }
            run.busy = true; markInterrupted(run); begin('automatic', message.user_message_uuid || null);
            try { Promise.resolve(run.query.interrupt()).catch(() => {}); } catch { }
            continue;
          }
          beginReply(run, message);
        }
        observeTurnReply(run, message);
        const rateAt = now();
        if (rates.nativeClaude(message, rateAt)) scheduleRateUsage(message, rateAt);
        const context = normalize(message, { live: true });
        if (message.type !== 'result' || message.parent_tool_use_id) continue;
        const resultId = message.uuid || message.result_index;
        if (resultId !== undefined && results.has(resultId)) continue;
        if (resultId !== undefined) results.add(resultId);
        if (run.recalling) {
          run.underWay = true;
          await waitWithin(run.recalling, STOP_RESULT_TIMEOUT_MS);
          if (closed || run.closing) break;
        }
        // Read before the turn is settled, which then goes through in one step.
        const signedIn = run.afterDrop?.length ? await accountAtRelease(run.afterDrop) : null;
        if (closed || run.closing) break;
        unavailable(message, run);
        const refusal = spec.owner === 'dispatch' ? run.billingRejected && message.total_cost_usd === 0
          : run.quotaRejected && run.synthetic && !run.executed && message.total_cost_usd === resultCost;
        const rejected = refusal && message.is_error === true && message.usage
          && Object.values(tokensOf(message.usage)).every(value => value === null || value === 0);
        // A refusal stops only the turn it ended. A later turn the provider accepted, automatic or a worker's, clears it.
        const limited = run.quotaRejected, accepted = !message.is_error && !limited && Object.values(tokensOf(message.usage) || {}).some(value => value > 0);
        if (accepted) providerFailure = null;
        if (accepted && spec.owner !== 'dispatch') observe({ kind: 'success', observed: run.generation, via: billingOf(run) });
        // Only a saved key's spend is the owner's API bill; a plan sign-in's turns are counted in tokens only.
        const entry = run.key ? usage.record(providerId, message, { resume: !!run.resumeId, rejected })
          : { snapshot: { ...snapshotOf(message), costUsdMicros: null, costEstimated: null }, deltaUsdMicros: null };
        resultCost = message.total_cost_usd;
        tally.result(message);
        run.billingRejected = false;
        const lastUsage = run.lastUsage;
        const contextTokens = lastUsage && [lastUsage.input, lastUsage.cachedInput, lastUsage.cacheWrite, lastUsage.output].every(value => value !== null)
          ? lastUsage.input + lastUsage.cachedInput + lastUsage.cacheWrite + lastUsage.output : null;
        const modelWindow = message.modelUsage?.[run.lastModel]?.contextWindow;
        clearUsageTimer(); lastUsageAt = now();
        publish('usage.updated', { ...entry.snapshot, ...(Number.isSafeInteger(modelWindow) && modelWindow > 0 ? { contextWindow: modelWindow } : {}), contextTokens, round: tokensOf(message.usage) });
        if (entry.deltaUsdMicros > 0) onCost({ ...entry, spec: { ...spec, model: run.model || spec.model }, providerSessionId: providerId });
        if (endsNothing(run, message)) {
          run.underWay = false;
          if (!messageInputIds(message).length) run.strayEnd = false;
          continue;
        }
        // A background sub-agent outlives the turn, and so does what it asks the owner.
        requests.cancel(agentId => run.background.has(agentId));
        const interrupted = run.interruptedInputs;
        const outcome = turnResult(message, { interrupted: !!interrupted, costUsdMicros: entry.deltaUsdMicros, compacted: context?.compacted, turnEnded: run.turnEnded,
          failure: run.refusedReply && replyFailure(run.refusedReply, { key: run.key, remote: !!remote }) });
        if (run.modelRefusal && outcome.status === 'failed') outcome.error = outcome.message = run.modelRefusal;
        if (run.compactionStarted && !run.limitMessage && !context?.compacted && outcome.status === 'failed' && message.local_command !== 'compact') {
          outcome.error = outcome.message = run.compactFailure || '上下文压缩失败。' + outcome.message;
          publish('error', { code: 'context_compaction_failed', message: outcome.message, retryable: false, willRetry: false, stage: 'turn' });
        }
        if (run.limitMessage) outcome.error = outcome.message = run.limitMessage;
        if (!interrupted && !run.modelReplied && (message.is_error === true || outcome.status === 'failed')) {
          for (const id of run.shellInputs || []) shells.get(id)?.reject(null, { completedTurn: true });
        }
        for (const id of run.shellInputs || []) delete shells.get(id)?.reject;
        if (outcome.status === 'interrupted') {
          const boundary = { keep: new Set(run.background.keys()), keepTools: new Set(run.backgroundTools.values()), at: now() };
          // Finish starts/stops already acknowledged while discovery waits, before a later turn's reports can enter the chain.
          run.subagentReports = (run.subagentReports || Promise.resolve()).then(() => stopSubagents(run, boundary)).catch(() => {});
        }
        settleStarted(run, message);
        endTurn(outcome);
        if (providerId && (message.is_error !== true || run.executed || run.modelReplied)) resumable = true;
        // A count from before the stop's answer still holds what that dropped.
        const { dropQueue } = run, queuedTurns = !run.recallAnswered && message.queued_turn_count > 0;
        clearTurn(run);
        const afterDrop = sameAccountOnly(run.afterDrop?.splice(0) || [], signedIn);
        const blocked = limited || !canContinue();
        // What came after the key changed waits for this query's end: it is no input of it.
        const waiting = keyChanged(run) ? afterDrop : [], waitingIds = new Set(waiting.map(item => item.clientMessageId));
        const drop = !!(interrupted && (routing || dropQueue));
        const unreadPre = interrupted && !blocked ? unreadAfter(message, interrupted) : [];
        const hasPreQueue = drop && !blocked && (queuedTurns || unreadPre.length > 0
          || [...interrupted].some(id => sent.get(id) === 'queued'));
        if (stopping) {
          // close() owns shutdown and background-task teardown; a late result only settles inputs.
          run.busy = false; rejectDeferred(afterDrop, UNSENT.closed);
          if (blocked) settleInterrupted(sent.keys(), new Set(unreadAfter(message)), true, UNSENT.closed);
          else if (interrupted) settleInterrupted(interrupted, new Set(unreadPre), hasPreQueue, UNSENT.closed);
          run.stoppedResult?.resolve(); run.stoppedResult = null;
          continue;
        }
        if (blocked) {
          run.busy = false;
          const why = whyUnsent(limited ? providerFailure : null);
          // A limit of the key this query ran on is none of the new one's.
          if (waiting.length && canContinue() && renewable(run)) { deferred = waiting; providerFailure = null; }
          else { rejectDeferred(afterDrop, why); waitingIds.clear(); }
          settleInterrupted([...sent.keys()].filter(id => !waitingIds.has(id)), new Set(unreadAfter(message)), true, why);
          if (run.background.size) { setState(requests.size() ? 'waiting' : 'idle'); run.stoppedResult?.resolve(); run.stoppedResult = null; continue; }
          idle = !deferred.length; cancelQuery(run, limited ? 'provider_limit' : 'path_changed'); break;
        }
        // A plain SDK interrupt leaves queued commands in the CLI. Retire that queue before new input can reach it, but never for a stop
        // while background work runs in it: the messages then stay with Claude Code, which goes on with them.
        const retire = hasPreQueue && (!!routing || !run.background.size);
        if (interrupted) settleInterrupted(interrupted, new Set(unreadPre), retire, dropQueue ? UNSENT.stopped : UNSENT.changed);
        if (retire) {
          deferred = afterDrop;
          idle = !deferred.length;
          cancelQuery(run, 'routing_changed'); break;
        }
        if (afterDrop.length && !waiting.length) pushDeferred(run, afterDrop);
        // queued_turn_count can predate a post-stop send, a mid-turn follow-up or a worker's last input.
        const unread = (spec.owner === 'dispatch' || interrupted ? [...sent.keys()].filter(pendingInput) : unreadAfter(message)).some(id => !waitingIds.has(id));
        if (queuedTurns || unread) run.afterDrop = waiting;
        else {
          run.busy = false;
          if (waiting.length && renewable(run)) { deferred = waiting; cancelQuery(run, 'path_changed'); break; }
          // Background tasks live in the role's process: it stays for them, for a further turn, and for the close that stops them.
          if (spec.owner === 'dispatch' && !run.background.size) { idle = true; cancelQuery(run, 'idle'); break; }
          // The billing choice or the key changed during this turn: the query ends with it, so no automatic turn bills the old
          // credential and the next message opens one on the new. A query with background tasks keeps them (and its credential).
          if (renewable(run)) { idle = true; cancelQuery(run, 'path_changed'); break; }
          // Background work keeps its query and its key, and the messages go on in it.
          if (waiting.length) { run.busy = true; pushDeferred(run, waiting); }
          else setState(requests.size() ? 'waiting' : 'idle');
        }
        run.stoppedResult?.resolve(); run.stoppedResult = null;
      }
      if (!closed && !stopping && !run.closing) {
        // A turn cut off, or an owner query that stays open at idle, lost its connection: its restore marker stays.
        // A worker's stream that ends between turns is its normal end: the worker settles the completed turn and resumes unread input.
        if (turnId || spec.owner !== 'dispatch') {
          closed = true;
          streamFailure(run, 'disconnected', 'sdk_failed', endedWords(null, outputOf(run)));
        } else { normalize.flushPending(); normalize.settleTools('unknown'); settleLost(); requests.cancel(); setState('stopped'); }
      }
    } catch (error) {
      // close()/idle retirement may reject iteration with AbortError. Its accounting was already settled above.
      if (!run.closing) {
        if (!closed && !stopping) {
          if (run.interruptedInputs) {
            if (!turnId) begin('automatic', null);
            normalize.flushPending();
            normalize.settleTools('interrupted');
            endTurn(turnResult({}, { interrupted: true }));
            deferred = run.afterDrop?.splice(0) || [];
            idle = !deferred.length;
            requests.cancel();
            // What was sent after the stop waits in the same queue. What goes on in the next query (deferred) is no part of this end.
            const going = new Set(deferred.map(item => item.clientMessageId));
            settleInterrupted([...sent.keys()].filter(id => !going.has(id)), new Set(), run.dropQueue || givesBack, run.dropQueue ? UNSENT.stopped : whyUnsent());
          } else {
            const failure = startupFailure(error, outputOf(run)), code = failure.code === 'billing_identity_mismatch' ? failure.code : 'sdk_failed';
            failed(code, failure, run);
            streamFailure(run, 'failed', code, failure.code === 'sdk_startup_failed' ? endedWords(error, outputOf(run)) : failure.message);
          }
        }
      }
    } finally {
      clearRetry();
      for (const id of run.shellInputs || []) delete shells.get(id)?.reject;
      if (!closed && !stopping && run.closing !== 'parked' && state !== 'stopped') publish('context.compacting', { active: false });
      cancelQuery(run, 'ended');
      if (run.afterDrop?.length) rejectDeferred(run.afterDrop.splice(0), whyUnsent());
      if (active === run) { requests.cancel(); active = null; }
      if (idle && !closed && !stopping) setState('idle');
      run.stoppedResult?.resolve(); run.stoppedResult = null;
      if (deferred.length && !closed && !stopping) deliverLater(deferred);
    }
  }
  // The saved conversation's messages, read where its CLI keeps them (an SSH session's on the server).
  let serverSkipped = 0, savedEarlier = false;
  async function serverEntries(id) {
    const transcript = await remoteTranscript(remote.connection, id, remoteAbort.signal);
    serverSkipped = transcript?.skipped ?? 0;
    return transcript && transcript.entries;
  }
  const savedHistory = id => sessionHistory(sdk, spec, id, serverEntries);
  const olderPages = createOlderPages(async () => ({ items: await savedItems(sdk, spec, providerId, { remoteEntries: serverEntries, clean }), skipped: serverSkipped }), timers);
  async function resumableHistory(allowFresh) {
    if (!started || closed || stopping || !providerId && !allowFresh) throw new Error('resume_unavailable');
    let history = providerId ? await savedHistory(providerId) : [];
    if (closed || stopping) throw new Error('会话已停止。');
    const unusable = !history || !history.length || history.some(message => message.session_id !== providerId);
    // An SSH conversation the server no longer has (deleted, or another account's) is said once, and the session goes on in a new
    // one; the router then forgets the saved one. A conversation the owner picked opens as that one or not at all.
    if (remote && providerId && unusable && spec.allowFreshResume !== false) {
      history = [];
      providerId = null; stream.provider(null);
      publish('session.notice', { code: 'conversation_missing' });
    } else if (!history || !history.length && !allowFresh || history.some(message => message.session_id !== providerId)) throw new Error('resume_history_unavailable');
    if (!history.length) { providerId = null; resumable = false; stream.provider(null); }
    else resumable = true;
    return history;
  }
  function replay(history, silent) {
    const previous = replaying;
    replaying = silent === true;
    try {
      const start = replayStart(history);
      savedEarlier = start > 0 || serverSkipped > 0 || history.some(message => message.isCompactSummary);
      for (const message of history.slice(start)) normalize({ ...message, isReplay: true });
      normalize.settleReplay();
    } finally { replaying = previous; }
    publishSeatRouting(replayedModel(history));
    tellUltracode();
  }
  const closeRemote = () => { const current = remote; remote = null; current?.connection.close(); };
  async function findCli() {
    const file = await resolveExecutable({ env: spec.env || process.env });
    if (!file) throw Object.assign(new Error('未找到原生 Claude Code，无法通过 API 运行'), { code: 'native_cli_required' });
    executable = file;
    ({ version, release } = executableVersion(file) || { version: null, release: false });
  }
  // The CLI can have been updated since this session last started it: a wake runs the one that is there now.
  async function findCliAgain(assertWanted) {
    try { await findCli(); }
    catch (error) {
      assertWanted();
      const failure = cleanError(cliFailure(error));
      if (error?.outdated) failure.code = 'native_cli_outdated';
      if (!observing) publishStartFailure(failure);
      throw failure;
    }
    assertWanted();
  }
  const publishStartFailure = ({ code, message }, retryable = true) =>
    publish('error', { code, message, retryable, willRetry: false, stage: 'startup' });
  async function start() {
    if (closed || stopping || started || starting) throw new Error('会话已停止。');
    starting = true;
    syncSecret(true);
    setState('starting');
    // A close during an await ran its cleanup before this start held the channel: the start ends it and goes no further.
    const assertOpen = () => { if (closed || stopping) { closeRemote(); throw new Error('会话已停止。'); } };
    try {
      if (spec.kind === 'ssh') {
        remote = await openRemote(spec, dependencies.launchRemote, remoteAbort.signal);
        assertOpen();
        executable = 'claude';
        ({ version, release } = remote);
      } else {
        await findCli();
        assertOpen();
      }
      root = remote ? remote.root : localRoot();
      sdk = await loadSdk(); assertOpen(); started = true; setState('idle');
      return { runtimeSessionId: spec.runtimeSessionId };
    } catch (error) {
      // The start's own failure is the one to tell, whatever the channel's close says.
      try { closeRemote(); } catch { }
      if (stopping || closed) throw new Error('会话已停止。');
      const failure = cleanError(spec.kind === 'ssh' ? remoteFailure(error) : cliFailure(error));
      publish('error', { code: error?.outdated ? 'native_cli_outdated' : failure.code, message: failure.message, retryable: false, willRetry: false, stage: 'startup' });
      setState('failed', failure.code);
      throw failure;
    } finally { starting = false; }
  }
  // A conversation never runs in two processes: the next CLI waits for the last one's own exit. The SDK ends one that will not leave.
  async function lastCliLeft(run) {
    const cut = Promise.withResolvers();
    run.abort.signal.addEventListener('abort', cut.resolve, { once: true });
    await waitWithin(Promise.race([cli.ended, cut.promise]), CLI_EXIT_TIMEOUT_MS, timers);
    if (closed || stopping || run.closing) throw new Error('会话已停止。');
    if (!cli.exited()) throw Object.assign(new Error('process_stop_timeout'), { code: 'process_stop_timeout' });
  }
  async function createQuery(prepareOnly = false, isWake = false, rebilled = null) {
    if (closed || stopping) throw new Error('会话已停止。');
    // A saved key bills the API. Without one, or while the saved one is refused or cannot pay, the query runs on Claude
    // Code's own sign-in (a Pro or Max plan).
    const key = dependencies.takesKey?.() === false ? null : credentials.read() || null;
    const run = { key, resumeId: providerId, abort: new AbortController(), initialized: false, closing: null,
      generation: dependencies.generation?.(), keyVersion: dependencies.credentialVersion?.(), routingGeneration,
      busy: false, background: new Map(), backgroundTools: new Map(), subagents: new Map(), activeSubagents: new Set(),
      stderr: stderrCollector(), turn: turnState(), process: createProcessTracker(spec), woken: isWake,
      recallsQueue: false, recalling: null, recallAnswered: false, underWay: false, returned: new Set(), startedInputs: new Set(), strayEnd: false,
      replyOwners: new Map(), deniedCalls: new Set(), stream: null, ultracode: ultracodeOn(spec), ultracodeChange: null, ultracodeTurn: null, rebilled };
    if (key) secrets.add(key);
    run.queue = inputQueue(id => receipt(id, 'delivered'));
    opening = run;
    try {
      if (cli && !cli.exited()) await lastCliLeft(run);
      if (rested.some(gone => gone.routingGeneration !== routingGeneration)) endRested();
      const options = queryOptions(spec, { key, executable, version, release, turn: run.turn, abort: run.abort, spawn: spawnOf(run),
        root, providerSessionId: providerId, policy, permissions: spec.owner === 'dispatch' ? undefined : permissionsOf(),
        onRefusal: refusal => {
          if (!closed && !stopping && active === run && spec.owner === 'dispatch') publish('worker.refused', refusal);
        },
        onSubagent: (kind, input, toolUseId) => reportSubagent(run, kind, input, toolUseId),
        onEffort: level => observeEffort(run, level),
        onTurnEnd: () => { run.turnEnded = true; },
        onHook: run.process.observeHook,
        canUseTool: async (name, input, context) => {
          const over = () => closed || stopping || run.closing || run.interruptedInputs;
          // A change that stops the turn cancels what waits here; one that leaves background work alone lets it ask afterwards.
          if (over() || routing && !await requests.hold(routingSettled(), context) || over()) return { behavior: 'deny', message: '会话已停止。' };
          if (name === 'AskUserQuestion' && !(spec.owner === 'dispatch' && spec.readOnly) && !isManager(spec)) return requests.open(name, input, context);
          const decision = policy(name, input), refusal = () => ownAgentRefusal(spec, name), refused = decision.behavior !== 'deny' && refusal();
          if (refused) return { behavior: 'deny', message: refused };
          // A role asks as bypassPermissions would (a root CLI runs in the default mode); the owner's session as Settings say now.
          const asks = spec.owner === 'dispatch' ? !root || bypassAsks(context) : ownerAsks(permissionsOf(), context, run.mode === 'default');
          if (decision.behavior === 'defer' && !asks) return { behavior: 'allow', updatedInput: input };
          if (decision.behavior === 'defer' || decision.behavior === 'ask') return requests.open(name, input, { ...context, refusal });
          return decision.behavior === 'allow' ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: decision.reason };
        },
      });
      if (spec.effort === 'default') delete options.effort;
      run.mode = options.permissionMode;
      bindStopPrompt(run, options.hooks);
      watchProcess(run, options);
      // A start that fails before its initialize answer is told with the end of the CLI's stderr.
      options.stderr = run.stderr.push;
      run.query = openQuery(sdk, run.queue, options);
      // The pinned SDK initializes its control channel without consuming a user prompt.
      // Check this account snapshot before allowing input; stream init remains an independent guard.
      await readBillingIdentity(run.query, { signal: run.abort.signal, timeoutMs: dependencies.initializationTimeoutMs, key, remote: !!remote });
      if (closed || stopping || run.closing) throw new Error('会话已停止。');
      if (isWake) {
        run.process.observeMcp(await askCli(run, 'mcpServerStatus'));
        if (closed || stopping || run.closing) throw new Error('会话已停止。');
      }
      observe({ kind: 'identity', observed: run.generation, via: billingOf(run) });
      if (!prepareOnly && !canContinue()) {
        cancelQuery(run, 'path_changed'); return null;
      }
    } catch (error) {
      return handleQueryFailure(error, run, prepareOnly, isWake, key);
    } finally { if (opening === run) opening = null; }
    parked = false; wakeFailure = null;
    active = run; hadQuery = true; run.task = pump(run);
    ultracodeTaken(run);
    void run.task.catch(() => { try { if (!closed) setState('failed', 'accounting_unavailable'); } catch { } });
    tellRoute(run);
    void checkUltracode(run);
    return run;
  }
  function handleQueryFailure(error, run, prepareOnly, isWake, key) {
    const interrupted = run.closing === 'interrupted';
    cancelQuery(run, 'startup');
    if (stopping || closed) throw new Error('会话已停止。');
    if (interrupted) throw Object.assign(new Error('本轮已中断。'), { code: 'interrupted' });
    const failure = startupFailure(error, { stderr: run.stderr.text(), key });
    if (observing) throw failure;
    // Only the process before this start is in its way: the session and its route are as they were, and the next message tries again.
    const held = failure.code === 'process_stop_timeout', again = isWake || held;
    if (!held) failed(failure.code, failure, run);
    // The saved key's own refusal (its account cannot pay) closed its route: the start goes on with the sign-in.
    // No turn was refused: the message that asked for this start is delivered by it, over the billing this start itself changed.
    if (!held && key && dependencies.takesKey?.() === false) {
      keyRefused = false;
      return createQuery(prepareOnly, isWake, { from: `${run.keyVersion}:true`, to: accountNow().billing });
    }
    // A session whose wake failed is as parked as before: the reason is told, and the next message tries again.
    publishStartFailure(failure, again);
    if (!again) setState('failed', failure.code);
    if (!isWake) startFailure = failure;
    throw failure;
  }
  function spawnOf(run) {
    if (remote) return options => remoteProcess(run, options);
    const startCli = spec.owner === 'dispatch' ? startWorkerProcess : startLocalProcess;
    return options => { cli = startCli(options, run.stderr.push); activity?.process(cli); return cli.process; };
  }
  // One CLI process on the server. What it writes to stderr is kept for a failed start's reason, as a local process's is.
  function remoteProcess(run, options) {
    const child = remote.spawn(options);
    child.stderr.on('data', chunk => run.stderr.push(String(chunk)));
    // A start the worker refused says why in its words (no room there for another Claude Code, for one).
    child.on('error', error => { if (typeof error?.message === 'string') run.stderr.push(`${error.message}\n`); });
    return child;
  }
  // The owner is told once when their session runs on the sign-in although a key is saved, and why; again only for another reason.
  function tellRoute(run) {
    const refusal = run.key || spec.owner === 'dispatch' ? null : dependencies.keyRefusal?.() ?? null;
    if (refusal && refusal !== routeTold) publish('session.notice', { code: 'sign_in_route', reason: refusal });
    routeTold = refusal;
  }
  // One query is prepared at a time and shared by whoever asked for it. While only read-only questions (/context, /status) wait, its failure is theirs
  // to tell: no session is marked failed and no route unavailable. Anything that joins to use the query makes a failure count as it always did.
  let observing = false;
  function prepare(prepareOnly, observation = false, isWake = false) {
    observing = preparing ? observing && observation : observation;
    if (!preparing) {
      const task = createQuery(prepareOnly, isWake).finally(() => { if (preparing === task) preparing = null; });
      preparing = task;
    }
    return preparing;
  }
  // Every start of the CLI: a parked session has one way back, its wake.
  const openCli = (prepareOnly, observation = false) => parked || waking ? wake(observation) : prepare(prepareOnly, observation);
  const connection = () => closed || ['stopped', 'failed', 'disconnected'].includes(state)
    ? { kind: 'none', source: null, observedAt: null }
    : !active
      ? parked && lastConnection ? lastConnection : { kind: 'none', source: null, observedAt: null }
      : { kind: active.initialized ? billingOf(active) : 'unknown',
        source: active.initialized ? active.key ? 'claude-sdk init: ANTHROPIC_API_KEY' : 'claude-sdk init: Claude Code sign-in' : null,
        observedAt: active.initialized ? apiObservedAt : null };
  // /context, /cost, /status and /usage are read-only questions for the owner's window: they are no input of the model, leave no receipt or item and take no turn.
  async function panel(command, images, clientMessageId) {
    if (images.length) throw new Error('命令不能附带图片。');
    if (closed || stopping || !started || ['failed', 'stopped'].includes(state)) throw new Error('会话已停止。');
    syncSecret(true);
    const read = command === 'context' || command === 'status' ? async () => {
      const generation = routingGeneration;
      const context = await (await observationQuery()).query.getContextUsage();
      if (!routing && generation === routingGeneration && typeof context?.model === 'string') observedModel = context.model;
      return context;
    } : null;
    // The question itself may be what creates the query, so what the query tells is read after it: a session with no query is lazy, not disconnected.
    const local = await panelAnswer(command, { read, planUsage, tally, summary: usage.summary?.() ?? {}, limits, clean,
      session: () => ({ model: observedModel, effort: active?.routingObserved?.effort ?? depthOf(spec.effort), cwd: spec.cwd || null, sessionId: providerId, init: active?.init,
        connection: active ? connection() : { kind: 'unknown' } }) });
    if (closed || stopping) throw new Error('会话已停止。');
    return { clientMessageId, status: 'consumed', local: clean.value(local) };
  }
  function rejectUnsent(clientMessageId, text, images, internal, shellContent, reason, why) {
    if (!shellContent && !sent.has(clientMessageId)) {
      sent.set(clientMessageId, 'rejected');
      if (internal !== true) {
        publish('item.upsert', { kind: 'user-message', status: 'interrupted',
          content: { text, ...(images.length ? { images } : {}), clientMessageId, unsent: true } }, { itemId: clientMessageId });
      }
      publish('input.receipt', { clientMessageId, status: 'rejected', reason: why });
    }
    return { status: 'rejected', reason };
  }
  const ended = () => closed || ['failed', 'stopped', 'disconnected'].includes(state);
  async function deliverMessage(message, shellContent, stopsBefore) {
    const { clientMessageId, text, images, internal, content, account } = message, interrupted = { status: 'rejected', reason: 'interrupted' };
    if (active?.closing) await waitsFor(account, active.task);
    while (routing || deferring) await waitsFor(account, routing || deferring);
    const blocked = providerBlocked(internal === true);
    if (blocked) return blocked;
    if (active && renewable(active)) await waitsFor(account, renewCredentials(active));
    if (stops !== stopsBefore) return interrupted;
    if (ended()) throw new Error('会话已停止。');
    if (!active) {
      const first = !hadQuery, { billing } = accountNow();
      try { await waitsFor(account, openCli(false)); }
      catch (error) { if (error?.code === 'interrupted') return interrupted; throw error; }
      // The message that opens the session's first query goes out on the key the owner saves or clears during that start.
      if (first && account.billing === billing) account.billing = accountNow().billing;
    }
    if (closed || stopping) throw new Error('会话已停止。');
    if (!active || !canContinue()) return { status: 'rejected', reason: whyUnsent() };
    // No input has been queued yet; a key replaced during initialization must initialize again before delivery.
    if (renewable(active)) {
      await waitsFor(account, renewCredentials(active));
      return deliverMessage(message, shellContent, stopsBefore);
    }
    const run = active, mode = spec.owner !== 'dispatch' && !root ? ownerMode(permissionsOf(), root) : null;
    if (mode) {
      // Tighten before even a queued message. Never relax the running turn's mode.
      if (run.mode !== mode && (!run.busy || mode === 'default')) {
        run.permissionChange ??= followPermissions(run, mode).finally(() => { run.permissionChange = null; });
      }
      if (run.permissionChange) await waitsFor(account, run.permissionChange);
    }
    while (routing || deferring) await waitsFor(account, routing || deferring);
    // The mode is read again after every wait, so the message goes out under the one that holds now.
    while (run.ultracodeTurn || !ultracodeSettled(run)) {
      const turn = run.ultracodeTurn = ultracodeTurn(run, run.ultracodeTurn), again = await waitsFor(account, turn);
      if (run.ultracodeTurn === turn) run.ultracodeTurn = null;
      if (run.closing) { await run.task; return deliverMessage(message, shellContent, stopsBefore); }
      if (!again && !routing) break;
      while (routing || deferring) await waitsFor(account, routing || deferring);
    }
    // The last wait before Claude Code takes the message. What changed during it is waited for in its turn, and the account read again.
    if (account.waited && accountCounts(internal)) {
      const settings = () => `${permissionsOf()}:${ultracodeOn(spec)}`, before = settings(), own = await accountAtRelease([message]);
      if (stops !== stopsBefore) return interrupted;
      if (routing || deferring || active !== run || run.closing || settings() !== before) return deliverMessage(message, shellContent, stopsBefore);
      if (!sameAccount(account, own, run.rebilled)) {
        return rejectUnsent(clientMessageId, text, images, internal, shellContent, UNSENT.account, UNSENT.account);
      }
    }
    if (stops !== stopsBefore) return interrupted;
    if (closed || stopping || active !== run || run.closing) throw new Error('会话已停止。');
    if (sent.has(clientMessageId)) return { status: sent.get(clientMessageId) };
    if (mode && (run.mode !== 'default' || run.permissionChange) && (mode === 'default' || permissionsOf() === 'ask')) {
      throw Object.assign(new Error('无法确认 Claude Code 权限已切换到“先询问”，消息未发送。'), { beforeInput: true });
    }
    if (sent.size >= 2000) {
      const inFlight = new Set((active.turnInputs || []).map(input => input.clientMessageId));
      const oldest = [...sent.keys()].find(id => !inFlight.has(id));
      if (oldest === undefined) throw new Error('会话消息过多，请启动新会话。');
      sent.delete(oldest);
      internalIds.delete(oldest);
    }
    if (!ultracodeSettled(run)) run.ultracodeUnsure = true;
    const waits = active.busy && spec.owner !== 'dispatch';
    // The credential never changes within a turn: what comes after the key changed waits for the turn's end (pump).
    const forNewKey = active.busy && keyChanged(active);
    if (!active.busy) active.generation = dependencies.generation?.();
    active.busy = true;
    (active.turnInputs ||= []).push({ clientMessageId, text, images });
    if (shellContent && !forNewKey) { active.executed = true; (active.shellInputs ||= new Set()).add(clientMessageId); }
    sent.set(clientMessageId, 'queued');
    if (internal === true) internalIds.add(clientMessageId);
    if (!turnId && !waits && !forNewKey) begin(internal === true ? 'automatic' : 'user', clientMessageId);
    publish('input.receipt', { clientMessageId, status: 'queued' });
    if (!shellContent) publish('item.upsert', { kind: 'user-message', status: 'completed',
      content: { text, clientMessageId, ...(images.length ? { images } : {}), ...(internal === true ? { internal: true } : {}) } },
      { itemId: clientMessageId });
    const payload = { type: 'user', uuid: clientMessageId, session_id: providerId || '', parent_tool_use_id: null, message: { role: 'user', content: shellContent || content } };
    if (active.dropQueue || forNewKey) {
      (active.afterDrop ||= []).push({ clientMessageId, payload, turnInput: { clientMessageId, text, images }, internal: internal === true, shell: !!shellContent, account });
    }
    else active.queue.push(payload);
    return { status: 'queued' };
  }
  // A read-only question is no input of the model, so it neither waits for messages nor holds them up.
  const questionOf = (text, shellContent) => !shellContent && spec.owner !== 'dispatch' && typeof text === 'string' ? panelCommand(text) : null;
  // Messages reach Claude in the order they were sent, whatever each one waits for: a message is past only once all before it are.
  function send(message, shellContent) {
    sending++;
    const ahead = order, task = sendMessage(message, shellContent, stops, ahead), settled = () => { sending--; };
    task.then(settled, settled);
    if (questionOf(message.text, shellContent)) return task;
    const past = order = Promise.allSettled([ahead, task]).then(() => { if (order === past) order = null; });
    return task;
  }
  // A refused name may be the repository's own and not listed yet: it is looked up in the project's files, or for an SSH project
  // by the server's CLI, before the refusal stands.
  async function lookedUp(text) {
    const files = spec.kind === 'ssh' ? [] : await repositoryCommands(spec.cwd);
    return refusedCommand('claude', text, [...knownCommands, ...files, ...await listCommands(files)]);
  }
  async function sendMessage({ clientMessageId, text, images = [], roomNote, internal }, shellContent, stopsBefore, ahead) {
    const account = accountAtSend();
    let refused = !shellContent && spec.owner !== 'dispatch' ? refusedCommand('claude', text, knownCommands) : null;
    if (refused?.code === 'command-refused') refused = await waitsFor(account, lookedUp(text));
    if (refused) throw refused;
    const command = questionOf(text, shellContent);
    if (command) return panel(command, images, clientMessageId);
    if ((shellAbort || shellWaiting) && !shellContent) throw new Error('命令仍在运行，请等待结束。');
    if (typeof text !== 'string' || !text.trim() && !images.length) throw new Error('无效的消息。');
    if (stopping || !started || ended()) throw new Error('会话已停止。');
    if (sent.has(clientMessageId)) return { status: sent.get(clientMessageId) };
    while (routing || deferring) await waitsFor(account, routing || deferring);
    const blocked = providerBlocked(internal === true);
    if (blocked) return blocked;
    if (!canContinue()) return { status: 'rejected', reason: whyUnsent() };
    if (/^\/(?:clear|reset|new)(?:\s|$)/.test(text)) throw new Error('原生会话不支持此命令。');
    const prompt = roomNote ? [text, roomNote].filter(Boolean).join('\n\n') : text;
    const content = images.length ? [...(prompt.trim() ? [{ type: 'text', text: prompt }] : []), ...images.map(image => {
      const [, media_type, data] = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(image) || [];
      if (!data) throw new Error('无效的图片。');
      return { type: 'image', source: { type: 'base64', media_type, data } };
    })] : prompt;
    const message = { clientMessageId, text, images, internal, content, account };
    if (!parked && !waking && !wakeOrder) return ahead ? deliverBehind(ahead, message, shellContent, stopsBefore) : deliverMessage(message, shellContent, stopsBefore);
    const slot = Promise.withResolvers(), lost = lostWake(stopsBefore);
    wakeOrder = waitsFor(account, slot.promise);
    try {
      if (ahead) await ahead;
      return await deliverAwake(message, shellContent, stopsBefore, lost);
    } finally {
      slot.resolve();
      if (wakeOrder === slot.promise) wakeOrder = null;
    }
  }
  // A message behind others goes back with them after a stop or a start that failed: one start is tried for all that wait for it.
  async function deliverBehind(ahead, message, shellContent, stopsBefore) {
    const failedBefore = startFailure;
    await waitsFor(message.account, ahead);
    if (stops !== stopsBefore) return { status: 'rejected', reason: 'interrupted' };
    if (startFailure !== failedBefore) throw startFailure;
    return deliverMessage(message, shellContent, stopsBefore);
  }
  // Why what waits for the wake from now on goes back: a stop, a CLI that ended, or a start that failed. One start is tried for
  // all that wait for it, so what comes after a failed one tries its own.
  function lostWake(stopsBefore) {
    const failedBefore = wakeFailure;
    return () => stops !== stopsBefore ? 'interrupted' : ended() ? 'sdk_failed'
      : wakeFailure && wakeFailure !== failedBefore ? wakeFailure.code || 'wake_failed' : null;
  }
  // A message that waited for the wake. Stopped meanwhile, or left without a CLI, it goes back to the owner as unsent.
  async function deliverAwake(message, shellContent, stopsBefore, lost) {
    let failure = null;
    const giveBack = reason => rejectUnsent(message.clientMessageId, message.text, message.images, message.internal, shellContent, reason,
      whyUnsent(reason === 'interrupted' ? { code: reason } : failure ?? wakeFailure));
    // The host's own wake first makes room for the process; without a host the session starts it itself.
    if (!lost() && (parked || waking)) await (async () => { await spec.requestWake?.(); if (!lost()) await wake(); })().catch(error => { failure = error; });
    if (stopping) throw new Error('会话已停止。');
    const reason = lost() || failure && (failure.code || 'wake_failed');
    if (reason) return giveBack(reason);
    try {
      const receipt = await deliverMessage(message, shellContent, stopsBefore);
      return receipt.reason === 'interrupted' ? giveBack(receipt.reason) : receipt;
    } catch (error) {
      if (stopping || sent.has(message.clientMessageId) || !lost()) throw error;
      return giveBack(lost());
    }
  }
  // The SDK can return a different mode or none. Only a confirmed default is safe for 先询问.
  async function followPermissions(run, mode) {
    try { run.mode = (await run.query.setPermissionMode?.(mode))?.mode; }
    catch { run.mode = null; }
  }
  // What a close that failed left: the query it ended and why it failed. Asked again, the close waits for that process's end alone.
  let unended = null;
  async function closeAgain({ failure }) {
    await waitWithin(whenExited(), 1500);
    if (!exited()) throw failure;
  }
  function askAgain(error) { closing = null; throw error; }
  function close() {
    if (closing) return closing;
    if (unended) return closing = closeAgain(unended).catch(askAgain);
    // Cleanup after a disconnect must not tell the host to clear the saved conversation.
    const disconnected = state === 'disconnected';
    if (usagePending) publishRateUsage();
    else clearUsageTimer();
    clearRetry();
    stopping = true;
    parked = false;
    normalize.flushPending();
    remoteAbort.abort();
    closing = (async () => {
      if (opening) cancelQuery(opening, 'stop');
      await stopShells();
      if (opening) cancelQuery(opening, 'stop');
      if (parking) await parking.catch(() => {});
      if (waking) await waking.catch(() => {});
      if (preparing) await preparing.catch(() => {});
      const run = active, lost = disconnected || remote?.connection?.closed === true;
      if (!disconnected) setState('stopping');
      requests.cancel();
      // The turn can end while the waits above last, and Claude Code goes on with what it has not read.
      if (!lost && run && (run.busy || [...sent.keys()].some(pendingInput)) && run.initialized && !run.closing) {
        // Interrupt can return the final cumulative usage; keep consuming only that result before closing.
        const result = run.stoppedResult ??= Promise.withResolvers();
        // Claude Code would begin on the messages it has not read as this turn ends, so it drops them, also where a stop before left them there.
        if (!run.interruptedInputs || run.recallsQueue && !run.recalling) {
          markInterrupted(run);
          try { Promise.resolve(interruptQuery(run, true)).catch(() => {}); } catch { }
        }
        await Promise.all([waitStopResult(run, result), waitWithin(run.recalling, STOP_RESULT_TIMEOUT_MS)]);
      }
      // Full retirement owns cleanup; ordinary Stop still preserves live background work.
      let failure;
      if (!lost) { try { await stopBackground(); } catch (error) { failure = error; } }
      closed = true;
      olderPages.clear();
      if (run) cancelQuery(run, 'stop');
      endRested();
      normalize.settleTools('interrupted');
      tellConsumed();
      for (const [id, status] of sent) if (status === 'queued' || status === 'delivered') {
        if (status === 'queued') receipt(id, 'rejected', UNSENT.closed);
        else receipt(id, 'unknown');
      }
      if (!disconnected) setState('stopped');
      let ended = !run;
      const ending = Promise.resolve(run?.task).catch(() => {}).then(() => { ended = true; });
      if (run) await waitWithin(ending, 1500);
      try { closeRemote(); } catch (error) { failure ??= error; }
      if (failure) throw (unended = { ending, failure: cleanError(failure), ended: () => ended }).failure;
    })().finally(() => unlistenSecret?.()).catch(askAgain);
    return closing;
  }
  async function stopBackground() {
    const run = active;
    if (!run?.background.size || typeof run.query?.stopTask !== 'function') return;
    // A process exit alone does not stop Bash jobs on Windows. Ask the process which owns these task ids
    // to stop them and wait for its receipts before retiring that process. A helper launched by a background Bash is part of that task.
    let timer;
    try {
      const stopAll = Promise.all([...run.background.keys()].map(id => run.query.stopTask(id)));
      stopAll.catch(() => {});
      await Promise.race([stopAll, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('background_stop_unconfirmed')), 3000);
      })]);
      const deadline = Date.now() + 3000;
      while (run.background.size && active === run && !run.closing && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      if (run.background.size) throw new Error('background_stop_unconfirmed');
    } finally { clearTimeout(timer); }
  }
  const optionsSnapshot = () => ({ model: observedModel ? clean(String(observedModel)) : null, effort: spec.effort || 'high', fast: spec.fast === true });
  async function optionsQuery() {
    if (closed || stopping || !started) throw new Error('会话已停止。');
    if (active?.closing) await active.task;
    return active && !active.closing ? active : null;
  }
  async function observationQuery() {
    if (closed || stopping || !started) throw new Error('会话已停止。');
    if (parking) await parking;
    if (active?.closing) await active.task;
    if (!active) await openCli(true, true);
    return active;
  }
  function formatModels(raw) {
    // An empty `efforts` says nothing by itself: what the CLI said of the model's depths goes with it, and stays absent where it said none.
    const rows = raw.map(row => ({ value: clean(String(row.resolvedModel || row.value)),
      ...(row.resolvedModel && row.value !== row.resolvedModel ? { alias: clean(String(row.value)) } : {}), displayName: clean(String(row.displayName)),
      description: clean(String(row.description || '')), efforts: (row.supportedEffortLevels || []).map(v => typeof v === 'string' ? clean(v) : v), fast: row.supportsFastMode === true,
      ...(row.supportsEffort !== undefined && { supportsEffort: row.supportsEffort }),
      ...(row.supportedEffortLevels?.length === 0 && { supportedEffortLevels: [] }) }));
    const current = observedModel ? clean(String(observedModel)) : null;
    if (current && !rows.some(row => row.value === current)) rows.push({ value: current, displayName: current, description: '', efforts: [], fast: false });
    return [...new Map(rows.map(row => [row.value, row])).values()];
  }
  // The plan's usage as the session's own CLI process reads it (the Agent SDK's get_usage control request): no input, no turn,
  // and only from a query that is already open. Null when there is none or it does not answer in time.
  async function planUsage() {
    const run = active;
    if (closed || stopping || !run?.initialized || run.closing || typeof run.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') return null;
    try { return await waitValue(run.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), PLAN_USAGE_TIMEOUT, timers); }
    catch { return null; }
  }
  async function models() {
    syncSecret(true);
    try {
      const run = await optionsQuery();
      if (run) {
        const raw = await run.query.supportedModels();
        if (Array.isArray(raw)) cachedModels = raw;
        return formatModels(raw);
      }
      if (cachedModels) return formatModels(cachedModels);
      throw Object.assign(new Error('会话尚未启动，暂时无法读取模型列表。'), { code: 'no_active_query' });
    } catch (error) { throw cleanError(error); }
  }
  async function listCommands(fallback) {
    if (closed || stopping) return [];
    syncSecret(true);
    try {
      // An SSH project's commands are the server's (its project and user command files, its skills): only its CLI can list them.
      if (remote && !active && started && !stopping) await observationQuery().catch(() => {});
      const run = active;
      if (!run || run.closing) {
        if (commandCache.list || commandCache.slash) return resolveCommands(commandCache.list, commandCache.fromEvent, commandCache.slash, commandCache.terminal, fallback);
        return claudeCommands(null, fallback, null, clean);
      }
      let rows;
      try { rows = await run.query.supportedCommands?.(); } catch { }
      if (active !== run || run.closing) {
        if (commandCache.list || commandCache.slash) return resolveCommands(commandCache.list, commandCache.fromEvent, commandCache.slash, commandCache.terminal, fallback);
        return claudeCommands(null, fallback, null, clean);
      }
      if (!run.commands && Array.isArray(rows)) { commandCache.list = rows; commandCache.fromEvent = false; }
      return resolveCommands(run.commands ?? rows, !!run.commands, run.slashCommands, run.terminalCommands, fallback);
    } catch (error) { throw cleanError(error); }
  }
  const hasQueuedInput = run => sending > 0 || deferring !== null || untold.length > 0 || (run?.afterDrop?.length || 0) > 0
    || (run?.queue?.size?.() || 0) > 0 || [...sent.values()].some(status => status === 'queued' || status === 'delivered');
  function parkable() {
    const run = active;
    return evaluateParkable({
      isRemote: spec.kind === 'ssh' || !!remote, isWorker: spec.owner === 'dispatch',
      closed, stopping, waking: !!waking, parked, parking: !!parking, started, starting,
      preparing: !!preparing, opening: !!opening, run, providerId, resumable, state,
      requestCount: requests.size(), shellRunning: !!shellAbort || shellWaiting || shellControllers.size > 0,
      turnActive: turnId !== null || !!run?.busy || !!run?.interruptedInputs,
      inputQueued: hasQueuedInput(run), transitioning: !!routing || !!run?.permissionChange,
      subagentRunning: (run?.subagents?.size || 0) > 0 || (run?.activeSubagents?.size || 0) > 0,
      processReason: run?.process?.reason() ?? null,
    });
  }
  // The list the CLI answers a question with, or null when it does not answer in time or ends first.
  async function askCli(run, question) {
    const cut = Promise.withResolvers(), { signal } = run.abort;
    if (signal.aborted) return null;
    signal.addEventListener('abort', cut.resolve, { once: true });
    try {
      const rows = await waitValue(Promise.race([run.query[question](), cut.promise]), PARK_PROBE_TIMEOUT_MS, timers);
      return Array.isArray(rows) ? rows : null;
    } catch { return null; }
    finally { signal.removeEventListener('abort', cut.resolve); }
  }
  async function snapshotBeforePark(run) {
    cachedModels ??= await askCli(run, 'supportedModels');
    if (!run.commands && !commandCache.list) {
      const rows = await askCli(run, 'supportedCommands');
      if (rows) { commandCache.list = rows; commandCache.fromEvent = false; }
    }
    // Asked last: a server added meanwhile, and not used yet, is known only to the CLI.
    run.process.observeMcp(await askCli(run, 'mcpServerStatus'));
  }
  async function park() {
    if (!parkable().ok) return false;
    const run = active;
    await snapshotBeforePark(run);
    if (active !== run || !parkable().ok) return false;
    if (run.commands) { commandCache.list = run.commands; commandCache.fromEvent = true; }
    if (run.slashCommands) commandCache.slash = run.slashCommands;
    if (run.terminalCommands) commandCache.terminal = run.terminalCommands;
    if (run.initialized) lastConnection = connection();
    parked = true;
    if (cli) { cli.keep(); rested.push({ cli, routingGeneration }); }
    const task = (async () => {
      cancelQuery(run, 'parked');
      await waitWithin(run.task.catch(() => {}), 3000, timers);
    })().finally(() => { if (parking === task) parking = null; });
    parking = task;
    await task;
    return true;
  }
  // One wake at a time, shared by whoever needs the CLI; only while nothing but questions wait is its failure theirs to tell (`observing`).
  function wake(observation = false) {
    if (waking) { observing &&= observation; return waking; }
    if (!parked) return Promise.resolve();
    const stopsBefore = stops;
    observing = observation;
    const task = (async () => {
      if (parking) await parking;
      if (!parked || closed || stopping) return;
      const assertWanted = () => {
        if (closed || stopping) throw new Error('会话已停止。');
        if (stops !== stopsBefore && !observing) throw Object.assign(new Error('本轮已中断。'), { code: 'interrupted' });
      };
      assertWanted();
      await findCliAgain(assertWanted);
      const run = await prepare(observing, observing, true);
      if (!run && !closed && !stopping) throw Object.assign(new Error('会话路径已变更。'), { code: 'path_changed' });
    })().catch(error => {
      if (!observing && error?.code !== 'interrupted') wakeFailure = error;
      throw error;
    }).finally(() => { if (waking === task) waking = null; });
    waking = task;
    return task;
  }
  function resolveCommands(list, fromEvent, slash, terminal, fallback) {
    let current = list ?? slash?.map(name => ({ name }));
    if (!fromEvent && Array.isArray(current) && slash) {
      const names = new Set(slash.map(name => String(name).replace(/^\//, '')));
      current = current.filter(row => row && names.has(String(row.name).replace(/^\//, '')));
    }
    return claudeCommands(Array.isArray(current) ? current : null, fallback, terminal, clean);
  }
  function applyRouting({ model, effort, fast, ultracode = spec.ultracode }) {
    if (closed || stopping) return Promise.reject(new Error('会话已停止。'));
    const observed = active?.routingObserved, sameFlags = effort === spec.effort && (fast === true) === (spec.fast === true)
      && (ultracode === true) === (spec.ultracode === true);
    if (!routing && sameFlags && model === spec.model && model === (observedModel ?? spec.model)
      && (!depthOf(effort) || effort === (observed?.effort ?? spec.effort)) && (fast === true) === (observed?.fast ?? (spec.fast === true)))
      return Promise.resolve(optionsSnapshot());
    const generation = ++routingGeneration;
    const task = changeRouting({ model, effort, fast, ultracode }, generation, routing).finally(() => {
      if (routing !== task) return;
      routing = null; tellUltracode();
    });
    routing = task;
    return task;
  }
  // Ultracode is named in a seat's settings unless it is known to be off: a depth change without it turns it off.
  async function applySeat(run, { effort, fast }, ultracode) {
    const named = run.ultracode !== false || ultracode;
    if (named) Object.assign(run, { ultracode, ultracodeChange: null });
    try { await run.query.applyFlagSettings({ effortLevel: depthOf(effort), fastMode: fast === true, ...(named && { ultracode }) }); }
    catch (error) { if (named) run.ultracode = null; throw error; }
    if (named) ultracodeTaken(run);
  }
  async function changeRouting({ model, effort, fast, ultracode }, generation, previous) {
    if (previous) await previous.catch(() => {});
    if (parking) await parking;
    // A query being prepared took its options from the seat before this one: it is set once ready. A ready query takes control
    // requests before its first reply (as followPermissions sets its mode), so the seat reaches it whether or not it has replied.
    if (preparing) await preparing.catch(() => {});
    if (closed || stopping) throw new Error('会话已停止。');
    if (onlyBackground()) { if (shellAbort) await stopShells(true); }
    else if (active?.busy || turnId || state === 'waiting' || shellAbort) await stopForRouting(active);
    if (closed || stopping || state === 'stopped' || state === 'failed') throw new Error('会话已停止。');
    if (generation !== routingGeneration) return optionsSnapshot();
    const run = active, live = !!run && !run.closing;
    if (live) {
      try {
        await run.query.setModel(model || undefined);
        if (closed || stopping) throw new Error('会话已停止。');
        await applySeat(run, { effort, fast }, ultracodeOn({ ...spec, ultracode }));
        run.ultracodeRefused = false;
      } catch (error) {
        if (closed || stopping) throw error;
        try { await run.query.setModel(spec.model || undefined); } catch {}
        try { await applySeat(run, spec, ultracodeOn(spec)); } catch {}
        throw error;
      }
    }
    if (closed || stopping) throw new Error('会话已停止。');
    if (generation !== routingGeneration) return optionsSnapshot();
    // What was seen under the old seat says nothing about a model, depth or speed chosen since.
    if (model !== spec.model) { seenRoute = {}; fallback = null; }
    if (effort !== spec.effort) delete seenRoute.effort;
    if ((fast === true) !== (spec.fast === true)) delete seenRoute.fast;
    Object.assign(spec, { model, effort, fast, ...(ultracode !== undefined && { ultracode }) });
    observedModel = model || null;
    // The window is told at once, before a reply shows the seat: as confirmed only where a running query took it over.
    if (run) {
      run.model = observedModel; run.routingObserved = null; run.rerouted = true;
      run.confirmed = live && !run.closing ? { model: model || null, effort: depthOf(effort), fast: fast === true } : null;
    }
    tellRouting(run, { model: null, effort: null, fast: null });
    if (live) void checkUltracode(run);
    return optionsSnapshot();
  }
  async function runOptions(patch) {
    if (routingPatch(patch)) throw routingOwned();
    if (Object.keys(patch).length) throw new Error('此会话不支持切换权限。');
    return optionsSnapshot();
  }
  function shell(clientMessageId, command) {
    if (shells.has(clientMessageId)) {
      const previous = shells.get(clientMessageId);
      if (previous.command !== command) throw new Error('消息标识已用于其他命令。');
      return previous.task;
    }
    if (closed || stopping) throw new Error('会话已停止。');
    const resuming = !!(parking || waking);
    // Beside background work a command runs as a message does, whether or not that work waits for the owner.
    if (state !== 'idle' && !(state === 'waiting' && onlyBackground()) || shellAbort || shellWaiting || preparing && !resuming || routing) throw new Error('当前正在工作，请等待空闲后再运行命令。');
    if (shells.size >= 2000) {
      const oldest = [...shells].find(([, entry]) => entry.settled && !entry.reject);
      if (!oldest) throw new Error('会话消息过多，请启动新会话。');
      shells.delete(oldest[0]);
    }
    if (resuming) {
      const task = shellAfterWake(clientMessageId, command);
      shells.set(clientMessageId, { command, task });
      return task;
    }
    return runShellCommand(clientMessageId, command);
  }
  // The card shows a session that is resuming as idle: its command waits for the CLI as a message does, and has not run when it goes back.
  async function shellAfterWake(clientMessageId, command) {
    const lost = lostWake(stops);
    shellWaiting = true;
    // The failure of a wake that only a question had asked for is this command's too.
    if (waking) observing = false;
    try {
      while (wakeOrder || parking || waking) await (wakeOrder || parking || waking);
      if (stopping) throw new Error('会话已停止。');
      const reason = lost();
      if (reason === 'interrupted') throw Object.assign(new Error('本轮已中断。'), { code: reason });
      if (reason) throw wakeFailure ?? new Error('会话已停止。');
      if (state !== 'idle' || routing) throw new Error('当前正在工作，请等待空闲后再运行命令。');
    } catch (error) {
      shells.delete(clientMessageId);
      throw error;
    } finally { shellWaiting = false; }
    return runShellCommand(clientMessageId, command);
  }
  function runShellCommand(clientMessageId, command) {
    // A command can run before the first query, or bill the plan while a key is saved: its output hides that key all the same.
    // It needs no key itself, so one that cannot be read must not stop it.
    syncSecret(true);
    shellAbort = new AbortController();
    let savedOutput = '', savedExitCode = null, notified = false, abandoned = false;
    // The session's own close ends the card; a CLI that was lost does not, and the owner still has to hear about the output.
    const gone = () => abandoned || closed && stopping;
    const itemId = `shell:${clientMessageId}`, abort = shellAbort;
    const deltas = createShellDeltas(itemId, timers, publish, clean);
    const job = { abort: shellAbort, stop() { if (stopping) abandoned = true; deltas.stop({ flushPending: true, abort: true }); } };
    shellControllers.add(job);
    const card = (status, output = savedOutput, exitCode = savedExitCode, extra = {}) => {
      savedOutput = output; savedExitCode = exitCode;
      publish('item.upsert', { kind: 'command', status, content: { command, cwd: spec.cwd, output, exitCode, ...extra } }, { itemId });
    };
    let notSent = '命令已执行，但输出未发送给模型。请检查 API 后重试。';
    const rejected = (error, { completedTurn = false } = {}) => {
      if (!notified) {
        notified = true;
        delete shells.get(clientMessageId)?.reject;
        card(savedExitCode === 0 ? 'completed' : savedExitCode === null ? 'interrupted' : 'failed', savedOutput, savedExitCode, { modelDelivery: 'rejected' });
        publish('error', { code: 'shell_context_rejected', message: notSent, retryable: false, willRetry: false, stage: completedTurn ? 'turn' : 'input' });
      }
      const detail = typeof error?.message === 'string' ? clean(error.message) : '';
      return new Error(notSent + (detail && detail !== notSent ? '\n' + detail : ''));
    };
    card('running'); if (!requests.size()) setState('running');
    const run = remote ? remoteShell(remote.connection) : runCommand;
    const runOpts = { cwd: spec.cwd, env: spec.shellEnv || spec.env || process.env, command, signal: abort.signal, clean,
      output: chunk => deltas.push(chunk, (full, piece) => { savedOutput = full ?? savedOutput + piece; }) };
    const task = (() => { try { return Promise.resolve(run(runOpts)); } catch (error) { return Promise.reject(error); } })().then(async result => {
      syncSecret(true);
      const aborted = result.exitCode === null || abort.signal.aborted;
      deltas.stop({ abort: aborted });
      job.closed = result.closed; job.returned = true;
      void result.closed.then(() => shellControllers.delete(job));
      if (gone()) return { exitCode: result.exitCode };
      const rawOutput = result.combined ?? result.stdout + result.stderr;
      card(result.exitCode === 0 ? 'completed' : result.exitCode === null ? 'interrupted' : 'failed', aborted ? cleanAbort(rawOutput) : rawOutput, result.exitCode);
      if (!abort.signal.aborted && result.exitCode !== null) {
        const merged = result.exitCode === 0 && typeof result.combined === 'string';
        const stdout = clean(merged ? result.combined.replace(/^[\r\n]+/, '').trimEnd() : result.stdout);
        const stderr = clean(merged ? '' : result.stderr);
        const delivery = await send({ clientMessageId, text: '!' + command }, [
          { type: 'text', text: `<bash-input>${clean(command)}</bash-input>\n` },
          { type: 'text', text: `<bash-stdout>${stdout || (!stderr ? '(Bash completed with no output)' : '')}</bash-stdout><bash-stderr>${stderr}</bash-stderr>` },
        ]);
        if (delivery.status === 'rejected') {
          if (delivery.reason === 'interrupted') notSent = '本轮已中断。';
          throw new Error(delivery.reason === UNSENT.account ? UNSENT.account : notSent);
        }
      }
      return { exitCode: result.exitCode };
    }).catch(error => {
      deltas.stop({ abort: true });
      if (gone()) throw cleanError(error);
      if (job.returned) throw rejected(error);
      card('failed', cleanAbort(savedOutput));
      throw cleanError(error);
    }).finally(() => {
      deltas.stop();
      shells.get(clientMessageId).settled = true;
      if (!job.returned) shellControllers.delete(job);
      if (!sent.has(clientMessageId)) delete shells.get(clientMessageId)?.reject;
      if (shellAbort === abort) shellAbort = null;
      if (!closed && !stopping && !active?.busy && !['failed', 'disconnected', 'stopped'].includes(state)) setState(requests.size() ? 'waiting' : 'idle');
    });
    job.task = task;
    shells.set(clientMessageId, { command, task, reject: rejected }); return task;
  }
  // Whether the owner's CLI on this computer has exited, whatever its query says. For any other process the end of the query a failed close
  // left is all there is to know. A close is done before a slow exit: whoever starts the conversation again waits for `whenExited`.
  const exited = () => cli ? cli.exited() : unended ? unended.ended() : null;
  const whenExited = () => cli ? cli.ended : unended ? unended.ending : Promise.resolve();
  // The provider's rows as it gave them, for the model catalog to merge: no row for the running model, which the CLI may have dropped.
  async function reportedModels() {
    await models();
    return clean.value(cachedModels ?? []);
  }
  return { start, resume: start, send, close, exited, whenExited, stopBackground, answer: requests.answer, snapshot: stream.snapshot,
    get parked() { return parked; }, parkable, park, wake: () => wake(),
    // An SSH session's channel becomes its pane's once the pane's record is this session's (native-session/host.cjs launchRemote).
    bindHost: () => remote?.bindHost?.(),
    tokenRate: () => ({ ...rates.snapshot(), model: rates.model }),
    runOptions, applyRouting, applyMode, models, reportedModels, planUsage, accountScope, shell,
    async commands(fallback = []) {
      const listed = await listCommands(fallback);
      knownCommands = [...fallback, ...listed];
      return listed;
    },
    // An idle query whose key was cleared or replaced, or whose route changed, ends here, so no automatic turn bills the
    // old credential; the next message opens one with the current credentials (or Claude Code's own sign-in).
    policyChanged() {
      if (active && !active.busy && !active.background.size && (!canContinue() || outdated(active))) {
        cancelQuery(active, 'path_changed');
      }
    },
    activity: () => ({ known: true, count: active?.background.size || 0 }), onlyBackground,
    // Whether the turn that just ended was refused for the saved key, asked once: the session then carries it on.
    leftKey() {
      const left = keyRefused;
      keyRefused = false;
      return left;
    },
    // Where the saved conversation goes on before what the window's stream (`held`) keeps of it; null when that is all of it.
    historyCursor: (held = stream.held()) => providerId && (savedEarlier || held.evicted || stream.held().evicted) ? olderPages.cursor(held.items) : null,
    async loadOlderHistory(options) {
      if (!sdk || stopping || spec.kind === 'ssh' && !remote) throw new Error('session_unavailable');
      syncSecret(true);
      try { return await olderPages.page(options); } catch (error) { throw cleanError(error); }
    },
    // The saved conversation drawn from its transcript alone, so the owner reads it without waiting for a CLI to start.
    async replayHistory({ silent = spec.silentReplay === true } = {}) {
      syncSecret(true);
      replay(await resumableHistory(false), silent);
      return { providerSessionId: providerId };
    },
    async prepareResume({ allowFresh = false, silent = spec.silentReplay === true } = {}) {
      syncSecret(true);
      // Read the actual persisted chain, then initialize a real resumed CLI with an empty input queue.
      const history = await resumableHistory(allowFresh);
      await openCli(true);
      if (closed || stopping) throw new Error('会话已停止。');
      replay(history, silent);
      return { providerSessionId: providerId };
    },
    connection, interrupt: options => { stops++; return interrupt(options); },
    // `delivered` says the CLI was given a message, which it reads (`consumed`) once its turn comes to it. An idle one has none left to read.
    get readsLater() { return state !== 'idle'; },
  };
}
module.exports = { createClaudeSession, createSecretCleaner, inputQueue };
