const { randomUUID } = require('node:crypto');
const roomQueue = require('node:diagnostics_channel').channel('agentrix.room.intervention');
const { projectTeam, runTeam } = require('../team/team.cjs');
const { controlOf, recordControl, neverTaken, validText, runId } = require('../team/inbox.cjs');
const { workerOf, workerManifest } = require('../cli-adapters/workers.cjs');
const { POSITION_NAMES, positionOf } = require('../../shared/positions.mjs');

const RECEIPT_STATUSES = ['queued', 'delivered', 'consumed', 'rejected', 'unknown'];
const SETTLED = ['delivered', 'consumed', 'rejected'];
const RECEIPT_REASONS = ['worker_ended_without_resume', 'worker_ended_before_read'];
const NO_FACTS = { read: async () => [] };
const NOT_READY = '角色还没准备好，请稍后再试。', STOP_UNCONFIRMED = '未能确认角色已经停止，请稍后重试。';
const CHANNEL_GONE = '角色的消息通道不可用，消息没有送达，请稍后再发。';
// A run in a folder outside Git whose helper opened no inbox, such as one an earlier version started.
const NO_INBOX_SEND = '这个角色启动时没有接上消息通道（多半是更新 Kapelo 之前启动的），消息没有送达。请等它结束后再发。';
const NO_INBOX_STOP = '这个角色启动时没有接上消息通道（多半是更新 Kapelo 之前启动的），不能单独停下。可以等它做完，或关闭这个对话，这里的角色会一起结束。';
// A run in another folder than the project's, or in a Git repository of its own inside it: the project's inbox never reaches it.
const ELSEWHERE_SEND = '这个角色在项目之外的文件夹，或项目里另一个 Git 仓库里工作，运行中收不到消息，这条没有送达。可以等它做完，再把话交给它。';
const ELSEWHERE_STOP = '这个角色在项目之外的文件夹，或项目里另一个 Git 仓库里工作，不能单独停下。可以等它做完，或关闭这个对话，这里的角色会一起结束。';
const TEXT_LENGTH = '插话须为 1 至 4000 个字符。', TEXT_CONTROL = '消息里有无法发送的控制字符，请删掉后再发。';
// The answer never came: what was written may be read, so nothing here asks for the same words again.
const UNANSWERED = '服务器没有及时回应，不能确定消息是否送达。请先看角色的回答，再决定是否重发。';
const UNKNOWN_REASONS = Object.freeze({
  timeout: UNANSWERED,
  ssh_disconnected: 'SSH 连接已断开，不能确定消息是否送达。重新连接后请先看角色的回答，再决定是否重发。',
  worker_lost: '角色意外结束，不能确定它是否看到了这条消息。请先看角色的回答，再决定是否重发。',
});
// The server refused these before its inbox was written: the run is over, or closing.
const ENDED_UNREAD = new Set(['inbox_closed', 'worker_unavailable']);
const REMOTE_INTERVENE_REASONS = Object.freeze({
  ssh_disconnected: 'SSH 连接已断开，消息尚未发送。请先重新连接后再发。',
  ssh_worker_outdated: '服务器上的 Kapelo 组件版本过旧，请重新连接 SSH 后再试。',
  worker_attachments_unavailable: '角色结束时没能保留图片，消息没有送达，请重新发送。',
  control_unavailable: '角色结束前未收到消息，请再发一次。',
  git_required: '远程目录不是 Git 仓库，角色运行中收不到插话，请等它结束后再 @。',
  not_a_git_repository: '远程目录不是 Git 仓库，角色运行中收不到插话，请等它结束后再 @。',
  inbox_closed: '角色正在结束，收不到这条插话，请等它结束后再 @。',
  inbox_full: '角色的待处理消息太多，暂时收不下新插话，请等它处理完或结束后再 @。',
  worker_unavailable: '远程角色已结束或暂时联系不上，请等它结束后再 @。',
  worker_ended_before_read: '角色结束前未收到消息，请再发一次。',
  worker_ended_without_resume: '角色结束前未收到消息，请再发一次。',
  invalid_cwd: '远程目录无效或超出项目范围，插话未送达，请等角色结束后重新 @。',
  invalid_text: '消息内容不符合远程插话要求，请修改后再发。',
  request_too_large: '消息内容过长，请精简后再发。',
  invalid_run_id: '这次远程插话请求无效，请重新 @ 该角色。',
  invalid_control_id: '这次远程插话请求无效，请重新 @ 该角色。',
  invalid_message_id: '这次远程插话请求无效，请重新 @ 该角色。',
  invalid_request: '这次远程插话请求无效，请重新 @ 该角色。',
  too_many_images: '远程项目的角色每次最多发送 4 张图片。',
  images_too_large: '远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。',
  image_too_large: '远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。',
  unsupported_image_type: '只支持发送 PNG、JPEG 或 WebP 格式的图片。',
  invalid_image_type: '只支持发送 PNG、JPEG 或 WebP 格式的图片。',
  invalid_image_format: '只支持发送 PNG、JPEG 或 WebP 格式的图片。',
  invalid_images: '只支持发送 PNG、JPEG 或 WebP 格式的图片。',
  invalid_image: '只支持发送 PNG、JPEG 或 WebP 格式的图片。',
  image_not_found: '图片附件已过期或不可用，请重新发送。',
  image_expired: '图片附件已过期或不可用，请重新发送。',
  image_unavailable: '图片附件已过期或不可用，请重新发送。',
  invalid_image_ids: '图片附件已过期或不可用，请重新发送。',
  invalid_broker_image_ref: '图片附件已过期或不可用，请重新发送。',
  broker_image_expired: '图片附件已过期或不可用，请重新发送。',
  upload_interrupted: '图片上传中断，消息未发出，请重连后再试。',
  image_upload_interrupted: '图片上传中断，消息未发出，请重连后再试。',
  image_rejected: '这个角色收不了图片：当前会话拒绝了附件。',
  attachments_rejected: '这个角色收不了图片：当前会话拒绝了附件。',
  broker_quota_exceeded: '图片暂存已达上限，请稍后再试。',
  remote_image_quota_exceeded: '远程图片暂存空间已满，请稍后再试。',
  worker_ended: '角色结束前未收到消息，请再发一次。',
});
const REMOTE_INTERVENE_FALLBACK = '远程角色暂时收不到这条插话，请等它结束后再 @。', INTERVENE_FALLBACK = '角色没有收下这条消息，请稍后再发。';
const chinese = text => /[\u4e00-\u9fff]/.test(text);

