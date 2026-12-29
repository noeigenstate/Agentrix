const { exact, id, assert, assertMessage, validShown, validSwitchAnswer, validModeAnswer, validHandoff, validHistoryPageRequest } = require('./validate.cjs');
const { CODEX_PERMISSIONS } = require('../../codex-permissions.cjs');
const { routingOwned, routingPatch } = require('../agents/agent-command.cjs');
const { adapterOf } = require('../cli-adapters/registry.cjs');
const { canLead } = require('../cli-adapters/capabilities.mjs');
function registerIpc({ handle, listen, router, settings, claude, remoteModels }) {
  const binding = (terminalId, runtimeSessionId) => assert(id(terminalId) && id(runtimeSessionId));
  if (listen) listen('native:warm', terminalId => { if (id(terminalId)) void router.warm?.(terminalId); });
  // A native card's message box: whether it holds a draft and whether the owner is in it. The last box entered alone gives the focus up.
  let entered = null;
  handle('native:composer', (terminalId, state) => {
    assert(id(terminalId) && exact(state, ['draft', 'focused']) && typeof state.draft === 'boolean' && typeof state.focused === 'boolean');
    router.draftChanged(terminalId, state.draft);
    if (state.focused === (entered === terminalId)) return;
    entered = state.focused ? terminalId : null;
    router.focusChanged(entered);
  });
  handle('native:start', (terminalId, options) => {
    assert(id(terminalId) && exact(options, ['agent', 'resume']) && canLead(adapterOf(options.agent)?.manifest)
      && (options.resume === undefined || typeof options.resume === 'boolean'));
    return router.start(terminalId, options);
  });
  handle('native:resume', (terminalId, options) => {
    const adapter = adapterOf(options?.agent);
    assert(id(terminalId) && exact(options, ['agent', 'sessionId']) && canLead(adapter?.manifest)
      && (options.sessionId === undefined || adapter.nativePolicy.historyList && typeof options.sessionId === 'string'
        && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(options.sessionId)));
    return router.start(terminalId, { ...options, resume: true, ...(options.sessionId === undefined && { join: true }) });
  });
  // A refusal of the earlier conversations keeps its code: preload unwraps it, as it does the one of native:run-options.
  const historyAnswer = answer => answer.catch(error => ({ ok: false, code: error.code ?? 'history_failed', error: error.message }));
  // options: none for the folder's own list, or the session the earlier conversations of the pane are asked for, with the cursor of a page before.
  handle('native:history', (terminalId, agent, options) => {
    if (options === undefined) {
      assert(id(terminalId) && adapterOf(agent)?.nativePolicy.historyList);
      return router.history(terminalId, { agent, list: true });
    }
    assert(exact(options, ['runtimeSessionId', 'cursor']) && (options.cursor === undefined || id(options.cursor)) && canLead(adapterOf(agent)?.manifest));
    binding(terminalId, options.runtimeSessionId);
    return historyAnswer(router.earlierHistory(terminalId, agent, options));
  });
  handle('native:open-history', (terminalId, runtimeSessionId, threadId) => {
    binding(terminalId, runtimeSessionId); assert(id(threadId));
    return historyAnswer(router.openHistory(terminalId, runtimeSessionId, threadId));
  });
  handle('native:open-previous', (terminalId, changeId) => {
    assert(id(terminalId) && Number.isSafeInteger(changeId) && changeId > 0);
    return router.openPrevious(terminalId, changeId);
  });
  if (remoteModels) handle('native:remote-models', (terminalId, agent) => {
    const models = adapterOf(agent)?.manifest.models;
    assert(id(terminalId) && (models?.remoteCatalog || models?.sshRoutingCatalog));
    return remoteModels(terminalId, agent);
  });
  handle('native:send', (terminalId, runtimeSessionId, clientMessageId, value, images, shown) => {
    binding(terminalId, runtimeSessionId);
    assert(id(clientMessageId) && (shown === undefined || validShown(shown))); assertMessage(value, images);
    return router.send(terminalId, runtimeSessionId, { clientMessageId, text: value, images, ...(shown && { shown }) }, 'owner');
  });
  // options: none for a plain stop that empties the queue, { keepQueue } to stop only the current turn, or { takeBack } to stop nothing and
  // give one message back that waits for a change.
  handle('native:interrupt', (terminalId, runtimeSessionId, options) => {
    binding(terminalId, runtimeSessionId);
    assert(options === undefined || exact(options, ['keepQueue']) && (options.keepQueue === undefined || typeof options.keepQueue === 'boolean')
      || exact(options, ['takeBack']) && id(options.takeBack));
    return router.interrupt(terminalId, runtimeSessionId, options);
  });
  handle('native:stop', (terminalId, runtimeSessionId) => { binding(terminalId, runtimeSessionId); return router.stop(terminalId, runtimeSessionId); });
  handle('native:answer', (terminalId, runtimeSessionId, requestId, answer) => {
    binding(terminalId, runtimeSessionId);
    assert(id(requestId) && (validSwitchAnswer(answer) || validModeAnswer(answer) || validHandoff(answer)
      || exact(answer, ['decision']) && ['allow', 'deny'].includes(answer.decision)
      || exact(answer, ['answers']) && exact(answer.answers, Object.keys(answer.answers || {})) && JSON.stringify(answer).length <= 65536
        && Object.values(answer.answers).every(value => typeof value === 'string' || Array.isArray(value) && value.every(part => typeof part === 'string'))));
    if (answer.switch) assert(requestId === answer.switch.requestId);
    if (answer.mode) assert(requestId === answer.mode.requestId);
    if (answer.handoff) assert(requestId === `handoff-${answer.handoff.changeId}`);
    return router.answer(terminalId, runtimeSessionId, requestId, answer);
  });
  handle('native:snapshot', terminalId => { assert(id(terminalId)); return router.snapshot(terminalId); });
  handle('native:history-page', (terminalId, runtimeSessionId, request) => {
    binding(terminalId, runtimeSessionId);
    assert(validHistoryPageRequest(request));
    return router.historyPage(terminalId, runtimeSessionId, request);
  });
  handle('native:commands', (...args) => { assert(args.length === 2); binding(...args); return router.commands(...args); });
  handle('native:run-options', (terminalId, runtimeSessionId, patch) => {
    binding(terminalId, runtimeSessionId);
    if (patch && typeof patch === 'object' && routingPatch(patch)) {
      const error = routingOwned();
      // The shared IPC adapter wraps success values. Preload unwraps this typed refusal.
      return { ok: false, code: error.code, error: error.message };
    }
    assert(exact(patch, ['permissions']) && (patch.permissions === undefined || CODEX_PERMISSIONS.includes(patch.permissions)));
    return router.runOptions(terminalId, runtimeSessionId, patch);
  });
  // options: none for a first request, or { stopMembers } once the owner said to stop the members at work.
  handle('native:new-conversation', async (terminalId, runtimeSessionId, options) => {
    binding(terminalId, runtimeSessionId);
    assert(options === undefined || exact(options, ['stopMembers']) && (options.stopMembers === undefined || typeof options.stopMembers === 'boolean'));
    try { return await router.newConversation(terminalId, runtimeSessionId, { stopMembers: options?.stopMembers === true }); }
    catch (error) {
      if (error.code !== 'members-working') throw error;
      // Preload unwraps this typed refusal, as it does the one of native:run-options.
      return { ok: false, code: error.code, count: error.count, error: error.message };
    }
  });
  handle('native:shell', (terminalId, runtimeSessionId, clientMessageId, command) => {
    binding(terminalId, runtimeSessionId); assert(id(clientMessageId) && command); assertMessage(command); assert(command === command.trim());
    return router.shell(terminalId, runtimeSessionId, clientMessageId, command);
  });
  handle('native:settings-get', () => settings.get());
  handle('native:settings-set', patch => settings.set(patch));
  handle('native:key-save', key => router.keySave(key));
  handle('native:key-clear', () => router.keyClear());
  handle('native:key-status', () => claude.credentials.status());
  handle('native:usage', projectId => { assert(projectId === undefined || id(projectId)); return router.usage(projectId); });
  handle('native:test-connection', (...args) => { assert(args.length <= 1 && (args[0] === undefined || id(args[0]))); return router.testConnection(args[0]); });
}
module.exports = { registerIpc };
