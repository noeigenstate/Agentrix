const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { leadRunRegistry } = require('../features/agents/lead-runs.cjs');
const { workerOf } = require('../features/cli-adapters/workers.cjs');

function startFailure(event) {
  if (!event) return '角色未能启动。';
  if (/executable|enoent|not (installed|found)|command not found/i.test(`${event.code} ${event.message}`)) return '找不到这个角色需要的 CLI，请先安装。';
  return `角色未能启动。${event.message || ''}`;
}

function createRoomLaunch({ integrationDir, current, admit, report, tempRoot = os.tmpdir() }) {
  return async function launch(room, role, request) {
    const { session, project } = room;
    if (project.kind === 'ssh') return { reason: '远程窗格暂时不能从房间直接新开角色。' };
    if (!session?.bootstrapFile || !room.conductor || !current(room)) return { reason: '请在这个窗格启动总指挥后再发送给角色。' };
    const { previous, messageId, text, images = [], includeBackground } = request;
    if (previous && previous.agent !== role.agent) return { resumeUnavailable: true };
    if (previous?.cwd && !await fs.stat(previous.cwd).then(stat => stat.isDirectory(), () => false)) return { resumeUnavailable: true };
    if (images.length && workerOf(role.agent).terminalAnswers && workerOf(session.agent)?.leadMode(session.nativeStructured) === 'terminal') {
      return { reason: '这条会话使用终端角色通道，只能发送文字。' };
    }
    const dispatch = require(path.join(integrationDir, 'dispatch.cjs'));
    const { createRoleArtifacts, readRoleBinding, stampRoleArtifacts } = require(path.join(integrationDir, 'role-artifacts.cjs'));
    const runs = new Map(), registry = leadRunRegistry(session.bootstrapFile, tempRoot, runs, Date.now, readRoleBinding);
    if (!registry) return { reason: '角色运行无法绑定到这个窗格。' };
    const artifacts = await createRoleArtifacts(tempRoot);
    const out = path.join(artifacts.folder, 'answer.md'), brief = path.join(artifacts.folder, 'brief.md');
    const title = `${role.name} · 回答主人`;
    const cwd = previous?.cwd ?? room.cwd;
    const env = { ...process.env, ...session.nativeSpec?.env, ...session.usageEnv, AGENTRIX_BOOTSTRAP: session.bootstrapFile,
      ELECTRON_RUN_AS_NODE: '1', AGENTRIX_ROOM_OWNER_MESSAGE_ID: messageId };
    let binding, result;
    try {
      if (images.length) await fs.writeFile(path.join(artifacts.folder, 'room-images.json'), JSON.stringify(images), { flag: 'wx', mode: 0o600 });
      await fs.writeFile(brief, `${text}\n\n这是主人直接发起的只读对话。若 reply_owner 尚未接受该消息编号，直接在最终答复里回答主人。需要改文件时交由总指挥派发。`
        + (includeBackground ? '\n先阅读随任务提供的项目记录背景。' : ''), { mode: 0o600 });
      if (!current(room)) throw new Error('窗格会话已变化，请重试。');
      const store = dispatch.detachedRuns(cwd, true), create = store.create.bind(store);
      store.create = value => {
        const saved = create(value);
        binding = { id: value.id, seat: role.id, title, cwd, out, artifacts, agent: role.agent, allow: [], readOnly: true,
          calledAt: value.createdAt, observedStartAt: value.createdAt, ownerMessageId: messageId };
        return saved;
      };
      const events = [];
      const args = [role.agent, '--detach', '--seat', role.id, '--role', 'investigate', '--title', title,
        ...workerOf(role.agent).roleArgs(true), '--cwd', cwd, '--brief', brief, '--out', out, ...(previous ? ['--resume', previous.session] : [])];
      await dispatch.startDetached(args, { env, store, roleArtifacts: artifacts, stdout: null, onEvent: event => events.push(event),
        async beforeLaunch() {
          try {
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
    } finally {
      if (!result) await stampRoleArtifacts(artifacts, 'ended').catch(report);
    }
  };
}

module.exports = { createRoomLaunch };
