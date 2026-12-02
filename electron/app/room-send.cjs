const { randomUUID } = require('node:crypto');
const { validImages } = require('../features/native-session/validate.cjs');
const { workerOf } = require('../features/cli-adapters/workers.cjs');

const token = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value);
const active = run => ['starting', 'running', 'waiting'].includes(run.state);
const roleRuns = (runs, seat) => runs.filter(run => run.seat === seat).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
function targetRun(runs, target) {
  if (target.runId) return runs.find(run => run.id === target.runId);
  const candidates = roleRuns(runs, target.seat);
  return candidates.find(active) ?? candidates[0];
}
const failed = (target, reason, runId = null) => ({ target, runId, status: 'failed', reason });

function ownerText(messageId, text) {
  return `[Agentrix] 主人 @你（message_id=${messageId}）：\n${text}\n\n请用 reply_owner 回答后继续手上的工作。`;
}

// withLead: the owner marked the lead as well and the lead got the same words its own way, so the record is of one message to all of them.
function checkSend({ text, images = [], targets, withLead } = {}) {
  if (typeof text !== 'string' || text.length > 3800 || !validImages(images)
    || images.reduce((size, image) => size + image.length, 0) > 12 * 1024 * 1024 || !text.trim() && !images.length) {
    throw new Error('请输入消息。发给角色的文字最多 3800 字，附件最多 8 张。');
  }
  if (!Array.isArray(targets) || targets.length < 1 || targets.some(target => !target || typeof target !== 'object'
    || Object.keys(target).length !== 1 || !token(target.seat ?? target.runId))) throw new Error('请至少选择 1 个角色。');
  if (withLead !== undefined && withLead !== true) throw new Error('无效的房间请求。');
  return { text, images, targets, withLead: withLead === true };
}

function createRoomSend({ scope, record, intervene, launch, authorize = () => true, completeTargets = () => {}, now = Date.now }) {
  async function getScope(projectId, terminalId) {
    if (!token(projectId) || !token(terminalId)) throw new Error('无效的房间请求。');
    return scope(projectId, terminalId);
  }

  async function deliver(room, target, prior, text, messageId, images) {
    const role = room.roles.find(role => role.id === (prior?.seat ?? target.seat));
    if (!role || role.id === room.leadSeat) return failed(target, '这个席位或运行在本窗格中不可用。');
    const marked = ownerText(messageId, text);
    try {
      if (prior && active(prior)) {
        if (images.length && workerOf(role.agent).terminalAnswers && workerOf(room.session?.agent)?.leadMode(room.session.nativeStructured) === 'terminal') {
          return failed(target, '终端中的角色只能接收文字插话。', prior.id);
        }
        if (images.reduce((size, image) => size + image.length, 0) > 2 * 1024 * 1024) {
          return failed(target, '发给运行中角色的附件合计不得超过 2 MB。', prior.id);
        }
        if (!await authorize(room, messageId, prior.id)) return failed(target, '项目记录暂时无法保存投递凭据。', prior.id);
        const receipt = await intervene(room.terminalId, `dispatch:${prior.id}`, marked, messageId, images);
        if (receipt.status === 'rejected') return failed(target, receipt.reason || (images.length ? '角色未能接收这次附件投递。' : '角色结束前未收到消息。'), prior.id);
        return { target, runId: prior.id, status: ['delivered', 'consumed'].includes(receipt.status) ? 'delivered' : 'queued' };
      }
      const previous = prior?.session ? prior : null;
      const request = { text: marked, messageId, images, readOnly: true, previous, includeBackground: !!prior && !previous };
      const first = await launch(room, role, request);
      const result = first.resumeUnavailable && previous ? await launch(room, role, { ...request, previous: null, includeBackground: true }) : first;
      if (!result.runId) return failed(target, result.reason || '角色启动失败。');
      return { target, runId: result.runId, status: previous && result === first ? 'resumed' : 'started' };
    } catch (error) {
      return failed(target, error.message || '角色未能收到消息。', prior?.id);
    }
  }

  return {
    async members(projectId, terminalId) {
      const room = await getScope(projectId, terminalId);
      return room.roles.slice().sort((a, b) => Number(b.id === room.leadSeat) - Number(a.id === room.leadSeat)).map(role => {
        const runs = roleRuns(room.runs, role.id);
        return { seat: role.id, name: role.name, model: role.model, agent: role.agent, billing: role.billing ?? role.agent,
          running: runs.filter(active).map(run => ({ runId: run.id, title: run.title })), lastRunId: runs[0]?.id ?? null };
      });
    },
    async send(projectId, terminalId, payload) {
      const { text, images, targets, withLead } = checkSend(payload);
      const room = await getScope(projectId, terminalId);
      if (room.project.kind === 'ssh') throw new Error('SSH 窗格暂不支持主人直接 @ 角色。');
      const messageId = randomUUID();
      const entry = { id: messageId, roomId: terminalId, segmentId: room.segmentId, turnId: null,
        at: now(), speaker: { kind: 'owner' }, provenance: 'owner_ipc', targets, ...(withLead && { withLead: true }),
        blocks: [{ kind: 'text', text }, ...(images.length ? [{ kind: 'images', items: [], omitted: true, count: images.length }] : [])] };
      if (!await record(room, entry)) throw new Error('项目记录暂时无法保存消息，请重试。');
      const seen = new Map();
      const deliveries = await Promise.all(targets.map(async target => {
        const prior = targetRun(room.runs, target), key = prior?.id ?? target.runId ?? `seat:${target.seat}`;
        if (!seen.has(key)) seen.set(key, deliver(room, target, prior, text, messageId, images));
        return { ...await seen.get(key), target };
      }));
      await completeTargets(room, entry, deliveries);
      return { messageId, deliveries };
    },
  };
}

module.exports = { createRoomSend };
