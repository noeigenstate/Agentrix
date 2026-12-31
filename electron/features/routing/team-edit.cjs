// The lead's own changes of its project's team (edit_team) and the owner's answers to them. A change goes through the settings' normal
// save, from the settings as they are at that moment, and is one line of the conversation it was made in. Its record outlives a restart: what a
// save is about to do is written down before it (`saving`), and after a crash the list of the lead's changes kept with the settings' trust
// (store.cjs leadChanges) says whether that save was made.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { canonicalSeat } = require('../agents/call-seat.cjs');
const { readLeadRolesSync, roleAnswerRead } = require('../agents/lead-runs.cjs');
const { canonicalModelId } = require('../cli-adapters/registry.mjs');
const { DISCUSSION, changedDiscussion, settingOf } = require('./discussion.cjs');
const { defaultEffortFor, depthsOf, modelsOf } = require('./model-seats.cjs');
const { ROLE_ACCESS } = require('./role-definition.mjs');
const { positionPanes } = require('../../shared/positions.mjs');
const { RESEARCH_LEAD, positionSeats } = require('./position-seats.cjs');
const { nextRoleId, normalizeRoleText, validCustomRoleId } = require('./role-rules.mjs');
const { resolveSeatFast, validModel } = require('./seat-rules.mjs');
const { resolveTeam } = require('./team-roles.cjs');

const FORMAT = 'agentrix.team-changes';
// Finished changes kept, and the open questions one conversation may hold.
const KEPT = 100, OPEN = 5;
const FIELDS = {
  create: ['name', 'description', 'access', 'model', 'effort', 'from'], change: ['role', 'name', 'description', 'access', 'model', 'effort'],
  enable: ['role'], disable: ['role'], remove: ['role'], split_lead: [], join_leads: [],
  [DISCUSSION]: ['count', 'members', 'models'],
};
// The two that split the lead into two positions or join them: they switch the Researcher's seat, and main matches the panes to it.
const POSITION_ACTIONS = ['split_lead', 'join_leads'];
// The state an answer of the owner leaves, and the one it starts from.
const ANSWERS = { allow: ['asking', 'done'], decline: ['asking', 'declined'], undo: ['done', 'undone'] };
const RETRY = '团队设置暂时保存不了，请重试。', MOVED = '团队设置已经变了。';
// The header's question about a change, by its id; the window's line carries the same one. Only these actions ask.
const QUESTION = 'terminal:team-change:';
const ASKS = { create: '{lead} 想新建角色 {name}', change: '{lead} 想修改角色 {name}', enable: '{lead} 想启用角色 {name}' };
// What the lead is woken with, in the form of a role's wait, which every reader of a transcript knows as Agentrix's own words.
const WAKES = {
  done: seat => `the owner allowed your change of role ${seat} and it holds now; go on with what they asked`,
  declined: seat => `the owner did not allow your change of role ${seat}, so nothing changed; go on with what they asked without it`,
  failed: seat => `the owner allowed your change of role ${seat}, but the team settings had changed meanwhile and nothing was saved; `
    + 'look at the team and go on with what they asked',
};
const markOf = team => createHash('sha256').update(team ?? '').digest('hex');
const rank = access => ROLE_ACCESS.indexOf(access);

// `lead` is what the tool answers the lead with, `owner` what the window shows the owner.
const stop = (lead, owner = MOVED) => { throw Object.assign(new Error(owner), { refusal: lead }); };

const roleIn = ({ team, researchLead }, id) => {
  const { row, seat } = [...team, researchLead].find(item => item.row.id === id);
  return { seat: id, name: row.name, model: seat?.model ?? '', effort: seat?.effort ?? '', access: row.definition.access, enabled: row.enabled };
};

