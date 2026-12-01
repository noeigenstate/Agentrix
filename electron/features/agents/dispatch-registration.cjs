const path = require('node:path');
const { realpath } = require('node:fs/promises');
const { isDispatchAgent } = require('./dispatch-events.cjs');
const { workerOf } = require('../cli-adapters/workers.cjs');

const samePath = (left, right) => typeof left === 'string' && typeof right === 'string' && path.isAbsolute(left) && path.isAbsolute(right)
  && (process.platform === 'win32' ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right));
const validScope = allow => Array.isArray(allow) && allow.length <= 256 && allow.every(glob => typeof glob === 'string' && glob.length > 0 && glob.length <= 1024
  && !/^(?:[A-Za-z]:|[\\/~])|(?:^|[\\/])\.\.(?:[\\/]|$)|[\0\r\n]/.test(glob));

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

// Main supplies the current terminal, project and asynchronous team lookup; credentials never enter the run binding.
async function resolveRegistration({ sessions, store, locateTeam, routing }, registration) {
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
    const relative = path.relative(cwd, projectRoot);
    // A boardless ancestor would let a relative glob reach into the project without a registered run in that project.
    if (!relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) return refuse('dispatch.project_mismatch');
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
    local, leadMode: mode } };
}

module.exports = { resolveRegistration };
