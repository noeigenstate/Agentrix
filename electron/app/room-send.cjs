const { randomUUID } = require('node:crypto');
const { validImages } = require('../features/native-session/validate.cjs');
const { workerOf } = require('../features/cli-adapters/workers.cjs');
const { createRoomPending, messageIdPattern, OFFLINE_TTL } = require('./room-pending.cjs');
const OFFLINE_WORDS = require('../features/routing/offline-reasons.json');
const { seatOf } = require('./room-launch.cjs');

const token = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value);
const active = run => ['starting', 'running', 'waiting'].includes(run.state);
// The roster seat a run holds: the lead may have named it by an alias such as developer/frontend.
const seatIn = (room, seat) => seatOf(seat, room.roles.map(role => role.id));
const roleRuns = (room, seat, runs = room.runs) => runs.filter(run => seatIn(room, run.seat) === seat)
  .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
const SSH_MAX_IMAGES = 4;
const SSH_MAX_RAW_BYTES = 4 * 1024 * 1024;
const SSH_MAX_DATA_URL_BYTES = 5_600_000;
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
function targetRun(room, target, runs = room.runs) {
  if (target.runId) return runs.find(run => run.id === target.runId);
  const candidates = roleRuns(room, target.seat, runs);
  return candidates.find(active) ?? candidates[0];
}
const failed = (target, reason, runId = null) => ({ target, runId, status: 'failed', reason });
const defaultTranslate = (text, values) => values
  ? text.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match))
  : text;

function ownerText(messageId, text) {
  return `[Agentrix] 主人 @你（message_id=${messageId}）：\n${text}\n\n请用 reply_owner 回答后继续手上的工作。`;
}

// withLead: the owner marked the lead as well and the lead got the same words its own way, so the record is of one message to all of them.
function checkSendBase({ text, images = [], targets, withLead } = {}) {
  if (typeof text !== 'string' || text.length > 3800 || !Array.isArray(images) || !text.trim() && !images.length) {
    throw new Error('请输入消息。发给角色的文字最多 3800 字，附件最多 8 张。');
  }
  if (!Array.isArray(targets) || targets.length < 1 || targets.some(target => !target || typeof target !== 'object'
    || Object.keys(target).length !== 1 || !token(target.seat ?? target.runId))) throw new Error('请至少选择 1 个角色。');
  if (withLead !== undefined && withLead !== true) throw new Error('无效的房间请求。');
  return { text, images, targets, withLead: withLead === true };
}

function checkSendImages(images, ssh = false) {
  if (ssh) {
    checkSshImages(images);
  } else if (!validImages(images) || images.reduce((size, image) => size + image.length, 0) > 12 * 1024 * 1024) {
    throw new Error('请输入消息。发给角色的文字最多 3800 字，附件最多 8 张。');
  }
}

function checkSend(payload, { ssh = false } = {}) {
  const checked = checkSendBase(payload);
  checkSendImages(checked.images, ssh);
  return checked;
}

