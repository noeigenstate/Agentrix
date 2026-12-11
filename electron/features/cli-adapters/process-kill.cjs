const { someCommand, commandName } = require('./worker-git.cjs');

// What an agent is told when it would stop processes by name: the one way that stays inside its own work.
const KILL_BY_NAME_HINT = 'Stop only processes you started, by their process ID: note the ID when you start one. '
  + 'Stopping by program name or pattern ends every such process on this computer, the owner\'s too.';
// What a CLI's hook says when it refuses such a command.
const KILL_BY_NAME_REFUSAL = `Refused by Agentrix: this stops processes by program name, which ends them on the whole computer. ${KILL_BY_NAME_HINT}`;

// A process ID written out (`1234`, PowerShell's `1,2`): anything else is looked up when the line runs.
const literalId = value => /^\d+(?:,\d+)*$/.test(value ?? '');
const LOOKUPS = new Set(['pgrep', 'pidof', 'tasklist']);
const STOPS = new Set(['kill', 'taskkill', 'stop-process', 'spps']);
const CIM_READS = new Set(['get-ciminstance', 'gcim', 'get-wmiobject', 'gwmi']);
const CIM_ENDS = new Set(['invoke-cimmethod', 'invoke-wmimethod', 'remove-ciminstance', 'remove-wmiobject']);
// Words that run the command after them: wrappers, shell keywords that open a body (`do kill $pid`, `{ Stop-Process $_ }`) and
// PowerShell's commands that run a script block (`ForEach-Object { Stop-Process $_ }`, `% { … }`).
const WRAPPERS = new Set(['sudo', 'doas', 'nohup', 'env', 'time', 'nice', 'do', 'then', 'else', '{', 'foreach-object', 'foreach', '%']);
const EVALS = new Set(['eval', 'invoke-expression', 'iex']);
const XARGS_VALUE = /^-[IinPLdEsa]$/;
const ID_OPTION = /^-(?:i|id)(?::|$)/i;
// PowerShell's -Name in any prefix, joined to its value or not (`-n:node`, `-nam node`), and -ProcessName.
const NAME_OPTION = /^-(?:n[a-z]*|processname)(?::|$)/i;

// The value an option names (`-Id 5`, `-Id:5`): undefined when the option is absent, null when nothing follows it.
function optionValue(args, option) {
  const at = args.findIndex(arg => option.test(arg));
  if (at === -1) return undefined;
  const joined = args[at].indexOf(':', 1);
  return joined === -1 ? args[at + 1] ?? null : args[at].slice(joined + 1);
}

// A WMI process query or call picks one process only by a written ProcessId and no name, command line or path.
const byProcessId = text => /processid\s*=\s*\d+/i.test(text) && !/name|commandline|executablepath/i.test(text);

// taskkill: /IM and /FI pick processes by name or filter, also as Git Bash's `//IM`, as `-im` and joined to their value
// (`/IM:node.exe`); a /PID that is not written out (`%i` of a `for` loop, `$_.Id`) stops what a lookup found.
function taskkill(args) {
  const flags = args.map(arg => /^(?:\/\/?|-)([a-z]+)(?::([^]*))?$/i.exec(arg));
  if (flags.some(flag => /^(?:im|fi)$/i.test(flag?.[1]))) return 'name';
  return flags.every((flag, at) => !/^pid$/i.test(flag?.[1]) || literalId(flag[2] ?? args[at + 1])) ? null : 'open';
}

// Stop-Process: -Name picks by name; -Id with a written ID is one process; any other target (an -Id looked up,
// -InputObject, the pipeline) stops what an earlier lookup found.
function stopProcess(args) {
  if (args.some(arg => NAME_OPTION.test(arg))) return 'name';
  const id = optionValue(args, ID_OPTION);
  if (id !== undefined) return literalId(id) ? null : 'open';
  const targets = args.filter(arg => !arg.startsWith('-'));
  return targets.length && targets.every(literalId) ? null : 'open';
}

