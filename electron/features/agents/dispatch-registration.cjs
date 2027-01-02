const path = require('node:path');
const { realpath } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { isDispatchAgent, validSeat } = require('./dispatch-events.cjs');
const { workerOf, agentOfModel } = require('../cli-adapters/workers.cjs');
const { canonicalSeat, launchCandidates, replicaOfSeat, MAX_SEAT_REPLICAS } = require('./call-seat.cjs');
const { leadRunSnapshot, readLeadTurn } = require('./lead-runs.cjs');
const { positionOf, positionPanes } = require('../../shared/positions.mjs');

const samePath = (left, right) => typeof left === 'string' && typeof right === 'string' && path.isAbsolute(left) && path.isAbsolute(right)
  && (process.platform === 'win32' ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right));
const validScope = allow => Array.isArray(allow) && allow.length <= 256 && allow.every(glob => typeof glob === 'string' && glob.length > 0 && glob.length <= 1024
  && !/^(?:[A-Za-z]:|[\\/~])|(?:^|[\\/])\.\.(?:[\\/]|$)|[\0\r\n]/.test(glob));

// How an SSH helper's declaration names the role's file scope (integration/dispatch.cjs): the digest of its globs, as declared.
const scopeDigest = allow => createHash('sha256').update(JSON.stringify(allow)).digest('hex');
// An SSH registration has one budget for the applied team and the declaration carried by another connection.
const RECORD_WAIT_MS = 1500;

const inside = (root, folder) => {
  const relative = path.relative(root, folder);
  return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
};

// The members the Engineering Manager has at work, from its own signed list. The call history knows an end the manager has not read yet,
// and the run's saved record one the history no longer holds. Without a word from either, its status is unknown.
async function managerMembers({ sessions, callsOf }, project) {
  const id = positionPanes(project)?.manager, session = sessions.get(id);
  if (!session?.bootstrapFile) return [];
  const calls = callsOf?.(session, project);
  const rows = await leadRunSnapshot(session.bootstrapFile, { terminalId: id, sessionKey: session.sessionKey, projectPath: project.path,
    calls: calls && { get: run => calls.byId(`dispatch:${run}`) },
    readReceipt: (cwd, run) => calls?.readDispatchReceipt?.({ cwd, key: run }) });
  return rows.filter(row => row.status !== 'ended').map(({ run_id: id, seat, title, status }) => ({ id, seat, title, status }));
}

// A lead control connection binds the pane's own conductor conversation to a local folder of its project, and nothing else.
async function resolveLeadRegistration({ sessions, store, locateTeam, routing, callsOf }, registration, refusal, leadMode) {
  const project = store.findTerminal(registration.projectId)?.project;
  if (project.kind !== 'local') return { refused: 'dispatch.remote_project' };
  if (routing?.seatsInfo?.(project.id)?.conductor !== true) return { refused: 'dispatch.conductor_off', leadMode: leadMode() };
  if (typeof registration.cwd !== 'string' || !path.isAbsolute(registration.cwd)) return { refused: 'dispatch.control_unbound', leadMode: leadMode() };
  const [location, parent] = await Promise.all([locateTeam(registration.cwd, { details: true }), locateTeam(project.path, { details: true })]);
  let bound = ['found', 'no_team'].includes(location?.status) && ['found', 'no_team'].includes(parent?.status) && samePath(location.common, parent.common);
  if (!bound && location?.status === 'outside_git') {
    bound = await Promise.all([realpath(project.path), realpath(registration.cwd)]).then(([root, cwd]) => inside(root, cwd), () => false);
  }
  const refused = refusal();
  if (refused) return { refused };
  if (!bound) return { refused: 'dispatch.project_mismatch', leadMode: leadMode() };
  const mode = leadMode();
  if (!mode || !sessions.get(registration.projectId).cliActive) return { refused: 'dispatch.session_mismatch' };
  const position = positionOf(project, registration.projectId), { bootstrapFile } = sessions.get(registration.projectId);
  return { lead: { projectId: registration.projectId, project, cwd: registration.cwd, leadMode: mode, local: true,
    ...(position && { position, turn: () => readLeadTurn(bootstrapFile), members: () => managerMembers({ sessions, callsOf }, project) }) } };
}

const teamMembers = team => (team.roles ?? []).filter(role => role && typeof role === 'object' && role.enabled && role.kind !== 'lead');
const readOnlyRole = role => role.definition?.access === 'read' || role.kind === 'reviewer';

