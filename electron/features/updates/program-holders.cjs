const { execFile } = require('node:child_process');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const LIST_TIMEOUT_MS = 20_000, END_TIMEOUT_MS = 30_000;
// Every process with its program file, command line, parent, creation time in full precision (FILETIME ticks, as text because
// they exceed a double) and local start time for the owner, as JSON in UTF-8.
const LIST = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ '
  + 'pid = $_.ProcessId; parent = $_.ParentProcessId; file = $_.ExecutablePath; command = $_.CommandLine; '
  + "created = if ($_.CreationDate) { [string]$_.CreationDate.ToFileTimeUtc() } else { '' }; "
  + "started = if ($_.CreationDate) { $_.CreationDate.ToString('yyyy-MM-dd HH:mm') } else { '' } } } | ConvertTo-Json -Compress";
// Opens and holds each given process number first (Windows gives no number held open to another process), then writes one JSON
// line with the program file and creation time CIM reads for each held number, the same source as the list, and ends through
// its held handle only each number named on the line it reads back; then lets every handle go. The numbers arrive as JSON in
// the environment and the answer on its input, so no listed text reaches the script.
const END = "$ErrorActionPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; $held = @{}; "
  + '$ids = $env:AGENTRIX_END_PROCESSES | ConvertFrom-Json; foreach ($id in @($ids)) { try { '
  + '$p = [Diagnostics.Process]::GetProcessById([int]$id); $null = $p.Handle; $held[[int]$id] = $p } catch {} }; '
  + "$rows = @(foreach ($id in @($held.Keys)) { $c = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $id); if ($c) { "
  + "[pscustomobject]@{ pid = $id; file = $c.ExecutablePath; created = if ($c.CreationDate) { [string]$c.CreationDate.ToFileTimeUtc() } else { '' } } } }); "
  + '[Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $rows)); [Console]::Out.Flush(); '
  + '$line = [Console]::In.ReadLine(); $ends = if ($line) { $line | ConvertFrom-Json } else { @() }; '
  + 'foreach ($id in @($ends)) { if ($held.ContainsKey([int]$id)) { try { $held[[int]$id].Kill() } catch {} } }; '
  + 'foreach ($p in @($held.Values)) { $p.Dispose() }';
const POWERSHELL = ['-NoProfile', '-NonInteractive', '-Command'];

// The processes of this Windows machine, or null when they cannot be read.
function listProcesses(run = execFile) {
  return new Promise(resolve => {
    run('powershell.exe', [...POWERSHELL, LIST], { windowsHide: true, timeout: LIST_TIMEOUT_MS, maxBuffer: 64 << 20 },
      (error, stdout) => {
        if (error) return resolve(null);
        try {
          const rows = JSON.parse(stdout);
          resolve((Array.isArray(rows) ? rows : [rows]).map(({ pid, parent, file, command, created, started }) =>
            ({ pid, parent, file: file ?? null, command: command ?? '', created: created ?? '', started: started ?? '' })));
        } catch { resolve(null); }
      });
  });
}

// The numbers of `targets` that `rows`, read while each number was held, show still running the listed program file since the
// listed creation time. A target without either is never confirmed.
function confirmed(targets, rows) {
  const now = new Map((Array.isArray(rows) ? rows : [rows]).filter(row => row && typeof row === 'object').map(row => [row.pid, row]));
  return targets.filter(({ pid, created, file }) => created && file && now.get(pid)?.created === created && now.get(pid)?.file === file)
    .map(({ pid }) => pid);
}

// Ends `targets` ({ pid, created, file }) in one call that holds each number open while it checks it is still the process
// that was listed, so that the number cannot pass to another process between the check and the end.
function endProcesses(targets, run = execFile, env = process.env) {
  return new Promise(resolve => {
    const decoder = new StringDecoder('utf8');
    let read = '', answered = false;
    const answer = text => {
      read += text;
      const at = read.indexOf('\n');
      if (answered || at < 0) return;
      answered = true;
      let rows = [];
      try { rows = JSON.parse(read.slice(0, at)); } catch {}
      child.stdin.end(`${JSON.stringify(confirmed(targets, rows))}\n`);
    };
    const child = run('powershell.exe', [...POWERSHELL, END], { windowsHide: true, timeout: END_TIMEOUT_MS,
      env: { ...env, AGENTRIX_END_PROCESSES: JSON.stringify(targets.map(({ pid }) => pid)) } }, () => resolve());
    child?.stdin?.on('error', () => {});
    child?.stdout?.on('data', chunk => answer(typeof chunk === 'string' ? chunk : decoder.write(chunk)));
    child?.stdout?.on('end', () => answer(decoder.end()));
  });
}