// kill, POSIX or PowerShell's alias: `-1` as a target is every process the user may signal, -Name is PowerShell's by name as
// Stop-Process reads it, except a bare `-n` before a number, POSIX's signal number (`kill -n 9 1234`). A written ID or a shell job
// (`%1`) is one process; no target at all stops what the pipeline hands it (`ps node | kill`).
function kill(args) {
  if (args.some((arg, at) => NAME_OPTION.test(arg) && !(/^-n$/i.test(arg) && /^\d+$/.test(args[at + 1] ?? '0')))) return 'name';
  const targets = [];
  for (let at = 0, options = true; at < args.length; at++) {
    const arg = args[at];
    if (options && arg === '--') options = false;
    else if (options && /^-[sn]$/.test(arg)) at++;
    else if (!options || !arg.startsWith('-') || arg === '-1' && at > 0) targets.push(arg);
  }
  if (targets.includes('-1')) return 'name';
  return targets.length && targets.every(target => literalId(target) || /^%\S+$/.test(target)) ? null : 'open';
}

function xargs(args) {
  const program = commandName(args.find((arg, at) => !arg.startsWith('-') && !XARGS_VALUE.test(args[at - 1] ?? '')));
  return ['pkill', 'killall'].includes(program) ? 'name' : STOPS.has(program) ? 'open' : null;
}

function wmic(args) {
  const text = args.join(' ');
  if (!/\bprocess\b/i.test(text) || byProcessId(text)) return null;
  return /\b(?:delete|terminate)\b/i.test(text) ? 'name' : 'lookup';
}