function registeredSeat(spelling, enabled) {
  const baseSeat = canonicalSeat(spelling, enabled);
  return replicaOfSeat(spelling) ? { seat: spelling, baseSeat } : { seat: baseSeat };
}

// An SSH pane's role helper reaches main over the pane's own channel (`via`, which stands for the pane's credentials): its run is
// one the pane's dispatch record holds unfinished, declared over that channel. The declaration itself comes from the server, so
// what main can know it decides itself: the run's seat must be an enabled member of the pane's own team, run on that seat's CLI
// and model, and a seat whose role reads only (or a reviewer) runs read-only whatever was declared. The folder must be the
// declared one, and the files a writable role may change are the declared ones (their digest): main has no record of its own of
// those. Only a role whose model runs through main (`sshBroker`) binds here.
async function resolveRemoteRegistration({ sessions, store, callsOf, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now },
  registration) {
  const { connection, channel } = registration.via;
  const session = sessions.get(registration.projectId), project = store.findTerminal(registration.projectId)?.project;
  const bound = () => !!connection && !connection.closed && !connection.exited && !!session && sessions.get(registration.projectId) === session && project?.kind === 'ssh'
    && store.findTerminal(registration.projectId)?.project === project && (session.remoteConnection || session.terminal) === connection;
  if (!bound()) return { refused: 'dispatch.session_mismatch' };
  const leadMode = workerOf(session.agent)?.leadMode?.(session.nativeStructured) ?? (session.agent ? null : 'codex');
  if (!leadMode) return { refused: 'dispatch.control_unbound' };
  const refuse = code => ({ refused: code, leadMode });
  const worker = isDispatchAgent(registration.agent) ? workerOf(registration.agent) : null;
  if (!worker?.sshBroker) return refuse('dispatch.remote_project');
  if (typeof registration.cwd !== 'string' || !path.isAbsolute(registration.cwd) || !validScope(registration.allow)) return refuse('dispatch.control_unbound');
  const started = now();
  let call, team;
  for (;;) {
    // A save may also start while the declaration is in transit. Never fill gaps with this computer's saved team.
    if (!connection.routingPending) {
      team = connection.appliedRouting;
      if (!team) return refuse('dispatch.control_unbound');
      if (team.conductor !== true) return refuse('dispatch.conductor_off');
      call = callsOf?.(session, project)?.byId(`dispatch:${registration.runId}`);
      if (call) break;
    }
    if (now() - started >= RECORD_WAIT_MS) return refuse(connection.routingPending ? 'dispatch.control_unbound' : 'dispatch.unknown_run');
    await wait(25);
    if (!bound()) return { refused: 'dispatch.session_mismatch' };
  }
  if (!call.dispatch || call.done) return refuse('dispatch.unknown_run');
  if (call.sourceAgent !== registration.agent || call.cwd !== registration.cwd || typeof call.readOnly !== 'boolean'
    || call.allowDigest !== scopeDigest(registration.allow)) return refuse('dispatch.control_unbound');
  // The call's display seat and offTeam describe the team at arrival, before a pending save was confirmed.
  const spelling = call.declaredSpelling ?? (call.seatSource === 'declared' ? call.seat : null);
  if (!validSeat(spelling)) return refuse('dispatch.off_team');
  const members = teamMembers(team);
  const slot = registeredSeat(spelling, members.map(member => member.id));
  const role = members.find(member => member.id === (slot.baseSeat ?? slot.seat));
  const choice = role && team.effective?.[role.id];
  if (!choice || typeof choice.model !== 'string' || agentOfModel(choice.model) !== registration.agent
    || choice.unavailable || call.requested?.model !== choice.model
    || call.requested.effort && choice.effort && call.requested.effort !== choice.effort) return refuse('dispatch.off_team');
  let readOnly = call.readOnly || ['调查', '审查'].includes(call.role) || readOnlyRole(role);
  // Falling back to an enabled seat must never lift the declared specialty's restrictions.
  const [preferred] = launchCandidates(spelling);
  if (preferred !== role.id) {
    const original = team.roles.find(member => member?.id === preferred);
    if (!original || original.kind === 'lead') return refuse('dispatch.off_team');
    readOnly ||= readOnlyRole(original);
    if (!readOnly && !original.definition?.access) return refuse('dispatch.off_team');
  }
  return {
    run: { runId: registration.runId, projectId: registration.projectId, agent: call.sourceAgent, cwd: call.cwd, worktree: call.cwd,
      allow: readOnly ? [] : [...registration.allow], readOnly, local: false, leadMode, remote: channel, ...slot },
    limit: { pane: connection, size: members.length * MAX_SEAT_REPLICAS },
  };
}

