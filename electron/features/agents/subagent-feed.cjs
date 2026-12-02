const path = require('node:path');
const { TranscriptTail } = require('../../agent-actions.cjs');
const { ConversationLog, claudeConversation, codexConversation } = require('../../conversation.cjs');
const { containedFile, sessionHeader, findRolloutSession, sameDirectory } = require('../../session-files.cjs');
const { findClaudeSession } = require('../../claude-sessions.cjs');
const { adapterOf } = require('../cli-adapters/registry.cjs');

const ENTRY_LIMIT = 400, FINAL_LIMIT = 20, FINAL_TTL = 30 * 60000, PUSH_INTERVAL = 250;
const INPUT_FACTS = ['dispatch-input', 'intervention', 'withdrawn'];
const NO_FACTS = { read: async () => [] };
const time = value => Number.isFinite(value) && value >= 0 ? value : null;
const stateOf = call => call.done ? call.dispatch && !call.failure ? 'done' : 'reviewing' : call.preparing ? 'preparing' : 'running';
// The model a call is shown with. A dispatched worker that has not reported one ('unreported') shows the model the lead
// asked for, marked unconfirmed, or none; the placeholder itself stays in the records.
const shownModel = call => call.dispatch && call.model === 'unreported' ? { model: call.requestedModel ?? null, modelUnconfirmed: true } : { model: call.model };
const rootValue = value => typeof value === 'function' ? value() : value;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const ownsRecord = (call, record) => call.agent === 'Codex'
  ? record?.type !== 'session_meta' || record.payload?.id === call.sessionId && typeof record.payload.cwd === 'string' &&
    path.isAbsolute(record.payload.cwd) && sameDirectory(record.payload.cwd, call.cwd)
  : record?.sessionId == null || record.sessionId === call.sessionId;

function unavailableReason(call, local) {
  if (!local) return '远程项目暂不支持查看角色详情。';
  if (call.done) {
    if (call.failure?.reason === 'unconfirmed') return '角色未能启动，没有可查看的对话记录。';
    if (call.failure) return '角色已异常结束，没有可查看的对话记录。';
    return '角色已结束，没有可查看的对话记录。';
  }
  if (call.dispatch && !adapterOf(call.sourceAgent)?.transcript) return '当前角色的 CLI 暂不支持查看实时对话详情。';
  if (call.starting || call.dispatch && !call.sessionId) return '角色正在启动，暂时还没有对话记录。';
  return '暂时读不到这个角色的对话记录，可能尚未生成或已不可访问。';
}
const unavailableError = (call, local) => Object.assign(new Error(unavailableReason(call, local)), { code: 'unavailable' });