function createRoomDelivery({ intervene, launch, authorize, awaitStart, uploadRemoteImages, now, translate }) {
  const fail = (target, reason, runId = null) => failed(target, translate(reason), runId);
  return async function deliver(room, target, prior, text, messageId, images, strictResume = false, batch = {}) {
    const role = room.roles.find(role => role.id === (prior ? seatIn(room, prior.seat) : target.seat));
    if (!role || role.id === room.leadSeat) return fail(target, '这个席位或运行在本窗格中不可用。');
    const marked = ownerText(messageId, text);
    try {
      const running = prior && active(prior);
      if (!running && role.presence?.state === 'offline') {
        const reason = OFFLINE_WORDS[role.presence.reason] ?? '角色离线';
        return { target, runId: prior?.id ?? null, status: 'waiting', reason: translate(reason), expiresAt: now() + OFFLINE_TTL };
      }
      const agent = running ? prior.agent ?? role.agent : role.agent;
      if (images.length && !workerOf(agent)?.roomImages) {
        return fail(target, '这个角色收不了图片：当前使用的工具没有图片输入。', prior?.id);
      }
      if (images.length && room.project.kind === 'ssh') checkSshImages(images);
      const needsUpload = room.project.kind === 'ssh' && images.length && workerOf(agent)?.sshImages === 'upload' && uploadRemoteImages;
      const upload = () => batch.upload ??= uploadRemoteImages(room, images);
      // A role runs one task at a time: a message to a running role joins its run.
      const joinRun = async (run, imageIds = null) => {
        if (room.project.kind !== 'ssh' && images.reduce((size, image) => size + image.length, 0) > 2 * 1024 * 1024) {
          return fail(target, '发给运行中角色的附件合计不得超过 2 MB。', run.id);
        }
        if (!await authorize(room, messageId, run.id)) return fail(target, '项目记录暂时无法保存投递凭据。', run.id);
        if (run.state === 'starting' && !await awaitStart(room, run.id)) return fail(target, '角色未能确认启动。', run.id);
        if (needsUpload && !imageIds) {
          const uploaded = await upload();
          if (uploaded?.status !== 'ok' || !uploaded.imageIds?.length) return fail(target, '图片上传中断，消息未发出，请重连后再试。', run.id);
          imageIds = uploaded.imageIds;
        }
        const receipt = imageIds
          ? await intervene(room.terminalId, `dispatch:${run.id}`, marked, messageId, images, { imageIds })
          : await intervene(room.terminalId, `dispatch:${run.id}`, marked, messageId, images);
        if (receipt.status === 'rejected') return fail(target, receipt.reason || (images.length ? '这个角色收不了图片：当前会话拒绝了附件。' : '角色结束前未收到消息。'), run.id);
        if (receipt.status === 'unknown') return { target, runId: run.id, status: 'unknown', ...(receipt.reason && { reason: receipt.reason }) };
        return { target, runId: run.id, status: ['delivered', 'consumed'].includes(receipt.status) ? 'delivered' : 'queued' };
      };
      if (running) return await joinRun(prior);
      let imageIds = null;
      if (needsUpload) {
        const uploaded = await upload();
        if (uploaded?.status === 'offline') {
          const reason = translate(OFFLINE_WORDS[uploaded.reason || 'ssh'] ?? '角色离线');
          return strictResume ? failed(target, reason, prior?.id)
            : { target, runId: prior?.id ?? null, status: 'waiting', reason, expiresAt: now() + OFFLINE_TTL };
        }
        if (uploaded?.status !== 'ok' || !uploaded.imageIds?.length) return fail(target, '图片上传中断，消息未发出，请重连后再试。', prior?.id);
        imageIds = uploaded.imageIds;
      }
      const previous = prior?.session ? prior : null;
      const request = { text: marked, messageId, images, ...(imageIds && { imageIds }),
        readOnly: strictResume || role.access !== 'all', previous, includeBackground: !!prior && !previous };
      const first = await launch(room, role, request);
      const result = first.resumeUnavailable && previous && !strictResume ? await launch(room, role, { ...request, previous: null, includeBackground: true }) : first;
      if (result.offline) {
        const reason = translate(OFFLINE_WORDS[result.offline] ?? '角色离线');
        return strictResume ? failed(target, reason, prior?.id)
          : { target, runId: prior?.id ?? null, status: 'waiting', reason, expiresAt: now() + OFFLINE_TTL };
      }
      // A resume continues its own conversation only: a message for it never lands in another task of the seat.
      if (result.busyRun && strictResume) return fail(target, '这个角色正在做另一项任务，没能接着上次的对话。', prior?.id);
      if (result.busyRun) return await joinRun({ ...result.busyRun, state: result.busyRun.state ?? 'running' }, imageIds);
      if (result.blockedBy) return { target, runId: null, status: 'queued', blockedBy: result.blockedBy, reason: translate('{who}正在改文件', { who: result.blockedBy.name }) };
      if (!result.runId) return fail(target, result.reason || '角色启动失败。');
      return { target, runId: result.runId, status: previous && result === first ? 'resumed' : 'started',
        ...(role.access === 'scoped' && { accessNote: 'scope_required' }) };
    } catch (error) {
      return fail(target, error?.message || '角色未能收到消息。', prior?.id);
    }
  };
}

function memberOf(room, role) {
  const runs = roleRuns(room, role.id);
  const running = runs.filter(active), stuck = runs.find(run => run.stuck)?.stuck;
  const presence = running.some(run => run.state !== 'starting') ? { state: 'online' } : role.presence;
  return { seat: role.id, name: role.name, model: role.model, agent: role.agent, billing: role.billing ?? role.agent,
    running: running.map(run => ({ runId: run.id, title: run.title })), lastRunId: runs[0]?.id ?? null,
    ...(runs.some(run => run.state === 'waiting') && { awaiting: true }),
    ...(stuck && { stuck }), ...(presence && { presence }) };
}