// Main supplies the current terminal, project and asynchronous team lookup; credentials never enter the run binding.
async function resolveRegistration({ sessions, store, locateTeam, routing, callsOf }, registration) {
  if (registration.via) return resolveRemoteRegistration({ sessions, store, callsOf }, registration);
  const session = sessions.get(registration.projectId), project = store.findTerminal(registration.projectId)?.project;
  const refusal = () => {
    if (!session || !project || sessions.get(registration.projectId) !== session || !registration.sessionKey || session.sessionKey !== registration.sessionKey
      || store.findTerminal(registration.projectId)?.project !== project) return 'dispatch.session_mismatch';
    if (!registration.capability || session.controlCapability !== registration.capability) return 'dispatch.control_unbound';
    return null;
  };
  let refused = refusal();
  if (refused) return { refused };
  const leadMode = () => workerOf(session.agent)?.leadMode?.(session.nativeStructured) ?? (session.agent ? null : 'codex');
  // Whatever its helper declared, a member of the Researcher only reads. The helper is told so with every answer (`readsOnly`), as Codex
  // runs by the helper's own arguments.
  const reads = positionOf(project, registration.projectId) === 'researcher', rights = reads && { readsOnly: true };
  const refuse = code => {
    const auth = refusal();
    return auth ? { refused: auth } : { refused: code, leadMode: leadMode(), ...rights };
  };
  if (!leadMode()) return { refused: 'dispatch.control_unbound' };
  if (registration.leadControl === true) return resolveLeadRegistration({ sessions, store, locateTeam, routing, callsOf }, registration, refusal, leadMode);
  if (typeof registration.cwd !== 'string' || !path.isAbsolute(registration.cwd) || !isDispatchAgent(registration.agent)
    || !validScope(registration.allow) || typeof registration.readOnly !== 'boolean') return refuse('dispatch.control_unbound');
  const [location, parent] = await Promise.all([locateTeam(registration.cwd, { details: true }), locateTeam(project.path, { details: true })]);
  refused = refusal();
  if (refused) return { refused };
  let worker;
  if (location?.status === 'outside_git') {
    let cwd, projectRoot;
    try { [cwd, projectRoot] = await Promise.all([realpath(registration.cwd), realpath(project.path)]); }
    catch { return refuse('dispatch.project_mismatch'); }
    const inProject = inside(projectRoot, cwd);
    // Only a non-Git project admits boardless runs inside it; an ancestor cwd could still reach into the project via relative globs.
    if (inProject ? parent?.status !== 'outside_git' : inside(cwd, projectRoot)) return refuse('dispatch.project_mismatch');
    const call = callsOf?.(session, project)?.byId(`dispatch:${registration.runId}`);
    worker = { id: registration.runId, agent: registration.agent, cwd: registration.cwd, allow: registration.allow, seat: call?.dispatch ? call.seat : null,
      readOnly: registration.readOnly === true || registration.allow.length === 0 };
  } else {
    if (!['found', 'no_team'].includes(location?.status) || !['found', 'no_team'].includes(parent?.status)
      || !samePath(location.common, parent.common)) return refuse('dispatch.project_mismatch');
    try { worker = location.team?.live().find(run => run.id === registration.runId); }
    catch { return refuse('dispatch.unknown_run'); }
    if (!worker) return refuse('dispatch.unknown_run');
    if (worker.agent !== registration.agent || !samePath(worker.cwd, registration.cwd) || !validScope(worker.allow)) return refuse('dispatch.control_unbound');
  }
  refused = refusal();
  if (refused) return { refused };
  const mode = leadMode();
  if (!mode) return { refused: 'dispatch.control_unbound' };
  const local = project.kind !== 'ssh';
  const enabled = (routing?.seatsInfo?.(project.id)?.roles ?? []).filter(role => role?.enabled).map(role => role.id);
  return { ...rights, run: { runId: worker.id, projectId: registration.projectId, agent: worker.agent, cwd: worker.cwd, worktree: worker.cwd,
    allow: reads ? [] : [...worker.allow], readOnly: reads || worker.readOnly === true || ['调查', '审查'].includes(worker.role) || registration.readOnly,
    local, leadMode: mode, ...registeredSeat(worker.seat, enabled) } };
}

module.exports = { resolveRegistration, resolveRemoteRegistration, scopeDigest };
