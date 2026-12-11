const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { leadRunRegistry } = require('../features/agents/lead-runs.cjs');
const { workerOf, workerManifest } = require('../features/cli-adapters/workers.cjs');
const { locateTeam } = require('../features/team/team-locate.cjs');

const RESUME_SESSION = /^[A-Za-z0-9][\w-]{0,159}$/;
const UUID_RE = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

async function writerBoard(cwd) {
  const location = await locateTeam(cwd, { details: true });
  if (location.status === 'git_error') throw new Error('暂时无法核对正在改文件的角色。');
  return location.team;
}

function blockedByOf(worker, room) {
  if (!worker) return null;
  const seat = worker.seat || room.runs?.find(run => run.id === worker.id)?.seat || worker.id;
  const title = typeof worker.title === 'string' ? worker.title.trim() : '';
  return { seat, name: room.roles.find(role => role.id === seat)?.name || title || seat };
}

function blockingWriter(team, room) {
  const worker = team?.live().find(row => row.readOnly === false || row.readOnly === undefined && !['调查', '审查'].includes(row.role));
  return blockedByOf(worker, room);
}

async function reserveWriter(team, room, binding, role) {
  if (!team) return;
  await team.locked(() => {
    const blockedBy = blockingWriter(team, room);
    if (blockedBy) throw Object.assign(new Error('角色正在改文件'), { blockedBy });
    team.register({ ...binding, role: '执行', model: role.model }, binding.id);
  });
}

const REMOTE_LAUNCH_REASONS = Object.freeze({
  conductor_required: '远程窗格的指挥家模式已关闭，请打开后再 @ 角色。',
  unknown_seat: '远程团队里没有启用这个角色，请检查团队配置后再试。',
  agent_mismatch: '这个角色的模型配置已变化，请刷新后再 @。',
  read_only_required: '这个角色只支持只读对话，无法直接修改远程文件，请刷新后再试。',
  invalid_cwd: '远程工作目录不存在或超出项目范围，请检查目录后再试。',
  worker_unavailable: '远程连接已断开或助手尚未就绪，请等待重连后再试。',
  duplicate_run: '这次启动请求已提交，请勿重复发送。',
  timeout: '启动远程角色超时，请重试。',
  io_error: '远程服务器暂时无法准备任务文件，请检查权限或磁盘空间后重试。',
  spawn_failed: '远程服务器暂时无法启动角色进程，请重试。',
  spawn_error: '远程服务器暂时无法启动角色进程，请重试。',
  spawn: '远程服务器暂时无法启动角色进程，请重试。',
  'helper-exit': '远程角色启动中断，请重试。',
  unconfirmed: '远程角色未能确认启动，请重试。',
  invalid_request: '这次远程启动请求无效，请重新发送。',
  invalid_peer_ask: '这次角色间唤醒请求无效，请重试。',
});
const REMOTE_IMAGE_REASONS = Object.freeze({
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
});
const REMOTE_LAUNCH_FALLBACK = '远程角色未能启动，请重试。';

function remoteLaunchFailure(code, reason, agent) {
  const key = typeof code === 'string' ? code.trim() : '';
  if (key === 'image_unsupported') {
    return workerOf(agent)?.imageInputBySession
      ? `这个角色收不了图片：当前 ${workerManifest(agent).label} 会话没有提供图片输入。`
      : '这个角色收不了图片：当前使用的工具没有图片输入。';
  }
  if (key && Object.hasOwn(REMOTE_IMAGE_REASONS, key)) return REMOTE_IMAGE_REASONS[key];
  if (/executable|enoent|not (installed|found)|command not found/i.test(`${code ?? ''} ${reason ?? ''}`)) {
    return '找不到这个角色需要的 CLI，请先在远程服务器上安装。';
  }
  return key && Object.hasOwn(REMOTE_LAUNCH_REASONS, key) ? REMOTE_LAUNCH_REASONS[key] : REMOTE_LAUNCH_FALLBACK;
}

