const { randomUUID } = require('node:crypto');
const roomQueue = require('node:diagnostics_channel').channel('agentrix.room.intervention');
const { assertMessage } = require('../features/native-session/validate.cjs');
const { workerOf } = require('../features/cli-adapters/workers.cjs');
const { createRoomPending, hasSegment, messageIdPattern, OFFLINE_TTL, pendingDelivery, token, validTargets } = require('./room-pending.cjs');
const OFFLINE_WORDS = require('../features/routing/offline-reasons.json');
const { replicaOfSeat, formatSeatReplica } = require('../features/routing/seat-rules.mjs');
const { seatOf, roomSeatName, ownerText, fitMessage, inboxRoom, SERVER_ROOM, RESUME_GONE } = require('./room-launch.cjs');
const { noLead } = require('../features/agents/interventions.cjs');

const conductorOff = '指挥家模式已关闭，不能 @ 角色。打开指挥家模式后再发。';
const switched = '这里已经换成新的对话，消息没有发出。';
const RESUMING = '角色正在结束并继续，请稍后重试。';
const SEAT_TAKEN = '这个角色正在做另一项任务，没能接着上次的对话。';
const NEVER_BEGAN = '它还没有开始做，没有可以接着的对话，所以没有结束它。可以先结束这次任务，再让总指挥重新派一次。';
const SCOPE_HELD = '{who}正在改同样的文件，没能让它接着做。请等那项任务结束后再试。';
const FILES_TAKEN = '{who}正在改同样的文件。';
// The run is over and its work did not go on. Only the words of an error reach the window: the stuck dialog knows this one by them (StuckDialog.tsx).
const ENDED_ONLY = '这次任务已经结束，但没有接着做：{reason}';
const OUTCOME_LIMIT = 64;
const RUN_ENDED = '接收这条消息的任务已经结束，消息没有送到，请再发一次。';
const RUN_LOST = '找不到接收这条消息的任务，它可能已经结束。请重新 @ 角色再发。';
// Of an SSH project, whose lead is never split.
const NO_LEAD = noLead();
const active = run => ['starting', 'running', 'waiting'].includes(run.state);
// The roster seat a run holds: the lead may have named it by an alias such as developer/frontend.
const seatIn = (room, seat) => seatOf(seat, room.roles.map(role => role.id));
const roleRuns = (room, seat, runs = room.runs) => runs.filter(run => seatIn(room, run.seat) === seat)
  .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
// Why nobody holds a seat for the owner's message, or null when a member does.
function seatRefusal(room, seat) {
  if (seat === room.leadSeat) return '这个角色现在是总指挥。直接发消息给它就行，不用 @。';
  return room.roles.some(role => role.id === seat) ? null : '这个角色已停用或不在团队里了。请先在团队里启用它，再发一次。';
}
// The copies of a seat at work (开发, 开发 #2). First the one a plain "@开发" goes to: the copy with the plain name, else the newest.
const copiesAtWork = (room, seat, runs) => roleRuns(room, seat, runs).filter(active)
  .filter((run, i, all) => all.findIndex(other => other.seat === run.seat) === i)
  .sort((a, b) => Number(!!replicaOfSeat(a.seat)) - Number(!!replicaOfSeat(b.seat)));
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

