const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const roomQueue = require('node:diagnostics_channel').channel('agentrix.room.intervention');
const { projectTeam } = require('../team/team.cjs');
const { controlOf, recordControl, validText, runId } = require('../team/inbox.cjs');
const { workerOf, workerManifest } = require('../cli-adapters/workers.cjs');

const RECEIPT_STATUSES = ['queued', 'delivered', 'consumed', 'rejected', 'unknown'];
const RECEIPT_REASONS = ['worker_ended_without_resume', 'worker_ended_before_read'];
const NO_FACTS = { read: async () => [] };
const REMOTE_INTERVENE_REASONS = Object.freeze({
  git_required: '远程目录不是 Git 仓库，角色运行中收不到插话，请等它结束后再 @。',
  not_a_git_repository: '远程目录不是 Git 仓库，角色运行中收不到插话，请等它结束后再 @。',
  inbox_closed: '角色正在结束，收不到这条插话，请等它结束后再 @。',
  inbox_full: '角色的待处理消息太多，暂时收不下新插话，请等它处理完或结束后再 @。',
  worker_unavailable: '远程角色已结束或暂时联系不上，请等它结束后再 @。',
  worker_ended_before_read: '角色结束前未收到消息，请等它结束后再 @。',
  worker_ended_without_resume: '角色结束前未收到消息，请等它结束后再 @。',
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
  worker_ended: '角色结束前未收到消息，请等它结束后再 @。',
});
const REMOTE_INTERVENE_FALLBACK = '远程角色暂时收不到这条插话，请等它结束后再 @。';

function remoteInterventionReason(code, agent) {
  const key = typeof code === 'string' ? code.trim() : '';
  if (key === 'image_unsupported') {
    return workerOf(agent)?.imageInputBySession
      ? `这个角色收不了图片：当前 ${workerManifest(agent).label} 会话没有提供图片输入。`
      : '这个角色收不了图片：当前使用的工具没有图片输入。';
  }
  if (key && Object.hasOwn(REMOTE_INTERVENE_REASONS, key)) return REMOTE_INTERVENE_REASONS[key];
  if (/[\u4e00-\u9fff]/.test(key)) return key.slice(0, 300);
  return REMOTE_INTERVENE_FALLBACK;
}

function followRoomReceipt(target, receipt, pushed) {
  if (!pushed?.late || pushed.status !== 'unknown') return;
  const { runId, local, agent } = target;
  receipt.late = pushed.late.then(result => {
    if (result?.runId !== runId || result.messageId !== receipt.id || !['delivered', 'consumed', 'rejected'].includes(result.status)) return;
    if (result.status !== 'rejected') return { status: result.status };
    const reason = local ? result.reason?.slice(0, 300) : remoteInterventionReason(result.reason, agent);
    return { status: 'rejected', ...(reason && { reason }) };
  });
}

// `facts.recordControl` returns true once the project record or its durable queue accepts the fact.
// `stopRemote(target)` / `interveneRemote(target, control)` deliver controls for an SSH project's role on its server.
async function submitRemoteIntervention(target, control, receipt, { text, images, notify, interveneRemote, pushControl, noteInput, queued }) {
  target = await notify();
  const send = () => interveneRemote(target, control);
  const result = await (queued.submitRemote ? queued.submitRemote(send) : send().catch(() => ({ status: 'unknown' })));
  if (!result) {
    receipt.status = 'rejected';
    receipt.reason = remoteInterventionReason(images?.length || control.room.imageIds?.length ? 'upload_interrupted' : 'worker_unavailable', target.agent);
    return receipt;
  }
  receipt.status = RECEIPT_STATUSES.includes(result?.status) ? result.status : 'unknown';
  if (receipt.status === 'rejected') {
    receipt.reason = remoteInterventionReason(result?.reason, target.agent);
    return receipt;
  }
  try { noteInput(target, control.id, { text, at: control.at }); } catch {}
  if (receipt.status === 'queued' && workerOf(target.agent)?.sshBroker && pushControl) {
    try {
      const pushed = await pushControl(target.runId, {
        messageId: control.id, type: 'intervene', text, room: true,
        ...(images?.length ? { imageRef: control.id } : {}),
      });
      followRoomReceipt(target, receipt, pushed);
      if (['delivered', 'consumed', 'rejected'].includes(pushed?.status)) {
        receipt.status = pushed.status;
        if (receipt.status === 'rejected') receipt.reason = remoteInterventionReason(pushed?.reason, target.agent);
      }
    } catch { /* Server inbox already persisted the control; 250ms polling will deliver it. */ }
  }
  return receipt;
}