// Why a message has nobody to take it: the pane's lead, or the position it holds in a split one, does not run.
function noLead(project, terminalId) {
  const who = POSITION_NAMES[positionOf(project, terminalId)] ?? '总指挥';
  return `${who}没在运行，消息没有发出。请先启动${who}，再发一次。`;
}

function interventionReason(code, agent, local = false) {
  const key = typeof code === 'string' ? code.trim() : '';
  if (key === 'image_unsupported') {
    return workerOf(agent)?.imageInputBySession
      ? `这个角色收不了图片：当前 ${workerManifest(agent).label} 会话没有提供图片输入。`
      : '这个角色收不了图片：当前使用的工具没有图片输入。';
  }
  if (key && Object.hasOwn(REMOTE_INTERVENE_REASONS, key)) return REMOTE_INTERVENE_REASONS[key];
  if (chinese(key)) return key.slice(0, 300);
  return local ? INTERVENE_FALLBACK : REMOTE_INTERVENE_FALLBACK;
}

function noTeam(refused, stopping) {
  if (refused === 'elsewhere') return stopping ? ELSEWHERE_STOP : ELSEWHERE_SEND;
  if (refused === 'no_inbox') return stopping ? NO_INBOX_STOP : NO_INBOX_SEND;
  return CHANNEL_GONE;
}

const unknownReason = code => typeof code !== 'string' ? undefined : UNKNOWN_REASONS[code] ?? (chinese(code) ? code.slice(0, 300) : undefined);

