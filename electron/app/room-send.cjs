const { randomUUID } = require('node:crypto');
const roomQueue = require('node:diagnostics_channel').channel('agentrix.room.intervention');
const { validImages } = require('../features/native-session/validate.cjs');
const { workerOf } = require('../features/cli-adapters/workers.cjs');
const { createRoomPending, hasSegment, messageIdPattern, OFFLINE_TTL, pendingDelivery, token, validTargets } = require('./room-pending.cjs');
const OFFLINE_WORDS = require('../features/routing/offline-reasons.json');
const { replicaOfSeat } = require('../features/routing/seat-rules.mjs');
const { seatOf, roomSeatName } = require('./room-launch.cjs');

const conductorOff = '指挥家模式已关闭，不能 @ 角色。打开指挥家模式后再发。';
const switched = '窗格已切换到新的对话。';
const RESUME_GONE = '上一段对话已无法继续，请重新 @ 该角色。';
const active = run => ['starting', 'running', 'waiting'].includes(run.state);
// The roster seat a run holds: the lead may have named it by an alias such as developer/frontend.
const seatIn = (room, seat) => seatOf(seat, room.roles.map(role => role.id));
const roleRuns = (room, seat, runs = room.runs) => runs.filter(run => seatIn(room, run.seat) === seat)
  .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
// The copies of a seat at work (开发, 开发 #2). First the one a plain "@开发" goes to: the copy with the plain name, else the newest.
const copiesAtWork = (room, seat, runs) => roleRuns(room, seat, runs).filter(active)
  .filter((run, i, all) => all.findIndex(other => other.seat === run.seat) === i)
  .sort((a, b) => Number(!!replicaOfSeat(a.seat)) - Number(!!replicaOfSeat(b.seat)));
const SSH_MAX_IMAGES = 4;
const SSH_MAX_RAW_BYTES = 4 * 1024 * 1024;
const SSH_MAX_DATA_URL_BYTES = 5_600_000;
const MB = 1024 * 1024;
// Encoded bytes a member takes with one message, as its helper checks them again: at work through its inbox
// (features/team/inbox.cjs), at a start from its own folder (features/agents/dispatch-memory.cjs).
const RUNNING_IMAGE_BYTES = 2 * MB, LAUNCH_IMAGE_BYTES = 12 * MB;
const SSH_IMAGE_PREFIX = /^data:image\/(png|jpeg|webp);base64,/;

function imageMagicMatches(subtype, data) {
  if (subtype === 'png') {
    return data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
      && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a;
  }
  if (subtype === 'jpeg') return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (subtype === 'webp') return data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}

// The size and the limit as the owner's files have them: a data URL is a third larger. Null when the pictures fit.
function oversize(images, limit) {
  if (images.reduce((size, image) => size + image.length, 0) <= limit) return null;
  const raw = images.reduce((size, image) => size + (image.length - image.indexOf(',') - 1) * 3 / 4, 0);
  const most = limit / MB * 3 / 4;
  // Just over the limit never reads as the limit itself.
  return { size: Math.max(Math.round(raw / MB * 10), Math.round(most * 10) + 1) / 10, limit: most };
}