function validPeerAsk(peerAsk, roleId) {
  return !!peerAsk && typeof peerAsk === 'object' && UUID_RE.test(peerAsk.id) && UUID_RE.test(peerAsk.runId)
    && typeof peerAsk.seat === 'string' && !!peerAsk.seat && peerAsk.seat !== roleId
    && typeof peerAsk.taskId === 'string' && peerAsk.taskId.length >= 1 && peerAsk.taskId.length <= 160;
}

async function prepareRemoteImages(room, role, runId, { images, imageIds }, { uploadRemoteImages, stashBrokerImages }) {
  if (!images.length && !imageIds?.length) return { ok: true, fields: {} };
  if (workerOf(role.agent)?.sshImages === 'broker') {
    if (!stashBrokerImages) return { ok: false, reason: '这个角色收不了图片：当前使用的工具没有图片输入。' };
    try {
      stashBrokerImages(room, runId, runId, images, { kind: 'launch' });
      return { ok: true, fields: { brokerImageRef: runId }, stashed: true };
    } catch (error) {
      return { ok: false, reason: /[一-鿿]/.test(error?.message ?? '') ? error.message : remoteLaunchFailure(error?.code, error?.message, role.agent) };
    }
  }
  if (Array.isArray(imageIds) && imageIds.length) return { ok: true, fields: { imageIds } };
  if (!uploadRemoteImages) return { ok: false, reason: '图片上传中断，消息未发出，请重连后再试。' };
  try {
    const uploaded = await uploadRemoteImages(room, images);
    if (uploaded?.status === 'offline') return { ok: false, offline: uploaded.reason || 'ssh' };
    if (uploaded?.status !== 'ok' || !uploaded.imageIds?.length) return { ok: false, reason: '图片上传中断，消息未发出，请重连后再试。' };
    return { ok: true, fields: { imageIds: uploaded.imageIds } };
  } catch (error) {
    return { ok: false, reason: /[一-鿿]/.test(error?.message ?? '') ? error.message : remoteLaunchFailure(error?.code, error?.message, role.agent) };
  }
}

function startFailure(event) {
  if (!event) return '角色未能启动。';
  if (/executable|enoent|not (installed|found)|command not found/i.test(`${event.code} ${event.message}`)) return '找不到这个角色需要的 CLI，请先安装。';
  return `角色未能启动。${event.message || ''}`;
}

