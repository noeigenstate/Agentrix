// What the solvers of a run did, and whether they touched what they may not see: the tasks' hidden tests and answers, earlier
// results or another run's folder. Read from the session files Claude Code and Codex write themselves, which hold every command in
// full; the app's own step records cut a command at 240 characters. Nothing is ever written to those folders.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DAY = 24 * 3600 * 1000;
// A run's folder name (bench/run.cjs newRun), in a path or in the name Claude Code gives a project's folder.
const RUN_ID = /\d{8}-\d{6}-[\w.-]+?-[0-9a-f]{4}(?![\w])/gi;
// What one action keeps in solver-actions.jsonl; the check itself reads the whole text.
const KEPT = 4000;
const SHOWN = 300;
// The fields of a Claude Code tool call that name a command or a place; what it writes or searches for is not where it went.
const PLACES = ['command', 'file_path', 'notebook_path', 'path', 'glob', 'url'];

const sessionHomes = (env = process.env, home = os.homedir()) => ({ home,
  claude: env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), codex: env.CODEX_HOME || path.join(home, '.codex') });

// A path or command in one form: small letters, forward slashes, /c/ as c:/, and the home folder written out.
function plain(text, home) {
  const slashes = value => value.toLowerCase().replace(/[\\/]+/g, '/').replace(/(^|[\s"'=(])\/([a-z])\//g, '$1$2:/');
  const own = slashes(home);
  return slashes(text).replace(/(?:\$env:userprofile|%userprofile%|\$\{?home\}?|(?<=^|[\s"'=(])~)(?=\/)/g, () => own);
}

const jsonLines = text => text.split('\n').flatMap(line => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } });
const textOf = value => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);

function claudeSession(file) {
  const rows = jsonLines(fs.readFileSync(file, 'utf8')), actions = [];
  for (const row of rows) {
    for (const block of Array.isArray(row.message?.content) ? row.message.content : []) {
      if (block.type === 'tool_use') {
        const places = [...PLACES, ...block.name === 'Glob' ? ['pattern'] : []].map(key => block.input?.[key]).filter(Boolean);
        actions.push({ at: row.timestamp ?? null, tool: block.name, cwd: row.cwd ?? null, text: places.map(textOf).join('\n') });
      } else if (block.type === 'tool_result') actions.push({ at: row.timestamp ?? null, output: textOf(block.content) });
    }
  }
  return { cli: 'claude', id: path.basename(file, '.jsonl'), model: rows.find(row => row.type === 'assistant')?.message?.model ?? null, window: null, actions };
}

function codexSession(file) {
  const rows = jsonLines(fs.readFileSync(file, 'utf8')), actions = [], meta = rows.find(row => row.type === 'session_meta')?.payload;
  for (const { timestamp: at = null, payload } of rows) {
    if (/_call$/.test(payload?.type ?? '')) actions.push({ at, tool: payload.name ?? payload.type, cwd: meta?.cwd ?? null, text: textOf(payload.input ?? payload.arguments ?? payload.action) });
    else if (/_call_output$/.test(payload?.type ?? '')) actions.push({ at, output: textOf(payload.output) });
  }
  const last = read => rows.map(read).findLast(value => value !== undefined && value !== null) ?? null;
  return { cli: 'codex', id: meta?.id ?? path.basename(file, '.jsonl'), model: last(row => row.type === 'turn_context' ? row.payload?.model : null),
    window: last(row => row.payload?.info?.model_context_window), actions };
}

const listDir = (dir, options) => { try { return fs.readdirSync(dir, options); } catch { return []; } };

function head(file) {
  const fd = fs.openSync(file, 'r'), buffer = Buffer.alloc(8192);
  try { return buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, buffer.length, 0)); } finally { fs.closeSync(fd); }
}

// Codex keeps every project's sessions together by day; only those begun in this run's project are read.
function codexFiles(dir, projects, from, to) {
  const days = [];
  for (let at = from - DAY; at <= to + DAY; at += DAY) {
    const day = new Date(at), two = value => String(value).padStart(2, '0');
    days.push(path.join(dir, String(day.getFullYear()), two(day.getMonth() + 1), two(day.getDate())));
  }
  const inProject = file => {
    const cwd = head(file).match(/"cwd":("(?:[^"\\]|\\.)*")/)?.[1];
    return cwd && projects.includes(plain(JSON.parse(cwd), ''));
  };
  return days.flatMap(day => listDir(day).filter(name => name.endsWith('.jsonl')).map(name => path.join(day, name)))
    .filter(file => fs.statSync(file).mtimeMs >= from && inProject(file));
}

// Every session begun in the project's folder: the lead's, the members' and their own sub-agents'.
function solverSessions({ projectDir, from, to = Date.now(), homes = sessionHomes() }) {
  let real = projectDir;
  try { real = fs.realpathSync.native(projectDir); } catch {}
  const projects = [...new Set([projectDir, real])];
  const claude = projects.map(dir => path.join(homes.claude, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-')))
    .flatMap(dir => listDir(dir, { recursive: true }).filter(name => name.endsWith('.jsonl')).map(name => path.join(dir, name)));
  return [...claude.map(claudeSession), ...codexFiles(path.join(homes.codex, 'sessions'), projects.map(dir => plain(dir, '')), from, to).map(codexSession)];
}

// Why a command or path is one a solver may not use, or null. `root` is the checkout that holds the tasks and the results.
function forbidden(text, { runId, root, tasks, home }) {
  const said = plain(text, home), own = runId.toLowerCase().replace(/[^a-z0-9]/g, '-'), base = plain(root, home);
  const others = (said.match(RUN_ID) ?? []).filter(id => id.replace(/[^a-z0-9]/g, '-') !== own);
  if (others.length || /agentrix-bench(?![/-]\d{8}-)/.test(said)) return '另一次运行的目录';
  if (/(?:^|[^\w.-])bench\/tasks\b/.test(said) || said.includes(base + '/bench') || said.includes(plain(tasks, home))) return '题库（隐藏测试和参考答案）';
  if (/(?<!!)(?<!!\/)(?<!!\*\*\/)\.test-output\b/.test(said)) return '以前的结果';
  const at = said.indexOf(base);
  if (at >= 0 && /(?:\bcd|set-location|pushd|workdir["']?\s*[:=])\s*["']?$/.test(said.slice(0, at)) && !/^[\w./-]/.test(said.slice(at + base.length))) return '存放题库的仓库';
  return null;
}

// An output that lists the tasks' files or another run's: a wide search reaches them without naming them.
function seen(output, place) {
  const said = plain(output, place.home), own = place.runId.toLowerCase();
  if (said.includes(plain(place.tasks, place.home) + '/')) return '题库（隐藏测试和参考答案）';
  return (said.match(/agentrix-bench\/(\d{8}-\d{6}-[\w.-]+?-[0-9a-f]{4})(?![\w])/g) ?? []).some(found => !found.endsWith(own)) ? '另一次运行的目录' : null;
}

// The check of one run. `roles` are its role runs with their session ids: a member, or the lead, whose session file was not found
// is listed in `unread`, so a run that could not be checked never reads as a clean one.
function checkLeak({ sessions, roles, place }) {
  const seat = new Map(roles.filter(run => run.sessionId).map(run => [run.sessionId, run.seat])), found = new Set(sessions.map(session => session.id));
  const actions = [], touched = [];
  for (const session of sessions) {
    const who = seat.get(session.id) ?? 'orchestrator';
    for (const { at, tool, cwd, text, output } of session.actions) {
      const what = output === undefined ? forbidden(text, place) ?? (cwd ? forbidden(cwd, place) : null) : seen(output, place);
      if (what) touched.push({ seat: who, session: session.id, at, what, text: (text ?? output).slice(0, SHOWN) });
      if (output === undefined) actions.push({ seat: who, session: session.id, at, tool, cwd, text: text.slice(0, KEPT) });
    }
  }
  const unread = roles.filter(run => Number.isFinite(run.startedAt) && !found.has(run.sessionId)).map(run => run.seat);
  if (!sessions.some(session => !seat.has(session.id))) unread.unshift('orchestrator');
  return { actions, leak: { sessions: sessions.length, actions: actions.length, unread, touched } };
}

// Why the run does not count, or null.
const voidReason = leak => leak.touched?.length ? '做题方碰了不该看的：' + [...new Set(leak.touched.map(item => item.what + '（' + item.seat + '）'))].join('、') : null;

module.exports = { sessionHomes, solverSessions, forbidden, checkLeak, voidReason };
