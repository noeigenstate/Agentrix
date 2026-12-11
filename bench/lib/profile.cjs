// The isolated Agentrix profile (AGENTRIX_DATA_DIR) of one run. Only the team and model settings and the run permissions
// are copied from the owner's real profile, which is read and never written; no sign-in or credential file is read or copied.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LEAD_MODEL = 'claude-opus-5-5';
// The seats that write the task's code: the developer and its specialties, and the game builders. With the lead's model
// option they take the orchestrator's model, effort and speed; the CLI follows from the model. Every other seat is kept.
const BUILDER_SEATS = ['developer', 'frontend', 'backend', 'performance', 'desktop', 'database', 'ai', 'gameplay', 'engine-tools'];
const SEAT_KEYS = ['model', 'effort', 'fast', 'ultracode'];
// The workspace settings that decide how models run unattended; the rest of the owner's settings stay behind.
const RUN_SETTINGS = ['claudePermissions', 'codexPermissions', 'agyPermissions', 'claudeBackgroundTasks'];
// Quiet, fixed window settings so nothing in the window waits on the owner.
const WINDOW_SETTINGS = { language: 'zh', theme: 'light', uiZoom: 100, startView: 'workspace', focusAnimation: 'off', activityPane: false,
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

// A builder seat set to the orchestrator's seat: its model, effort, speed and ultracode, a key the lead leaves unset unset too.
function leadSeat(seat, lead) {
  const next = { ...seat };
  for (const key of SEAT_KEYS) if (key in lead) next[key] = lead[key]; else delete next[key];
  return next;
}

// The real team template with the mode set and the orchestrator on Claude Opus 5.5 (its effort and speed kept). With
// sameModel the developer, whose seat the app enables even when the template leaves it out, and every builder seat the
// template names run as the orchestrator does.
function benchTemplate(template, conductor, sameModel = false) {
  const roles = { ...(template?.roles ?? {}) };
  roles.orchestrator = { ...(roles.orchestrator ?? {}), model: LEAD_MODEL };
  if (sameModel) {
    for (const id of BUILDER_SEATS) if (id === 'developer' || Object.hasOwn(roles, id)) roles[id] = leadSeat(roles[id], roles.orchestrator);
  }
  const next = { ...template, roles };
  if (conductor) next.conductor = true; else delete next.conductor;
  return next;
}

// The builder seats of a team as the app resolved it (checkTeam's roles) whose model, effort or speed differ from the lead's.
function seatsOffLead(lead, roles) {
  const same = (seat, key) => (seat[key] ?? null) === (lead[key] ?? null);
  return roles.filter(role => BUILDER_SEATS.includes(role.seat) && !['model', 'effort', 'fast'].every(key => same(role, key)));
}

// Writes the profile before the app starts: the template decides the mode of every project added afterwards.
function prepareProfile(source, profile, conductor, { sameModel = false } = {}) {
  const routing = readJson(path.join(source, 'routing-settings.json'));
  if (!routing?.routing?.template) throw new Error('真实配置里没有团队模板：' + path.join(source, 'routing-settings.json'));
  const template = benchTemplate(routing.routing.template, conductor, sameModel);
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

module.exports = { realProfileDir, prepareProfile, benchTemplate, LEAD_MODEL, BUILDER_SEATS, seatsOffLead };