// Logs stay separate from the parent conversation. Task records share its existing tail; dispatches
// get their own read-only tail, bound to a registered call and the terminal's explicitly supplied CLI root.
class SubagentFeeds {
  // `facts` reads dispatched runs' input facts from main's run-fact binding (the project record behind a cache).
  constructor({ changed = () => {}, retired = () => {}, read = async () => {}, plannerOf = () => null, local = true, codexHome = null, claudeHome = null,
    facts = NO_FACTS, terminalId = null, now = Date.now } = {}) {
    Object.assign(this, { changed, retired, read, plannerOf, local, codexHome, claudeHome, facts, terminalId, now });
    this.entries = new Map(); this.notifications = new Set();
  }
  track(call) {
    const home = this.local && call.dispatch && adapterOf(call.sourceAgent)?.transcript
      ? rootValue(call.agent === 'Codex' ? this.codexHome : this.claudeHome) : null;
    const entry = { call, home, revision: 0, sentAt: -Infinity, dirty: true, replies: new Map(), inputs: new Map(), inputAliases: new Map(), ownerInputs: new Set(), ownerMessages: new Map(), bundles: new Map() };
    // Keep one extra entry to detect truncation without retaining an unbounded set of message identities.
    entry.log = new ConversationLog(() => { entry.dirty = true; }, ENTRY_LIMIT + 1);
    this.entries.set(call.id, entry);
    this.update(call);
  }
  owned(call) {
    const entry = this.entries.get(call.id);
    return entry?.call === call ? entry : null;
  }
  resetLog(call, partial) {
    const entry = this.owned(call);
    if (!entry) return;
    entry.log.reset(); entry.log.cwd = call.cwd || null;
    entry.partial = partial; entry.omitted = partial; entry.replies.clear(); entry.usageUnknown = false; entry.dirty = true;
  }
  consume(call, record) {
    const entry = this.owned(call);
    if (!entry) return;
    if (call.agent === 'Codex') {
      codexConversation(entry.log, record, call.cwd);
      const payload = record.payload, item = payload?.item || payload;
      if (record.type === 'event_msg' && (payload?.type === 'user_message' || payload?.type === 'item_completed' && item?.type === 'UserMessage')) {
        const inputId = item.clientId || item.client_id || item.clientUserMessageId;
        const shown = entry.log.codexUser?.id;
        if (shown && typeof inputId === 'string') {
          entry.inputAliases.set(shown, `u:${inputId}`);
          if (entry.inputAliases.size > ENTRY_LIMIT + 1) entry.inputAliases.delete(entry.inputAliases.keys().next().value);
        }
      }
      return;
    }
    const own = call.dispatch ? record : { ...record, isSidechain: false };
    claudeConversation(entry.log, own, call.cwd);
    if (call.startedAt !== null && Date.parse(own.timestamp) < call.startedAt) return;
    if (own.type !== 'assistant' || own.message?.model === '<synthetic>') return;
    const usage = own.message?.usage;
    const id = own.message?.id || own.uuid;
    if (entry.usageUnknown || !usage && (!id || entry.replies.has(id))) return;
    if (!id || entry.replies.size >= 4096 && !entry.replies.has(id)) { entry.usageUnknown = true; entry.replies.clear(); return; }
    const input = count(usage?.input_tokens), output = count(usage?.output_tokens);
    const cached = usage ? count(usage.cache_read_input_tokens ?? 0) : null, written = usage ? count(usage.cache_creation_input_tokens ?? 0) : null;
    entry.replies.set(id, { input: input === null || cached === null || written === null ? null : input + cached + written, cached, output });
  }
  totals(call) {
    const entry = this.owned(call), result = { inputTokens: null, cachedTokens: null, totalOutputTokens: null };
    if (!entry || call.startedAt === null || entry.partial || entry.usageUnknown || !entry.replies.size) return result;
    for (const [key, name] of [['inputTokens', 'input'], ['cachedTokens', 'cached'], ['totalOutputTokens', 'output']]) {
      const values = [...entry.replies.values()].map(value => value[name]);
      if (values.every(value => value !== null)) result[key] = count(values.reduce((sum, value) => sum + value, 0));
    }
    return result;
  }
  noteInput(call, fact) {
    const entry = this.owned(call);
    if (!entry || !['owner', 'planner'].includes(fact.origin) || typeof fact.id !== 'string' || fact.id.length > 160
      || typeof fact.entryId !== 'string' || !fact.entryId.startsWith('u:') || fact.entryId.length > 200
      || fact.inputId != null && (typeof fact.inputId !== 'string' || fact.inputId.length > 160)
      || fact.ownerMessageIds != null && (!Array.isArray(fact.ownerMessageIds) || fact.ownerMessageIds.length > 32 || fact.ownerMessageIds.some(id => typeof id !== 'string' || !/^[\w-]{1,160}$/.test(id)))) return false;
    const owned = fact.ownerMessageIds?.length ? fact.ownerMessageIds : fact.inputId ? [fact.inputId] : [];
    // Only main's admitted owner channel proves "you"; a helper's origin word alone cannot.
    const admitted = owned.length > 0 && owned.every(id => entry.ownerInputs.has(`${fact.id}:${id}`));
    const wrapped = admitted && fact.ownerMessageIds?.length && !fact.ownerMessageIds.includes(fact.inputId);
    const owner = fact.origin === 'owner' && admitted && !wrapped;
    const bundle = wrapped ? owned.map(id => `${fact.id}:${id}`) : null;
    const bundleChanged = bundle && JSON.stringify(entry.bundles.get(fact.entryId)) !== JSON.stringify(bundle);
    const planner = fact.id === call.key ? call.planner : this.plannerOf(fact.id);
    const sender = owner ? { kind: 'owner' } : planner || { kind: 'planner', agent: null, model: null };
    const keys = [fact.entryId, ...(fact.inputId ? [`u:${fact.inputId}`] : [])];
    for (const key of keys) {
      if (entry.inputs.get(key)?.kind === 'owner' && !owner) return false;
      if (entry.inputs.size >= 4096 && !entry.inputs.has(key)) return false;
    }
    if (!bundleChanged && keys.every(key => JSON.stringify(entry.inputs.get(key)) === JSON.stringify(sender))) return true;
    if (bundle) entry.bundles.set(fact.entryId, bundle);
    for (const key of keys) entry.inputs.set(key, sender);
    if (fact.inputId) entry.inputAliases.set(fact.entryId, `u:${fact.inputId}`);
    entry.dirty = true; this.update(call); return true;
  }
  ownerInput(call, messageId, runId = call.key, message) {
    const entry = this.owned(call);
    if (!entry || typeof messageId !== 'string' || !/^[\w-]{1,160}$/.test(messageId)) return;
    const key = `${runId}:${messageId}`;
    if (entry.ownerInputs.size >= 2000 && !entry.ownerInputs.has(key)) return;
    const words = typeof message?.text === 'string' && message.text.length > 0 && message.text.length <= 4000 && Number.isSafeInteger(message.at) && message.at >= 0 ? message : null;
    if (entry.ownerInputs.has(key) && (!words || entry.ownerMessages.has(key))) return;
    if (words) entry.ownerMessages.set(key, { id: `u:${messageId}`, clientMessageId: messageId, role: 'user', text: words.text, original: words.text, at: words.at, sender: { kind: 'owner' } });
    entry.ownerInputs.add(`${runId}:${messageId}`);
    entry.inputs.set(`u:${messageId}`, { kind: 'owner' }); entry.dirty = true; this.update(call);
  }
  async readInputs(call) {
    // A helper records identifiers and channel origins, never message text. Resume reads the same facts.
    const entry = this.owned(call);
    if (!entry || !call.cwd || !call.sessionId) return;
    // A transcript can prove the message ID even when an old control has no surviving session link.
    const messageIds = [...new Set(entry.log.list.filter(item => item.role === 'user')
      .flatMap(item => [item.id, entry.inputAliases.get(item.id)]).filter(id => id?.startsWith('u:')).map(id => id.slice(2)))];
    let facts;
    try { facts = await this.facts.read(this.terminalId, call.cwd, { runId: call.key, sessionId: call.sessionId, messageIds, types: INPUT_FACTS }); }
    catch { return; }
    if (this.owned(call) !== entry || !Array.isArray(facts)) return;
    const withdrawn = new Set(facts.filter(fact => fact?.type === 'withdrawn').map(fact => `${fact.id}:${fact.messageId}`));
    for (const fact of facts) {
      if (fact?.type === 'intervention' && !withdrawn.has(`${fact.id}:${fact.messageId}`)) this.ownerInput(call, fact.messageId, fact.id, fact);
    }
    for (const fact of facts) {
      if (fact?.type === 'dispatch-input' && fact.sessionId === call.sessionId) this.noteInput(call, fact);
    }
  }
  update(call, readable = call.viewable || false) {
    const entry = this.owned(call);
    if (!entry) return;
    entry.everReadable ||= readable;
    call.viewable = this.local && (readable || entry.completedAt != null && entry.everReadable);
    const header = { id: call.id, agent: call.agent, ...shownModel(call), effort: call.effort ?? null, fast: call.fast ?? null,
      title: call.title, role: call.role, state: stateOf(call), failure: call.failure || null,
      startedAt: time(call.startedAt), endedAt: time(call.finishedAt), rate: call.rate ? { ...call.rate } : null,
      ...(call.awaiting && !call.done ? { awaiting: call.awaiting } : {}) };
    const signature = JSON.stringify([header, call.viewable]);
    if (!entry.dirty && entry.signature === signature) return;
    entry.signature = signature; entry.dirty = false; entry.revision++;
    entry.omitted ||= entry.log.list.length > ENTRY_LIMIT;
    const raw = entry.log.snapshot(), present = new Set(raw.map(item => item.id));
    const ownerMessages = new Map();
    for (const [bundleId, ids] of entry.bundles) if (present.has(bundleId)) for (const id of ids) {
      const owner = entry.ownerMessages.get(id);
      if (owner && !present.has(owner.id)) ownerMessages.set(owner.id, owner);
    }
    const combined = [...raw];
    for (const owner of [...ownerMessages.values()].sort((a, b) => a.at - b.at)) {
      const index = combined.findIndex(item => item.at > owner.at);
      combined.splice(index < 0 ? combined.length : index, 0, owner);
    }
    entry.omitted ||= combined.length > ENTRY_LIMIT;
    const entries = combined.slice(-ENTRY_LIMIT).map(item => {
      if (item.role !== 'user') return item;
      if (item.sender?.kind === 'owner') return item;
      const exact = entry.inputs.get(item.id), alias = entry.inputs.get(entry.inputAliases.get(item.id));
      const sender = alias?.kind === 'owner' ? alias : exact || alias
        || (call.startedAt != null && item.at >= call.startedAt ? call.planner : null) || { kind: 'planner', agent: null, model: null };
      return { ...item, sender, ...(sender.kind === 'owner' ? { clientMessageId: (entry.inputAliases.get(item.id) || item.id).slice(2) } : {}) };
    });
    if (entry.omitted && entries.length) entries[0] = { ...entries[0], omitted: true };
    entry.snapshot = { ...header, entries, revision: entry.revision };
    this.notify(entry);
  }
  notify(entry) {
    if (entry.timer) return;
    const remaining = PUSH_INTERVAL - (this.now() - entry.sentAt);
    if (remaining > 0) {
      this.notifications.add(entry);
      entry.timer = setTimeout(() => { this.notifications.delete(entry); entry.timer = null; this.send(entry); }, remaining);
      entry.timer.unref?.();
    } else this.send(entry);
  }
  send(entry) {
    entry.sentAt = this.now();
    try { this.changed({ callId: entry.call.id, revision: entry.revision }); } catch {}
  }
  finish(call) {
    const entry = this.owned(call);
    if (!entry || entry.completedAt != null) return;
    entry.completedAt = call.completedAt ?? this.now();
    this.update(call);
    this.prune();
  }
  retire(entry, updateActivity = true) {
    clearTimeout(entry.timer); entry.timer = null; this.notifications.delete(entry);
    this.entries.delete(entry.call.id); entry.call.viewable = false; entry.call.feedExpired = true;
    entry.revision++; this.notify(entry);
    if (updateActivity) this.retired();
  }
  prune() {
    clearTimeout(this.expiry); this.expiry = null;
    const completed = [...this.entries.values()].filter(entry => entry.completedAt != null).sort((a, b) => a.completedAt - b.completedAt);
    while (completed.length && (completed.length > FINAL_LIMIT || this.now() - completed[0].completedAt >= FINAL_TTL)) this.retire(completed.shift());
    if (completed.length) {
      this.expiry = setTimeout(() => this.prune(), Math.max(1, completed[0].completedAt + FINAL_TTL - this.now()));
      this.expiry.unref?.();
    }
  }
  reset(keep = null) {
    for (const entry of this.entries.values()) {
      if (keep && (keep.has(entry.call) || entry.completedAt != null)) continue;
      // The reset's caller replaces activity state; open splits still need the retirement revision.
      this.retire(entry, false);
    }
    this.prune();
  }
  async get(id) {
    this.prune();
    const entry = this.entries.get(id);
    if (!entry) throw new Error('gone');
    if (!this.local) throw unavailableError(entry.call, false);
    if (entry.completedAt == null) await this.read(entry.call);
    if (this.entries.get(id) !== entry) throw new Error('gone');
    if (!entry.call.viewable) throw unavailableError(entry.call, true);
    return structuredClone(entry.snapshot);
  }
  async location(call) {
    if (!this.local || !call.dispatch || !call.cwd || !/^[\w-]{1,160}$/.test(call.sessionId || '')) return null;
    if (!adapterOf(call.sourceAgent)?.transcript) return null;
    const entry = this.owned(call);
    if (!entry) return null;
    entry.home ||= rootValue(call.agent === 'Codex' ? this.codexHome : this.claudeHome);
    const home = entry.home;
    if (!home || !path.isAbsolute(home)) return null;
    if (entry.location && await containedFile(entry.location.root, entry.location.filename)) return entry.location;
    if (call.agent === 'Codex') {
      const root = path.join(home, 'sessions'), filename = await findRolloutSession(root, call.sessionId, call.cwd);
      return entry.location = filename ? { root, filename } : null;
    }
    if (!path.isAbsolute(call.cwd)) return null;
    const filename = await findClaudeSession(call.cwd, call.sessionId, home, { strict: true });
    return entry.location = filename ? { root: path.join(home, 'projects'), filename } : null;
  }
  async readDispatch(call) {
    const entry = this.owned(call);
    if (!entry || !this.local || entry.completedAt != null) return;
    let readable = false;
    try {
      const location = await this.location(call);
      if (!location || this.entries.get(call.id) !== entry) return;
      if (entry.reader?.filename !== location.filename) {
        entry.reader = new TranscriptTail(location.filename, { onReset: async (partial, file) => {
          if (!await containedFile(location.root, location.filename, { file })) throw new Error('unavailable');
          const first = await sessionHeader(file);
          if (call.agent === 'Codex' && first?.type !== 'session_meta' || !ownsRecord(call, first)) throw new Error('unavailable');
          this.resetLog(call, partial);
        } });
      }
      readable = await entry.reader.read(record => {
        if (this.entries.get(call.id) !== entry) return;
        if (!ownsRecord(call, record)) throw new Error('unavailable');
        this.consume(call, record);
      });
      await this.readInputs(call);
    } catch { readable = false; entry.reader = null; entry.location = null; }
    finally {
      if (this.entries.get(call.id) === entry) {
        this.update(call, !!readable);
        call.feedDrained = !readable || entry.reader.offset >= entry.reader.fileSize;
        if (call.done && call.feedDrained) this.finish(call);
      }
    }
  }
}

module.exports = { SubagentFeeds, stateOf, shownModel, time, rootValue, ENTRY_LIMIT, FINAL_LIMIT, FINAL_TTL, PUSH_INTERVAL };