// The role's model settings with another model or depth: what the role had stays where the model has it, as in the settings dialog.
function seatWith(seat, { model, effort }, catalog) {
  if (model === undefined && effort === undefined) return seat;
  if (model !== undefined && !validModel(model)) stop(`"${model}" is not a model id. ${modelsOf(catalog)}`);
  const id = model === undefined ? seat?.model : canonicalModelId(model);
  if (!id) stop(`This role has no model yet: name one. ${modelsOf(catalog)}`);
  const row = catalog.find(item => item.model === id), depths = depthsOf(id, catalog);
  if (effort !== undefined && !depths.includes(effort)) stop(`${id} has no effort "${effort}". It has: ${depths.join(', ')}.`);
  const keepsFast = seat?.fast !== undefined && (seat.model === id || resolveSeatFast(seat.fast, row) === seat.fast);
  return { model: id, effort: effort ?? (depths.includes(seat?.effort) ? seat.effort : defaultEffortFor(id, catalog)), ...(keepsFast && { fast: seat.fast }) };
}

function newRole({ config, team, entry, catalog }, input, { wanted, taken = [] }) {
  const source = input.from === undefined ? null : memberOf(team, input.from, entry);
  const parent = source && (source.row.source === 'custom' ? source.row.from : source.row.id);
  if (normalizeRoleText('name', input.name) === null) stop('create needs a name: 1 to 12 letters, digits or spaces, no comma, full stop or bracket.');
  const description = input.description ?? source?.row.definition.description ?? stop('create needs a description, or from with a role to copy.');
  const given = source?.row.definition.access, access = input.access ?? given ?? 'read';
  const id = wanted && !Object.hasOwn(config.roles, wanted) ? wanted : nextRoleId(parent ?? 'role', [...Object.keys(config.roles), ...taken]);
  // The role takes the model the settings give it. Only another choice is written down.
  const inherited = team.find(item => item.row.id === (parent ?? 'developer'))?.seat, seat = seatWith(source?.seat ?? inherited, input, catalog);
  const chosen = input.model !== undefined || input.effort !== undefined || !isDeepStrictEqual(seat, inherited);
  // Without the owner a new role changes files at most, as every start names them, and a copy has at most what its source has now.
  return { seat: id, access, asks: access === 'all' || rank(access) > rank(given ?? 'scoped'),
    role: { name: input.name, ...(parent && { from: parent }), definition: { description, access }, enabled: true, ...(chosen && seat) } };
}

function memberOf(team, id, entry) {
  if (id === entry.seats[0] || id === RESEARCH_LEAD) stop('The lead\'s own seat is the owner\'s to set: edit_team never touches it.');
  return team.find(item => item.row.id === id) ?? stop(`There is no role "${id}" in this project. Its roles: `
    + `${team.filter(item => item.row.kind !== 'lead').map(({ row }) => `${row.id}${row.enabled ? '' : ' (off)'}`).join(', ')}.`);
}

function positionPlan({ config, researchLead }, enabled) {
  if (enabled && !config.conductor) stop('Two leads need conductor mode, which is off in this project.');
  if (researchLead.row.enabled === enabled) stop(enabled ? 'This project has two leads already.' : 'This project has one lead already.');
  return { seat: RESEARCH_LEAD, access: 'read', asks: false, role: { ...config.roles[RESEARCH_LEAD], enabled } };
}