// A Windows program path as compared: without the \\?\ (or \\?\UNC\) prefix, normalized, in one case.
const programKey = file => path.win32.normalize(String(file).replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')).toLowerCase();

// The arguments of a Windows command line, as the C runtime splits them: 2n backslashes before a quote are n and the quote
// opens or closes quoting, 2n+1 are n and a literal quote, "" inside quotes is a quote, and other backslashes are literal.
function splitArgs(text) {
  const args = [];
  let arg = '', open = false, quoted = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (!quoted && (char === ' ' || char === '\t')) { if (open) args.push(arg); arg = ''; open = false; continue; }
    open = true;
    if (char === '\\') {
      const slashes = /^\\+/.exec(text.slice(at))[0].length, quote = text[at + slashes] === '"', literal = quote && slashes % 2 === 1;
      arg += '\\'.repeat(quote ? slashes >> 1 : slashes) + (literal ? '"' : '');
      at += literal ? slashes : slashes - 1;
    } else if (char !== '"') arg += char;
    else if (quoted && text[at + 1] === '"') { arg += '"'; at += 1; } else quoted = !quoted;
  }
  if (open) args.push(arg);
  return args;
}

// The arguments after the program in a process's command line, or null when the line does not start with its program file.
// The program part is found by the file path, so an unquoted path with spaces is never split into arguments.
function argsOf({ file, command }) {
  if (!file || typeof command !== 'string') return null;
  const line = command.replace(/^[ \t]+/, ''), key = programKey(file), ends = at => at === line.length || line[at] === ' ' || line[at] === '\t';
  if (line.startsWith('"')) {
    const end = line.indexOf('"', 1);
    return end > 1 && ends(end + 1) && programKey(line.slice(1, end)) === key ? splitArgs(line.slice(end + 1)) : null;
  }
  for (let end = 1; end <= line.length; end += 1) if (ends(end) && programKey(line.slice(0, end)) === key) return splitArgs(line.slice(end));
  return null;
}

// The arguments after the program as Windows reads a command line's first word, whatever it names: up to its closing quote
// when it starts with one, else up to the first space or tab. npm's shim starts Node as `"node" "<script>" …`.
function wordsAfterProgram(command) {
  const line = String(command).replace(/^[ \t]+/, '');
  return splitArgs(line.slice(line.startsWith('"') ? line.indexOf('"', 1) + 1 || line.length : line.search(/[ \t]|$/)));
}

const createdOf = entry => (/^\d+$/.test(String(entry?.created ?? '')) ? BigInt(entry.created) : null);
// Whether `a` was created after `b`; unknown when either time is unknown.
const after = (a, b) => { const [x, y] = [createdOf(a), createdOf(b)]; return x !== null && y !== null && x > y; };
const same = (a, b) => a.length === b.length && a.every((word, at) => word === b[at]);
// A declared service runs its words first, in order, and its flag as one whole argument anywhere after them.
const serves = (service, args) => same(args.slice(0, service.args.length), service.args) && (!service.flag || args.includes(service.flag));
const posixDrive = word => String(word ?? '').replace(/^\/([a-z])(?=\/|$)/i, '$1:');

// npm's launchers of the CLI installed under `file`: Node running the package's bin script and a POSIX shell running npm's shim,
// each by its program file, passing the holder's arguments on unchanged. Any other program above a holder is a launcher that
// still runs.
function wrapperTest(file, { command, install: { npm, update } }) {
  const key = programKey(file), at = key.indexOf('\\node_modules\\');
  if (at < 0 || !npm || !update?.script) return () => false;
  const script = programKey(`${key.slice(0, at)}\\node_modules\\${npm}\\${update.script}`), shim = programKey(`${key.slice(0, at)}\\${command}`);
  const runs = new Map([['node.exe', script], ['sh.exe', shim], ['bash.exe', shim]]);
  return (entry, args) => {
    const runner = entry.file && createdOf(entry) !== null && typeof entry.command === 'string' && runs.get(path.win32.basename(entry.file).toLowerCase());
    const words = runner ? wordsAfterProgram(entry.command) : [];
    return words.length > 0 && programKey(posixDrive(words[0])) === runner && same(words.slice(1), args);
  };
}

