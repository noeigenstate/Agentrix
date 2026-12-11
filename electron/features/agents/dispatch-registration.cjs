const path = require('node:path');
const { realpath } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { isDispatchAgent } = require('./dispatch-events.cjs');
const { workerOf, agentOfModel } = require('../cli-adapters/workers.cjs');

const samePath = (left, right) => typeof left === 'string' && typeof right === 'string' && path.isAbsolute(left) && path.isAbsolute(right)
  && (process.platform === 'win32' ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right));
const validScope = allow => Array.isArray(allow) && allow.length <= 256 && allow.every(glob => typeof glob === 'string' && glob.length > 0 && glob.length <= 1024
  && !/^(?:[A-Za-z]:|[\\/~])|(?:^|[\\/])\.\.(?:[\\/]|$)|[\0\r\n]/.test(glob));

// How an SSH helper's declaration names the role's file scope (integration/dispatch.cjs): the digest of its globs, as declared.
const scopeDigest = allow => createHash('sha256').update(JSON.stringify(allow)).digest('hex');
// How long an SSH run's request waits for its declaration, which comes over the same channel by another connection.
const RECORD_WAIT_MS = 1500;
// Independent concurrent room-ask connection limit per SSH pane (does not consume Claude broker seat slots).
const REMOTE_ROOM_LIMIT = 32;

const inside = (root, folder) => {
  const relative = path.relative(root, folder);
  return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
};

// A lead control connection binds the pane's own conductor conversation to a local folder of its project, and nothing else.
async function resolveLeadRegistration({ sessions, store, locateTeam, routing }, registration, refusal, leadMode) {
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
  return { lead: { projectId: registration.projectId, project, cwd: registration.cwd, leadMode: mode, local: true } };
}

// The pane's team as this computer saved it: what the pane's channel was last sent (its applied routing), else the project's.
const paneTeam = (connection, routing, projectId) => {
  const applied = connection?.appliedRouting, saved = routing?.seatsInfo?.(projectId);
  return { conductor: (applied?.conductor ?? saved?.conductor) === true, roles: applied?.roles ?? saved?.roles ?? [],
    effective: applied?.effective ?? saved?.effective ?? {} };
};
const teamMembers = team => team.roles.filter(role => role && typeof role === 'object' && role.enabled && role.kind !== 'lead');

// An SSH pane's role helper reaches main over the pane's own channel (`via`, which stands for the pane's credentials): its run is
// one the pane's dispatch record holds unfinished, declared over that channel. The declaration itself comes from the server, so
// what main can know it decides itself: the run's seat must be an enabled member of the pane's own team, run on that seat's CLI
// and model, and a seat whose role reads only (or a reviewer) runs read-only whatever was declared. The folder must be the
// declared one, and the files a writable role may change are the declared ones (their digest): main has no record of its own of
// those. `limit` is the team's size for Claude broker runs (`sshBroker`), or `REMOTE_ROOM_LIMIT` for `purpose === 'room'` runs
// (SSH codex/agy active runs bound strictly to `room.ask` via `roomOnly: true`).
async function resolveRemoteRegistration({ sessions, store, routing, callsOf, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now },
  registration) {
  const { connection, channel } = registration.via;
  const session = sessions.get(registration.projectId), project = store.findTerminal(registration.projectId)?.project;
  const bound = () => !!session && sessions.get(registration.projectId) === session && project?.kind === 'ssh'
    && store.findTerminal(registration.projectId)?.project === project && (session.remoteConnection || session.terminal) === connection;
  if (!bound()) return { refused: 'dispatch.session_mismatch' };
  const leadMode = workerOf(session.agent)?.leadMode?.(session.nativeStructured) ?? (session.agent ? null : 'codex');
  if (!leadMode) return { refused: 'dispatch.control_unbound' };
  const refuse = code => ({ refused: code, leadMode });
  const roomOnly = registration.purpose === 'room';
  if (registration.purpose !== undefined && !roomOnly) return refuse('dispatch.control_unbound');
  const worker = isDispatchAgent(registration.agent) ? workerOf(registration.agent) : null;
  if (!worker || (roomOnly ? !!worker.sshBroker : !worker.sshBroker)) return refuse('dispatch.remote_project');
  if (!paneTeam(connection, routing, project.id).conductor) return refuse('dispatch.conductor_off');
  if (typeof registration.cwd !== 'string' || !path.isAbsolute(registration.cwd) || !validScope(registration.allow)) return refuse('dispatch.control_unbound');
  const started = now();
  let call;
  while (!(call = callsOf?.(session, project)?.byId(`dispatch:${registration.runId}`)) && now() - started < RECORD_WAIT_MS && bound()) await wait(25);
  if (!bound()) return { refused: 'dispatch.session_mismatch' };
  if (!call?.dispatch || call.done) return refuse('dispatch.unknown_run');
  if (call.sourceAgent !== registration.agent || call.cwd !== registration.cwd || typeof call.readOnly !== 'boolean'
    || call.allowDigest !== scopeDigest(registration.allow)) return refuse('dispatch.control_unbound');
  const team = paneTeam(connection, routing, project.id), members = teamMembers(team);
  const role = call.seatSource === 'declared' && !call.offTeam ? members.find(member => member.id === call.seat) : null;
  const choice = role && team.effective[role.id];
  if (!team.conductor) return refuse('dispatch.conductor_off');
  if (!choice || typeof choice.model !== 'string' || agentOfModel(choice.model) !== registration.agent
    || call.requested?.model !== choice.model) return refuse('dispatch.off_team');
  const readOnly = call.readOnly || ['调查', '审查'].includes(call.role) || role.definition?.access === 'read' || role.kind === 'reviewer';
  return {
    run: { runId: registration.runId, projectId: registration.projectId, agent: call.sourceAgent, cwd: call.cwd, worktree: call.cwd,
      allow: readOnly ? [] : [...registration.allow], readOnly, local: false, leadMode,
      ...(roomOnly ? { roomOnly: true } : { remote: channel }) },
    limit: { pane: connection, size: roomOnly ? REMOTE_ROOM_LIMIT : members.length },
  };
}

// Main supplies the current terminal, project and asynchronous team lookup; credentials never enter the run binding.
async function resolveRegistration({ sessions, store, locateTeam, routing, callsOf }, registration) {
  if (registration.via) return resolveRemoteRegistration({ sessions, store, routing, callsOf }, registration);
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
  const refuse = code => {
    const auth = refusal();
    return auth ? { refused: auth } : { refused: code, leadMode: leadMode() };
  };
  if (!leadMode()) return { refused: 'dispatch.control_unbound' };
  if (registration.leadControl === true) return resolveLeadRegistration({ sessions, store, locateTeam, routing }, registration, refusal, leadMode);
  const roomOnly = registration.purpose === 'room';
  if (registration.purpose !== undefined && !roomOnly) return refuse('dispatch.control_unbound');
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
    worker = { id: registration.runId, agent: registration.agent, cwd: registration.cwd, allow: registration.allow,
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
  return { run: { runId: worker.id, projectId: registration.projectId, agent: worker.agent, cwd: worker.cwd, worktree: worker.cwd,
    allow: [...worker.allow], readOnly: worker.readOnly === true || ['调查', '审查'].includes(worker.role) || registration.readOnly,
    local, leadMode: mode, ...(roomOnly && { roomOnly: true }) } };
}

module.exports = { resolveRegistration, resolveRemoteRegistration, scopeDigest, REMOTE_ROOM_LIMIT };