// What an action makes of one role: its settings (null: removed), its id, its access and whether the owner has to allow it first.
// mayLeave(id) refuses while something keeps the role on the team.
function planned(now, action, input, { mayLeave, ...made } = {}) {
  if (POSITION_ACTIONS.includes(action)) return positionPlan(now, action === 'split_lead');
  if (action === DISCUSSION) return { seat: DISCUSSION, access: 'read', asks: false, role: changedDiscussion(now, input) };
  if (action === 'create') return newRole(now, input, made);
  const { config, team, entry, catalog } = now, { row, seat } = memberOf(team, input.role, entry), { id } = row;
  const role = { ...config.roles[id], enabled: row.enabled }, { access } = row.definition;
  const plan = (next, more) => ({ seat: id, access, asks: false, role: next, ...more });
  if (action === 'enable') {
    if (row.enabled) stop(`${id} is on the team already: start it with start_role.`);
    return plan({ ...role, enabled: true }, { asks: access === 'all' });
  }
  if (action === 'change') {
    const { name, description, access: wider = access } = input;
    if (name !== undefined && row.source !== 'custom') stop(`${id} is a role of the library: its name cannot change. Create a role from it to name it otherwise.`);
    if (name !== undefined && normalizeRoleText('name', name) === null) stop('A name is 1 to 12 letters, digits or spaces, no comma, full stop or bracket.');
    const reseated = input.model !== undefined || input.effort !== undefined, { fast: _fast, ...others } = role;
    const next = { ...reseated ? others : role, ...(name !== undefined && { name }),
      ...((description !== undefined || wider !== access) && { definition: { description: description ?? row.definition.description, access: wider } }),
      ...(reseated && seatWith(seat, input, catalog)) };
    if (isDeepStrictEqual(next, role)) stop(`Nothing to change: pass a name, description, access, model or effort other than ${id} has.`);
    return plan(next, { access: wider, asks: rank(wider) > rank(access) });
  }
  if (action === 'remove' && !validCustomRoleId(id)) stop(`${id} is a role of the library and cannot be removed. Use disable.`);
  if (action === 'disable' && !row.enabled) stop(`${id} is switched off already.`);
  mayLeave(id);
  return plan(action === 'remove' ? null : { ...role, enabled: false });
}

