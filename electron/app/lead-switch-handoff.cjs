const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { adapterOf } = require('../features/cli-adapters/registry.cjs');

const exec = promisify(execFile);
async function execGit(args, cwd) {
  const { stdout } = await exec('git', args, { cwd, timeout: 3000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  return stdout;
}

async function repositoryState(cwd, runGit = execGit) {
  const git = args => Promise.resolve().then(() => runGit(args, cwd)).catch(() => null);
  const [branch, head, status, ahead] = await Promise.all([
    git(['symbolic-ref', '--quiet', '--short', 'HEAD']), git(['rev-parse', '--verify', 'HEAD']),
    git(['status', '--porcelain=v1', '-z', '--untracked-files=all']), git(['rev-list', '--count', '@{upstream}..HEAD']),
  ]);
  if (status === null && head === null) return null;
  let uncommitted = null;
  const files = [];
  if (status !== null) {
    uncommitted = 0;
    const entries = status.split('\0');
    for (let index = 0; entries[index]; index++) {
      const entry = entries[index], previous = /[RC]/.test(entry.slice(0, 2)) ? entries[++index] : null;
      uncommitted++;
      if (files.length < 40) files.push(entry.slice(0, 2).trim() + ' ' + (previous ? previous + ' -> ' : '') + entry.slice(3));
    }
  }
  const unpushed = ahead ?? (head && await git(['rev-list', '--count', 'HEAD', '--not', '--remotes']));
  return { branch: branch?.trim() || (head ? 'detached HEAD' : null), head: head?.trim(), uncommitted, files, unpushed: unpushed?.trim() };
}

const unavailable = noteMissingReason => ({ noteMissingReason });
const exitReason = 'the previous CLI disconnected or exited';
function reasonOf(status) {
  if (/credit|quota|rate.?limit|usage.?limit|insufficient/i.test(status || '')) return 'the previous CLI reached a usage or spending limit';
  return 'the previous CLI could not finish the handoff request';
}

function submitTerminal(host, pending) {
  const input = host.submissions;
  const provider = pending.providerSessionId || host.cliProviderId || host.claudeSessionId;
  if (!provider || !host.cliActive || !adapterOf(host.agent)?.terminal?.hookSession || host.cliState?.state !== 'idle' || host.needsInput
    || input?.hasText || input?.history || input?.pasting || host.promptQueue?.list().some(item => item.state === 'queued')) return false;
  // The request has its own system provenance. Keep it out of the owner input tracker.
  pending.providerSessionId = provider;
  const activity = { at: pending.at, provider, prompt: pending.prompt, ownerAt: host.activityInputAt, revision: host.cliState.revision };
  host.leadHandoffActivity = activity;
  try {
    host.approval?.invalidate();
    host.terminal.write(`\x1b[200~${pending.prompt}\x1b[201~\r`);
  } catch (error) {
    if (host.leadHandoffActivity === activity) delete host.leadHandoffActivity;
    throw error;
  }
  return true;
}

function createLeadNotes({ getNativeSessions, noteTimeoutMs = 120_000 }) {
  const requests = new Map();
  function request(session, host, prompt, { signal, current, skipNote, noteRequested }) {
    if (signal?.aborted || !current()) return Promise.resolve(unavailable('the routing changed before the request was sent'));
    const { terminalId, providerSessionId, runtimeSessionId } = session.spec;
    const pending = { host, prompt, messageId: randomUUID(), at: Date.now(), providerSessionId, runtimeSessionId, parts: new Map() };
    const result = Promise.withResolvers();
    let timer;
    function yieldRequest() {
      clearTimeout(timer);
      skipNote?.removeEventListener('abort', yieldRequest);
      result.resolve({ collect });
    }
    function collect(allowPartial) {
      const early = 'the owner chose to switch while the previous lead was writing';
      if (pending.outcome?.note) return allowPartial ? { ...pending.outcome, noteIncompleteReason: early } : pending.outcome;
      const partial = allowPartial && partialNote(pending);
      const value = partial ? { note: partial, noteIncompleteReason: early }
        : pending.outcome ?? unavailable('the previous CLI returned no completed handoff note before the switch');
      finish(value);
      return value;
    }
    function finish(value) {
      pending.outcome = value;
      signal?.removeEventListener('abort', abort);
      if (requests.get(terminalId) === pending) requests.delete(terminalId);
      yieldRequest();
    }
    const abort = () => finish(unavailable('the previous conversation closed'));
    timer = setTimeout(yieldRequest, noteTimeoutMs);
    pending.finish = finish;
    requests.set(terminalId, pending);
    signal?.addEventListener('abort', abort, { once: true });
    skipNote?.addEventListener('abort', yieldRequest, { once: true });
    try {
      if (host.nativeStructured) {
        const sent = getNativeSessions()?.send(terminalId, runtimeSessionId, { clientMessageId: pending.messageId, text: prompt }, 'switch-handoff');
        if (!sent) finish(unavailable('the previous CLI is unavailable'));
        else Promise.resolve(sent).then(receipt => {
          if (receipt?.status === 'rejected') finish(unavailable(reasonOf(receipt.reason)));
        }, error => finish(unavailable(reasonOf(error.code || error.message))));
      } else if (!submitTerminal(host, pending)) finish(unavailable('the previous terminal was no longer ready for the request'));
    } catch { finish(unavailable('the previous CLI could not receive the request')); }
    if (!pending.outcome) noteRequested?.();
    if (skipNote?.aborted) yieldRequest();
    return result.promise;
  }

  function partialNote(pending) {
    if (pending.host.nativeStructured) return [...pending.parts.values()].join('\n\n').trim();
    if (!pending.inputSeen) return '';
    const result = [];
    for (const entry of pending.host.conversation?.list || []) {
      if (entry.at < pending.at) continue;
      if (entry.role === 'user' && (entry.original || entry.text) !== pending.prompt) break;
      if (entry.role === 'assistant') result.push(entry.original || entry.text);
    }
    return [...new Set(result)].join('\n\n').trim();
  }

  function observeEvent(id, { type, replay, runtimeSessionId, providerSessionId, turnId, itemId, payload }) {
    const pending = requests.get(id);
    if (!pending?.host.nativeStructured || replay || pending.runtimeSessionId !== runtimeSessionId) return;
    if (type === 'turn.started' && payload.clientMessageId === pending.messageId) {
      pending.turnId = turnId;
      pending.providerSessionId = providerSessionId || pending.providerSessionId;
    }
    if (type === 'session.state' && ['disconnected', 'failed', 'stopped'].includes(payload.state)) pending.finish(unavailable(exitReason));
    if (!pending.turnId || pending.turnId !== turnId) return;
    if (type === 'item.upsert' && payload.kind === 'agent-message' && typeof payload.content?.text === 'string') {
      pending.parts.set(itemId, payload.content.text.slice(0, 32 * 1024));
    }
    if (type === 'item.delta' && payload.channel === 'text' && typeof payload.text === 'string') {
      pending.parts.set(itemId, ((pending.parts.get(itemId) || '') + payload.text).slice(0, 32 * 1024));
    }
    if (type === 'turn.completed' && payload.status !== 'completed') {
      pending.finish(unavailable(reasonOf(payload.terminalReason || payload.message || payload.error?.code)));
    }
  }

  function observeRound(entries) {
    for (const entry of entries) {
      const pending = requests.get(entry.metadata?.terminalId);
      if (!pending || pending.providerSessionId && entry.provider_session_id !== pending.providerSessionId) continue;
      if (!pending.host.nativeStructured && entry.speaker_kind === 'system' && entry.metadata?.leadHandoff === true
        && entry.occurred_at >= pending.at - 500 && pending.prompt.startsWith(entry.body)) {
        pending.inputSeen = true;
        pending.turnId ||= entry.turn_id;
      }
      if (entry.kind !== 'orchestrator_reply' || (pending.turnId ? pending.turnId !== entry.turn_id
        : !pending.inputSeen || entry.occurred_at < pending.at)) continue;
      const { status, possiblyIncomplete } = entry.metadata;
      if (!pending.host.nativeStructured && status === 'completed') settleTerminalNote(pending);
      const note = status === 'completed' && entry.body.trim() ? { note: entry.body,
        ...(possiblyIncomplete && { noteIncompleteReason: 'only part of the previous lead’s reply was available' }) } : null;
      pending.finish(note ?? unavailable(status === 'completed' ? 'the previous CLI returned an empty note' : reasonOf(status)));
    }
  }
  function settleTerminalNote(pending) {
    const activity = pending.host.leadHandoffActivity;
    if (activity?.at !== pending.at || activity.provider !== pending.providerSessionId) return;
    activity.settled = true;
    pending.host.observeNativeSwitch?.();
  }
  function terminalExited(host) {
    const pending = requests.get(host.terminalId);
    if (pending?.host === host) pending.finish(unavailable(exitReason));
  }
  function observeTerminal(host, snapshot) {
    const pending = requests.get(host.terminalId);
    if (pending?.host !== host || host.nativeStructured || !pending.inputSeen || snapshot.state !== 'interrupted'
      || snapshot.updatedAt < pending.at || snapshot.threadId !== pending.providerSessionId) return;
    settleTerminalNote(pending);
    pending.finish(unavailable(reasonOf(snapshot.reason)));
  }
  return { request, observeEvent, observeRound, observeTerminal, terminalExited };
}

module.exports = { repositoryState, createLeadNotes };
