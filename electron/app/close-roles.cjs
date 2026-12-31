// The roles a conversation dispatched end with it once the owner closes the pane or removes its project. Each is asked through the
// owner's own stop, which has the role save what it wrote; the pane is gone from the window meanwhile and never waits for them.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createInterventions } = require('../features/agents/interventions.cjs');
const { readLeadRolesSync } = require('../features/agents/lead-runs.cjs');

// How long a role may take to stop before its helper is ended, and then to be gone.
const STOP_MS = 20_000, GONE_MS = 5000;
// How long the conversation's CLI may take to exit before the runs it started last are read, and a server to answer the stops
// before the connection closes, which hangs up what is left there.
const LEAD_MS = 5000, REMOTE_MS = 5000;
const RETRY_MS = 200;
// How long the count for the owner's question may look the roles up.
const LOOK_MS = 1000;
// How long the system may take to describe a process, and how far its start time may be from the one the helper wrote down itself.
const DESCRIBE_MS = 5000, STARTED_MS = 5000;
// How long a hung helper the system does not describe in time is asked about again, once its role's time to stop is over.
const IDENTIFY_MS = 60_000;
// How long a stop waits for the list of what the member started (macOS, Linux); how often in a row that list may fail before the
// helper is ended without it; and how many lists one ending goes through for what is started meanwhile.
const LIST_MS = 500, LIST_FAILS = 3, END_ROUNDS = 5;
// A run no helper has claimed yet counts as at work this long: the helper's own start window (integration/dispatch.cjs).
const START_MS = 120_000;
// How long the answer to a stop waits for the members to be asked: an inbox opens only once its member has begun to start.
const ASK_MS = 5000;

async function within(promise, ms) {
  let timer;
  try { return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]); }
  finally { clearTimeout(timer); }
}

// A process id alone may be another program's by now: the run's own socket answers with the token of its receipt.
function answersAsHelper({ helperPid, lease }) {
  if (!Number.isSafeInteger(helperPid) || helperPid <= 1 || !Number.isInteger(lease?.port) || !lease.token) return Promise.resolve(false);
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port: lease.port });
    let text = '';
    const finish = () => { socket.destroy(); resolve(text === lease.token); };
    socket.setTimeout(750, finish);
    socket.on('error', finish).on('end', finish).on('data', chunk => { text += chunk; });
  });
}