async function launchRemoteRole(room, role, request, deps) {
  const { current, admit, unadmit, remoteLaunch, clearBrokerImages, now } = deps;
  const { previous, messageId, text, images = [], imageIds, includeBackground, peerAsk } = request;
  if (peerAsk && (images.length || imageIds?.length)) return { reason: '角色间提问不支持附带图片。' };
  if (peerAsk && !validPeerAsk(peerAsk, role.id)) return { reason: '这次角色间唤醒请求无效，请重试。' };
  if (!remoteLaunch || !current(room)) return { reason: '请在这个窗格启动总指挥后再发送给角色。' };
  if (!workerOf(role.agent)?.sshImages) return { reason: '这个角色使用的工具暂不支持远程启动。' };
  const readOnly = request.readOnly === true || !!peerAsk || role.access !== 'all';
  const prev = peerAsk ? null : previous;
  if (prev && (prev.agent !== role.agent || typeof prev.session !== 'string' || !RESUME_SESSION.test(prev.session))) {
    return { resumeUnavailable: true };
  }
  const rawCwd = prev?.cwd ?? room.cwd;
  const cwd = typeof rawCwd === 'string' && rawCwd.startsWith('/') && !rawCwd.includes('\0') ? rawCwd : undefined;
  const label = peerAsk ? '回答同事' : '回答主人';
  const title = `${role.name} · ${label}`.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 1024) || label;
  const instructions = peerAsk
    ? '这是同事的一次只读提问。用 reply_role 回答，随后结束本次运行。'
    : `这是主人直接发起的${readOnly ? '只读对话' : '可改项目文件的任务'}。若 reply_owner 尚未接受该消息编号，直接在最终答复里回答主人。`;
  const prompt = `${String(text ?? '').replace(/\0/g, '')}\n\n${instructions}`
    + (includeBackground ? '\n先阅读随任务提供的项目记录背景。' : '');
  if (prompt.length > 4500 || Buffer.byteLength(prompt, 'utf8') > 16384) return { reason: '消息内容过长，请精简后再发。' };
  const runId = randomUUID(), started = now(), launchMessageId = peerAsk ? peerAsk.id : messageId;
  const prepared = await prepareRemoteImages(room, role, runId, { images, imageIds }, deps);
  if (!prepared.ok) return prepared.offline ? { offline: prepared.offline } : { reason: prepared.reason };
  const binding = {
    id: runId, seat: role.id, title, cwd: cwd ?? room.cwd, agent: role.agent,
    allow: readOnly ? [] : ['**'], readOnly, calledAt: started, observedStartAt: started,
    ...(peerAsk ? { origin: 'peer', peerAsk } : { origin: 'owner', ownerMessageId: launchMessageId }),
  };
  if (!await admit(room, binding)) {
    if (prepared.stashed) clearBrokerImages?.(room, runId);
    return { reason: '项目记录暂时无法保存投递凭据。' };
  }
  const payload = {
    runId, messageId: launchMessageId, seat: role.id, agent: role.agent, title, text: prompt, readOnly,
    ...(cwd ? { cwd } : {}), resume: prev?.session ?? null, includeBackground: includeBackground === true,
    ...(peerAsk ? { peerAsk: { id: peerAsk.id, runId: peerAsk.runId, seat: peerAsk.seat, taskId: peerAsk.taskId } } : {}),
    ...prepared.fields,
  };
  let response;
  try {
    response = await remoteLaunch(room, payload);
  } catch (error) {
    await unadmit?.(room, binding);
    if (prepared.stashed) clearBrokerImages?.(room, runId);
    const message = typeof error?.message === 'string' ? error.message.trim() : '';
    return { reason: /[一-鿿]/.test(message) ? message : remoteLaunchFailure(error?.code, message, role.agent) };
  }
  if (response?.status === 'started' && response.runId === runId) return { runId };
  await unadmit?.(room, binding);
  if (prepared.stashed) clearBrokerImages?.(room, runId);
  if (response?.status === 'offline') return { offline: response.reason || 'ssh' };
  if (response?.status === 'blocked') return { blockedBy: blockedByOf(response.blockedBy, room) ?? { seat: 'unknown', name: '其他角色' } };
  if (response?.status === 'resume_unavailable') return { resumeUnavailable: true, reason: '上一段对话已无法继续，请重新 @ 该角色。' };
  return { reason: remoteLaunchFailure(response?.code, response?.reason, role.agent) };
}