function checkSshImages(images) {
  for (const image of images) {
    if (typeof image !== 'string') throw new Error('只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    const head = SSH_IMAGE_PREFIX.exec(image);
    if (!head) throw new Error('只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    const body = image.slice(head[0].length);
    if (!body || !/^[A-Za-z0-9+/=]+$/.test(body)) throw new Error('只支持发送 PNG、JPEG 或 WebP 格式的图片。');
    const data = Buffer.from(body, 'base64');
    if (!data.length || !imageMagicMatches(head[1], data)) throw new Error('只支持发送 PNG、JPEG 或 WebP 格式的图片。');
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

// The CLI a run goes on with as itself: its own route's (a researcher on another model than its seat's), else its seat's.
const resumedAgent = (run, role) => run.route?.agent ?? role.agent;
// A seat's presence speaks of the seat's own CLI, never of another one a run of it goes on with.
const awayFor = (role, agent) => role.presence?.state === 'offline' && agent === role.agent;
const failed = (target, reason, runId = null) => ({ target, runId, status: 'failed', reason });
// A receipt's reason is saved as the source has it: the page puts it into words, in the language it has then (source-sentence.ts).
const fill = (text, values) => values
  ? text.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match))
  : text;

// withLead: the owner marked the lead as well and the lead got the same words its own way, so the record is of one message to all of them.
function checkSendBase({ text, images = [], targets, withLead, resendOf } = {}, imageCount = images?.length) {
  if (typeof text !== 'string' || !Array.isArray(images)) throw new Error('无效的房间请求。');
  if (!text.trim() && !imageCount) throw new Error('消息是空的。请输入文字或附上图片再发送。');
  if (text) assertMessage(text);
  if (!validTargets(targets)) throw new Error('请至少选择 1 个角色。');
  if (withLead !== undefined && withLead !== true) throw new Error('无效的房间请求。');
  return { text, images, targets, withLead: withLead === true, resendOf };
}

// What a message may hold whoever it is for. What its way to a role has no room for goes as files (room-launch.cjs fitMessage).
function checkSendImages(images, ssh = false) {
  if (ssh) checkSshImages(images);
  if (images.length) assertMessage('', images);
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
  const { authorize, revoke, awaitStart, current, submissionRoom, checkTarget, saveFile } = deps;
  const { messageId, images } = message;
  const { claim, item: retry } = batch;
  const proofRoom = room;
  const seat = seatIn(room, run.seat);
  const check = () => checkTarget?.(room, seat, run.id) ?? room;
  const fail = reason => failed(target, reason, run.id);
  // While several copies of the seat work, the receipt names the one that got the message.
  const copies = copiesAtWork(room, seat), one = copies.length > 1 && copies.find(copy => copy.id === run.id);
  const receiver = one ? { receiver: roomSeatName(room, one.seat) } : {};
  // A proof belongs to one run. A new lead may have kept it, replaced it or made its seat unavailable.
  async function refreshRecipient() {
    room = await submissionRoom(room.project.id, room.terminalId, room.submittedSegmentId);
    checkTarget?.(room, seat);
    const latest = room.runs.find(item => item.id === run.id);
    const runEnded = !!latest && !active(latest);
    if (!latest || runEnded || seatIn(room, latest.seat) !== seat) throw Object.assign(new Error(runEnded ? RUN_ENDED : RUN_LOST), { runEnded });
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
    if (room.project.kind !== 'ssh') {
      // A run found busy at a start comes without its folder: the pane's is of the same team.
      const space = await inboxRoom({ id: run.id, cwd: run.cwd ?? room.cwd });
      message = { ...message, ...await fitMessage(message, space, (name, data) => saveFile(room, run, name, data)) };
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
  const { launch, uploadRemoteImages, now, continued, conversationOf, saveFile } = deps;
  return async function deliver(room, target, prior, text, messageId, images, batch = {}) {
    // The run the owner had stopped to go on with: its own conversation is resumed, beside the other copies at work, or nothing is.
    // Such a message never waits: whoever has the seat when its wait ends is at another task.
    const strictResume = batch.stopped;
    const wait = reason => strictResume ? failed(target, reason, prior.id) : ({ target, runId: prior?.id ?? null, status: 'waiting', reason, expiresAt: now() + OFFLINE_TTL });
    if (!room.conductor) return batch.item ? null : wait(conductorOff);
    if (!prior && target.runId) return failed(target, RUN_LOST);
    const seat = prior ? seatIn(room, prior.seat) : target.seat, refusal = seatRefusal(room, seat);
    if (refusal) return failed(target, refusal);
    const role = room.roles.find(role => role.id === seat);
    const running = prior && active(prior), ssh = room.project.kind === 'ssh';
    let message = { text: ownerText(messageId, text), messageId, images };
    try {
      const agent = running ? prior.agent ?? role.agent : batch.ended || strictResume ? resumedAgent(prior, role) : role.agent;
      if (!running && awayFor(role, agent)) return wait(OFFLINE_WORDS[role.presence.reason] ?? '角色离线');
      if (images.length && !workerOf(agent)?.roomImages) {
        return failed(target, '这个角色收不了图片：当前使用的工具没有图片输入。', prior?.id);
      }
      const shared = batch.shared ?? batch;
      if (ssh) {
        checkSshImages(images);
        message = { ...message, ...await (shared.fitted ??= fitMessage(message, SERVER_ROOM, (name, data) => saveFile(room, null, name, data))) };
      }
      const needsUpload = ssh && message.images.length && workerOf(agent)?.sshImages === 'upload' && uploadRemoteImages;
      const upload = needsUpload ? () => shared.upload ??= uploadRemoteImages(room, message.images) : null;
      if (running) return await joinRun(deps, room, prior, target, message, batch, upload);
      if (upload) {
        const uploaded = await upload();
        if (uploaded?.status === 'offline') return wait(OFFLINE_WORDS[uploaded.reason || 'ssh'] ?? '角色离线');
        if (uploaded?.status !== 'ok' || !uploaded.imageIds?.length) return failed(target, '图片上传中断，消息未发出，请重连后再试。', prior?.id);
        message.imageIds = uploaded.imageIds;
      }
      const previous = prior?.session ? prior : null, { ended } = batch;
      // A message whose run ended under it goes on in that run's own conversation, with no more access than the run had, and a stopped run with just that.
      if (ended && !previous) return failed(target, RESUME_GONE, prior?.id);
      const request = { ...message, ...((ended || strictResume) && { sameAccess: true }),
        readOnly: strictResume ? prior.readOnly === true : role.access !== 'all' || !!ended && prior.readOnly === true, previous, includeBackground: !!prior && !previous,
        ...(strictResume && { stopped: strictResume }) };
      const begin = async options => {
        if (batch.item && !await batch.claim({ preparing: true })) return null;
        return launch(room, role, options, batch.claim, !!batch.item);
      };
      const first = await begin(request);
      if (!first) return null;
      let result = first;
      if (first.resumeUnavailable && (ended || strictResume)) return failed(target, RESUME_GONE, prior.id);
      if (first.resumeUnavailable && previous) {
        result = await begin({ ...request, previous: null, includeBackground: true });
        if (!result) return null;
      }
      if (result.offline) return wait(OFFLINE_WORDS[result.offline] ?? '角色离线');
      // A resume continues its own conversation only: a message for it never lands in another task of the seat.
      // So does one whose run ended under it, or for a copy the owner chose, which ended meanwhile, unless the run at work goes on with that very conversation.
      const other = (target.runId || ended) && result.busyRun?.id !== prior.id && conversationOf(result.busyRun ?? prior) !== conversationOf(prior);
      if (result.busyRun && (strictResume || other)) return failed(target, SEAT_TAKEN, prior?.id);
      if (result.busyRun) return await joinRun(deps, room, result.busyRun, target, message, batch, upload);
      if (result.blockedBy && strictResume) return failed(target, fill(FILES_TAKEN, { who: result.blockedBy.name }), prior.id);
      if (result.blockedBy) return { target, runId: null, status: 'queued', blockedBy: result.blockedBy, reason: fill('{who}正在改文件', { who: result.blockedBy.name }) };
      // The server may have started the role before its channel went: the message is not called unsent.
      if (result.status === 'unknown') return { target, runId: null, status: 'unknown', reason: result.reason };
      if (!result.runId) return failed(target, result.reason || '角色启动失败。', result.failedRunId);
      if (prior) continued.set(result.runId, conversationOf(prior));
      // A start held until the computer has room has the message in its brief: settled like any start, never kept as waiting mail.
      return { target, runId: result.runId, status: previous && result === first ? 'resumed' : 'started',
        ...(result.status === 'waiting' && { reason: result.reason }),
        ...(role.access === 'scoped' && !strictResume && { accessNote: 'scope_required' }) };
    } catch (error) {
      if (error?.conductorOff) return batch.item ? null : wait(conductorOff);
      if (error?.offline && !running) return wait(OFFLINE_WORDS[error.offline] ?? '角色离线');
      return failed(target, /[\u4e00-\u9fff]/.test(error?.message) ? error.message : '角色未能收到消息。', error?.failedRunId ?? prior?.id);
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
  pendingDirectory, scheduleTimer, report, blockedWriter = () => null, carryOnScope = async () => null, uploadRemoteImages = null, saveFile, roomClosed,
  translate = fill }) {
  // By role, the queue of the copy that is being stopped and continued.
  const resuming = new Map(), sending = new Map(), sendingIds = new Map();
  // The conversation each run started here goes on with: the roster has its session only once the run has reported it.
  const continued = new Map(), conversationOf = run => continued.get(run.id) ?? run.session ?? run.id;
  // An ended copy is answered by the run that goes on with its conversation, if one does.
  const goesOnIn = (runs, run) => runs.find(other => active(other) && conversationOf(other) === conversationOf(run)) ?? run;
  const keyOf = (room, seat) => JSON.stringify([room.project.id, room.terminalId, seat]);
  const roleKeyOf = (room, target, run) => keyOf(room, run ? seatIn(room, run.seat) : target.seat);
  // Each copy at work has a queue of its own. A start goes into that of the plain copy, whose seat it takes, so two starts of a role follow each other.
  const queueOf = (room, target, run) => run && active(run)
    ? keyOf(room, formatSeatReplica(seatIn(room, run.seat), replicaOfSeat(run.seat))) : roleKeyOf(room, target, run);
  // While a copy is stopped and continued, its own messages and every start of its role are refused. The other copies go on.
  function heldBack(room, target, run) {
    const key = resuming.get(roleKeyOf(room, target, run));
    return !!key && (!(run && active(run)) || key === queueOf(room, target, run));
  }
  // What became of the work of each run the owner ended to let it carry on, for the lead's notice of that end (dispatch-intake.cjs): a promise of
  // { runId } of the run that goes on with it, null where none does, or of nothing while the run is not known to have ended.
  const outcomes = new Map();
  function noteOutcome(runId) {
    const outcome = Promise.withResolvers();
    outcomes.delete(runId);
    outcomes.set(runId, outcome.promise);
    if (outcomes.size > OUTCOME_LIMIT) outcomes.delete(outcomes.keys().next().value);
    return outcome.resolve;
  }
  // The control each owner message went into a run's inbox as: the run's later word names the control only.
  const controls = new Map();
  function noteControl(runId, controlId, messageId) {
    controls.set(runId + ':' + controlId, messageId);
    if (controls.size > 1024) controls.delete(controls.keys().next().value);
  }
  const deliver = createRoomDelivery({ intervene, noteControl, launch, authorize, revoke, awaitStart, uploadRemoteImages, saveFile, now, current, checkTarget, submissionRoom,
    continued, conversationOf });
  const pending = createRoomPending({ directory: pendingDirectory, scope: getScope, closed: roomClosed, now, scheduleTimer, publish: completeTargets,
    report, sent, saved, latest, settled, recovered, recipientOf,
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
        if (blocker) return { status: 'queued', blockedBy: blocker, reason: fill('{who}正在改文件', { who: blocker.name }) };
      }
    }
    return deliver(room, target, prior, text, messageId, images, batch);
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
    const refused = () => batch.item ? null : failed(target, RESUMING, prior?.id);
    if (heldBack(room, target, prior)) return refused();
    // What waits because its run ended keeps that run: whichever copy has the seat by then is not whom it was for.
    const attempt = async batch => {
      const { ended, item } = batch, answer = await deliverOnce(room, target, text, messageId, images, batch);
      const result = answer?.heldBack ? refused() : answer;
      const kept = result ?? (item?.endedRun ? null : item);
      return ended && kept && pendingDelivery(kept) ? { ...kept, endedRun: ended.runId } : result;
    };
    // A run can end while the message is on its way. The second and last try goes as to an idle member, with pictures of its own.
    const again = async batch => {
      const result = await attempt({ ...batch, shared: {} });
      return result?.runEnded ? failed(target, result.reason || '角色未能收到消息。', batch.ended.runId) : result;
    };
    // Waits for the turn of `run`, the copy it is for as it is sent, or of a start. A turn that finds another copy, or none, moves on to that queue with nothing sent.
    const wait = async (run, ended) => {
      const submitted = Promise.withResolvers(), key = queueOf(room, target, run);
      let handedOver = false;
      const turn = { ...batch, key, runId: run?.id, ended, submitted() { handedOver = true; submitted.resolve(); } };
      const result = await enqueue(key, null, async () => {
        const first = await (ended ? again : attempt)(turn);
        return !ended && first?.runEnded && !handedOver ? again({ ...turn, ended: first }) : first;
      }, submitted.promise);
      if (result?.moveTo) return wait(result.moveTo.run, result.moveTo.ended);
      // The seat's turn went to the next message with the first try.
      return result?.runEnded ? wait(run && { ...run, state: 'done' }, result) : result;
    };
    return wait(target.runId && prior && !active(prior) ? goesOnIn(room.runs, prior) : prior, batch.ended);
  }

  async function deliverOnce(room, target, text, messageId, images, batch) {
    const { ended } = batch;
    // Even an empty queue can have had a launch finish during a preview or a record write.
    let closed = false;
    const latest = await latestRoom(room.project.id, room.terminalId, room.submittedSegmentId).catch(error => { closed = error?.roomClosed === true; });
    if (!latest) {
      return batch.item ? null : failed(target, closed ? '这个对话已经关闭，消息没有发出。' : '暂时读不到团队信息，消息没有发出，请稍后再发。');
    }
    if (!hasSegment(latest, room.submittedSegmentId)) return failed(target, switched);
    if (ended) {
      // Only a run seen to have ended frees its seat. A closing one still has its process.
      const over = latest.runs.find(run => run.id === ended.runId);
      if (!over || active(over) && !await awaitEnd(latest, over)) return ended;
      latest.runs = latest.runs.map(run => run === over && active(run) ? { ...run, state: 'done' } : run);
      if (batch.item && batch.item.endedRun !== ended.runId && !await batch.claim({ preparing: true })) return null;
    }
    // It stays with the copy it has waited for: a plain "@开发" would find another one if that started meanwhile, behind later messages.
    const own = !ended && latest.runs.find(run => run.id === batch.runId);
    const chosen = own && copiesAtWork(latest, seatIn(latest, own.seat)).includes(own) ? own : targetRun(latest, ended ?? target);
    const run = (target.runId || ended) && chosen && !active(chosen) ? goesOnIn(latest.runs, chosen) : chosen;
    if (batch.item && !latest.conductor) return null;
    if (heldBack(latest, target, run)) return { heldBack: true };
    if (queueOf(latest, target, run) !== batch.key) return { moveTo: { run, ended } };
    return batch.item ? retryDelivery(latest, target, run, text, messageId, images, batch)
      : deliver(latest, target, run, text, messageId, images, batch);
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
    if (!hasSegment(room, submittedSegmentId)) throw new Error(switched);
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
    checkSendImages(images, ssh);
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
        if (ssh !== (room.project.kind === 'ssh')) checkSendImages(checked.images, !ssh);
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
    const changed = '这项任务的状态已经变了，请重新打开看看。', unconfirmed = '未能确认角色已经停止，请稍后重试。', nothing = '找不到可以继续的上一段对话。';
    if (!token(runId)) throw new Error(changed);
    const room = await getScope(projectId, terminalId), prior = room.runs.find(run => run.id === runId);
    const role = prior && room.roles.find(role => role.id === seatIn(room, prior.seat));
    if (!prior?.cwd || !role?.agent || !active(prior) || role.id === room.leadSeat || !current(room)) throw new Error(changed);
    const othersIn = at => roleRuns(at, role.id).filter(run => run.id !== runId && active(run));
    const taken = others => others.some(run => conversationOf(run) === conversationOf(prior));
    const roleKey = keyOf(room, role.id), key = queueOf(room, null, prior), others = othersIn(room);
    const starting = sending.has(roleKey) && !others.some(run => queueOf(room, null, run) === roleKey);
    if (resuming.has(roleKey) || sending.has(key) || starting) throw new Error(RESUMING);
    // What already rules the resume out is said before anything is stopped. An earlier conversation of the role is another task.
    if (!room.conductor) throw new Error(conductorOff);
    const agent = resumedAgent(prior, role);
    if (awayFor(role, agent)) throw new Error(OFFLINE_WORDS[role.presence.reason] ?? '角色离线');
    if (taken(others)) throw new Error(SEAT_TAKEN);
    if (!prior.session || prior.agent !== agent) throw new Error(prior.state === 'starting' ? NEVER_BEGAN : nothing);
    resuming.set(roleKey, key);
    let settle, outcome = null;
    try {
      const { allow, reason, blockedBy } = await carryOnScope(room, role, prior) ?? {};
      if (reason || blockedBy) throw new Error(reason ?? translate(SCOPE_HELD, { who: blockedBy.name }));
      settle = noteOutcome(runId);
      const receipt = await stop(terminalId, `dispatch:${runId}`).catch(() => null);
      if (receipt?.status === 'rejected') throw new Error(unconfirmed);
      const end = await confirmStop(prior, () => current(room), room);
      if (!end) throw new Error(unconfirmed);
      outcome = { runId: null };
      const latest = await getScope(projectId, terminalId);
      if (!current(room)) throw new Error(changed);
      if (taken(othersIn(latest))) throw new Error(SEAT_TAKEN);
      const startedSession = end.started?.session ?? (typeof end.startedSession === 'string' && end.startedSession.length <= 160 ? end.startedSession : null);
      const previous = { ...prior, session: startedSession ?? prior.session, state: 'stopped' };
      const text = translate('你上次的任务「{title}」卡住了，已经结束。请接着上次的对话把它做完。', { title: prior.title });
      const resume = (room, target, _prior, text, messageId, images, batch) =>
        deliver(room, target, previous, text, messageId, images, { ...batch, stopped: { id: runId, seat: prior.seat, ...(allow && { allow }) } });
      // The message names the run: sent again, it must not reach another task of the role.
      const { deliveries: [next] } = await submit({ projectId, terminalId }, randomUUID(), { text, images: [], targets: [{ runId }] }, latest, resume);
      if (next.status !== 'resumed') throw new Error(next.reason || '角色启动失败。');
      outcome = { runId: next.runId };
    } catch (error) {
      if (!outcome) throw error;
      throw new Error(translate(ENDED_ONLY, { reason: translate(error.message) }), { cause: error });
    } finally { resuming.delete(roleKey); settle?.(outcome); }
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
      return pending.refuse({ ...room, terminalId }, messageId.toLowerCase(), runId, { runId, status: 'failed', reason });
    },
    // A run was lost with a message it had not answered for. A word of the run itself, before or after this, wins.
    async loseDelivery(projectId, terminalId, messageId, runId, { status, reason }) {
      const room = await getScope(projectId, terminalId);
      return pending.lose({ ...room, terminalId }, messageId.toLowerCase(), runId, { runId, status, reason });
    },
    stopAndResume, carryOnOf: runId => outcomes.get(runId), hasPending: pending.has, hasWaitingMail: pending.hasWaiting, refreshRoom: pending.refreshRoom, dispose: pending.dispose,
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

module.exports = { createRoomSend, submitRemote, seatRefusal, ENDED_ONLY, RUN_ENDED, RUN_LOST, NO_LEAD };