// When a process started and its command line, as the system has them; null without such a process, undefined when it did not answer in time.
function describe(pid, { platform, query }) {
  const windows = platform === 'win32';
  const [file, args] = windows ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
    + `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') + ' ' + $p.CommandLine }`]]
    : ['ps', ['-ww', '-p', String(pid), '-o', 'lstart=,command=']];
  return new Promise(resolve => {
    query(file, args, { windowsHide: true, encoding: 'utf8', timeout: DESCRIBE_MS, env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => {
      if (error?.killed) return resolve(undefined);
      const [, started, command] = (windows ? /^(\S+) ([^]*)/ : /^\s*(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+([^]*)/).exec(error ? '' : stdout) ?? [];
      resolve(started ? { startedAt: Date.parse(started), command } : null);
    });
  });
}

// A helper whose event loop is blocked answers nothing: its number, its start and the run id it was started with prove it together.
// Undefined when the system did not say.
async function hungHelper(id, { helperPid, helperStartedAt }, system) {
  if (!Number.isSafeInteger(helperPid) || helperPid <= 1 || !Number.isSafeInteger(helperStartedAt)) return false;
  const found = await describe(helperPid, system);
  return found && found.command.includes(id) && Math.abs(found.startedAt - helperStartedAt) <= STARTED_MS;
}

// What a member started (macOS, Linux), by number and start time: a command whose parent is gone has no link to it left, and a
// number alone may be another program's by now. The CLI and the commands it runs lead process groups of their own.
function trackTree({ kill, query }) {
  const known = new Map(), ended = new Set(), nameOf = row => `${row.pid} ${row.started}`;
  let missed = 0;
  // Null when the system did not list the processes. The numbers 0 and 1 are never a member's.
  async function list() {
    const text = await new Promise(resolve => {
      query('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='], { encoding: 'utf8', timeout: DESCRIBE_MS, env: { ...process.env, LC_ALL: 'C' } },
        (error, stdout) => resolve(error ? '' : stdout));
    }).catch(() => '');
    const rows = [...text.matchAll(/^ *(\d+) +(\d+) +(\d+) +(\S.*?) *$/gm)]
      .map(([, pid, parent, group, started]) => ({ pid: Number(pid), parent: Number(parent), group: Number(group), started })).filter(row => row.pid > 1);
    missed = rows.length ? 0 : missed + 1;
    return rows.length ? rows : null;
  }
  // The known processes the list still shows and all below them, which are known from now on.
  function follow(rows) {
    const tree = new Set(rows.filter(row => known.get(row.pid) === row.started));
    // A set's loop also visits what is added during it.
    for (const { pid } of tree) for (const row of rows) if (row.parent === pid) tree.add(row);
    for (const row of tree) known.set(row.pid, row.started);
    return tree;
  }
  // Remembers what is below the helper. `prove` is asked after the list, so the helper had its number when that was made.
  async function look(helperPid, prove) {
    const rows = await list(), helper = rows?.find(row => row.pid === helperPid);
    if (!helper || known.get(helperPid) !== helper.started && !await prove()) return;
    known.set(helperPid, helper.started);
    follow(rows);
  }
  function cut(target) {
    try { kill(target, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') return error; }
  }
  // Ends at once what is left of the tree, with `helperPid` that of a helper just proved. False when the system did not list it yet.
  async function end(helperPid) {
    if (helperPid && missed >= LIST_FAILS) {
      // It leads a process group (dispatch.cjs startDetached).
      try { kill(-helperPid, 'SIGKILL'); } catch { kill(helperPid, 'SIGKILL'); }
      return true;
    }
    let failure;
    for (let round = 0; round < END_ROUNDS; round++) {
      const rows = await list();
      if (!rows || helperPid && !known.has(helperPid)) return false;
      const tree = follow(rows), left = [...tree].filter(row => !ended.has(nameOf(row))), sent = new Map();
      if (!left.length) return true;
      failure = undefined;
      for (const row of left) {
        // A group led from outside the tree holds others too: of that one only the process itself is ended.
        const leader = rows.find(({ pid }) => pid === row.group), target = (leader ? tree.has(leader) : known.has(row.group)) ? -row.group : row.pid;
        if (!sent.has(target)) sent.set(target, cut(target));
        if (sent.get(target)) failure = sent.get(target); else ended.add(nameOf(row));
      }
    }
    throw failure ?? new Error('What it started keeps starting more.');
  }
  // Ends what the helper, gone by now, left running.
  async function finish() {
    while (!known.size || await end() === false) {
      if (!missed) return;
      if (!known.size || missed >= LIST_FAILS) throw new Error('The system did not list the processes, so what it started may still be running.');
      await delay(RETRY_MS);
    }
  }
  return { look, end, finish };
}

// Asks a helper to end by a signal it handles or, with `cut`, ends it at once with all it started. Windows always does the latter.
function endTree(pid, { cut, platform, kill, tree }) {
  if (platform !== 'win32') return cut ? tree.end(pid) : void kill(pid, 'SIGTERM');
  const file = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return new Promise((resolve, reject) => {
    execFile(file, ['/pid', String(pid), '/t', '/f'], { windowsHide: true, timeout: GONE_MS }, error => error ? reject(error) : resolve());
  });
}

// Whether the role's answer is on disk: its helper is about to finish by itself.
function handedBack({ ended, out, roleArtifacts }) {
  return !!ended || [out, roleArtifacts?.folder && path.join(roleArtifacts.folder, 'result.json')].some(file => file && fs.existsSync(file));
}

// Stops one role: `local` with its helper on this computer, `remote` through its server.
function createStops(host, { stopMs, remoteMs, endTree: end, ...system }) {
  function log(run, error) {
    const reason = (error?.message || String(error)) + (error?.cause ? ` (${error.cause.message})` : '');
    host.diagnosticLog?.record({ event: 'role_stop_failed', terminalId: run.terminalId, runId: run.id, reason });
    console.warn('Role not stopped with its conversation:', run.id, reason);
  }

  // The project's private folder outside Git, also when the project has just left the workspace.
  function privateFolder(project) {
    const directory = host.teamFolders?.folderOf({ project });
    return directory ? { directory, apart: true } : null;
  }

  async function lookFrom(run, cwd, project) {
    const location = await host.loadTeamLocator().locateTeam(cwd, { details: true });
    if (!['found', 'outside_git'].includes(location?.status)) throw new Error(`The role's folder cannot be read (${location?.status}).`);
    const store = host.loadDispatch().detachedRuns(cwd, false, location.team ?? privateFolder(project));
    return { cwd, team: location.team, store, receipt: await store.readNow(run.id) };
  }
  // A worktree or subfolder removed under its role no longer leads to the project's team, whose folder still holds the receipt.
  async function look(run, project) {
    const own = await lookFrom(run, run.cwd, project).catch(error => ({ error }));
    if (own.receipt) return own;
    const shared = await lookFrom(run, project?.path, project).catch(() => null);
    if (shared?.receipt) return shared;
    if (own.error) throw own.error;
    return own;
  }
  function atWork(run, { receipt }) {
    if (!receipt) return host.AgentCalls.alive(run.helperPid) === true;
    if (receipt.settled) return false;
    return receipt.helperPid ? host.AgentCalls.alive(receipt.helperPid) !== false : Date.now() - receipt.createdAt < START_MS;
  }

  function ask(run, project, stopRemote, cwd = run.cwd) {
    const target = { terminalId: run.terminalId, callId: `dispatch:${run.id}`, runId: run.id, parentSessionId: run.terminalId, confirmed: true, done: false,
      route: 'dispatch', local: run.local, title: run.title || run.id, cwd, projectPath: cwd, agent: run.agent };
    return createInterventions({ resolve: () => target, stopRemote, teamFolder: () => host.teamFolders?.folderOf({ project }), pushControl: (id, control) => host.dispatchControl?.pushControl(id, control),
      facts: { recordControl: (_terminal, cwd, fact) => host.controlMemory.recordControlFact(project, cwd, fact) },
      onControl: (_target, receipt, stopping) => host.controlMemory.recordControl(project, target, receipt, stopping),
    }).stopAgent(target.terminalId, target.callId, { noResume: true });
  }

  // Outside Git the lookup gives no team: whether the run opened an inbox in the project's private folder (interventions.cjs asks through it).
  function hasInbox(run, project) {
    const folder = privateFolder(project)?.directory;
    return !!folder && fs.existsSync(path.join(folder, 'inbox', `${run.id}.jsonl`));
  }

  // Ends the receipt of a run that has no helper to write it, read again first: a helper writes its own end just before it is gone,
  // and one cut off after its end but before the last write keeps that end.
  async function settle(run, store) {
    const receipt = await store.readNow(run.id);
    if (!receipt || receipt.settled) return;
    const { ended, out } = receipt;
    const done = { settled: true, waiting: null };
    if (ended) await store.update(run.id, { ...done, exitCode: ended.exitCode, endedAt: ended.at, ...(ended.needsDecision && { needsDecision: true }) });
    else await store.update(run.id, { ...done, exitCode: 1, endedAt: Date.now(),
      ended: host.loadDispatch().detachedEnd(run.id, { reason: 'killed', out }) }, { unlessEnded: true });
  }

  // Lists what the member started before something can make it stop, which waits no longer than LIST_MS and goes on without a list.
  function remember(run, receipt, tree) {
    const prove = async () => await answersAsHelper(receipt) || hungHelper(run.id, receipt, system);
    return within(tree.look(receipt.helperPid, prove).catch(() => {}), LIST_MS);
  }

  // Ends the helper once it is known to be this run's. False when it is not, undefined when that is not known yet;
  // otherwise whether it was cut off, and what ending it reported, if anything. A blocked helper runs no signal handler, and the
  // handler of one that answers can wait for the team's lock: `again` cuts that one off.
  async function force(run, receipt, again, tree) {
    if (tree) await remember(run, receipt, tree);
    const hung = !await answersAsHelper(receipt), cut = hung || again || system.platform === 'win32';
    const proved = !hung || await hungHelper(run.id, receipt, system);
    if (!proved) return proved === undefined ? undefined : false;
    try { return await end(receipt.helperPid, { cut, tree, ...system }) === false ? undefined : { cut }; } catch (error) { return { cut, error }; }
  }

  // A helper that ended its run by itself still writes and releases things before it is gone, so it gets the time for that.
  async function sweep(run, tree, helperPid) {
    for (const until = Date.now() + GONE_MS; host.AgentCalls.alive(helperPid) && Date.now() < until;) await delay(RETRY_MS);
    await tree.finish().catch(error => log(run, error));
  }

  // `asked` hears that the role was asked, or that its helper is being ended.
  async function local(run, project, asked = () => {}) {
    const until = Date.now() + stopMs;
    const tree = system.platform === 'win32' ? null : trackTree(system);
    let at = await look(run, project), asking = null, listed = !tree, refused, forced;
    if (!atWork(run, at)) return;
    // A run its helper has not begun is ended by its receipt: that helper can no longer begin it.
    if (at.receipt?.fenced && !at.store.decided(run.id) && at.store.decide(run.id, 'settled')) return void await settle(run, at.store);
    for (; atWork(run, at); await delay(RETRY_MS), at = await look(run, project).catch(() => at)) {
      if (forced && Date.now() < forced.at + GONE_MS) continue;
      if (forced?.cut) throw new Error('Its helper is still running.', { cause: forced.error });
      // Without an inbox, or with one that refused outside Git, the role is ended at once, unless it is finishing by itself.
      const asks = !!at.team || !!asking && !refused || !asking && !forced && hasInbox(run, project);
      if (asks && !listed && at.receipt?.helperPid) { listed = true; await remember(run, at.receipt, tree); }
      // Never waited for: the team's lock can keep it longer than the role has. An inbox opens just after the role begins.
      if (asks && !forced) asking ??= ask(run, project, undefined, at.cwd).then(asked, error => { if (error.runEnded) asking = null; else { refused = error; asked(); } });
      const late = Date.now() >= until;
      if (!forced && !late && (asks || handedBack(at.receipt ?? {}))) continue;
      const result = await force(run, at.receipt ?? run, !!forced, tree);
      // No answer proves nothing about the helper: it is asked about again, and may end by itself meanwhile.
      if (result === undefined && Date.now() < until + IDENTIFY_MS) continue;
      if (!result) {
        // It can have ended by itself meanwhile.
        if (atWork(run, at = await look(run, project))) {
          // Its number can be another program's by now, with what it started still there.
          await tree?.finish().catch(error => log(run, error));
          throw new Error('Its helper could not be identified.', { cause: refused });
        }
        break;
      }
      const first = !forced;
      asked();
      forced = { at: Date.now(), ...result };
      if (late && first) log(run, `It did not stop in time${refused ? ` (${refused.message})` : ''}, so its helper was ended.`);
    }
    if (tree) await sweep(run, tree, at.receipt?.helperPid);
    if (at.receipt?.helperPid) await settle(run, at.store);
  }

  async function remote(run, project, connection) {
    const receipt = await ask(run, project, ({ runId, cwd }) => connection.request('dispatch-stop', { runId, cwd }, { timeout: remoteMs }));
    if (!['queued', 'delivered', 'consumed'].includes(receipt.status) && receipt.reason !== 'worker_ended_before_read') throw new Error(receipt.reason || receipt.status);
  }
  // Whether a run just listed gets a receipt: its helper may still be on its way.
  async function begins(run, project) {
    while (!host.quitting && Date.now() - (run.calledAt ?? 0) < START_MS) {
      if ((await look(run, project).catch(() => null))?.receipt) return true;
      await delay(RETRY_MS, undefined, { ref: false });
    }
    return false;
  }
  const all = (roles, stop) => Promise.all([...roles.values()].map(run => stop(run).catch(error => log(run, error))));
  return { log, look, atWork, begins, isAtWork: async (run, project) => atWork(run, await look(run, project)), local, remote, all };
}

// host: the app shell, read on every call. Its controlMemory records each stop, as for one the owner asks for on a role's card.
function createCloseRoles(host, { stopMs = STOP_MS, askMs = ASK_MS, remoteMs = REMOTE_MS, leadMs = LEAD_MS, lookMs = LOOK_MS, endTree: end = endTree, execFile: query = execFile,
  platform = process.platform, kill = (pid, signal) => process.kill(pid, signal) } = {}) {
  const stops = createStops(host, { stopMs, remoteMs, endTree: end, query, platform, kill }), { log } = stops;
  // SSH panes whose connection still carries their roles' stops, each with what closes it.
  const closing = new Map();
  // The runs a stop of their lead is ending now, by id: whether each was asked, `told` once that is known, and who hears if it runs on (stop).
  const stopping = new Map();
  // What the lists held of the panes' sessions that went without a close: a start that failed leaves the pane no list to read.
  const kept = new Map();

  // What the pane's board shows, and what the lead's signed list holds of it: a role is listed there before its helper starts.
  function rolesOf(id) {
    const s = host.sessions.get(id), board = s?.calls || host.AgentCalls.forTerminal(host.sessions, id), roles = new Map(), done = new Set();
    for (const call of board?.calls?.values() ?? []) {
      if (!call.dispatch) continue;
      if (call.done || !board.local && call.reviewed) { done.add(call.key); continue; }
      roles.set(call.key, { id: call.key, terminalId: id, title: call.title, cwd: call.cwd, agent: call.sourceAgent, helperPid: call.helperPid, local: board.local,
        seat: call.declaredSpelling ?? call.seat, calledAt: call.startedAt, owners: call.roomOwner === true });
    }
    for (const run of openRuns(id, s)) if (!done.has(run.id) && !roles.has(run.id)) roles.set(run.id, { ...run, terminalId: id, local: true });
    return roles;
  }
  function listed(s) {
    if (!s?.bootstrapFile || s.remoteConnection) return [];
    try { return readLeadRolesSync(s.bootstrapFile, { terminalId: s.terminalId, sessionKey: s.sessionKey }); }
    catch (error) { log({ terminalId: s.terminalId }, error); return []; }
  }
  // The runs not ended that the pane's lists hold, those of its earlier sessions included.
  const openRuns = (id, s) => [...new Map([...kept.get(id) ?? [], ...listed(s)].map(run => [run.id, run])).values()].filter(run => !run.end && !run.lost);
  function keep(id) {
    const runs = openRuns(id, host.sessions.get(id));
    if (runs.length) kept.set(id, runs); else kept.delete(id);
  }

  // How many roles closing these panes would stop. One that cannot be looked up in time counts.
  async function running(ids) {
    const found = await Promise.all(ids.flatMap(id => [...rolesOf(id).values()])
      .map(async run => !run.local || (await within(stops.isAtWork(run, host.store.findTerminal(run.terminalId)?.project).catch(() => true), lookMs) ?? true)));
    return found.filter(Boolean).length;
  }

  // Called as the pane is disposed, before its board and files go. Null when the pane can have no role. `forget` closes the
  // conversation, `clean` removes the pane's files: the list of its last starts is among them, so it is read once more before.
  // `stays`: only the conversation goes and the pane goes on, so what was kept of its earlier sessions is still counted until it ends.
  // `project`: the pane's, for a pane the workspace has let go already.
  function take(id, { stays = false, project = host.store.findTerminal(id)?.project } = {}) {
    const s = host.sessions.get(id), roles = rolesOf(id);
    if (!stays) kept.delete(id);
    if (!project) return null;
    if (project.kind === 'ssh') {
      const remote = s?.remoteConnection;
      if (!roles.size) return null;
      if (!remote || remote.closed) { for (const run of roles.values()) log(run, 'The connection to its server is closed.'); return null; }
      return { clean: clean => clean(), forget(forget) {
        const close = () => { if (closing.get(id) === close) { closing.delete(id); forget(); } };
        closing.set(id, close);
        void within(stops.all(roles, run => stops.remote(run, project, remote)), remoteMs).then(close);
      } };
    }
    const stop = run => stops.local(run, project);
    void stops.all(roles, stop);
    if (!s?.nativeStructured || !s.bootstrapFile) return null;
    let lead;
    return { forget(forget) { lead = forget(); }, clean(clean) {
      void within(Promise.resolve(lead), leadMs).then(() => {
        const late = new Map(listed(s).filter(run => !run.end && !run.lost && !roles.has(run.id)).map(run => [run.id, { ...run, terminalId: id, local: true }]));
        // A conversation opened in the pane since has its own files under these names.
        if (!host.sessions.has(id) && !host.nativeSpecs.has(id)) clean();
        return stops.all(late, stop);
      }).catch(host.report);
    } };
  }

  // The board hears of an end nobody sent: that of a member that never began, or whose helper was ended.
  async function tellEnd({ id: runId, terminalId }) {
    const calls = host.sessions.get(terminalId)?.calls, call = calls?.byId?.(`dispatch:${runId}`);
    for (const until = Date.now() + GONE_MS; call && !call.done && Date.now() < until;) await delay(RETRY_MS);
    if (!call || call.done) return;
    await calls.dispatchLost?.({ type: 'dispatch-end', id: runId, reason: 'killed', stoppedBy: 'owner', exitCode: null, model: call.model, effort: call.effort, fast: call.fast,
      endedAt: Date.now(), outputTokens: null, activeMs: null });
  }
  async function endMember(run, project, remote, { asking }, asked) {
    if (!run.local) {
      if (!remote || remote.closed) throw new Error('The connection to its server is closed.');
      asking(run);
      return stops.remote(run, project, remote);
    }
    const at = await stops.look(run, project);
    if (!stops.atWork(run, at)) {
      if (at.receipt || Date.now() - (run.calledAt ?? 0) >= START_MS) return;
      asking(run);
      if (!await stops.begins(run, project)) return;
    } else asking(run);
    await stops.local(run, project, asked);
    await tellEnd(run).catch(host.report);
  }
  function begin(run, project, remote, asking) {
    const { promise, resolve } = Promise.withResolvers(), entry = { asked: false, told: promise, failed: [] };
    stopping.set(run.id, entry);
    endMember(run, project, remote, { asking(run) { entry.asked = true; asking(run); } }, resolve)
      .catch(error => { entry.asked = false; log(run, error); for (const failed of entry.failed) failed(run); })
      .finally(() => { stopping.delete(run.id); resolve(); });
    return entry;
  }
  // Stops the members the pane's conversation started, waiting ones too; the pane and what the owner started itself stay. A run is asked once
  // while it ends. `asking` hears of each before it is asked, `failed` of one that runs on. Resolves with how many were
  // asked and have not failed, once each was asked. `joins`: those another stop is ending now count and are heard of as well.
  async function stop(id, { joins = false, wanted = () => true, asking = () => {}, failed = () => {} } = {}) {
    const s = host.sessions.get(id), project = host.store.findTerminal(id)?.project;
    if (!project) return 0;
    const runs = [...rolesOf(id).values()].filter(run => (joins || !stopping.has(run.id)) && !run.owners && !host.roomHost?.isOwnerRun?.(run.id, s) && wanted(run));
    const found = await Promise.all(runs.map(run => {
      const entry = stopping.get(run.id) ?? begin(run, project, s?.remoteConnection, asking);
      entry.failed.push(failed);
      return within(entry.told, askMs).then(() => entry.asked);
    }));
    return found.filter(Boolean).length;
  }

  return { running, take, keep, stop, release: id => closing.get(id)?.() };
}

module.exports = { createCloseRoles };