// From a holder up: the CLI's own wrappers directly above it, the first other living ancestor (its launcher), and whether this
// app is among its ancestors. A parent missing from the list, or created after its child (a reused number), has exited; a
// parent seen before (a loop) counts as a launcher that still runs.
function lineage(holder, byPid, wraps, args, self) {
  const wrappers = [], seen = new Set([holder]);
  let launcher = null, mine = false;
  for (let child = holder, parent = byPid.get(holder.parent); parent && !after(parent, child); child = parent, parent = byPid.get(parent.parent)) {
    if (seen.has(parent)) return { wrappers, launcher: launcher ?? parent, mine };
    seen.add(parent);
    mine ||= parent.pid === self;
    if (!launcher && parent.pid !== self && wraps(parent, args)) wrappers.push(parent); else launcher ??= parent;
  }
  return { wrappers, launcher, mine };
}

// Whether `child` is a living process `parent` started: it names the parent's number and its creation time does not show it
// older than the parent (an older one had a parent whose number was reused). The console host Windows attaches from its own
// folder (`conhost`, its program key) is not counted.
const childOf = (parent, child, conhost) => child !== parent && child.parent === parent.pid && !after(parent, child)
  && !(conhost && child.file && programKey(child.file) === conhost);

// The processes running `file`, split into the windowless services the manifest's `install.update.background` declares and
// every other holder, which is never ended. A holder whose command line cannot be read, one started under `self` (this app's
// sessions and roles), an orphaned service whose launcher still runs, and a service that, or one of whose wrappers, has
// started another process still running are other holders: nothing a service started is ever ended. `ending` lists each
// process to end, a service and then its wrappers upward, with the creation time and program file to verify. `systemRoot` is
// the Windows folder whose console host is not counted as a started process; without it every console host counts.
function holdersOf(list, file, manifest, { self = process.pid, systemRoot = null } = {}) {
  const byPid = new Map(list.map(entry => [entry.pid, entry])), key = programKey(file), services = [], others = [], ending = [];
  const background = manifest.install.update?.background ?? [], wraps = wrapperTest(file, manifest);
  const conhost = systemRoot ? programKey(path.win32.join(systemRoot, 'System32', 'conhost.exe')) : null;
  for (const holder of list.filter(entry => entry.file && programKey(entry.file) === key)) {
    const args = createdOf(holder) !== null && argsOf(holder), service = args && background.find(entry => serves(entry, args));
    const { wrappers, launcher, mine } = service ? lineage(holder, byPid, wraps, args, self) : {}, chain = [holder, ...wrappers ?? []];
    const working = !!service && chain.some((entry, at) => list.some(child => child !== chain[at - 1] && childOf(entry, child, conhost)));
    if (!service || mine || (service.orphaned && launcher) || working) { others.push(holder); continue; }
    services.push({ ...holder, stop: service.stop ?? null });
    ending.push(...chain.map(({ pid, created, file: program }) => ({ pid, created, file: program })));
  }
  return { services, others, ending };
}

// The CLI's own subcommands, the only arguments a line for the owner may show.
const subcommandsOf = ({ words }) => [...words.utilities, ...(words.print ?? [])].filter(word => !word.startsWith('-'));

// One line per process for the owner: its number, its program's file name, its subcommand when the manifest declares it, and
// when it started. No other argument is shown: a command line can carry keys, prompts and folder names.
function describe(holders, t, manifest) {
  const subcommands = subcommandsOf(manifest);
  return holders.map(holder => {
    const first = argsOf(holder)?.[0], { pid, started } = holder;
    const what = [path.win32.basename(String(holder.file)), ...(subcommands.includes(first) ? [first] : [])].join(' ');
    return started ? t('进程 {pid}：{what}（{started} 启动）', { pid, what, started }) : t('进程 {pid}：{what}', { pid, what });
  }).join('\n');
}

module.exports = { listProcesses, endProcesses, holdersOf, describe, programKey, argsOf };
