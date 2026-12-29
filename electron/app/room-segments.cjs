const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const sameProvider = (a, b) => a?.agent === b?.agent && !!a?.providerSessionId && a.providerSessionId === b?.providerSessionId;
const sameSegment = (a, b) => !!a && !!b && (a.id === b.id && (!a.providerSessionId || !b.providerSessionId || sameProvider(a, b)) || sameProvider(a, b));
const keyOf = (projectId, terminalId) => JSON.stringify([projectId, terminalId]);
const combine = (a, b) => ({ ...b, id: a.id, conversation: a.conversation, historyStart: a.historyStart,
  providerSessionId: b.providerSessionId ?? a.providerSessionId, startedAt: a.startedAt ?? b.startedAt,
  seatId: a.seatId ?? b.seatId, seatName: a.seatName ?? b.seatName, seatNames: { ...b.seatNames, ...a.seatNames }, model: b.model ?? a.model });

function apply(room, { from, to, at, reason, recovering, clearHistory, selected }) {
  const active = room.active;
  if (recovering && sameSegment(active, from) && sameSegment(room.segments.at(-2), to)) {
    room.segments.pop();
    const original = room.segments.pop();
    room.segments.push({ ...combine(original, to), endedAt: null, reason: null });
    return;
  }
  if (!from && sameSegment(active, to)) {
    room.segments[room.segments.length - 1] = combine(active, to);
    return;
  }
  const conversation = active?.conversation ?? from?.id ?? to.id;
  const historyStart = active?.historyStart ?? conversation;
  if (active || from) {
    const retired = sameSegment(active, from) ? combine(active, from) : from ?? active;
    // Selecting an earlier segment can reorder the page. A switch belongs only to its original successor.
    if (active && !sameSegment(active, retired)) {
      room.segments[room.segments.length - 1] = { ...active, endedAt: retired.startedAt ?? at, reason: 'new-conversation', nextId: retired.id };
    } else if (active) room.segments.pop();
    room.segments.push({ ...retired, conversation, historyStart, endedAt: at, reason, nextId: to.id });
  }
  if (clearHistory && (!from || selected)) {
    const index = room.segments.findLastIndex(segment => sameProvider(segment, to) || selected && segment.id === to.id);
    if (index >= 0) {
      const [earlier] = room.segments.splice(index, 1);
      room.segments.push(combine(earlier, to));
      return;
    }
  }
  // Older observations split live mail and the roster at this seam but still allowed paging across it.
  const newChain = clearHistory ?? reason === 'new-conversation';
  room.segments.push({ ...to, conversation: newChain ? to.id : conversation, historyStart: clearHistory ? to.id : historyStart });
}

function createRoomSegments(userData, report) {
  const directory = path.join(userData, 'room-segments'), rooms = new Map();
  let directoryReady;
  function room(projectId, terminalId) {
    const key = keyOf(projectId, terminalId);
    if (rooms.has(key)) return rooms.get(key);
    const file = path.join(directory, createHash('sha256').update(key).digest('hex') + '.jsonl');
    const state = { file, terminalId, segments: [], latest: null, previousLatest: null, revision: 0, pending: [],
      get active() {
        const last = this.segments.at(-1);
        return last?.endedAt == null ? last : null;
      } };
    try {
      // Every append starts on a new line, so a torn last append cannot swallow a later valid one.
      const seen = new Set();
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry.version !== 1 || !entry.to?.id || seen.has(entry.operationId)) continue;
        seen.add(entry.operationId);
        apply(state, entry);
      }
    } catch (error) { if (error.code !== 'ENOENT') report?.(error); }
    rooms.set(key, state);
    return state;
  }

  function persist(state) {
    if (state.writing || !state.pending.length) return state.writing;
    directoryReady ||= fs.promises.mkdir(directory, { recursive: true, mode: 0o700 })
      .catch(error => { directoryReady = null; throw error; });
    state.writing = directoryReady.then(async () => {
      while (state.pending.length) {
        const count = state.pending.length;
        await fs.promises.appendFile(state.file, state.pending.join('') + '\n', { mode: 0o600 });
        state.pending.splice(0, count);
      }
    }).catch(error => { report?.(error); }).finally(() => { state.writing = null; });
    return state.writing;
  }

  function append(state, record) {
    apply(state, record);
    state.revision++;
    state.pending.push('\n' + JSON.stringify({ version: 1, operationId: randomUUID(), ...record }));
    void persist(state);
  }

  // The workspace can have saved the close just before an exit interrupted the journal append.
  function retireClosed(projectId, terminalId, record) {
    if (projectId !== terminalId || !record?.primaryTerminalClosed) return;
    const state = room(projectId, terminalId), { active } = state;
    if (active) {
      const at = Date.now(), reason = 'new-conversation';
      append(state, { to: { ...active, endedAt: at, reason }, at, reason });
    }
    return state;
  }

  function release(key, state) {
    state.latest = state.previousLatest = null;
    const drop = () => {
      if (rooms.get(key) === state && !state.pending.length && !state.writing) rooms.delete(key);
    };
    const flushing = persist(state);
    if (flushing) return flushing.finally(drop);
    drop();
  }

  return {
    room(projectId, terminalId, record) {
      return retireClosed(projectId, terminalId, record) ?? room(projectId, terminalId);
    },
    flush: () => Promise.all([...rooms.values()].map(persist)),
    forgetTerminal(terminalId, pane) {
      retireClosed(pane?.project.id, terminalId, pane?.record);
      for (const [key, state] of rooms) if (state.terminalId === terminalId) void release(key, state);
    },
    recoverClosed(projects) {
      return Promise.all(projects.map(project => {
        const state = retireClosed(project.id, project.id, project);
        if (state) return release(keyOf(project.id, project.id), state);
      }));
    },
    observe(projectId, terminalId, to, at, selected) {
      const state = room(projectId, terminalId), { active } = state;
      const reusingEmpty = !sameSegment(active, to) && !!active && !active.providerSessionId && !to.providerSessionId && active.agent === to.agent;
      const target = reusingEmpty ? { ...to, id: active.id } : to;
      if (sameSegment(active, target) && (!target.providerSessionId || active.providerSessionId === target.providerSessionId)
        && (!target.model || target.model === active.model) && (!target.seatId || active.seatId === target.seatId)) return;
      append(state, { to: target, at, reason: 'new-conversation', clearHistory: !!selected || !active });
      if (!sameSegment(active, target)) state.latest = state.previousLatest = null;
    },
    switched(projectId, terminalId, record, snapshot) {
      const state = room(projectId, terminalId);
      append(state, record);
      if (record.recovering) {
        state.latest = state.previousLatest;
        state.previousLatest = null;
      } else {
        state.previousLatest = state.latest;
        state.latest = { id: state.segments.at(-2).id, entries: snapshot };
      }
    },
  };
}

module.exports = { createRoomSegments, sameProvider };