// One simple command's part. 'name': it stops processes by name or pattern itself. 'lookup': it finds processes by name.
// 'open': it stops processes it was handed rather than ones it names by a written ID.
function partOf(program, args) {
  // A script block's first command joined to its brace (`%{kill $_}`, `{Stop-Process $_}`), or a brace joined to the command
  // that runs it (`%{ kill $_ }`, `foreach{ … }`), which then runs the block's first word.
  const block = /^(?:%|foreach(?:-object)?)?\{(.*)$/.exec(program ?? '');
  if (block?.[1]) return partOf(block[1], args);
  if (WRAPPERS.has(program) || block) {
    const at = args.findIndex(arg => !arg.startsWith('-') && !/^\w+=/.test(arg));
    return at === -1 ? null : partOf(commandName(args[at]), args.slice(at + 1));
  }
  // PowerShell's `foreach ($p in Get-Process node)` and `$p = Get-Process node`: the command after `in` or `=` is one of its own.
  if (program?.startsWith('$') && ['in', '='].includes(args[0]) && args.length > 1) return partOf(commandName(args[1]), args.slice(2));
  if (program === 'pkill' || program === 'killall') return args.length && args.every(arg => /^(?:--help|-h|--version|-V|-l|--list)$/.test(arg)) ? null : 'name';
  if (program === 'tskill') return args.some(arg => !arg.startsWith('/') && !literalId(arg)) ? 'name' : null;
  if (program === 'taskkill') return taskkill(args);
  if (program === 'stop-process' || program === 'spps') return stopProcess(args);
  if (program === 'kill') return kill(args);
  if (program === 'xargs') return xargs(args);
  if (program === 'wmic') return wmic(args);
  if (CIM_READS.has(program)) return /win32_process/i.test(args.join(' ')) && !byProcessId(args.join(' ')) ? 'lookup' : null;
  if (CIM_ENDS.has(program) || [program, ...args].some(word => /\.(?:kill|terminate)$/i.test(word ?? ''))) return 'open';
  if (['get-process', 'gps', 'ps'].includes(program)) return literalId(optionValue(args, ID_OPTION)) ? null : 'lookup';
  return LOOKUPS.has(program) ? 'lookup' : null;
}

// Names a command gives values to: `NAME=…`, PowerShell's `$name = …`, a loop's `for name in …` and `foreach ($name in …)`,
// and `read name`.
function assignedNames(words) {
  const names = words.map((word, at) => /^\$?(\w+)=/.exec(word)?.[1] || ['=', 'in'].includes(words[at + 1]) && /^\$?(\w+)$/.exec(word)?.[1]);
  const read = words.indexOf('read');
  if (read !== -1) names.push(...words.slice(read + 1).filter(word => /^\w+$/.test(word)));
  return names.filter(Boolean);
}

// Reads `text` from `from` as a shell does, handing `found` each command substitution in it, `$(…)` and `…` in backquotes, bare or
// inside double quotes, and every one nested in those. Inside single quotes they are text no shell runs (`echo 'Never run
// $(pkill node)'`), while a substitution's own quotes are its own (`$(bash -c 'pkill node')`). Returns where a `)` it did not
// open ends it, or the text's end.
function substitutionsFrom(text, from, found) {
  let depth = 0, double = false;
  for (let at = from; at < text.length; at++) {
    const char = text[at];
    if (char === '\\') at++;
    else if (char === '"') double = !double;
    // An unclosed single quote is not text no shell runs: what follows is still read.
    else if (char === "'" && !double) at = Math.max(at, text.indexOf("'", at + 1));
    else if (char === '`') {
      let end = at + 1;
      while (end < text.length && text[end] !== '`') end += text[end] === '\\' ? 2 : 1;
      const body = text.slice(at + 1, end);
      found(body);
      for (let inner = 0; inner < body.length; inner = substitutionsFrom(body, inner, found) + 1);
      at = end;
    } else if (char === '$' && text[at + 1] === '(') {
      const end = substitutionsFrom(text, at + 2, found);
      found(text.slice(at + 2, end));
      at = end;
    } else if (!double && char === '(') depth++;
    else if (!double && char === ')' && depth-- === 0) return at;
  }
  return text.length;
}

// Command lines a simple command holds in its words (substitutionsFrom).
function substitutions(line) {
  const held = [];
  for (let at = 0; at < line.length; at = substitutionsFrom(line, at, body => held.push(body)) + 1);
  return held;
}

// Whether a command line stops processes by program name or pattern, whose reach is the whole computer: taskkill /IM or /FI,
// Stop-Process -Name, pkill, killall, wmic … delete, or a stop of what a lookup by name (pgrep, Get-Process, tasklist, ps) found.
// A stop takes a lookup's result only within one statement (a pipeline, `kill $(pgrep node)`, a loop over `tasklist`) or through
// a name the lookup's statement gave a value (`pids=$(pgrep node); kill $pids`, `for pid in …; do kill $pid`): a lookup and a
// stop of a variable that merely share the line (`ps aux && kill $MY_PID`) pass, as do a stop by a written process ID and a
// line that only mentions these words as text, a comment or a here-document.
function killsByName(command) {
  if (typeof command !== 'string') return false;
  let parts = new Set(), names = [], previous = [];
  const found = [];
  const judge = (program, args, { words, line, fresh }) => {
    if (fresh) {
      if (parts.has('lookup')) found.push(...names);
      parts = new Set(); names = [];
    }
    names.push(...assignedNames(words));
    // cmd's `for /f %i in ('tasklist …') do …`: the quoted list is a command line, as is what eval and Invoke-Expression run.
    const held = [...substitutions(line), ...previous[0]?.toLowerCase() === 'for' && words.length === 1 ? words : [],
      ...EVALS.has(program) ? [args.join(' ')] : []];
    previous = words;
    const add = (name, list) => { const part = partOf(name, list); if (part) parts.add(part); return part === 'name'; };
    if (held.some(text => someCommand(text, add))) return true;
    if (found.length && words.some(word => new RegExp(`\\$\\{?(?:${found.join('|')})\\b`, 'i').test(word))) parts.add('lookup');
    return add(program, args) || parts.has('lookup') && parts.has('open');
  };
  return someCommand(command, judge, 0, { text: true });
}

// A hook a CLI runs before a tool call (an agy profile's PreToolUse runs this file with Node): it reads the call as JSON and
// gives the refusal agy reads, `{"decision":"deny","reason":…}`, when a command in it (a `command` or `CommandLine` field, a
// string or an argument list) stops processes by name; otherwise nothing, and input it cannot read lets the call run.
function hookDecision(text) {
  const commands = [];
  const walk = (value, depth) => {
    if (depth > 8 || !value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      const command = Array.isArray(item) && item.every(word => typeof word === 'string') ? item.join(' ') : item;
      if (/^command(?:line)?$/i.test(key) && typeof command === 'string') commands.push(command);
      else walk(item, depth + 1);
    }
  };
  try { walk(JSON.parse(text), 0); } catch { return ''; }
  return commands.some(killsByName) ? JSON.stringify({ decision: 'deny', reason: KILL_BY_NAME_REFUSAL }) : '';
}

if (require.main === module) {
  let text = '';
  process.stdin.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => process.stdout.write(hookDecision(text)));
}

module.exports = { killsByName, hookDecision, KILL_BY_NAME_HINT, KILL_BY_NAME_REFUSAL };