function checkSshImages(images) {
  if (!Array.isArray(images)) throw new Error('请输入消息。发给角色的文字最多 3800 字，附件最多 8 张。');
  if (images.length > SSH_MAX_IMAGES) throw new Error('远程项目的角色每次最多发送 4 张图片。');
  let totalUrlBytes = 0, totalRawBytes = 0;
  for (const image of images) {
    if (typeof image !== 'string') throw new Error('只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    const head = SSH_IMAGE_PREFIX.exec(image);
    if (!head) throw new Error('只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    totalUrlBytes += image.length;
    if (totalUrlBytes > SSH_MAX_DATA_URL_BYTES) throw new Error('远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。');
    const body = image.slice(head[0].length);
    if (!body || !/^[A-Za-z0-9+/=]+$/.test(body)) throw new Error('只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    const data = Buffer.from(body, 'base64');
    if (!data.length || !imageMagicMatches(head[1], data)) throw new Error('只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    totalRawBytes += data.length;
    if (totalRawBytes > SSH_MAX_RAW_BYTES) throw new Error('远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。');
  }
}
// A chosen copy is its run, whatever number it had: that number goes to the next task.
function targetRun(room, target, runs = room.runs) {
  if (target.runId) return runs.find(run => run.id === target.runId);
  return copiesAtWork(room, target.seat, runs)[0] ?? roleRuns(room, target.seat, runs)[0];
}
// Two marks can reach one run (groups): the message then stays with the one that chose it.
const chosenIn = (targets, groups, index) => targets.find(({ runId }) => runId && runId === groups?.[index]) ?? targets[index];

function recipientOf(room, target) {
  const run = target.runId && targetRun(room, target);
  const seat = run ? seatIn(room, run.seat) : target.seat;
  return seat ? `seat:${seat}` : `run:${target.runId}`;
}

const failed = (target, reason, runId = null) => ({ target, runId, status: 'failed', reason });
const defaultTranslate = (text, values) => values
  ? text.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match))
  : text;

function ownerText(messageId, text) {
  return `[Agentrix] 主人 @你（message_id=${messageId}）：\n${text}\n\n请用 reply_owner 回答后继续手上的工作。`;
}

// withLead: the owner marked the lead as well and the lead got the same words its own way, so the record is of one message to all of them.
function checkSendBase({ text, images = [], targets, withLead, resendOf } = {}, imageCount = images?.length) {
  if (typeof text !== 'string' || text.length > 3800 || !Array.isArray(images) || !text.trim() && !imageCount) {
    throw new Error('请输入消息。发给角色的文字最多 3800 字，附件最多 8 张。');
  }
  if (!validTargets(targets)) throw new Error('请至少选择 1 个角色。');
  if (withLead !== undefined && withLead !== true) throw new Error('无效的房间请求。');
  return { text, images, targets, withLead: withLead === true, resendOf };
}

function checkSendImages(images, ssh = false, translate = defaultTranslate) {
  if (ssh) return checkSshImages(images);
  const over = images.every(image => typeof image === 'string') && oversize(images, LAUNCH_IMAGE_BYTES);
  if (over) throw new Error(translate('图片共 {size} MB，发给角色最多 {limit} MB。请压缩或减少图片后再发。', over));
  if (!validImages(images)) throw new Error('请输入消息。发给角色的文字最多 3800 字，附件最多 8 张。');
}

// Select the pane's channel in the same turn as send(). Only an unwritten request can follow a replacement.
async function submitRemote(checkTarget, operation, runId, messageId, send, activate) {
  const inbox = operation === 'dispatch-intervene';
  const matches = (op, data) => op === operation && data.runId === runId && data.messageId === messageId;
  for (;;) {
    const room = checkTarget(), channel = room.session?.remoteConnection;
    if (inbox && (!channel || channel.closed)) return null;
    let written = false;
    const guard = channel?.onBeforeRequestWrite?.((op, data) => {
      if (matches(op, data) && checkTarget().session?.remoteConnection !== channel) throw new Error('SSH 连接已断开，请重新连接。');
    });
    const observer = channel?.onRequestWritten?.((op, data) => {
      if (!matches(op, data)) return;
      written = true;
      activate();
    });
    try {
      const receipt = send(room);
      if (!observer && !channel?.closed && channel?.connected !== false) activate();
      const result = await receipt;
      return observer && !written && !['offline', 'rejected', 'failed'].includes(result?.status) ? null : result;
    } catch (error) {
      if (observer && !written && checkTarget().session?.remoteConnection !== channel) continue;
      if (!inbox) throw error;
      const lost = error.code === 'ssh_disconnected';
      // The server answered with a refusal: the message is not in the inbox.
      if (error.remoteError) return { status: 'rejected', reason: error.code ?? error.message };
      if (written || !observer) return { status: 'unknown', reason: lost ? error.code : error.message };
      if (lost) return { status: 'rejected', reason: error.code };
      throw error;
    } finally { observer?.dispose(); guard?.dispose(); }
  }
}

async function submitInbox({ intervene, noteControl }, room, runId, { text, messageId, images }, imageIds, activate, checkTarget) {
  const { terminalId } = room;
  const callId = `dispatch:${runId}`;
  let queued = false, handoff, receipt;
  const onHandoff = () => { handoff = activate?.(); };
  const reserve = request => {
    if (request.terminalId !== terminalId || request.callId !== callId || request.ownerMessageId !== messageId) return;
    queued = true;
    request.onHandoff = onHandoff;
    request.checkTarget = checkTarget;
    request.onControl = controlId => noteControl(runId, controlId, messageId);
    if (room.project.kind === 'ssh') {
      request.submitRemote = send => submitRemote(checkTarget, 'dispatch-intervene', runId, messageId, send, onHandoff);
    }
  };
  roomQueue.subscribe(reserve);
  try {
    receipt = imageIds ? intervene(terminalId, callId, text, messageId, images, { imageIds })
      : intervene(terminalId, callId, text, messageId, images);
  } finally { roomQueue.unsubscribe(reserve); }
  if (!queued) onHandoff();
  const result = await receipt;
  // Let joinRun deny a refusal immediately, even if the handoff write is still pending.
  if (result?.status !== 'rejected' && result?.status !== 'failed') await handoff;
  return result;
}

// A role runs one task at a time: a message to a running role joins its run.
// `runEnded` in the answer: the run is over or closing and nothing was written, so the message can go with a resume.
async function joinRun(deps, room, run, target, message, batch, upload) {
  const { authorize, revoke, awaitStart, translate, current, submissionRoom, checkTarget } = deps;
  const { messageId, images } = message;
  const { claim, item: retry } = batch;
  const proofRoom = room;
  const seat = seatIn(room, run.seat);
  const check = () => checkTarget?.(room, seat, run.id) ?? room;
  const fail = (reason, values) => failed(target, translate(reason, values), run.id);
  // While several copies of the seat work, the receipt names the one that got the message.
  const copies = copiesAtWork(room, seat), one = copies.length > 1 && copies.find(copy => copy.id === run.id);
  const receiver = one ? { receiver: roomSeatName(room, one.seat) } : {};
  const over = room.project.kind !== 'ssh' && oversize(images, RUNNING_IMAGE_BYTES);
  if (over) return fail('图片共 {size} MB，发给正在运行的角色最多 {limit} MB。请压缩图片，或等它结束后再发。', over);
  // A proof belongs to one run. A new lead may have kept it, replaced it or made its seat unavailable.
  async function refreshRecipient() {
    room = await submissionRoom(room.project.id, room.terminalId, room.submittedSegmentId);
    checkTarget?.(room, seat);
    const latest = room.runs.find(item => item.id === run.id);
    if (!latest || !active(latest) || seatIn(room, latest.seat) !== seat) {
      throw Object.assign(new Error('这个席位或运行在本窗格中不可用。'), { runEnded: !!latest && !active(latest) });
    }
    run = latest;
  }
  let written = false, keepProof = false;
  const noProof = () => retry ? null : fail('项目记录暂时无法保存投递凭据。');
  try {
    if (retry && !await claim({ preparing: true, inboxRunId: run.id })) return null;
    const proof = await authorize(proofRoom, messageId, run.id, { retry: !!retry });
    if (!proof) return noProof();
    written = !proof.write;
    if (!current(room)) await refreshRecipient();
    const begun = run.state !== 'starting' || await awaitStart(room, run.id, seat);
    if (begun?.stoppedWaiting) return fail('角色在等电脑空出资源时被停下，没有收到消息，请再发一次。');
    if (!begun) return fail('角色未能确认启动。');
    let { imageIds } = message;
    if (upload && !imageIds) {
      const uploaded = await upload();
      if (uploaded?.status !== 'ok' || !uploaded.imageIds?.length) return fail('图片上传中断，消息未发出，请重连后再试。');
      imageIds = uploaded.imageIds;
    }
    if (proof.write) {
      if (!await proof.write()) return noProof();
      written = true;
    }
    if (claim && !await claim({ candidateRunId: run.id })) { written = false; return null; }
    if (!current(room)) await refreshRecipient();
    check();
    const submitted = submitInbox(deps, room, run.id, message, imageIds, proof.activate, check);
    batch.submitted?.();
    const receipt = await submitted;
    const refusal = reason => fail(reason || (images.length ? '这个角色收不了图片：当前会话拒绝了附件。' : '角色结束前未收到消息。'));
    if (receipt.runEnded) return { runEnded: true, runId: run.id, reason: receipt.reason };
    if (receipt.status === 'rejected' || receipt.status === 'failed') return refusal(receipt.reason);
    keepProof = true;
    const delivered = { target, runId: run.id, status: 'delivered', ...receiver };
    if (['delivered', 'consumed'].includes(receipt.status)) return delivered;
    const item = receipt.status === 'unknown' ? { target, runId: run.id, status: 'unknown', ...receiver, ...(receipt.reason && { reason: receipt.reason }) }
      : { target, runId: run.id, status: 'queued', ...receiver };
    if (receipt.late) item.late = receipt.late.then(async result => {
      if (result?.status === 'rejected') {
        await revoke(proofRoom, messageId, run.id);
        return refusal(result.reason);
      }
      if (['delivered', 'consumed'].includes(result?.status)) return delivered;
    });
    return item;
  } catch (error) {
    // No inbox write occurred. A held retry can reuse its inactive reservation.
    if (error?.conductorOff) written = false;
    if (error?.runEnded) return { runEnded: true, runId: run.id, reason: error.message };
    throw error;
  } finally {
    if (written && !keepProof) await revoke(proofRoom, messageId, run.id);
  }
}

function createRoomDelivery(deps) {
  const { launch, uploadRemoteImages, now, translate, continued, conversationOf } = deps;
  const fail = (target, reason, runId = null) => failed(target, translate(reason), runId);
  return async function deliver(room, target, prior, text, messageId, images, strictResume = false, batch = {}) {
    const wait = reason => ({ target, runId: prior?.id ?? null, status: 'waiting', reason: translate(reason), expiresAt: now() + OFFLINE_TTL });
    if (!room.conductor) return batch.item ? null : wait(conductorOff);
    const role = room.roles.find(role => role.id === (prior ? seatIn(room, prior.seat) : target.seat));
    if (!role || role.id === room.leadSeat) return fail(target, '这个席位或运行在本窗格中不可用。');
    const message = { text: ownerText(messageId, text), messageId, images };
    try {
      const running = prior && active(prior);
      if (!running && role.presence?.state === 'offline') return wait(OFFLINE_WORDS[role.presence.reason] ?? '角色离线');
      const agent = running ? prior.agent ?? role.agent : role.agent;
      if (images.length && !workerOf(agent)?.roomImages) {
        return fail(target, '这个角色收不了图片：当前使用的工具没有图片输入。', prior?.id);
      }
      if (images.length && room.project.kind === 'ssh') checkSshImages(images);
      const needsUpload = room.project.kind === 'ssh' && images.length && workerOf(agent)?.sshImages === 'upload' && uploadRemoteImages;
      const shared = batch.shared ?? batch;
      const upload = needsUpload ? () => shared.upload ??= uploadRemoteImages(room, images) : null;
      if (running) return await joinRun(deps, room, prior, target, message, batch, upload);
      if (upload) {
        const uploaded = await upload();
        if (uploaded?.status === 'offline') {
          const reason = OFFLINE_WORDS[uploaded.reason || 'ssh'] ?? '角色离线';
          return strictResume ? fail(target, reason, prior?.id) : wait(reason);
        }
        if (uploaded?.status !== 'ok' || !uploaded.imageIds?.length) return fail(target, '图片上传中断，消息未发出，请重连后再试。', prior?.id);
        message.imageIds = uploaded.imageIds;
      }
      const previous = prior?.session ? prior : null, { ended } = batch;
      // A message whose run ended under it goes on in that run's own conversation, with no more access than the run had.
      if (ended && !previous) return fail(target, RESUME_GONE, prior?.id);
      const request = { ...message, ...(ended && { sameAccess: true }),
        readOnly: strictResume || role.access !== 'all' || !!ended && prior.readOnly === true, previous, includeBackground: !!prior && !previous };
      const begin = async options => {
        if (batch.item && !await batch.claim({ preparing: true })) return null;
        return launch(room, role, options, batch.claim, !!batch.item);
      };
      const first = await begin(request);
      if (!first) return null;
      let result = first;
      if (first.resumeUnavailable && ended) return fail(target, RESUME_GONE, prior.id);
      if (first.resumeUnavailable && previous && !strictResume) {
        result = await begin({ ...request, previous: null, includeBackground: true });
        if (!result) return null;
      }
      if (result.offline) {
        const reason = OFFLINE_WORDS[result.offline] ?? '角色离线';
        return strictResume ? fail(target, reason, prior?.id) : wait(reason);
      }
      // A resume continues its own conversation only: a message for it never lands in another task of the seat.
      // So does one whose run ended under it, or for a copy the owner chose, which ended meanwhile, unless the run at work goes on with that very conversation.
      const other = (target.runId || ended) && result.busyRun?.id !== prior.id && conversationOf(result.busyRun ?? prior) !== conversationOf(prior);
      if (result.busyRun && (strictResume || other)) return fail(target, '这个角色正在做另一项任务，没能接着上次的对话。', prior?.id);
      if (result.busyRun) return await joinRun(deps, room, result.busyRun, target, message, batch, upload);
      if (result.blockedBy) return { target, runId: null, status: 'queued', blockedBy: result.blockedBy, reason: translate('{who}正在改文件', { who: result.blockedBy.name }) };
      // The server may have started the role before its channel went: the message is not called unsent.
      if (result.status === 'unknown') return { target, runId: null, status: 'unknown', reason: translate(result.reason) };
      if (!result.runId) return fail(target, result.reason || '角色启动失败。', result.failedRunId);
      if (prior) continued.set(result.runId, conversationOf(prior));
      // A start held until the computer has room has the message in its brief: settled like any start, never kept as waiting mail.
      return { target, runId: result.runId, status: previous && result === first ? 'resumed' : 'started',
        ...(result.status === 'waiting' && { reason: translate(result.reason) }),
        ...(role.access === 'scoped' && { accessNote: 'scope_required' }) };
    } catch (error) {
      if (error?.conductorOff) return batch.item ? null : wait(conductorOff);
      return fail(target, /[\u4e00-\u9fff]/.test(error?.message) ? error.message : '角色未能收到消息。', error?.failedRunId ?? prior?.id);
    }
  };
}

function memberOf(room, role) {
  const runs = roleRuns(room, role.id), copies = copiesAtWork(room, role.id);
  const running = runs.filter(active), stuck = runs.find(run => run.stuck)?.stuck;
  const waitingFor = running.every(run => run.waitingFor) && running[0]?.waitingFor;
  const presence = running.some(run => run.state !== 'starting') ? { state: 'online' } : role.presence;
  return { seat: role.id, name: role.name, model: role.model, agent: role.agent, billing: role.billing ?? role.agent,
    // Several copies at work are each told by their own seat, name and state; one is the member itself.
    running: copies.length > 1 ? copies.map(run => ({ runId: run.id, title: run.title, seat: run.seat, name: roomSeatName(room, run.seat),
      ...(run.state === 'waiting' && { awaiting: true }), ...(run.stuck && { stuck: run.stuck }), ...(run.waitingFor && { waitingFor: run.waitingFor }) }))
      : running.map(run => ({ runId: run.id, title: run.title })), lastRunId: runs[0]?.id ?? null,
    ...(runs.some(run => run.state === 'waiting') && { awaiting: true }),
    ...(stuck && { stuck }), ...(waitingFor && { waitingFor }), ...(presence && { presence }) };
}

function createRoomSend({ scope, record, intervene, launch, stop, confirmStop, current = () => true, checkTarget, sent = () => false,
  saved = async () => undefined, latest, settled, recovered, revoke = () => {},
  authorize = () => true, awaitStart = () => true, awaitEnd = () => false, completeTargets = () => {}, previewImage = src => src, now = Date.now,
  pendingDirectory, scheduleTimer, report, blockedWriter = () => null, uploadRemoteImages = null, roomClosed,
  translate = defaultTranslate }) {
  const resuming = new Set(), sending = new Map(), sendingIds = new Map();
  // The conversation each run started here goes on with: the roster has its session only once the run has reported it.
  const continued = new Map(), conversationOf = run => continued.get(run.id) ?? run.session ?? run.id;
  const keyOf = (room, seat) => JSON.stringify([room.project.id, room.terminalId, seat]);
  // The control each owner message went into a run's inbox as: the run's later word names the control only.
  const controls = new Map();
  function noteControl(runId, controlId, messageId) {
    controls.set(runId + ':' + controlId, messageId);
    if (controls.size > 1024) controls.delete(controls.keys().next().value);
  }
  const deliver = createRoomDelivery({ intervene, noteControl, launch, authorize, revoke, awaitStart, uploadRemoteImages, now, translate, current, checkTarget, submissionRoom,
    continued, conversationOf });
  const pending = createRoomPending({ directory: pendingDirectory, scope: getScope, closed: roomClosed, now, scheduleTimer, publish: completeTargets,
    report, translate, sent, saved, latest, settled, recovered, recipientOf,
    validate({ entry, images }) {
      // A late receipt for a picture-only message keeps the picture count without the original files.
      checkSendBase({ text: entry.blocks[0].text, images, targets: entry.targets }, entry.blocks[1]?.count);
      checkSendImages(images);
    },
    retry(room, item, { entry, images, groups }, claim) {
      const target = chosenIn(entry.targets, groups, entry.deliveries.indexOf(item));
      return deliverToRoom({ ...room, submittedSegmentId: entry.segmentId }, target, targetRun(room, target), entry.blocks[0].text, entry.id, images,
        { item, claim, ...(item.endedRun && { ended: { runEnded: true, runId: item.endedRun } }) });
    },
  });
  // Only unrecorded turns can be cancelled. A lead switch or a reconnect keeps the old segment in the chain.
  function cancelQueued(terminalId, room) {
    for (const turn of sendingIds.values()) {
      if (turn?.terminalId !== terminalId || turn.cancelled) continue;
      if (room && (turn.projectId !== room.project.id || !turn.segmentId || hasSegment(room, turn.segmentId))) continue;
      if (room && !current(room)) return;
      turn.cancelled = new Error(translate(room ? switched : '项目或窗格已关闭。'));
      turn.skipPreview?.();
    }
  }
  async function getScope(projectId, terminalId) {
    if (!token(projectId) || !token(terminalId)) throw Object.assign(new Error('无效的房间请求。'), { roomClosed: true });
    // A synchronous scope may expose a live pane object. Capture its segment before yielding.
    const room = scope(projectId, terminalId);
    const snapshot = room?.then ? await room : { ...room };
    cancelQueued(terminalId, snapshot);
    return snapshot;
  }

  async function retryDelivery(room, target, prior, text, messageId, images, batch) {
    const role = room.roles.find(role => role.id === (prior ? seatIn(room, prior.seat) : target.seat));
    if (role && !(prior && active(prior))) {
      if (role.presence?.state === 'offline') return null;
      if (role.access === 'all' && !(batch.ended && prior?.readOnly === true)) {
        let blocker;
        try { blocker = await blockedWriter(room, prior); }
        catch (error) {
          if (room.project.kind === 'ssh') return null;
          throw error;
        }
        if (blocker?.uncertain || blocker && blocker.seat === batch.item.blockedBy?.seat) return null;
        if (blocker) return { status: 'queued', blockedBy: blocker, reason: translate('{who}正在改文件', { who: blocker.name }) };
      }
    }
    return deliver(room, target, prior, text, messageId, images, false, batch);
  }

  // Reserve in submission order, even when preparation finishes out of order. A failed preparation
  // can reject immediately, but the next turn must still wait for the one ahead of it.
  function enqueue(key, ready, action, submitted) {
    const ahead = sending.get(key);
    const turn = Promise.all([ready, ahead]).then(([value]) => action(value));
    const done = turn.then(() => undefined, () => ahead);
    // An idle seat needs one launch. Once an inbox has the request, its receipt can arrive independently.
    const tail = submitted ? Promise.race([submitted, done]) : done;
    sending.set(key, tail);
    void tail.then(() => { if (sending.get(key) === tail) sending.delete(key); });
    return turn;
  }

  async function deliverToRoom(room, target, prior, text, messageId, images, batch) {
    const key = keyOf(room, prior ? seatIn(room, prior.seat) : target.seat);
    if (resuming.has(key)) return batch.item ? null : failed(target, translate('角色正在结束并继续，请稍后重试。'), prior?.id);
    const submitted = Promise.withResolvers();
    let handedOver = false;
    batch.submitted = () => { handedOver = true; submitted.resolve(); };
    // What waits because its run ended keeps that run: whichever copy has the seat by then is not whom it was for.
    const attempt = async batch => {
      const { ended, item } = batch, result = await deliverOnce(room, target, text, messageId, images, batch);
      const kept = result ?? (item?.endedRun ? null : item);
      return ended && kept && pendingDelivery(kept) ? { ...kept, endedRun: ended.runId } : result;
    };
    // A run can end while the message is on its way. The second and last try goes as to an idle member, with pictures of its own.
    const again = async ended => {
      const result = await attempt({ ...batch, shared: {}, ended });
      return result?.runEnded ? failed(target, translate(result.reason || '角色未能收到消息。'), ended.runId) : result;
    };
    const result = await enqueue(key, null, async () => {
      const first = await attempt(batch);
      return first?.runEnded && !handedOver ? again(first) : first;
    }, submitted.promise);
    // The seat's turn went to the next message with the first try.
    return result?.runEnded ? enqueue(key, null, () => again(result)) : result;
  }

  async function deliverOnce(room, target, text, messageId, images, batch) {
    const { ended } = batch;
    // Even an empty queue can have had a launch finish during a preview or a record write.
    const latest = await latestRoom(room.project.id, room.terminalId, room.submittedSegmentId).catch(() => null);
    if (!latest) return batch.item ? null : failed(target, translate('这个席位或运行在本窗格中不可用。'));
    if (!hasSegment(latest, room.submittedSegmentId)) return failed(target, translate(switched));
    if (ended) {
      // Only a run seen to have ended frees its seat. A closing one still has its process.
      const over = latest.runs.find(run => run.id === ended.runId);
      if (!over || active(over) && !await awaitEnd(latest, over)) return ended;
      latest.runs = latest.runs.map(run => run === over && active(run) ? { ...run, state: 'done' } : run);
      if (batch.item && batch.item.endedRun !== ended.runId && !await batch.claim({ preparing: true })) return null;
    }
    const chosen = targetRun(latest, ended ?? target);
    // An ended copy is answered by the run that goes on with its conversation, if one does.
    const run = (target.runId || ended) && chosen && !active(chosen)
      ? latest.runs.find(other => active(other) && conversationOf(other) === conversationOf(chosen)) ?? chosen : chosen;
    if (batch.item && !latest.conductor) return null;
    return batch.item ? retryDelivery(latest, target, run, text, messageId, images, batch)
      : deliver(latest, target, run, text, messageId, images, false, batch);
  }

  async function latestRoom(projectId, terminalId, submittedSegmentId) {
    // The roster read can span a lead switch. Only the submitted segment identifies the conversation.
    let room;
    do {
      room = await getScope(projectId, terminalId);
    } while (hasSegment(room, submittedSegmentId) && !current(room));
    return { ...room, terminalId, submittedSegmentId };
  }

  async function submissionRoom(projectId, terminalId, submittedSegmentId) {
    const room = await latestRoom(projectId, terminalId, submittedSegmentId);
    if (!hasSegment(room, submittedSegmentId)) throw new Error(translate(switched));
    return room;
  }

  async function previews(images, turn) {
    if (!images.length || turn.cancelled) return [];
    // Match the renderer deadline in picture-thumbnail-decoder.cjs. Only the previews are optional.
    const skip = Promise.withResolvers();
    turn.skipPreview = () => skip.resolve([]);
    const timer = setTimeout(turn.skipPreview, 10_000);
    try {
      const decoded = images.map(async image => ({ status: 'ready', src: await previewImage(image) }));
      return await Promise.race([Promise.all(decoded), skip.promise]);
    } finally {
      clearTimeout(timer);
      delete turn.skipPreview;
    }
  }

  async function prepare(input, id, { images }, submitted, turn) {
    const initial = submitted ?? await getScope(input.projectId, input.terminalId);
    turn.segmentId = initial.segmentId;
    if (await pending.has(id) || await sent(input, id) === true) throw new Error('留言编号重复。');
    if (!initial.conductor) throw new Error(conductorOff);
    const ssh = initial.project.kind === 'ssh';
    checkSendImages(images, ssh, translate);
    return { items: await previews(images, turn), ssh };
  }

  async function submit(input, id, checked, submitted, sendTo = deliverToRoom) {
    if (typeof id !== 'string' || !messageIdPattern.test(id)) throw new Error('留言编号格式无效。');
    if (sendingIds.has(id)) throw new Error('留言编号重复。');
    const { projectId, terminalId } = input;
    const turn = { projectId, terminalId };
    sendingIds.set(id, turn);
    try {
      const ready = prepare(input, id, checked, submitted, turn);
      const { result } = await enqueue(JSON.stringify([projectId, terminalId]), ready, async ({ items, ssh }) => {
        const room = !turn.cancelled && await submissionRoom(projectId, terminalId, turn.segmentId);
        if (turn.cancelled) throw turn.cancelled;
        if (!room.conductor) throw new Error(conductorOff);
        if (ssh !== (room.project.kind === 'ssh')) checkSendImages(checked.images, !ssh, translate);
        sendingIds.set(id, null); // Keep the id reserved through delivery.
        return send(room, id, checked, items, sendTo);
      });
      return await result;
    } finally { sendingIds.delete(id); }
  }

  async function send(room, messageId, { text, images, targets, withLead, resendOf }, items, sendTo) {
    const entry = { id: messageId, roomId: room.terminalId, segmentId: room.segmentId, turnId: null,
      at: now(), speaker: { kind: 'owner' }, provenance: 'owner_ipc', targets: targets.slice(), ...(withLead && { withLead: true }),
      blocks: [{ kind: 'text', text }] };
    if (images.length) entry.blocks.push({ kind: 'images', items, count: images.length, ...(!items.length && { omitted: true }) });
    let groups, stage;
    const delivered = await pending.recordSend(room, entry, resendOf, async original => {
      groups = entry.targets.map(target => targetRun(room, target)?.id ?? target.runId ?? `seat:${target.seat}`);
      if (sendTo === deliverToRoom) pending.retryEarlier(room, entry.targets.filter(target => {
        const run = targetRun(room, target);
        const seat = run ? seatIn(room, run.seat) : target.seat;
        const role = room.roles.find(role => role.id === seat);
        return role && seat !== room.leadSeat && (run && active(run) || role.presence?.state !== 'offline');
      }));
      stage = await pending.stage(room, entry, images, groups, async () => {
        if (!await record(room, entry, pending.waiting(room), original)) throw new Error('项目记录暂时无法保存消息，请重试。');
      });
    });
    // Release the pane as soon as all seats have their turns. One slow role cannot hold another's inbox.
    return { result: delivered ?? dispatch(room, entry, images, groups, stage, sendTo) };
  }

  async function dispatch(room, entry, images, groups, stage, sendTo) {
    const seen = new Map(), shared = {}, messageId = entry.id;
    const deliveries = await Promise.all(entry.targets.map(async (target, index) => {
      const key = groups[index];
      if (!seen.has(key)) {
        const claim = stage && (({ candidateRunId }) => stage.claim(index, candidateRunId));
        const own = chosenIn(entry.targets, groups, index);
        const delivery = sendTo(room, own, targetRun(room, own), entry.blocks[0].text, messageId, images, { shared, claim });
        seen.set(key, delivery);
        if (stage && groups.length > 1) await stage.settle(index, await delivery);
      }
      return { ...await seen.get(key), target };
    }));
    return { messageId, deliveries: await pending.add(room, entry, deliveries, images, groups) };
  }

  async function stopAndResume(projectId, terminalId, runId) {
    const changed = '这次运行已变化，请重新打开。', unconfirmed = '未能确认角色已经停止，请稍后重试。';
    if (!token(runId)) throw new Error(changed);
    const room = await getScope(projectId, terminalId), prior = room.runs.find(run => run.id === runId);
    const role = prior && room.roles.find(role => role.id === seatIn(room, prior.seat));
    if (!prior?.cwd || !role?.agent || !active(prior) || role.id === room.leadSeat || !current(room)) throw new Error(changed);
    const key = keyOf(room, role.id);
    if (resuming.has(key) || sending.has(key)) throw new Error('角色正在结束并继续，请稍后重试。');
    resuming.add(key);
    try {
      const receipt = await stop(terminalId, `dispatch:${runId}`).catch(() => null);
      if (receipt?.status === 'rejected') throw new Error(unconfirmed);
      const end = await confirmStop(prior, () => current(room), room);
      if (!end) throw new Error(unconfirmed);
      const latest = await getScope(projectId, terminalId);
      if (!current(room) || latest.runs.some(run => run.id !== runId && seatIn(latest, run.seat) === role.id && active(run))) throw new Error(changed);
      const startedSession = end.started?.session ?? (typeof end.startedSession === 'string' && end.startedSession.length <= 160 ? end.startedSession : null);
      const previous = [{ ...prior, session: startedSession ?? prior.session },
        ...roleRuns(latest, role.id).filter(run => run.id !== runId && !active(run) && run.startedAt <= prior.startedAt)]
        .find(run => run.session && run.agent === role.agent);
      if (!previous) throw new Error('找不到可以继续的上一段对话。');
      const text = translate('你上次的任务「{title}」卡住了，已经结束。请接着上次的对话把它做完。', { title: prior.title });
      const resume = (room, target, _prior, text, messageId, images, batch) =>
        deliver(room, target, { ...previous, state: 'stopped' }, text, messageId, images, true, batch);
      const result = await submit({ projectId, terminalId }, randomUUID(), { text, images: [], targets: [{ seat: role.id }] }, latest, resume);
      if (result.deliveries[0].status !== 'resumed') throw new Error(result.deliveries[0].reason || '没能让它接着做');
    } finally { resuming.delete(key); }
  }

  return {
    // The team is the owner's to talk to in conductor mode only, and only once it has a role besides the lead. With it off, or with the
    // lead alone, there is nobody to address: "@" names no member and searches the files; with it off a message to a role is refused.
    async members(projectId, terminalId) {
      const room = await getScope(projectId, terminalId);
      if (!room.conductor || !room.roles.some(role => role.id !== room.leadSeat)) return [];
      return room.roles.slice().sort((a, b) => Number(b.id === room.leadSeat) - Number(a.id === room.leadSeat)).map(role => memberOf(room, role));
    },
    async send(projectId, terminalId, payload) {
      const checked = checkSendBase(payload);
      const id = Object.hasOwn(payload, 'messageId') ? payload.messageId : randomUUID();
      return submit({ ...payload, projectId, terminalId }, id, checked);
    },
    // A run refused a message its inbox had. The record of the message, not today's roster, says whose it was.
    controlOwner: (runId, controlId) => controls.get(runId + ':' + controlId) ?? null,
    async refuseDelivery(projectId, terminalId, messageId, runId, reason) {
      const room = await getScope(projectId, terminalId);
      return pending.refuse({ ...room, terminalId }, messageId.toLowerCase(), runId, { runId, status: 'failed', reason: translate(reason) });
    },
    // A run was lost with a message it had not answered for. A word of the run itself, before or after this, wins.
    async loseDelivery(projectId, terminalId, messageId, runId, { status, reason }) {
      const room = await getScope(projectId, terminalId);
      return pending.lose({ ...room, terminalId }, messageId.toLowerCase(), runId, { runId, status, reason: translate(reason) });
    },
    stopAndResume, hasPending: pending.has, hasWaitingMail: pending.hasWaiting, refreshRoom: pending.refreshRoom, dispose: pending.dispose,
    forgetTerminal(terminalId) {
      cancelQueued(terminalId);
      return pending.forgetTerminal(terminalId);
    },
    async withdraw(projectId, terminalId, messageId, target) {
      if (!token(messageId) || !target || Object.keys(target).length !== 1 || !token(target.seat ?? target.runId)) throw new Error('无效的撤回请求。');
      await pending.withdraw(projectId, terminalId, messageId.toLowerCase(), target);
    },
  };
}

module.exports = { createRoomSend, submitRemote };