// What became of a room message that its run left queued when it was lost. A server's inbox is out of reach from here.
async function lostDelivery({ runId: id, cwd, ownerMessageId, local, disconnected }, teamFolder) {
  const team = local && typeof cwd === 'string' && runTeam(cwd, cwd, id, teamFolder({ runId: id })).team;
  if (team && await neverTaken(team, id, ownerMessageId)) return { status: 'failed', reason: REMOTE_INTERVENE_REASONS.worker_ended_before_read };
  return { status: 'unknown', reason: disconnected ? UNKNOWN_REASONS.ssh_disconnected : UNKNOWN_REASONS.worker_lost };
}

// `runEnded`: nothing was written, so the room may resume the role with the same message.
const runEnded = stopping => Object.assign(new Error(stopping ? '角色已结束。' : '角色已结束，没有收到这条消息，请再发一次。'), { runEnded: true });
// The board refused: only a run without a row there is over, and one that never opened an inbox may still begin. For a stop `runEnded` says
// to ask again (close-roles.cjs): the inbox opens soon, or the run is finishing.
function unreached({ closing, live, opened }, stopping) {
  if (closing ? !stopping : !live && (opened || !stopping)) return runEnded(stopping);
  if (!closing && opened) return new Error(noTeam('no_inbox', stopping));
  return Object.assign(new Error(closing ? STOP_UNCONFIRMED : NOT_READY), { runEnded: stopping });
}
function admissionFailure(error, stopping) {
  if (error.code === 'worker_unavailable') return unreached(error, stopping);
  if (/收件箱已满/.test(error.message)) return new Error('角色的待处理消息已满，请等它处理一些后再发。', { cause: error });
  return /收件箱/.test(error.message) ? new Error(CHANNEL_GONE, { cause: error }) : error;
}

function followRoomReceipt(target, receipt, pushed) {
  if (!pushed?.late || pushed.status !== 'unknown') return;
  const { runId, local, agent } = target;
  receipt.late = pushed.late.then(result => {
    if (result?.runId !== runId || result.messageId !== receipt.id || !SETTLED.includes(result.status)) return;
    if (result.status !== 'rejected') return { status: result.status };
    return { status: 'rejected', reason: interventionReason(result.reason, agent, local) };
  });
}

// `facts.recordControl` returns true once the project record or its durable queue accepts the fact.
// `teamFolder({ terminalId, runId })`: the private folder of the pane's project or, without a pane, of the project that holds the run's inbox.
// `stopRemote(target)` / `interveneRemote(target, control)` deliver controls for an SSH project's role on its server.
async function submitRemoteIntervention(target, control, receipt, { text, images, notify, interveneRemote, pushControl, noteInput, queued }) {
  target = await notify();
  const send = () => interveneRemote(target, control);
  const result = await (queued.submitRemote ? queued.submitRemote(send) : send().catch(() => ({ status: 'unknown' })));
  if (!result) {
    receipt.status = 'rejected';
    receipt.reason = interventionReason(images?.length || control.room.imageIds?.length ? 'upload_interrupted' : 'ssh_disconnected', target.agent);
    return receipt;
  }
  receipt.status = RECEIPT_STATUSES.includes(result?.status) ? result.status : 'unknown';
  if (receipt.status === 'rejected') {
    receipt.reason = interventionReason(result?.reason, target.agent);
    if (ENDED_UNREAD.has(result?.reason)) receipt.runEnded = true;
    return receipt;
  }
  const doubt = receipt.status === 'unknown' && unknownReason(result?.reason);
  if (doubt) receipt.reason = doubt;
  try { noteInput(target, control.id, { text, at: control.at }); } catch {}
  if (receipt.status === 'queued' && workerOf(target.agent)?.sshBroker && pushControl) {
    try {
      const pushed = await pushControl(target.runId, {
        messageId: control.id, type: 'intervene', text, room: true,
        ...(images?.length ? { imageRef: control.id } : {}),
      });
      followRoomReceipt(target, receipt, pushed);
      if (SETTLED.includes(pushed?.status)) {
        receipt.status = pushed.status;
        if (receipt.status === 'rejected') receipt.reason = interventionReason(pushed?.reason, target.agent);
      }
    } catch { /* Server inbox already persisted the control; 250ms polling will deliver it. */ }
  }
  return receipt;
}