function createRoomSend({ scope, record, intervene, launch, stop, confirmStop, current = () => true,
  authorize = () => true, awaitStart = () => true, completeTargets = () => {}, previewImage = src => src, now = Date.now,
  pendingDirectory, scheduleTimer, report, blockedWriter = () => null, uploadRemoteImages = null, roomClosed,
  translate = defaultTranslate }) {
  const resuming = new Set(), sending = new Map(), sendingIds = new Set();
  const keyOf = (room, seat) => JSON.stringify([room.project.id, room.terminalId, seat]);
  const deliver = createRoomDelivery({ intervene, launch, authorize, awaitStart, uploadRemoteImages, now, translate });
  const pending = createRoomPending({ directory: pendingDirectory, scope: getScope, closed: roomClosed, now, scheduleTimer, publish: completeTargets,
    report, translate,
    validate: ({ entry, images }) => checkSend({ text: entry.blocks[0].text, images, targets: entry.deliveries.map(item => item.target) }),
    async retry(room, item, { entry, images }, claim) {
      const prior = targetRun(room, item.target);
      const role = room.roles.find(role => role.id === (prior ? seatIn(room, prior.seat) : item.target.seat));
      // A message kept for a member waits while the team is off: it is not delivered into a conversation that works alone.
      if (!room.conductor) return null;
      if (role && !(prior && active(prior))) {
        if (role.presence?.state === 'offline') return null;
        if (role.access === 'all') {
          let blocker;
          try { blocker = await blockedWriter(room, prior); }
          catch (error) {
            if (room.project.kind === 'ssh') return null;
            throw error;
          }
          if (blocker?.uncertain) return null;
          if (blocker && blocker.seat === item.blockedBy?.seat) return null;
          if (blocker) return { status: 'queued', blockedBy: blocker, reason: translate('{who}正在改文件', { who: blocker.name }) };
        }
      }
      await claim();
      return deliverToRoom(room, item.target, prior, entry.blocks[0].text, entry.id, images);
    },
  });
  async function getScope(projectId, terminalId) {
    if (!token(projectId) || !token(terminalId)) throw Object.assign(new Error('无效的房间请求。'), { roomClosed: true });
    return scope(projectId, terminalId);
  }

  // Deliveries to one seat go one after another: a message queued behind another reads the roster again, so two quick messages to an
  // idle role start one run and the second joins it.
  async function deliverToRoom(room, target, prior, text, messageId, images, batch) {
    const key = keyOf(room, prior ? seatIn(room, prior.seat) : target.seat);
    if (resuming.has(key)) return failed(target, translate('角色正在结束并继续，请稍后重试。'), prior?.id);
    const ahead = sending.get(key);
    const turn = (ahead ?? Promise.resolve()).then(async () => {
      if (!ahead) return deliver(room, target, prior, text, messageId, images, false, batch);
      const latest = await getScope(room.project.id, room.terminalId).then(next => ({ ...room, runs: next.runs }), () => room);
      return deliver(latest, target, targetRun(latest, target) ?? prior, text, messageId, images, false, batch);
    });
    const tail = turn.catch(() => {});
    sending.set(key, tail);
    try { return await turn; }
    finally { if (sending.get(key) === tail) sending.delete(key); }
  }

  async function withMessageId(id, action) {
    if (typeof id !== 'string' || !messageIdPattern.test(id)) throw new Error('留言编号格式无效。');
    const duplicate = '留言编号重复。';
    if (sendingIds.has(id)) throw new Error(duplicate);
    sendingIds.add(id);
    try {
      if (await pending.has(id)) throw new Error(duplicate);
      return await action(id);
    } finally { sendingIds.delete(id); }
  }

  async function send(room, messageId, { text, images, targets, withLead }, sendTo = deliverToRoom) {
    const items = await Promise.all(images.map(async image => ({ status: 'ready', src: await previewImage(image) })));
    const entry = { id: messageId, roomId: room.terminalId, segmentId: room.segmentId, turnId: null,
      at: now(), speaker: { kind: 'owner' }, provenance: 'owner_ipc', targets, ...(withLead && { withLead: true }),
      blocks: [{ kind: 'text', text }, ...(items.length ? [{ kind: 'images', items, count: items.length }] : [])] };
    if (!await record(room, entry)) throw new Error('项目记录暂时无法保存消息，请重试。');
    const seen = new Map(), groups = [], batch = {};
    const deliveries = await Promise.all(targets.map(async (target, index) => {
      const prior = targetRun(room, target), key = prior?.id ?? target.runId ?? `seat:${target.seat}`;
      groups[index] = key;
      if (!seen.has(key)) seen.set(key, sendTo(room, target, prior, text, messageId, images, batch));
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
      const result = await withMessageId(randomUUID(), id => send(latest, id, { text, images: [], targets: [{ seat: role.id }] }, resume));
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
      return withMessageId(id, async messageId => {
        const room = await getScope(projectId, terminalId);
        if (!room.conductor) throw new Error('指挥家模式已关闭，不能 @ 角色。打开指挥家模式后再发。');
        checkSendImages(checked.images, room.project.kind === 'ssh');
        return send({ ...room, terminalId }, messageId, checked);
      });
    },
    stopAndResume, refreshRoom: pending.refreshRoom, forgetTerminal: pending.forgetTerminal, dispose: pending.dispose,
    async withdraw(projectId, terminalId, messageId, target) {
      if (!token(messageId) || !target || Object.keys(target).length !== 1 || !token(target.seat ?? target.runId)) throw new Error('无效的撤回请求。');
      await pending.withdraw(projectId, terminalId, messageId, target);
    },
  };
}

module.exports = { createRoomSend };
