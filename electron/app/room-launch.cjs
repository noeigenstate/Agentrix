const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { leadRunRegistry } = require('../features/agents/lead-runs.cjs');
const { workerOf } = require('../features/cli-adapters/workers.cjs');
const { locateTeam } = require('../features/team/team-locate.cjs');

async function writerBoard(cwd) {
  const location = await locateTeam(cwd, { details: true });
  if (location.status === 'git_error') throw new Error('暂时无法核对正在改文件的角色。');
  return location.team;
}

function blockingWriter(team, room) {
  const worker = team?.live().find(row => row.readOnly === false || row.readOnly === undefined && !['调查', '审查'].includes(row.role));
  if (!worker) return null;
  const seat = worker.seat ?? room.runs?.find(run => run.id === worker.id)?.seat ?? worker.id;
  return { seat, name: room.roles.find(role => role.id === seat)?.name ?? worker.title };
}

async function reserveWriter(team, room, binding, role) {
  if (!team) return;
  await team.locked(() => {
    const blockedBy = blockingWriter(team, room);
    if (blockedBy) throw Object.assign(new Error('角色正在改文件'), { blockedBy });
    team.register({ ...binding, role: '执行', model: role.model }, binding.id);
  });
}

function startFailure(event) {
  if (!event) return '角色未能启动。';
  if (/executable|enoent|not (installed|found)|command not found/i.test(`${event.code} ${event.message}`)) return '找不到这个角色需要的 CLI，请先安装。';
  return `角色未能启动。${event.message || ''}`;
}

function createRoomLaunch({ integrationDir, current, admit, report, tempRoot = os.tmpdir() }) {
  return async function launch(room, role, request) {
    const { session, project } = room;
    if (project.kind === 'ssh') return { reason: '远程窗格暂时不能从房间直接新开角色。' };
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

module.exports = { createRoomLaunch, writerBoard, blockingWriter };
