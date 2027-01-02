// A local project's lead as two positions, Researcher and Engineering Manager. The choice lies in the project's routing settings and the panes in the
// workspace: every save of the settings, whoever made it, is matched to the panes here. A choice that cannot be followed is taken back.
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { POSITIONS, POSITION_NAMES, SEAT_OF, positionPanes } = require('../shared/positions.mjs');
const { adapterOf, agentOfModel, legacyRestoreAgent } = require('../features/cli-adapters/registry.cjs');

const SEAT = SEAT_OF.researcher;
const isLocal = project => project.kind !== 'ssh';
// The panes with a conversation of the project; the owner's own shells are none.
const conversationPanes = project => [...(project.primaryTerminalClosed ? [] : [project.id]),
  ...(project.terminals ?? []).filter(item => !item.ownerShell).map(item => item.id)];
const isBlank = ({ text, quote, revision: _revision, ...more }) => !text && !quote && !Object.keys(more).length;
// A letter as the carry-on names it, on one line.
const nameOf = ({ kind, no, task, title }) => (kind === 'task' ? `task ${no}` : kind + (task ? ` on task ${task}` : ''))
  + (title ? ` "${title.replace(/\s+/g, ' ').slice(0, 120)}"` : '');

// host: the app shell (main.cjs), read on every call.
function createLeadPositions(host) {
  // asked: the projects a call of split or join is saving, each with what came of it. carrying: by pane, the letters its running turn began with.
  // opening: by project, the answer of its latest split once its conversations are open or the split is taken back.
  const asked = new Map(), carrying = new Map(), opening = new Map();
  let ready = false;
  const { t } = host, refused = reason => ({ ok: false, reason }), projectOf = id => host.store.projects.find(project => project.id === id);

  // What follows a change that is saved: one step that fails keeps none of the others back.
  function attempt(step) {
    try { Promise.resolve(step()).catch(host.report); } catch (error) { host.report(error); }
  }

  function agentFor(info) {
    const model = (info.config ?? info.template)?.roles?.[SEAT]?.model;
    return model ? agentOfModel(model) : info.leadAgent;
  }
  // Why no CLI can be the lead, and so none the Researcher on the lead's model.
  function noLead({ cliStates = {}, catalogPending, catalogErrors }) {
    const states = Object.entries(cliStates), ready = states.find(([, state]) => state === 'ready')?.[0];
    if (!ready) {
      return states.some(([, state]) => state === 'unknown') ? t('还在查找这台电脑上的编码助手，请稍后再试。')
        : t('这台电脑上没有可以用的编码助手。先在设置的「编码助手」里安装一个，再分成两个岗位。');
    }
    const { label: name } = adapterOf(ready).manifest;
    if (catalogPending?.[ready]) return t('正在读取 {name} 的模型列表，请稍后再试。', { name });
    if (catalogErrors?.[ready] === 'auth_required') return t('{name} 还没有登录。先登录它，再分成两个岗位。', { name });
    return t('还没有读到 {name} 的模型列表。先在团队设置里刷新模型列表，再分成两个岗位。', { name });
  }
  // Why the Researcher cannot run on this computer. Being signed out is no reason: its conversation says so itself.
  function unusable(info) {
    const chosen = agentFor(info), leadModel = info.effective?.[info.lead]?.model, agent = chosen ?? (leadModel && agentOfModel(leadModel));
    if (!agent) return noLead(info);
    const unreadable = !chosen && info.issues?.some(issue => issue.slot === info.lead && issue.unreadable?.field === 'model');
    if (unreadable) return t('总指挥的模型读不出来。先在团队设置里给总指挥选一个模型。');
    const name = adapterOf(agent).manifest.label;
    switch (info.cliStates?.[agent]) {
      case 'missing': return t('这台电脑上没有找到 {name}，开不了研究员的对话。先安装它，或者给研究员换一个模型。', { name });
      case 'outdated': return t('{name} 版本过低，开不了研究员的对话。先升级它，或者给研究员换一个模型。', { name });
      case 'incomplete': return t('{name} 安装不完整，开不了研究员的对话。先重新安装它，或者给研究员换一个模型。', { name });
      default: return null;
    }
  }
  function refusal(project, info) {
    if (!isLocal(project)) return t('SSH 项目只有一个总指挥，不能分成两个岗位。');
    if (!info) return t('团队设置现在读不出来，请稍后再试。');
    if (!info.conductor) return t('先打开指挥家模式，再分成两个岗位。');
    if (conversationPanes(project).length > 1) return t('这个项目开着两个对话。先关掉一个，再分成两个岗位。');
    return unusable(info);
  }

  // Saves the choice. Null once saved, else why not.
  function choose(project, enabled) {
    const info = host.routing.seatsInfo(project.id), { digest = null, state } = info.routing ?? {};
    // A save over a file the owner has not reviewed would lose what is in it.
    if (digest && state !== 'trusted') return t('团队设置文件里有还没确认的改动，或者读不出来。请先在团队设置里处理。');
    const config = structuredClone(info.config ?? info.template);
    config.roles = { ...config.roles, [SEAT]: { ...config.roles?.[SEAT], enabled } };
    return host.routing.setRouting('project', project.id, config, digest).ok ? null : t('团队设置没有保存成功，什么也没有变。');
  }

  // The words in a pane's message box and its unsent messages, with those of `sent` no CLI has taken.
  function wordsIn(id, sent = []) {
    const { returned = [], talked: _talked, at: _at, ...box } = new Map(host.typedDrafts?.all().kept).get(id) ?? { text: '', quote: null, revision: 0 };
    const known = new Set(returned.map(draft => draft.id));
    const back = sent.filter(message => !known.has(message.id)).map(({ id, text, pictures }) => ({ id, text, quote: null,
      ...(pictures?.length && { pictures: pictures.map(data => ({ name: randomUUID(), data })) }) }));
    return { box, returned: [...returned, ...back] };
  }
  // On the disk, for an app that ends before the page has moved its own copy. Words already in the other box stay there, and these join its unsent messages.
  function moveWords(from, to, { box, returned }) {
    if (!host.typedDrafts || isBlank(box) && !returned.length) return;
    const there = wordsIn(to), all = [...there.returned, ...returned], { revision: _revision, ...words } = box;
    host.typedDrafts.keep(to, isBlank(there.box) ? { ...box, returned: all }
      : { ...there.box, returned: isBlank(box) ? all : [...all, { id: randomUUID(), ...words }] });
    host.typedDrafts.keep(from, null);
  }

  const runs = id => { const s = host.sessions.get(id); return !!s && s.status !== 'exited'; };
  // Takes a split back whose conversation did not open: the saved choice goes back, and that save joins the panes again.
  function takeBackSplit(project, position, error) {
    console.error('Position start:', error);
    const id = project.positions[position], cause = host.startupErrors.get(id), name = t(POSITION_NAMES[position]);
    let failed;
    try { failed = choose(project, false); } catch (problem) { host.report(problem); failed = true; }
    if (failed || positionPanes(project)) {
      if (!cause) host.startupErrors.set(id, t('没有启动成功。'));
      host.broadcast();
      return refused(t('{name}的对话没有开起来，设置也没能改回去。请关掉「两个岗位」再保存一次。', { name }));
    }
    host.startupErrors.delete(id);
    host.broadcast();
    return refused(cause ? t('{name}的对话没有开起来，项目还是原来的样子。原因：{reason}', { name, reason: t(cause) })
      : t('{name}的对话没有开起来，项目还是原来的样子。请再试一次。', { name }));
  }
  // Opens what a split needs, one after the other.
  async function openPanes(project, { researcher, manager }) {
    const stands = () => !host.quitting && projectOf(project.id)?.positions?.researcher === researcher;
    const open = async (position, start) => {
      try { await start(); return null; } catch (error) {
        // Called off, or opened by the page meanwhile.
        if (!stands() || error?.message === 'session_closed' || runs(project.positions[position])) return null;
        const answer = takeBackSplit(project, position, error);
        host.report(new Error(answer.reason));
        return answer;
      }
    };
    await null;
    const failed = await open('researcher', () => host.startPosition(project.id, researcher));
    if (failed || !stands()) return failed ?? { ok: true };
    // Work handed over needs a manager that runs.
    if (runs(manager)) return { ok: true };
    const { threadId, agent = legacyRestoreAgent } = host.store.findTerminal(manager).record.restore ?? {};
    return await open('manager', () => threadId ? host.nativeSessions.start(manager, { agent, resume: true }) : host.startPosition(project.id, manager)) ?? { ok: true };
  }
  function split(project, info) {
    const manager = conversationPanes(project)[0] ?? project.id, words = wordsIn(manager);
    const researcher = host.store.splitPositions(project.id, manager, agentFor(info));
    // Reports an earlier join gave to the one lead, still waiting, are the Researcher's again.
    attempt(() => host.letters.handOver(project.id, true));
    attempt(() => moveWords(manager, researcher, words));
    // At once: what a mode switched on in the same save would tell its conversation is then told with its position, in one note.
    attempt(() => host.renewPosition(manager));
    opening.set(project.id, openPanes(project, { researcher, manager }));
    host.broadcast();
  }

  // What a pane's conversation is known by among the earlier ones, null for one nobody has written in.
  function conversationIn(project, id) {
    const spec = host.nativeSpecs.get(id), { threadId, agent = legacyRestoreAgent, cwd } = host.store.findTerminal(id).record.restore ?? {};
    return threadId || spec ? { owner: 'gui', projectId: project.id, agent: spec?.agent ?? agent, cwd: spec?.cwd ?? cwd ?? project.path, memorySeat: spec?.memorySeat,
      runtimeSessionId: spec?.runtimeSessionId ?? threadId, providerSessionId: threadId ?? null } : null;
  }
  // 以前的对话 lists what a pane itself has held. The Researcher's goes in just before the one that goes on.
  function keepConversation(terminalId, earlier, current) {
    if (!earlier?.providerSessionId || !current) return;
    for (const conversation of [earlier, current]) host.rooms.observe({ ...conversation, terminalId }, Date.now(), { selected: true });
  }
  const fromOwner = (projectId, task) => !!host.letters.ownerWords(projectId, task)?.length;
  // Work of the owner's that a letter gives the one lead, or an end it relays: the turn that carries it owes an alert (begun).
  const givesWork = (projectId, { kind, task }) => ['task', 'change', 'report'].includes(kind) && !!task && fromOwner(projectId, task);
  // Whether the lead owes an alert from the join on. Where such a letter still waits, that work is not over yet and its own turn tells it all.
  function owesEnd({ id, owedBefore }) {
    try {
      if (POSITIONS.some(position => host.letters.ready(id, position).some(letter => givesWork(id, letter)))) return false;
      return owedBefore === true || host.letters.tasks(id).some(({ no, state, paused }) => state === 'working' && !paused && fromOwner(id, no));
    }
    catch (error) { host.report(error); return false; }
  }
  function join(project) {
    const { researcher, manager } = project.positions, words = wordsIn(researcher, host.heldMessages?.unsent(researcher));
    const earlier = conversationIn(project, researcher), current = conversationIn(project, manager), owed = owesEnd(project);
    host.store.joinPositions(project.id, { owed });
    attempt(() => keepConversation(manager, earlier, current));
    attempt(() => host.letters.handOver(project.id));
    attempt(() => {
      host.restorePlans.delete(researcher);
      host.disposeTerminal(researcher, { project });
      host.startupErrors.delete(researcher);
      return fs.promises.rm(host.handoffFile(researcher), { force: true });
    });
    attempt(() => moveWords(researcher, manager, words));
    if (owed) attempt(() => host.ownerRound(project, manager));
    attempt(() => host.renewPosition(manager));
    attempt(() => host.deliverLetters(project.id));
    host.broadcast();
  }

  // The panes as the saved choice has them. Where they cannot be, by a refusal or a failed write, the choice goes back.
  function settle(project) {
    const info = host.routing.seatsInfo(project.id), wanted = !!info?.positions;
    // Settings that are gone or cannot be read (`notice`) say nothing of the positions, and joining would stop work for them.
    if (!info || info.routing?.notice || wanted === !!positionPanes(project)) return { ok: true };
    const takeBack = () => attempt(() => { const failed = choose(project, !wanted); if (failed) throw new Error(failed); });
    if (wanted) opening.delete(project.id);
    const reason = wanted && refusal(project, info);
    if (reason) { takeBack(); return refused(reason); }
    try {
      if (wanted) split(project, info); else join(project);
      return { ok: true };
    } catch (error) {
      host.report(error);
      if (info.conductor) takeBack();
      return refused(t('没能保存到磁盘，什么也没有变。请再试一次。'));
    }
  }
  function ask(projectId, enabled) {
    const project = projectOf(projectId), info = project && host.routing.seatsInfo(project.id), panes = positionPanes(project);
    if (!project) return refused(t('项目不存在。'));
    if (enabled ? panes : !panes && !info?.positions) return { ok: true };
    const reason = enabled ? refusal(project, info) : !info && t('团队设置现在读不出来，请稍后再试。');
    if (reason) return refused(reason);
    asked.set(project.id, null);
    try {
      const failed = choose(project, enabled);
      return failed ? refused(failed) : asked.get(project.id) ?? settle(project);
    } catch (error) {
      host.report(error);
      return refused(t('团队设置没有保存成功，什么也没有变。'));
    } finally { asked.delete(project.id); }
  }

  // savedProjectId: as RoutingStore.publish has it, null where nobody saved. The owner reads why a saved choice was taken back.
  function matchSaved(savedProjectId) {
    if (!ready) return;
    for (const project of host.store.projects) {
      if (!isLocal(project) || savedProjectId && project.id !== savedProjectId) continue;
      const result = settle(project);
      if (asked.has(project.id)) asked.set(project.id, result);
      else if (!result.ok) host.report(new Error(result.reason));
    }
  }

  // The turn that carries these letters has begun. The Researcher owes the owner one alert for the end of work that came from the owner's words,
  // and after a join the one lead does: for work it is given now, and for an end it relays.
  function begun(projectId, letters) {
    const project = projectOf(projectId), panes = positionPanes(project);
    if (!project || !letters.length) return;
    if (!panes) {
      // What the owner's Stop paused stays so, and ends in no alert.
      const paused = new Set(host.letters.paused(projectId).map(({ no }) => no));
      if (!letters.some(letter => givesWork(projectId, letter) && !paused.has(letter.task))) return;
      host.store.expectCompletion(projectId);
      host.ownerRound(project, conversationPanes(project)[0]);
      return;
    }
    for (const position of POSITIONS) {
      const names = letters.filter(({ to }) => to === position).map(nameOf), id = panes[position];
      if (names.length) carrying.set(id, { turnId: host.sessions.get(id)?.activitySnapshot?.turnId, names });
    }
    const isOwners = ({ task }) => task ? fromOwner(projectId, task) : host.store.tellBefore(projectId);
    if (!letters.filter(({ to, kind }) => to === 'researcher' && kind === 'report').map(isOwners).includes(true)) return;
    host.store.expectCompletion(projectId);
    host.ownerRound(project, panes.researcher);
  }

  return {
    split: projectId => ask(projectId, true),
    // For the page, whose save may have split the lead already: answers once the conversations are open, or says why the project is as it was.
    async splitAndOpen(projectId) {
      const answer = opening.has(projectId) ? { ok: true } : ask(projectId, true), opened = answer.ok && opening.get(projectId);
      const result = await opened || answer;
      if (opening.get(projectId) === opened) opening.delete(projectId);
      return result;
    },
    join: projectId => ask(projectId, false),
    matchSaved,
    // The project's letters (native-session/letters.cjs), with the start of each heard here.
    hearLetters(letters) {
      const { started } = letters;
      return Object.assign(letters, { started(projectId, ids) {
        let going = [];
        try { going = POSITIONS.flatMap(position => letters.waiting(projectId, position)).filter(({ id }) => ids.includes(id)); } catch (error) { host.report(error); }
        const answer = started.call(letters, projectId, ids);
        attempt(() => begun(projectId, going));
        return answer;
      } });
    },
    // The letters the pane's running turn began with, for the carry-on of a turn that is cut off.
    carried(id) {
      const turn = host.sessions.get(id)?.activitySnapshot, letters = carrying.get(id);
      return letters && turn?.state === 'working' && turn.turnId === letters.turnId ? letters.names : [];
    },
    // Once the panes of the last run are being restored: what an app that ended in between left undone.
    start() {
      ready = true;
      for (const project of host.store.projects) {
        if (!isLocal(project)) continue;
        if (positionPanes(project)) attempt(() => host.letters.handOver(project.id, true));
        else attempt(() => {
          if (host.letters.waiting(project.id, 'researcher').length) host.letters.handOver(project.id);
          // Nothing else brings up what a join left to deliver.
          if (host.letters.waiting(project.id, 'manager').length || host.letters.paused(project.id).length) return host.deliverLetters(project.id);
        });
      }
      matchSaved(null);
    },
  };
}

module.exports = { createLeadPositions };