function createInterventions({ resolve, pushControl, sendDirect, stopRemote, interveneRemote, noteInput = () => {}, onControl = () => {}, facts = NO_FACTS, now = Date.now }) {
  const pending = new Map();
  const recorder = (target, receipt) => async fact => {
    const audit = fact.type === 'withdrawn' ? fact : { ...fact, origin: 'owner',
      ...(fact.type === 'stop' ? { reason: fact.reason ?? 'owner_requested' } : {}) };
    try { if (await facts.recordControl?.(target.terminalId, target.cwd, audit) === true) return; } catch {}
    receipt.recordingFailed = true;
  };
  function submit(terminalId, callId, text, stopping, ownerMessageId, images, options) {
    if (typeof terminalId !== 'string' || !terminalId || typeof callId !== 'string' || !/^(?:dispatch:|agent:)[\w-]{1,160}$/.test(callId)) return Promise.reject(new Error('无效的子代理。'));
    if (!stopping && !validText(text)) return Promise.reject(new Error('插话须为 1 至 4000 个字符。'));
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
      if (!target || target.terminalId !== terminalId || target.callId !== callId || !target.parentSessionId || !ready(target) || target.done) throw new Error('子代理已结束或尚未就绪。');
      if (!['dispatch', 'parent'].includes(target.route) || !validText(target.title)) throw new Error('无效的子代理。');
      const imageIds = Array.isArray(options?.imageIds) && options.imageIds.length ? options.imageIds : null;
      const room = runId(ownerMessageId) ? { ownerMessageId, ...(images?.length && { images }), ...(imageIds && { imageIds }) } : null;
      const control = { id: randomUUID(), at: now(), ...(stopping ? { type: 'stop', reason: 'owner', ...(options?.noResume && { noResume: true }) } : { text, ...(room && { room }) }) };
      const receipt = { id: control.id, callId, text: stopping ? '停下' : text, at: control.at, route: target.route, status: 'queued' };
      const record = recorder(target, receipt);
      const notify = async () => {
        const current = await resolve(terminalId, callId);
        queued?.checkTarget?.();
        // A room delivery can follow a new planner only for the exact worker still on its original route.
        const sameBinding = queued?.checkTarget && target.route === 'dispatch'
          ? current?.route === 'dispatch' && current.runId === target.runId && current.local === target.local && current.cwd === target.cwd && current.projectPath === target.projectPath
          : current?.parentSessionId === target.parentSessionId;
        if (!sameBinding || !current?.parentSessionId || current.terminalId !== terminalId || current.callId !== callId || current.done || !ready(current)) {
          throw new Error('工作者会话已变化，消息未发送。');
        }
        return current;
      };
      if (target.route === 'parent') {
        if (!sendDirect) throw new Error('此工作者的插话通道不可用。');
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
      if (target.local !== true || !runId(target.runId) || callId !== `dispatch:${target.runId}` || typeof target.cwd !== 'string' || typeof target.projectPath !== 'string') throw new Error('此工作者的插话通道不可用。');
      const team = projectTeam(target.cwd), parent = projectTeam(target.projectPath);
      if (!team || !parent || fs.realpathSync.native(team.directory) !== fs.realpathSync.native(parent.directory)) throw new Error('此工作者的插话通道不可用。');
      await team.queueControl(target.runId, control, notify, record);
      queued?.onHandoff?.();
      if (!room) { try { onControl(target, receipt, stopping); } catch {} }
      if (!stopping) { try { noteInput(target, control.id, { text, at: control.at }); } catch {} }
      if (pushControl) {
        try {
          const result = await pushControl(target.runId, { messageId: control.id, type: stopping ? 'stop' : 'intervene',
            ...(!stopping && { text }), ...(room && { room: true }) });
          if (room) followRoomReceipt(target, receipt, result);
          if (RECEIPT_STATUSES.includes(result?.status)) receipt.status = result.status;
          if (receipt.status === 'rejected' && typeof result.reason === 'string') receipt.reason = result.reason.slice(0, 300);
        } catch { receipt.status = 'unknown'; }
      }
      return receipt;
    });
    pending.set(terminalId, task);
    void task.finally(() => { if (pending.get(terminalId) === task) pending.delete(terminalId); }).catch(() => {});
    return task;
  }
  return {
    interveneAgent: (terminalId, callId, text) => submit(terminalId, callId, text, false),
    interveneRoom: (terminalId, callId, text, ownerMessageId, images, options) => submit(terminalId, callId, text, false, ownerMessageId, images, options),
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

module.exports = { createInterventions };
