// The isolated Agentrix profile (AGENTRIX_DATA_DIR) of one run. Only the team and model settings and the run permissions
// are copied from the owner's real profile, which is read and never written; no sign-in or credential file is read or copied.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { agentOfModel } = require('../../electron/features/cli-adapters/workers.cjs');
const { adapterOf } = require('../../electron/features/cli-adapters/registry.cjs');

// The seat the app enables in a team even when the template leaves it out; with the lead's model option it is added.
const WRITER_SEAT = 'developer';
const SEAT_KEYS = ['model', 'effort', 'fast', 'ultracode'];
// The workspace settings that decide how models run unattended; the rest of the owner's settings stay behind.
const RUN_SETTINGS = ['claudePermissions', 'codexPermissions', 'agyPermissions', 'claudeBackgroundTasks'];
// Quiet, fixed window settings so nothing in the window waits on the owner.
const WINDOW_SETTINGS = { language: 'zh', uiZoom: 100, startView: 'workspace', focusAnimation: 'off', activityPane: false,
  notifications: false, sound: false, closeToTray: false, restoreSessions: false, guideVersion: '9.9.9', rolePermissionsNoticeSeen: true };

// Where the installed app keeps its profile (Electron's appData/Agentrix).
function realProfileDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Agentrix');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Agentrix');
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Agentrix');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw new Error('读不了 ' + file + '：' + error.message);
  }
}

// The real profile's team and model settings, which must hold a team template.
function readRouting(source) {
  const file = path.join(source, 'routing-settings.json'), settings = readJson(file);
  if (!settings?.routing?.template) throw new Error('真实配置里没有团队模板：' + file);
  return settings;
}

// A seat set to the orchestrator's seat: its model, effort, speed and ultracode, a key the lead leaves unset unset too.
function leadSeat(seat, lead) {
  const next = { ...seat };
  for (const key of SEAT_KEYS) if (key in lead) next[key] = lead[key]; else delete next[key];
  return next;
}

// The orchestrator the real settings give a new project now: its CLI, model, effort and speed. Solo and team both run on it.
function leadOf(settings) {
  const seat = settings.routing.template.roles?.orchestrator ?? {}, model = seat.model ?? settings.seatDefaultModels?.orchestrator;
  if (!model) throw new Error('真实配置里没有写总指挥的模型');
  return { agent: agentOfModel(model), model, ...Object.fromEntries(['effort', 'fast'].filter(key => seat[key] !== undefined).map(key => [key, seat[key]])) };
}
const templateLead = source => leadOf(readRouting(source));

// The orchestrator's seat of a run: the template's, on the run's model, with the effort and speed the run names, else the
// template's. Ultracode is kept only on a Claude lead, and set when the run names it (--own-agents on a Claude lead).
function orchestratorSeat(seat, { model, effort, fast, ultracode }) {
  const next = { ...seat, model, ...(effort !== undefined && { effort }), ...(fast !== undefined && { fast }) };
  if (!adapterOf(agentOfModel(model))?.manifest.models.ultracodeLead) delete next.ultracode;
  if (ultracode) next.ultracode = true;
  return next;
}

// The real team template with the mode set and the orchestrator on the run's lead. With sameModel every other seat the
// template names, and the developer the app enables even when the template leaves it out, run as the orchestrator does,
// so no seat of the team differs from the lead in model, effort, speed or CLI. With developers above 1 the team gets that
// many developer seats in all: the copies the app's "dispatch the same role" writes (x-developer-<n>, the developer's model).
function benchTemplate(template, conductor, { sameModel = false, lead, developers = 1 } = {}) {
  const roles = { ...(template?.roles ?? {}) };
  roles.orchestrator = orchestratorSeat(roles.orchestrator, lead);
  for (let copy = 1, id = 1; copy < developers; id += 1) {
    if (Object.hasOwn(roles, 'x-developer-' + id)) continue;
    roles['x-developer-' + id] = { from: WRITER_SEAT, name: '开发 ' + (copy += 1) };
  }
  if (sameModel) {
    for (const id of new Set([...Object.keys(roles), WRITER_SEAT])) if (id !== 'orchestrator') roles[id] = leadSeat(roles[id], roles.orchestrator);
  }
  const next = { ...template, roles };
  if (conductor) next.conductor = true; else delete next.conductor;
  return next;
}

// The seats of a team as the app resolved it (checkTeam's roles: every enabled seat but the lead) whose model, effort or
// speed differ from the lead's.
function seatsOffLead(lead, roles) {
  const same = (seat, key) => (seat[key] ?? null) === (lead[key] ?? null);
  return roles.filter(role => !['model', 'effort', 'fast'].every(key => same(role, key)));
}

// What of the lead the app resolved differs from what the run asked for: the model, the CLI the app names for it, and
// the effort, speed and ultracode when the run names them. The app leaves ultracode out of a seat that runs without it.
function leadMismatch(lead, wanted) {
  const keys = ['model', 'effort', 'fast', 'ultracode'].filter(key => wanted[key] !== undefined);
  const agent = wanted.agent ?? agentOfModel(wanted.model);
  const value = key => key === 'ultracode' ? lead?.ultracode === true : lead?.[key];
  const off = keys.filter(key => value(key) !== wanted[key]).map(key => key + ' ' + value(key) + '，应为 ' + wanted[key]);
  return lead?.agent && lead.agent !== agent ? [...off, 'CLI ' + lead.agent + '，应为 ' + agent] : off;
}

// Writes the profile before the app starts: the template decides the mode of every project added afterwards.
// lead is the orchestrator the run asks for ({ model, effort, fast, ultracode }), by default the real template's.
function prepareProfile(source, profile, conductor, { sameModel = false, lead, developers = 1 } = {}) {
  const routing = readRouting(source);
  const template = benchTemplate(routing.routing.template, conductor, { sameModel, lead: lead ?? leadOf(routing), developers });
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const options = { routing: { template, local: {}, trust: {} }, ...(routing.seatDefaultModels && { seatDefaultModels: routing.seatDefaultModels }) };
  fs.writeFileSync(path.join(profile, 'routing-settings.json'), JSON.stringify(options), { mode: 0o600 });
  const catalog = path.join(source, 'seat-models.json');
  if (fs.existsSync(catalog)) fs.copyFileSync(catalog, path.join(profile, 'seat-models.json'));
  const real = readJson(path.join(source, 'workspace.json'), {}).settings ?? {};
  const settings = { ...WINDOW_SETTINGS, ...Object.fromEntries(RUN_SETTINGS.filter(key => key in real).map(key => [key, real[key]])) };
  fs.writeFileSync(path.join(profile, 'workspace.json'), JSON.stringify({ version: 2, settings, projects: [] }), { mode: 0o600 });
  return { template, settings: Object.fromEntries(RUN_SETTINGS.map(key => [key, settings[key] ?? '默认'])) };
}

module.exports = { realProfileDir, prepareProfile, templateLead, seatsOffLead, leadMismatch };
