const { randomUUID } = require('node:crypto');

const PAIR_ASK_LIMIT = 3, ROUND_WAKE_LIMIT = 5;
const busy = run => ['running', 'waiting', 'starting'].includes(run.state);
const refused = reason => ({ ok: false, reason });

// The signed lead registry proves who started the asker. A role's request never supplies its origin, task, or turn.
function createRoomPeers({ scope, bindings, launch, recordAsk, readBudget, charge, cancelCharge, current }) {
  const pending = new Map(), waking = new Set(), recent = new Map();
  async function reserve(room, key, keys, wake) {
    const prior = pending.get(key) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(async () => {
      const stored = await readBudget(room, keys);
      const ids = field => new Set([...(stored[field] ?? []), ...[...recent].filter(([, item]) => item[field] === keys[field]).map(([id]) => id)]);
      if (ids('pair').size >= PAIR_ASK_LIMIT) return refused('pair_limit_contact_lead');
      if (wake && ids('round').size >= ROUND_WAKE_LIMIT) return refused('round_limit_contact_lead');
      const id = randomUUID();
      recent.set(id, { pair: keys.pair, ...(wake && { round: keys.round }) });
      return { ok: true, id };
    });
    pending.set(key, next);
    try { return await next; } finally { if (pending.get(key) === next) pending.delete(key); }
  }
  return async function ask(projectId, terminalId, fromId, input) {
    if (typeof input?.to !== 'string' || typeof input.question !== 'string' || !input.question.trim() || input.question.length > 3800
      || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(input.question)) return refused('invalid_question');
    const room = await scope(projectId, terminalId);
    const asker = room.runs.find(run => run.id === fromId && busy(run));
    if (!asker || !current(room)) return refused('room_unavailable');
    const bound = (await bindings(room)).find(run => run.id === fromId);
    const specified = room.runs.find(run => run.id === input.to);
    const role = room.roles.find(role => role.id === (specified?.seat ?? input.to));
    if (!role || role.id === room.leadSeat) return refused('unknown_role');
    if (role.id === asker.seat) return refused('self');
    const live = specified ?? room.runs.find(run => run.seat === role.id && busy(run));
    if (specified && !busy(specified)) return refused('not_running');
    const wake = !live;
    if (wake && !['lead', 'owner'].includes(bound?.origin) && !bound?.ownerMessageId) return refused('wake_origin_contact_lead');
    if (wake && role.presence?.state === 'offline') return { ok: false, reason: 'offline', offlineReason: role.presence.reason };
    const pane = JSON.stringify([projectId, terminalId]), seatKey = JSON.stringify([pane, role.id]);
    if (wake && waking.has(seatKey)) return refused('wake_in_progress');
    const rawTask = bound?.peerAsk?.taskId ?? asker.taskId ?? fromId;
    const task = typeof rawTask === 'string' && rawTask ? rawTask.slice(0, 160) : fromId;
    const turn = room.session?.activitySnapshot?.turnId ?? room.session?.cliStateMeta?.turnId ?? room.session?.activityInputAt ?? room.segmentId;
    const keys = { pair: JSON.stringify([pane, task, ...[asker.seat, role.id].sort()]), round: JSON.stringify([pane, room.segmentIds?.[0] ?? room.segmentId, turn]) };
    if (wake) waking.add(seatKey);
    let reserved, charged = false, started = false;
    try {
      reserved = await reserve(room, pane, keys, wake);
      if (!reserved.ok) return reserved;
      if (!current(room)) return refused('room_unavailable');
      await charge(room, reserved.id, recent.get(reserved.id));
      charged = true;
      let targetId = live?.id;
      if (wake) {
        const peerAsk = { id: reserved.id, runId: fromId, seat: asker.seat, taskId: task };
        const text = `[Agentrix] ${asker.seat} 问你（message_id=${peerAsk.id}）：\n${input.question}`;
        const result = await launch(room, role, { peerAsk, text, readOnly: true, previous: null });
        if (result.offline) return { ok: false, reason: 'offline', offlineReason: result.offline };
        if (!result.runId) return { ok: false, reason: 'wake_failed', detail: result.reason };
        targetId = result.runId;
        started = true;
        await recordAsk(room, { id: reserved.id, at: Date.now(), kind: 'role-ask', from: { runId: fromId, seat: asker.seat },
          to: { runId: targetId, seat: role.id }, text: input.question, woke: true }, asker, role);
      }
      started = true;
      return { ok: true, message_id: reserved.id, runId: targetId, seat: role.id, ...(wake && { woke: true }) };
    } finally {
      if (!started && reserved?.id) {
        if (charged) await cancelCharge(room, reserved.id);
        recent.delete(reserved.id);
      }
      if (recent.size > 1024) recent.delete(recent.keys().next().value);
      if (wake) waking.delete(seatKey);
    }
  };
}

module.exports = { createRoomPeers, PAIR_ASK_LIMIT, ROUND_WAKE_LIMIT };