function createInterventions({ resolve, pushControl, sendDirect, stopRemote, interveneRemote, noteInput = () => {}, onControl = () => {}, facts = NO_FACTS, now = Date.now,
  teamFolder = () => null }) {
  const pending = new Map();
  const recorder = (target, receipt) => async fact => {
    const audit = fact.type === 'withdrawn' ? fact : { ...fact, origin: 'owner',
      ...(fact.type === 'stop' ? { reason: fact.reason ?? 'owner_requested' } : {}) };
    try { if (await facts.recordControl?.(target.terminalId, target.cwd, audit) === true) return; } catch {}
    receipt.recordingFailed = true;
  };
  function submit(terminalId, callId, text, stopping, ownerMessageId, images, options) {
    if (typeof terminalId !== 'string' || !terminalId || typeof callId !== 'string' || !/^(?:dispatch:|agent:)[\w-]{1,160}$/.test(callId)) return Promise.reject(new Error('无效的子代理。'));
    if (!stopping && !validText(text)) {
      const readable = typeof text === 'string' && text.trim() && text.length <= 4000;
      return Promise.reject(new Error(readable ? TEXT_CONTROL : TEXT_LENGTH));
    }
    const previous = pending.get(terminalId) || Promise.resolve();
    // A submit can be wrapped by the host. Tell the sender synchronously that this is only a local reservation.
    const queued = ownerMessageId && { terminalId, callId, ownerMessageId };
    if (queued) roomQueue.publish(queued);
    const ready = target => target?.confirmed || (stopping && target?.route === 'dispatch' && typeof target.local === 'boolean');
    const task = previous.catch(() => {}).then(async () => {
      // The resolver owns provenance and the original planner binding; never accept routing or filesystem paths
      // from the renderer. Repeat that check while admitting the durable inbox record.
      queued?.checkTarget?.();
      const target = await resolve(terminalId, callId);
      if (target?.done) throw runEnded(stopping);
      if (!target || target.terminalId !== terminalId || target.callId !== callId || !target.parentSessionId || !ready(target)) throw new Error(NOT_READY);
      if (!['dispatch', 'parent'].includes(target.route) || !validText(target.title)) throw new Error('无效的子代理。');
      const imageIds = Array.isArray(options?.imageIds) && options.imageIds.length ? options.imageIds : null;
      const room = runId(ownerMessageId) ? { ownerMessageId, ...(images?.length && { images }), ...(imageIds && { imageIds }) } : null;
      const control = { id: randomUUID(), at: now(), ...(stopping ? { type: 'stop', reason: 'owner', ...(options?.noResume && { noResume: true }) } : { text, ...(room && { room }) }) };
      const receipt = { id: control.id, callId, text: stopping ? '停下' : text, at: control.at, route: target.route, status: 'queued' };
      if (room) queued.onControl?.(control.id);
      const record = recorder(target, receipt);
      const notify = async () => {
        const current = await resolve(terminalId, callId);
        queued?.checkTarget?.();
        // A room delivery can follow a new planner only for the exact worker still on its original route.
        const sameBinding = queued?.checkTarget && target.route === 'dispatch'
          ? current?.route === 'dispatch' && current.runId === target.runId && current.local === target.local && current.cwd === target.cwd && current.projectPath === target.projectPath
          : current?.parentSessionId === target.parentSessionId;
        if (current?.done) throw runEnded(stopping);
        if (!sameBinding || !current?.parentSessionId || current.terminalId !== terminalId || current.callId !== callId || !ready(current)) {
          throw new Error('角色的会话已变化，消息没有送达，请再发一次。');
        }
        return current;
      };
      if (target.route === 'parent') {
        if (!sendDirect) throw new Error(CHANNEL_GONE);
        const team = typeof target.projectPath === 'string' && projectTeam(target.projectPath);
        const deliver = async () => { await notify(); await sendDirect(target, control); queued?.onHandoff?.(); };
        if (team) await team.recordControl(callId, target.title, control, deliver, record);
        else await recordControl(callId, controlOf(control), deliver, record);
        if (!room) { try { onControl(target, receipt, stopping); } catch {} }
        return receipt;
      }
      // An SSH project's role has its inbox on the server: the server's helper queues the stop there, as the lead's stop_role does.
      if (stopping && target.local === false && stopRemote && runId(target.runId) && callId === `dispatch:${target.runId}` && typeof target.cwd === 'string') {
        await notify();
        const result = await stopRemote(target).catch(() => ({ status: 'unknown' }));
        receipt.status = RECEIPT_STATUSES.includes(result?.status) ? result.status : 'unknown';
        if (receipt.status === 'rejected' && typeof result.reason === 'string') receipt.reason = result.reason.slice(0, 300);
        try { onControl(target, receipt, stopping); } catch {}
        return receipt;
      }
      if (!stopping && room && target.local === false && interveneRemote && runId(target.runId) && callId === `dispatch:${target.runId}` && typeof target.cwd === 'string') {
        return submitRemoteIntervention(target, control, receipt, { text, images, notify, interveneRemote, pushControl, noteInput, queued });
      }
      if (target.local !== true || !runId(target.runId) || callId !== `dispatch:${target.runId}`
        || typeof target.cwd !== 'string' || typeof target.projectPath !== 'string') throw new Error(CHANNEL_GONE);
      const { team, refused } = runTeam(target.cwd, target.projectPath, target.runId, teamFolder(target));
      if (!team) throw new Error(noTeam(refused, stopping));
      await team.queueControl(target.runId, control, notify, record).catch(error => { throw admissionFailure(error, stopping); });
      queued?.onHandoff?.();
      if (!room) { try { onControl(target, receipt, stopping); } catch {} }
      if (!stopping) { try { noteInput(target, control.id, { text, at: control.at }); } catch {} }
      if (pushControl) {
        try {
          const result = await pushControl(target.runId, { messageId: control.id, type: stopping ? 'stop' : 'intervene',
            ...(!stopping && { text }), ...(room && { room: true }) });
          if (room) followRoomReceipt(target, receipt, result);
          // The inbox holds a message already and is read without the wake-up: only what became of it is news. A stop needs its answer.
          if ((stopping ? RECEIPT_STATUSES : SETTLED).includes(result?.status)) receipt.status = result.status;
          if (receipt.status === 'rejected') {
            if (room) receipt.reason = interventionReason(result.reason, target.agent, true);
            else if (typeof result.reason === 'string') receipt.reason = result.reason.slice(0, 300);
          }
        } catch { if (stopping) receipt.status = 'unknown'; }
      }
      return receipt;
    });
    pending.set(terminalId, task);
    void task.finally(() => { if (pending.get(terminalId) === task) pending.delete(terminalId); }).catch(() => {});
    return task;
  }
  return {
    interveneAgent: (terminalId, callId, text) => submit(terminalId, callId, text, false),
    // `refusalReason(code, agent, local)`: the words for a refusal that reaches the room after its send was answered.
    interveneRoom: Object.assign((terminalId, callId, text, ownerMessageId, images, options) =>
      submit(terminalId, callId, text, false, ownerMessageId, images, options), { refusalReason: interventionReason, lostDelivery: lost => lostDelivery(lost, teamFolder) }),
    // noResume: the role ends for good, also with messages waiting that would have it go on.
    stopAgent: (terminalId, callId, { noResume = false } = {}) => submit(terminalId, callId, '', true, undefined, undefined, { noResume }),
    async receipts(terminalId, callId) {
      const target = await resolve(terminalId, callId);
      if (!target || target.local !== true || target.route !== 'dispatch' || target.terminalId !== terminalId
        || target.callId !== callId || !runId(target.runId) || callId !== `dispatch:${target.runId}`) return [];
      let entries;
      try { entries = await facts.read(terminalId, target.cwd, { runId: target.runId, types: ['control-receipt'] }); } catch { return []; }
      // Oldest first, so the latest status of each message wins.
      const receipts = new Map();
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry?.type !== 'control-receipt' || entry.id !== target.runId || !runId(entry.messageId) || !RECEIPT_STATUSES.includes(entry.status)) continue;
        receipts.set(entry.messageId, { id: entry.messageId, status: entry.status, ...(RECEIPT_REASONS.includes(entry.reason) ? { reason: entry.reason } : {}) });
      }
      return [...receipts.values()].slice(-2000);
    },
  };
}

module.exports = { createInterventions, noLead };