function createRoomLaunch({ integrationDir, current, admit, unadmit, remoteLaunch, uploadRemoteImages, stashBrokerImages, clearBrokerImages,
  report, tempRoot = os.tmpdir(), now = Date.now }) {
  return async function launch(room, role, request) {
    const { session, project } = room;
    if (project.kind === 'ssh') {
      return launchRemoteRole(room, role, request, { current, admit, unadmit, remoteLaunch, uploadRemoteImages, stashBrokerImages, clearBrokerImages, now });
    }
    if (!session?.bootstrapFile || !current(room)) return { reason: '请在这个窗格启动总指挥后再发送给角色。' };
    const { previous, messageId, text, images = [], includeBackground, peerAsk } = request;
    const readOnly = request.readOnly === true || !!peerAsk || role.access !== 'all';
    const allow = readOnly ? [] : ['**'];
    const cwd = previous?.cwd ?? room.cwd;
    if (previous && previous.agent !== role.agent) return { resumeUnavailable: true };
    if (previous?.cwd && !await fs.stat(previous.cwd).then(stat => stat.isDirectory(), () => false)) return { resumeUnavailable: true };
    if (!readOnly) {
      const blockedBy = blockingWriter(await writerBoard(cwd), room);
      if (blockedBy) return { blockedBy };
    }
    const dispatch = require(path.join(integrationDir, 'dispatch.cjs'));
    const { createRoleArtifacts, readRoleBinding, stampRoleArtifacts } = require(path.join(integrationDir, 'role-artifacts.cjs'));
    const runs = new Map(), registry = leadRunRegistry(session.bootstrapFile, tempRoot, runs, Date.now, readRoleBinding);
    if (!registry) return { reason: '角色运行无法绑定到这个窗格。' };
    const artifacts = await createRoleArtifacts(tempRoot);
    const out = path.join(artifacts.folder, 'answer.md'), brief = path.join(artifacts.folder, 'brief.md');
    const title = `${role.name} · ${peerAsk ? '回答同事' : '回答主人'}`;
    const env = { ...process.env, ...session.nativeSpec?.env, ...session.usageEnv, AGENTRIX_BOOTSTRAP: session.bootstrapFile,
      ELECTRON_RUN_AS_NODE: '1', AGENTRIX_ROOM_OWNER_MESSAGE_ID: peerAsk ? '' : messageId,
      AGENTRIX_ROOM_PEER_ASK: peerAsk ? JSON.stringify(peerAsk) : '' };
    let binding, result, team;
    try {
      if (images.length) await fs.writeFile(path.join(artifacts.folder, 'room-images.json'), JSON.stringify(images), { flag: 'wx', mode: 0o600 });
      const instructions = peerAsk ? '这是同事的一次只读提问。用 reply_role 回答，随后结束本次运行。'
        : `这是主人直接发起的${readOnly ? '只读对话' : '可改项目文件的任务'}。若 reply_owner 尚未接受该消息编号，直接在最终答复里回答主人。`;
      await fs.writeFile(brief, `${text}\n\n${instructions}`
        + (includeBackground ? '\n先阅读随任务提供的项目记录背景。' : ''), { mode: 0o600 });
      if (!current(room)) throw new Error('窗格会话已变化，请重试。');
      const store = dispatch.detachedRuns(cwd, true), create = store.create.bind(store);
      if (!readOnly) team = await writerBoard(cwd);
      store.create = value => {
        const saved = create(value);
        binding = { id: value.id, seat: role.id, title, cwd, out, artifacts, agent: role.agent, allow, readOnly,
          calledAt: value.createdAt, observedStartAt: value.createdAt, ...(peerAsk ? { origin: 'peer', peerAsk } : { origin: 'owner', ownerMessageId: messageId }) };
        return saved;
      };
      const events = [];
      const args = [role.agent, '--detach', '--seat', role.id, '--role', readOnly ? 'investigate' : 'exec', '--title', title,
        ...workerOf(role.agent).roleArgs(readOnly), ...allow.flatMap(glob => ['--allow', glob]),
        '--cwd', cwd, '--brief', brief, '--out', out, ...(previous ? ['--resume', previous.session] : [])];
      await dispatch.startDetached(args, { env, store, roleArtifacts: artifacts, stdout: null, onEvent: event => events.push(event),
        async beforeLaunch(_id, options) {
          try {
            if (!readOnly && options?.roleAccess && options.roleAccess !== 'all') throw new Error('角色权限已变化，请重新发送。');
            if (!readOnly) await reserveWriter(team, room, binding, role);
            if (!await admit(room, binding)) throw new Error('项目记录暂时无法保存投递凭据。');
            await registry.save([binding]);
          } catch (error) {
            await store.update(binding.id, { settled: true, exitCode: 1 }).catch(report);
            throw error;
          }
        } });
      result = events.find(event => ['dispatch.started', 'dispatch.detached'].includes(event.type));
      if (result && binding?.id === result.id) {
        return { runId: result.id };
      }
      const failure = events.find(event => event.type === 'dispatch.start-failed' || event.type === 'dispatch.failed');
      if (previous && /thread_resume|resume|session.*not found/i.test(`${failure?.code} ${failure?.message}`)
        && !/timeout|timed out/i.test(`${failure?.code} ${failure?.message}`)) return { resumeUnavailable: true };
      return { reason: startFailure(failure) };
    } catch (error) {
      if (error.blockedBy) return { blockedBy: error.blockedBy };
      throw error;
    } finally {
      if (team && binding && !result) await team.locked(() => {
        if (team.live().some(row => row.id === binding.id && row.pid === process.pid)) team.release(binding.id);
      });
      if (!result) await stampRoleArtifacts(artifacts, 'ended').catch(report);
    }
  };
}

module.exports = { createRoomLaunch, writerBoard, blockingWriter, blockedByOf };
