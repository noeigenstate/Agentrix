// An SSH pane opens as a terminal. It goes on to the Agentrix view, a native session in the same pane, once the server is seen to
// reach the outside network, or when the owner types `agentrix` there. Whenever the view does not open the pane is a terminal,
// and one line of Agentrix's own says why; a conversation the pane saved waits in its restore record meanwhile.
const PROBE = 'curl -I www.google.com';
// How long Agentrix's line waits for an idle prompt before it is dropped.
const SAY_LIMIT_MS = 10 * 60_000;
const plain = text => String(text ?? '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 200);

const stays = (deps, why) => deps.t('{why}这里仍是终端，输入 agentrix 可进入 Kapelo 版面。', { why });
const able = (deps, agent) => !!deps.adapterOf(agent) && deps.support(deps.adapterOf(agent).manifest, 'ssh.native').ok;

// The orchestrator seat's own CLI, as the start screen reads it: the seat's model names it, whatever this computer has installed.
function seatAgent(deps, projectId) {
  const info = deps.routing?.seatsInfo?.(projectId), model = info?.effective?.[info.lead]?.model;
  return (model && deps.adapters().find(({ manifest }) => manifest.models?.match.test(model))?.manifest.id) || info?.leadAgent || null;
}

// The CLI the view runs: the one the pane's saved conversation is on, else the orchestrator seat's. `refusal` says why there is none.
function target(deps, id, allowContinue) {
  const { project, record } = deps.store.findTerminal(id), saved = record.restore, t = deps.t;
  if (!deps.nativeSessions) return { refusal: stays(deps, t('原生会话暂不可用，请重启 Kapelo。')) };
  const kept = saved?.threadId ? saved.agent || deps.legacyRestoreAgent : null;
  const agent = able(deps, kept) ? kept : seatAgent(deps, project.id);
  if (able(deps, agent)) return { agent, allowContinue: agent === kept && saved.interrupted === true ? allowContinue : undefined };
  const names = deps.adapters().filter(({ manifest }) => able(deps, manifest.id)).map(({ manifest }) => manifest.label).join(t('、'));
  const name = deps.adapterOf(agent)?.manifest.label;
  return { refusal: name
    ? t('总指挥用的 {name} 不能在 SSH 项目里运行，这里仍是终端。请在「团队与模型」里为总指挥选 {names} 之一，再输入 agentrix。', { name, names })
    : t('读不到总指挥的设置，这里仍是终端。请在「团队与模型」里为总指挥选 {names} 之一，再输入 agentrix。', { names }) };
}

// Why the server is not seen to reach the outside network; null when it is. The answer is asked again each time.
async function unreachable(deps, remote) {
  const t = deps.t;
  let result;
  try { result = await remote.request('network-probe', {}, { timeout: 25000, timeoutMessage: t('检查外网超时。') }); }
  catch (error) { return t('没能在远端运行 {command}：{detail}', { command: PROBE, detail: plain(error.message) }); }
  if (result?.reachable === true) return null;
  if (result?.reason === 'no_curl') return t('远端没有 curl，无法用 {command} 检查外网。', { command: PROBE });
  if (result?.reason === 'timeout') return t('{command} 超时，外网不通。', { command: PROBE });
  const detail = plain(result?.detail);
  return detail ? t('{command} 没有连通外网：{detail}。', { command: PROBE, detail }) : t('{command} 没有连通外网。', { command: PROBE });
}

function createSshView(deps) {
  // Panes whose view is opening, and what a pane's next terminal says after a view that failed to start.
  const opening = new Set(), returned = new Map();
  const t = (text, values) => deps.t(text, values);
  const live = (id, s) => deps.sessions.get(id) === s && s.status !== 'exited';
  // The timer a waiting line looks again on: the host's own (`deps.later`, which a test runs by hand), else the clock.
  const later = deps.later || ((look, ms) => { setTimeout(look, ms).unref?.(); });
  const now = () => (deps.now ?? Date.now)();
  // The lines each pane's terminal waits to show, on one timer: { s, texts, until }.
  const waiting = new Map();
  // Agentrix's line waits for an idle prompt: after the shell's banner and first prompt, never into a line being typed or a
  // command that runs. It is dropped when the pane closes, the app quits or the prompt stays busy past SAY_LIMIT_MS.
  function say(id, s, text) {
    if (!live(id, s) || deps.quitting) return;
    const queued = waiting.get(id);
    if (queued?.s === s) return void queued.texts.push(text);
    waiting.set(id, { s, texts: [text], until: now() + SAY_LIMIT_MS });
    look(id);
  }

  function look(id) {
    const queued = waiting.get(id), { s } = queued;
    if (!live(id, s) || deps.quitting) return void waiting.delete(id);
    if (s.ready && !s.inputDirty && !s.pastes?.size && !s.gate?.pendingTyping) {
      waiting.delete(id);
      for (const text of queued.texts) s.terminal.notice(text);
      return;
    }
    if (now() >= queued.until) return void waiting.delete(id);
    later(() => { if (waiting.get(id) === queued) look(id); }, 500);
  }

  // A view that did not start leaves a terminal: the one still there, or a new one that says why as it opens.
  function back(id, s, error) {
    const message = typeof error?.message === 'string' ? error.message.trim() : '';
    const reason = message && !/^[a-z][a-z0-9_.-]*$/i.test(message) ? t(message) : t('没有启动成功。');
    const text = t('Kapelo 版面没有启动成功：{reason}已回到终端，输入 agentrix 可重试。', { reason: plain(reason) });
    if (live(id, s)) return say(id, s, text);
    const record = deps.store.findTerminal(id)?.record;
    if (deps.quitting || !record || record.primaryTerminalClosed || deps.sessions.has(id)) return;
    deps.disposeTerminal(id, { preserveNative: true, preserveCalls: true });
    deps.startupErrors.delete(id); returned.set(id, text);
    try { deps.startTerminal(id); }
    catch (failure) { returned.delete(id); deps.startupErrors.set(id, failure.message); }
    deps.broadcast();
  }

  // The pane's terminal gives way to the native session, which continues the conversation the pane saved and else starts a new
  // one (the router looks up no other for an SSH pane). The login stays up across the change, so the server asks for no second password.
  async function open(id, s, { agent, allowContinue }, automatic = false) {
    const release = s.terminal.holdLink?.();
    let failure = null;
    opening.add(id);
    try {
      deps.restorePlans.delete(id);
      const opened = await deps.nativeSessions.start(id, { agent, resume: true });
      if (opened && allowContinue?.() && deps.adapterOf(agent).nativePolicy?.canContinueInterrupted) {
        const clear = () => deps.store.setRestore(id, { interrupted: false });
        await deps.nativeSessions.continueInterrupted(id, opened.runtimeSessionId, clear, allowContinue).catch(deps.report);
      }
      // A conversation resumed on another CLI than the one the owner chose as lead moves to it at idle with a handoff, as a local one
      // does. A lead nobody chose moves none (`savedLeads`).
      const { project } = deps.store.findTerminal(id), seats = deps.routing?.seatsInfo?.(project.id), seat = seats?.leadAgent;
      if (seat && !seats.savedLeads?.[id] && seat !== agent) void deps.nativeSessions.reconcileLead?.(project.id, new Set([id]))?.catch(deps.report);
    } catch (error) { failure = error; } finally { opening.delete(id); }
    // The login is let go even when going back to a terminal fails. A sign-in the owner cancelled opens no terminal by itself: that
    // one would ask to sign in again. Every other failure leaves a terminal that says why.
    try { if (failure && !(automatic && failure.code === 'ssh_auth_cancelled')) back(id, s, failure); } finally { release?.(); }
  }

  async function enter(id, s, own, allowContinue) {
    try { await s.terminal.ready; }
    catch (error) {
      // The shell reports its exit before rejecting ready. Only its own pane should wait for the owner.
      if (error?.code === 'ssh_auth_cancelled' && deps.sessions.get(id) === s && !deps.quitting) {
        returned.delete(id);
        deps.nativeSessions?.setStartupBlocked?.(id, true);
      }
      return;
    }
    // The owner's own terminal, as it was when it opened, stays a terminal: only its cancelled sign-in is heard here.
    if (!live(id, s) || own) return;
    const told = returned.get(id);
    if (told) { returned.delete(id); return say(id, s, told); }
    if (deps.nativeSessions?.startupBlocked?.(id)) return;
    const { refusal } = target(deps, id);
    if (refusal) return say(id, s, refusal);
    const why = await unreachable(deps, s.terminal);
    if (!live(id, s) || deps.nativeSessions?.startupBlocked?.(id)) return;
    if (why) return say(id, s, stays(deps, why));
    // A paste being read and keys waiting for a cursor reply still belong to this terminal.
    if (s.ownerTyped || s.pastes?.size || s.gate?.pendingTyping) return say(id, s, stays(deps, t('你已经在用这个终端，没有自动切换。')));
    const choice = target(deps, id, allowContinue);
    if (choice.refusal) return say(id, s, choice.refusal);
    await open(id, s, choice, true);
  }

  // The owner typed `agentrix` or retried with the shell still open. An owner split stays a terminal while another pane remains.
  function openSshView(s) {
    const id = s.terminalId;
    if (opening.has(id)) return;
    const found = deps.store.findTerminal(id);
    if (!found) return;
    if (found.record.ownerShell) {
      if (deps.sessions.has(found.project.id) || !deps.store.promoteSoleSshTerminal(found.project)) {
        return void s.terminal.notice(t('这个分屏是你自己的终端，会一直是终端。要进入 Kapelo 版面，请在项目的主窗格里输入 agentrix。'));
      }
      deps.store.saveRestore();
      deps.broadcast();
    }
    const choice = target(deps, id);
    if (choice.refusal) return void s.terminal.notice(choice.refusal);
    void open(id, s, choice).catch(deps.report);
  }

  return {
    // A pane's new terminal: on to the view when the server reaches the outside network and the owner has typed nothing there.
    enterSshView: (id, s, own = false, allowContinue) => { void enter(id, s, own, allowContinue).catch(deps.report); },
    openSshView,
    // The window asks for the pane's terminal. Only a pane that waited for the owner takes that as `agentrix` typed: a start of the
    // window's own that reaches a terminal the startup restore just opened leaves it to the network look and to what the owner typed.
    ownerStartsTerminal(id) {
      const waited = deps.nativeSessions?.startupBlocked?.(id) === true;
      deps.nativeSessions?.setStartupBlocked?.(id, false);
      const s = deps.sessions.get(id);
      if (waited && !deps.quitting && s && s.status !== 'exited' && !s.nativeStructured && deps.store.findTerminal(id)?.project.kind === 'ssh') return openSshView(s);
      return deps.startTerminal(id);
    },
    sshViewOpening: id => opening.has(id),
  };
}

module.exports = { createSshView };