// dataDir: the profile folder. routing(): the settings store. rooms: the conversation's side (room-host.cjs teamOrigin, teamHolds, teamChange).
// calls(projectId): the calls of the project's panes.
// pendingChecks(projectId): the project's risk checks that nobody made or waived yet, each { id: the run that handed back, seat: as it was called }.
// decisions: what the header waits on (owner-decisions.cjs `stand`). sessionOf(terminalId). wakeLead(terminalId, project, notice): as a role's end does.
function createTeamEdits({ dataDir, routing, rooms, calls, pendingChecks, decisions, sessionOf, wakeLead,
  translate = text => text, report = () => {}, now: clock = Date.now }) {
  const file = path.join(dataDir, 'routing', 'team-changes.json');
  let changes;
  // The changes a call here is working on.
  const busy = new Set();

  function records() {
    if (changes) return changes;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return changes = []; }
    try { changes = JSON.parse(text).changes.filter(change => typeof change?.id === 'string' && Object.hasOwn(FIELDS, change.action)); }
    catch (error) { report(error); changes = []; }
    return changes;
  }
  const persist = () => writeFileAtomic(file, JSON.stringify({ format: FORMAT, version: 1, changes }));
  const keep = () => { try { persist(); } catch (error) { report(error); } };
  const drop = change => { if (changes.includes(change)) changes.splice(changes.indexOf(change), 1); };

  const projectOf = id => routing().getProjects().find(project => project.id === id);
  function settingsOf(project) {
    const store = routing(), context = store.optionsReadable && store.routingContext(project);
    if (!context) stop('The team settings cannot be read now.', RETRY);
    return { context, ...store.routingSelection(context, project), changes: context.stored.trust?.[project.id]?.changes ?? [] };
  }
  // The settings in force. A file that waits for the owner's review, or cannot be read, holds edits of theirs that a save would lose.
  function teamNow(project) {
    const { context, config, source, file: saved, changes: made } = settingsOf(project), { entry, catalog, defaults } = context;
    if (source.state === 'rejected') {
      stop('The owner kept their settings over an edited team file, and that file still differs from them. Nothing was changed. Tell the owner: in the '
        + 'team settings they can overwrite the file with their settings, or apply the file.',
      '你保留了自己的设置，但团队设置文件里仍是另一份内容。请在团队设置里点“查看文件”，再选“用当前设置覆盖文件”或“应用”。');
    }
    if (saved.error || saved.digest && source.state !== 'trusted') {
      stop('The project\'s team file has edits the owner has not reviewed, or cannot be read. Ask the owner to settle it in the team settings.',
        '团队设置文件里有还没确认的改动，或者读不出来。请先在团队设置里处理。');
    }
    // holds: whether a change is in these settings and nobody but the lead has edited its role since.
    const active = config ?? context.template, holds = id => !!saved.digest && made.some(item => item.id === id && !item.edited);
    return { project, holds, digest: saved.digest ?? null, config: active, entry, catalog, defaults, ...resolveTeam(entry, active, defaults) };
  }
  // `id` may be the setting of discussions, which a role's removal changes too (`discussion`).
  const withRole = ({ config }, id, role, { order = config.order, discussion = settingOf(config, DISCUSSION) } = {}) => {
    const { order: _order, ...rest } = config;
    if (id === DISCUSSION) return { ...config, discussion: role };
    const { [id]: _old, ...others } = config.roles;
    return { ...rest, ...(order && { order }), discussion, roles: { ...others, ...(role && { [id]: role }) } };
  };
  const save = (now, config, options) => routing().setRouting('project', now.project.id, config, now.digest, options);
  // The runs that have not ended. A lead lists its run before the launch, so a start that has not reported in, or waits, is there too.
  function openRuns(project) {
    const called = calls(project.id).filter(call => call.dispatch), over = new Set(called.filter(call => call.done).map(call => call.id));
    const listed = [project, ...project.terminals ?? []].flatMap(({ id }) => {
      const { bootstrapFile, sessionKey } = sessionOf(id) ?? {};
      return bootstrapFile ? readLeadRolesSync(bootstrapFile, { terminalId: id, sessionKey, projectPath: project.path }) : [];
    });
    return [...called.filter(call => !call.done), ...listed.filter(run => !run.end && !over.has(`dispatch:${run.id}`) && !roleAnswerRead(run))];
  }
  // Seats are told apart by the team in `now`, also once a save has taken a role off it.
  const enabledIn = ({ team }) => team.filter(item => item.row.enabled).map(item => item.row.id);
  const atWork = (now, id) => read('members at work', () => openRuns(now.project).some(run => canonicalSeat(run.seat, enabledIn(now)) === id));
  function read(what, action) {
    try { return action(); }
    catch (error) { report(error); return stop(`The ${what} cannot be read now. Nothing was changed: try again.`, RETRY); }
  }
  const mayLeave = now => id => {
    if (atWork(now, id)) stop(`${id} has a member at work or starting. Wait until it ends, or stop it first.`);
    // A check whose seat is not known may be any member's.
    const seats = enabledIn(now), checks = read('pending risk checks', () => pendingChecks(now.project.id)
      .map(check => ({ id: check.id, own: !check.seat || canonicalSeat(check.seat, seats) === id })));
    const named = list => `(${list.map(check => check.id).join(', ')})`, next = 'Have it checked, or waive it with waive_check in its own conversation, then try again.';
    const own = checks.filter(check => check.own), checkers = now.team.filter(({ row }) => row.enabled && row.fresh);
    if (own.length) stop(`The risk check of what ${id} handed back is pending ${named(own)}. ${next}`);
    if (checks.length && checkers.length === 1 && checkers[0].row.id === id) {
      stop(`${id} is the last role that checks, and risk checks are pending ${named(checks)}. ${next} Or enable another role that checks first.`);
    }
  };

  function refuseSave({ code, message }, catalog) {
    if (code === 'file-changed') stop('The team settings were changed at this moment. Nothing was saved: look at the team and try again.', RETRY);
    if (code === 'file-unwritable') stop('The team settings cannot be written now. Nothing was changed.', RETRY);
    if (code === 'role-text') stop('This name is taken by another role of the project or the library, or has characters a name cannot have.');
    if (code === 'role-definition') stop('The description is empty or has characters a description cannot have.');
    stop(`The team settings do not accept this: ${message}${code === 'invalid-model' ? ' ' + modelsOf(catalog) : ''}`);
  }
  function check(now, wanted) {
    const checked = save(now, wanted, { check: true });
    if (!checked.ok) refuseSave(checked, now.catalog);
    return checked.config;
  }

  const teamMark = projectId => markOf(routing().noticeState(projectId)?.team);
  // unshown: the line does not say this state yet. tell: what the lead has not heard.
  const turn = (change, state, tell) => Object.assign(change, { state, unshown: true, ...(tell && { tell }) });
  function finish(change) {
    const { state, mark } = change.saving;
    delete change.saving;
    // The leads learn of a split or a join by their new instructions, not from here, and no note tells the setting of discussions.
    const news = ![RESEARCH_LEAD, DISCUSSION].includes(change.role.seat);
    turn(change, state, state === 'undone' ? news && {} : mark && { team: [mark, teamMark(change.projectId)] });
  }
  // A change that has no state yet was never made.
  function giveUp(change) {
    delete change.saving;
    if (!change.state) drop(change);
    keep();
  }
  // Saves `wanted` with what it does written down first: the state it leads to, and the id that this save leaves in the settings' list.
  function commit(change, now, wanted, state, mark) {
    const id = state === 'undone' ? `${change.id}:undo` : change.id;
    change.saving = { id, state, mark, first: !now.digest };
    if (!changes.includes(change)) changes.push(change);
    try {
      try { persist(); } catch (error) { report(error); stop('The change cannot be recorded now. Nothing was changed.', RETRY); }
      const saved = save(now, wanted, { by: { id, seat: change.role.seat } });
      if (!saved.ok) refuseSave(saved, now.catalog);
    } catch (error) {
      if (error.refusal) giveUp(change);
      throw error;
    }
    finish(change);
  }
  // The list is written just before the project's file. In between it already is what holds, unless the project had no file: then none
  // is there, nothing holds, and the trust goes before the change is given up, or a file that comes later would run with these settings.
  function settle(change) {
    const { saving } = change, project = saving && projectOf(change.projectId);
    if (!project) return;
    const { context, changes: made, file: saved } = settingsOf(project);
    if (!made.some(item => item.id === saving.id)) return giveUp(change);
    if (saving.first && !saved.digest) {
      if (!routing().dropUnwrittenTrust(context, project).ok) stop('The team settings cannot be saved now.', RETRY);
      return giveUp(change);
    }
    finish(change);
    keep();
  }

  // Saves a planned change and keeps what an undo needs: the role before and after, and the order of the cards.
  function apply(change, now, plan, mark) {
    const id = plan.seat, wanted = withRole(now, id, plan.role), config = check(now, wanted);
    const role = id === DISCUSSION ? { seat: id, name: '', model: '', effort: '', access: plan.access, enabled: true }
      : plan.role ? roleIn(resolveTeam(now.entry, config, now.defaults), id) : { ...roleIn(now, id), enabled: false };
    Object.assign(change, { role, before: settingOf(now.config, id), after: settingOf(config, id), order: [now.config.order ?? null, config.order ?? null],
      discussion: [now.config, config].map(item => settingOf(item, DISCUSSION)) });
    commit(change, now, wanted, 'done', mark);
  }
  // What would keep main from opening the Researcher's conversation, found before the choice is saved.
  function maySplit(project) {
    const talks = [project, ...project.terminals ?? []].map(({ id }) => sessionOf(id)).filter(session => session?.nativeStructured && session.status !== 'exited');
    if (talks.length > 1) {
      stop('Another conversation of this project is open. Ask the owner to close it, then split again.', '这个项目开着另一个对话。先关掉它，再分成两个岗位。');
    }
    if (!positionSeats(routing().seatsInfo(project.id), 'researcher')?.leadAgent) {
      stop('The CLI of the Researcher\'s model cannot run here. Tell the owner: another model can be chosen in the team settings.',
        '研究员的模型现在用不了。先在团队设置里给它换一个，再分成两个岗位。');
    }
  }
  function restore(project, change) {
    const now = teamNow(project), id = change.role.seat, role = settingOf(now.config, id), holds = now.holds(change.id);
    // No edit of the owner since: whoever has a removed role's seat id came with a later change of the lead.
    if (holds && role && change.action === 'remove') throw new Error(`请先撤销新建的角色“${role.name}”，它占着这个角色原来的位置。`);
    if (!holds || !isDeepStrictEqual(role, change.after)) {
      throw new Error(id === DISCUSSION ? '讨论设置后来又改过，不能撤销这次改动了。' : '这个角色后来又改过，不能撤销这次改动了。');
    }
    if (change.action === 'join_leads') maySplit(project);
    if (['create', 'enable'].includes(change.action) && atWork(now, id)) throw new Error('这个角色正在干活，等它做完再撤销。');
    // What the change moved beside the role goes back too, while it is as the change left it. A record of an earlier version has no `discussion`.
    const back = (present, [before, after] = []) => isDeepStrictEqual(present, after) ? before : present;
    commit(change, now, withRole(now, id, change.before, { order: back(now.config.order ?? null, change.order),
      discussion: back(settingOf(now.config, DISCUSSION), change.discussion) }), 'undone');
  }

  async function show(change, undoable = change.state === 'done') {
    const { state, role } = change;
    if (!await rooms.teamChange(change.projectId, change.terminalId, { ...change.origin, at: change.at, block: {
      kind: 'team-change', changeId: change.id, action: change.action, seat: role.seat, name: role.name, model: role.model, access: role.access, state,
      ...(change.reason && { reason: translate(change.reason) }), ...(undoable && { undoable }) } })) return false;
    if (change.unshown && change.state === state) { delete change.unshown; keep(); }
    return true;
  }
  // What a crash left between a save and its record, or between the record and the line.
  function catchUp(terminalId) {
    for (const change of records().filter(item => (item.saving || item.unshown) && !busy.has(item) && item.terminalId === (terminalId ?? item.terminalId))) {
      try { settle(change); } catch (error) { if (!error.refusal) report(error); }
      if (change.unshown) show(change).catch(report);
    }
  }
  // Lets go of the oldest finished changes: those of closed panes, then those that offer no undo. One that does loses it in its line first.
  async function trim() {
    const gone = ({ projectId, terminalId }) => {
      const project = projectOf(projectId);
      return !project || project.id !== terminalId && !project.terminals?.some(item => item.id === terminalId);
    };
    const finished = records().filter(change => !change.saving && (change.state !== 'asking' || gone(change)));
    const over = finished.length - KEPT, order = change => gone(change) ? 0 : change.state === 'done' ? 2 : 1;
    if (over <= 0) return;
    for (const change of finished.filter(item => gone(item) || !item.tell || !inConversation(item)).sort((a, b) => order(a) - order(b)).slice(0, over)) {
      if (order(change) === 2 && !(await show(change, false).catch(report) && change.state === 'done' && !change.saving)) continue;
      drop(change);
    }
    keep();
  }

  // Takes back a change that has no line yet and must not stay.
  function withdraw(project, change, why) {
    if (change.state === 'done') {
      try { restore(project, change); }
      catch (error) { report(error); stop(`${change.role.seat} was changed, but ${why} and it could not be taken back. Tell the owner.`); }
    }
    drop(change);
    keep();
  }
  // A start lists its run and then reads the team once more (role-tools.cjs startRole). Here the team is saved and then the list read once more,
  // so of a start and a removal at the same moment one sees the other.
  function giveWay(project, change, now) {
    try { if (!atWork(now, change.role.seat)) return; } catch { /* A list that cannot be read may hold a start. */ }
    withdraw(project, change, 'a member of it may have started');
    stop(`A member of ${change.role.seat} may have started at this moment, so nothing was changed. Wait until it ends, or stop it first.`);
  }
  // A change the conversation cannot show is one the owner could not take back: it does not stay.
  async function shown(project, change) {
    try { persist(); if (await show(change)) return; } catch (error) { report(error); }
    withdraw(project, change, 'the conversation could not show it');
    stop('The conversation could not show this change, so nothing was changed. Try again later.');
  }

  const inConversation = change => rooms.teamHolds(change.projectId, change.terminalId, change.origin.segmentId);
  const openIn = terminalId => records().filter(change => change.state === 'asking' && change.terminalId === terminalId && inConversation(change));
  const questionOf = ({ id, at, action, role: { name }, origin: { speaker } }) => ({ id: QUESTION + id, at, speaker,
    excerpt: translate(ASKS[action], { lead: speaker.seatName ?? translate('总指挥'), name }) });
  // Puts the open questions of the pane's conversation, or of every pane's, in the header. Only a new one alerts the owner.
  function putQuestions(terminalId, alert) {
    try {
      for (const id of terminalId ? [terminalId] : new Set(records().map(change => change.terminalId))) decisions.stand(id, openIn(id).map(questionOf), { alert });
    } catch (error) { report(error); }
  }

  function told(change) {
    delete change.tell;
    keep();
  }
  // The wake stands for the note about a changed team if that is all the lead has not heard. A first role still brings the note with its rules.
  function noteTold({ projectId, tell }, session, messageId) {
    const history = session.routingHistory, known = history?.expected, now = routing().noticeState(projectId, session.nativeSpec);
    if (!tell?.team || !known?.team || !now || !isDeepStrictEqual([markOf(known.team), markOf(now.team)], tell.team)
      || !isDeepStrictEqual(known.settings, now.settings)) return;
    return session.trackModeNotice?.(messageId, history.submit(now));
  }
  // An undone change can leave the team as the lead was last told it, though its own tool or a wake said otherwise since. So what
  // it knows counts as another team, and the note with the owner's next message tells the present one.
  function noteUndone(change) {
    const history = sessionOf(change.terminalId)?.routingHistory, known = history?.expected;
    if (!history) return;
    if (known?.conductor) history.submit({ ...known, team: known.team ? QUESTION + change.id : undefined })('consumed');
    told(change);
  }
  // Tells the pane's lead what the owner's answers left to tell, until it has taken it: also when its session is back after a restart.
  function tellLead(terminalId) {
    try {
      for (const change of records().filter(item => item.tell && item.terminalId === terminalId)) {
        const { id, state, role: { seat } } = change, project = projectOf(change.projectId);
        if (!project || !inConversation(change)) continue;
        if (state === 'undone') { noteUndone(change); continue; }
        const notice = { key: `team-change:${id}`, text: `[Agentrix] Role wait ${id}: ${WAKES[state](seat)}.`,
          expired: () => change.state !== state || !inConversation(change),
          sent: (session, messageId) => noteTold(change, session, messageId), taken: () => told(change) };
        void Promise.resolve(wakeLead(terminalId, project, notice)).catch(report);
      }
    } catch (error) { report(error); }
  }

  function originOf(terminalId, project) {
    try { return rooms.teamOrigin(project.id, terminalId); } catch { return null; }
  }
  async function make(session, project, { action, ...input }) {
    if (!Object.hasOwn(FIELDS, action)) stop(`edit_team has no action "${action}". It has: ${Object.keys(FIELDS).join(', ')}.`);
    const foreign = Object.keys(input).find(key => !FIELDS[action].includes(key));
    if (foreign) stop(`${action} takes no ${foreign}. It takes: ${FIELDS[action].join(', ') || 'nothing else'}.`);
    if (FIELDS[action].includes('role') && !input.role) stop(`${action} needs role: the role's seat id.`);
    if (project.kind === 'ssh') stop('The team of an SSH project is changed only by the owner, in its settings.');
    // A split or a join is told in the conversation that goes on, the manager's: the Researcher's closes with a join.
    const splits = POSITION_ACTIONS.includes(action), terminalId = splits && positionPanes(project)?.manager || session.terminalId;
    const origin = originOf(terminalId, project);
    if (!origin) stop('This conversation is closed or has not started, so the owner could not see the change. Nothing was changed.');
    const now = teamNow(project);
    const taken = records().filter(change => change.state === 'asking' && change.projectId === project.id).map(change => change.role.seat);
    const plan = planned(now, action, input, { taken, mayLeave: mayLeave(now) });
    if (action === 'split_lead') maySplit(project);
    const change = { id: randomUUID(), projectId: project.id, terminalId, action, origin, at: clock() };
    if (plan.asks) {
      const open = openIn(session.terminalId);
      if (open.length >= OPEN) {
        stop(`The owner has ${open.length} questions of yours to answer already: ${open.map(item => `${item.action} ${item.role.seat} (${item.role.name})`).join(', ')}. `
          + 'Nothing was asked. Tell them what waits, and ask this once they have answered one.');
      }
      const role = roleIn(resolveTeam(now.entry, check(now, withRole(now, plan.seat, plan.role)), now.defaults), plan.seat);
      turn(Object.assign(change, { input, before: now.config.roles[plan.seat] ?? null, role }), 'asking');
      records().push(change);
    }
    busy.add(change);
    try {
      if (!plan.asks) apply(change, now, plan);
      if (['disable', 'remove'].includes(action)) giveWay(project, change, now);
      await shown(project, change);
    } finally { busy.delete(change); }
    if (plan.asks) putQuestions(session.terminalId, true);
    await trim();
    return { state: change.state, changeId: change.id, ...(action === DISCUSSION ? { discussion: change.after } : { role: change.role }) };
  }

  function allow(project, change) {
    const now = teamNow(project), { action, input, role: { seat } } = change;
    try {
      if (action !== 'create' && !isDeepStrictEqual(now.config.roles[seat] ?? null, change.before)) stop('changed since');
      apply(change, now, planned(now, action, input, { wanted: seat }), teamMark(project.id));
    } catch (error) {
      // Settings that cannot be saved now leave the question open. One that no longer fits them is over.
      if (!error.refusal || error.message === RETRY) throw error;
      turn(Object.assign(change, { reason: MOVED }), 'failed', {});
    }
  }

  return {
    // The lead's call, bound by the lead control channel to its own pane and project.
    async edit(session, project, payload) {
      try { return await make(session, project, payload); }
      catch (error) { if (!error.refusal) throw error; return { refused: error.refusal }; }
    },
    // The owner's answer from the window. An error's words are for them. A second click finds the state it asked for.
    async answer(projectId, terminalId, changeId, choice) {
      const change = Object.hasOwn(ANSWERS, choice) && records().find(item => item.state && item.id === changeId && item.projectId === projectId && item.terminalId === terminalId);
      const project = projectOf(projectId);
      if (!change || !project) throw new Error('找不到这次改动。');
      rooms.teamOrigin(projectId, terminalId);
      const [from, to] = ANSWERS[choice];
      busy.add(change);
      try {
        settle(change);
        if (change.state !== to) {
          if (change.state !== from) {
            await show(change);
            throw new Error('这次改动已经处理过了。');
          }
          if (choice === 'allow') allow(project, change);
          else if (choice === 'undo') restore(project, change);
          else turn(change, to, {});
          keep();
          // It answers what the lead said of it before as well; a later question of the lead stays.
          decisions.clear(terminalId, { leadOnly: true, at: change.at });
          tellLead(terminalId);
        }
        putQuestions(terminalId);
        if (!await show(change)) throw new Error('已经处理，但对话里暂时没能更新，请再点一次。');
      } finally { busy.delete(change); }
    },
    // The header's questions, and the lead's news of the owner's answers, each with what a crash left to settle first.
    showQuestions(terminalId) {
      try { catchUp(terminalId); } catch (error) { report(error); }
      putQuestions(terminalId);
    },
    tell(terminalId) {
      try { catchUp(terminalId); } catch (error) { report(error); }
      tellLead(terminalId);
    },
  };
}

module.exports = { createTeamEdits };
