const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { leadRunRegistry } = require('../features/agents/lead-runs.cjs');
const { adapterOf } = require('../features/cli-adapters/registry.cjs');
const { isReadOnly, workerOf, workerManifest, workerIds } = require('../features/cli-adapters/workers.cjs');
const { locateTeam } = require('../features/team/team-locate.cjs');
const { runReceipts } = require('../features/team/team.cjs');
const { inboxLeft } = require('../features/team/inbox.cjs');
const { noLead } = require('../features/agents/interventions.cjs');
const { baseSeatId, replicaOfSeat, formatReplicaName, formatSeatReplica, MAX_SEAT_REPLICAS } = require('../features/routing/seat-rules.mjs');

// What each way to a role takes with one message, as its other end checks it again: the inbox of a running role (features/team/inbox.cjs: a text of 4000 characters, and
// pictures of half a file every later message shares), a server's worker (integration/remote-worker.py: the pictures of one SSH frame) and the start of a role here, whose
// brief and folder are files already (features/agents/dispatch-memory.cjs roomImages; the brief has room left of what a role's prompt may be, native-session/worker.cjs).
// chars: the text with the words around it. encoded: of the pictures as data URLs; raw: as files.
const MB = 1024 * 1024;
const INBOX_ROOM = { chars: 4000, pictures: 8, encoded: 2 * MB, raw: Infinity };
const SERVER_ROOM = { chars: 4000, pictures: 4, encoded: 5_600_000, raw: 4 * MB };
const START_ROOM = { chars: 100_000, pictures: 8, encoded: 12 * MB, raw: Infinity };
// Kept free of pictures: the text of this message and of about twenty more at full length (4000 characters, 12 KB).
const TEXT_RESERVE = MB / 4;
const IMAGE_HEAD = /^data:image\/(png|jpeg|webp);base64,/;

function ownerText(messageId, text) {
  return `[Agentrix] 主人 @你（message_id=${messageId}）：\n${text}\n\n请用 reply_owner 回答后继续手上的工作。`;
}

// What the inbox of a running role takes now. Where it cannot be read, the write itself accepts or refuses the message.
async function inboxRoom({ id, cwd }) {
  try { return { ...INBOX_ROOM, encoded: Math.min(INBOX_ROOM.encoded, inboxLeft(await locateTeam(cwd), id) - TEXT_RESERVE) }; }
  catch { return INBOX_ROOM; }
}

// The message as its way takes it: the first pictures that fit go as pictures, each other one, and a text that is too long, as a file the message names.
// save(name, data): puts a file where the role can open it and answers its path there. Nothing has been sent when it fails.
async function fitMessage({ text, messageId, images }, room, save) {
  let fit = 0, { encoded, raw } = room;
  for (const image of images) {
    encoded -= image.length; raw -= Buffer.byteLength(image.slice(image.indexOf(',') + 1), 'base64');
    if (fit === room.pictures || encoded < 0 || raw < 0) break;
    fit++;
  }
  const put = (name, data) => save(`owner-${messageId}-${name}`, data), lines = [];
  for (const [index, image] of images.slice(fit).entries()) {
    const [head, type] = IMAGE_HEAD.exec(image), number = fit + index + 1;
    lines.push(`第 ${number} 张图片：${await put(`picture-${number}.${type === 'jpeg' ? 'jpg' : type}`, Buffer.from(image.slice(head.length), 'base64'))}`);
  }
  const note = lines.length ? `\n\n主人这条消息的以下图片放在文件里，请逐个打开看：\n${lines.join('\n')}` : '', kept = images.slice(0, fit);
  if (text.length + note.length <= room.chars) return { text: text + note, images: kept };
  const file = await put('message.md', Buffer.from(text));
  return { text: ownerText(messageId, `主人这条消息较长，全文在下面的文件里。请先完整读完，再按它做：\n${file}`) + note, images: kept };
}

async function writeFile(folder, name, data) {
  const file = path.join(folder, name);
  await fs.writeFile(file, data, { mode: 0o600 });
  return file;
}
// Beside the brief of a running role. Where that folder is unknown or gone the file gets one of its own, cleared away as an ended role's is.
async function saveBesideRole(integrationDir, run, name, data) {
  const folder = run.artifacts?.folder;
  if (folder && await fs.stat(folder).then(stat => stat.isDirectory(), () => false)) return writeFile(folder, name, data);
  const { createRoleArtifacts, stampRoleArtifacts } = require(path.join(integrationDir, 'role-artifacts.cjs')), own = await createRoleArtifacts();
  const file = await writeFile(own.folder, name, data);
  await stampRoleArtifacts(own, 'ended');
  return file;
}

// The same on the server of an SSH project, where files attached to a message lie (integration/remote-worker.py): a picture is cleared away there after a week.
// offline: there is no connection, so the message can wait for one.
const CHUNK = 256 * 1024;
async function uploadToServer(remote, name, data) {
  if (!remote || remote.closed || !remote.connected) throw Object.assign(new Error('SSH 连接已断开，消息尚未发送。请先重新连接后再发。'), { offline: 'ssh' });
  const extension = /\.(png|jpg|webp)$/.exec(name)?.[1], ask = (op, fields) => remote.request(op, fields, { timeout: 15000 });
  let transfer;
  try {
    ({ id: transfer } = await ask(extension ? 'image-start' : 'file-start', { ...(extension ? { extension } : { name }), size: data.length }));
    for (let offset = 0; offset < data.length; offset += CHUNK) await ask('upload-chunk', { transfer, offset, data: data.subarray(offset, offset + CHUNK).toString('base64') });
    const { path: file } = await ask('upload-finish', { transfer });
    if (typeof file !== 'string' || !file.startsWith('/')) throw new Error('The server named no file.');
    return file;
  } catch (error) {
    if (transfer) void ask('upload-cancel', { transfer }).catch(() => {});
    throw Object.assign(new Error(error.code === 'ssh_worker_outdated' ? '服务器上的 Kapelo 组件版本过旧，请重新连接 SSH 后再试。' : '文件上传中断，消息未发出，请重连后再试。'), { cause: error });
  }
}

const RESUME_SESSION = /^[A-Za-z0-9][\w-]{0,159}$/;

async function writerBoard(cwd) {
  const location = await locateTeam(cwd, { details: true });
  if (location.status === 'git_error') throw new Error('暂时无法核对正在改文件的角色。');
  return location.team;
}

function blockedByOf(worker, room) {
  if (!worker) return null;
  const seat = worker.seat || room.runs?.find(run => run.id === worker.id)?.seat || worker.id;
  const title = typeof worker.title === 'string' ? worker.title.trim() : '';
  return { seat, name: roomSeatName(room, seat) || title || seat };
}

const isWriter = row => row.readOnly === false || row.readOnly === undefined && !['调查', '审查'].includes(row.role);
const blockingWriter = (team, room) => blockedByOf(team?.live().find(isWriter), room);

// A file two patterns share begins with the fixed start of both and ends with the fixed end of both. So two that may meet are never taken for apart.
const fixedEnds = glob => {
  const file = glob.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').toLowerCase();
  return [file.split(/[*?[{]/, 1)[0], file.split(/[*?\]}]/).at(-1)];
};
const mayShare = (a, b) => a.map(fixedEnds).some(([start, end]) => b.map(fixedEnds).some(([otherStart, otherEnd]) =>
  (start.startsWith(otherStart) || otherStart.startsWith(start)) && (end.endsWith(otherEnd) || otherEnd.endsWith(end))));

async function placeOf(cwd) {
  const folder = await fs.realpath(cwd).catch(() => path.resolve(cwd));
  for (let checkout = folder; ; checkout = path.dirname(checkout)) {
    if (await fs.lstat(path.join(checkout, '.git')).catch(() => null)) return { folder, checkout };
    if (path.dirname(checkout) === checkout) return { folder, checkout: folder };
  }
}

// The member that writes now what a run may write again when it goes on. In one checkout, patterns named from two folders cannot be told apart.
async function sharingWriter(team, room, { id, cwd, allow }) {
  const here = await placeOf(cwd);
  for (const row of team?.live() ?? []) {
    if (row.id === id || !isWriter(row)) continue;
    const there = await placeOf(row.cwd ?? cwd);
    if (there.checkout === here.checkout && (there.folder !== here.folder || !row.allow?.length || mayShare(allow, row.allow))) return blockedByOf(row, room);
  }
  return null;
}

// The seat a run holds as the room's roster names it: the room does not import call-seat.cjs, whose canonicalSeat this follows.
const seatOf = (value, ids) => {
  const [base, specialty] = baseSeatId(value).split('/');
  return base === 'developer' && ids.includes(specialty) ? specialty : base;
};

function roomSeatName(room, seat, frozen) {
  const roles = room.roles ?? [];
  const base = seatOf(seat, roles.map(role => role.id));
  const name = frozen ?? roles.find(role => role.id === base)?.name;
  return name == null ? null : formatReplicaName(name, replicaOfSeat(seat));
}

const ROLE_LIMIT = '运行中的角色已达上限，请等一些任务结束后再发。';

// The seat a start takes ({ seat }), or the live run that holds it already ({ busyRun }), which a message to the parent seat can join, a replica included.
// A `stopped` run goes on beside the other copies, under its own number or the first free one: only one at work in its very conversation holds it.
// `stateOf` gives a live run's state ('starting' until its worker confirmed its start) and the session it goes on with, or nothing for a run that has ended.
async function seatToStart(runs, room, base, stateOf, { stopped, previous }) {
  const ids = room.roles.map(role => role.id), taken = new Set();
  for (const run of runs) {
    if (run.end || run.id === stopped?.id || seatOf(run.seat, ids) !== base || !stopped && room.includesRun?.(run) === false) continue;
    const live = await stateOf(run).catch(() => null);
    if (!live) continue;
    if (!stopped || live.session && live.session === previous?.session) return { busyRun: { id: run.id, seat: base, title: run.title, ...live } };
    taken.add(replicaOfSeat(run.seat) ?? 1);
  }
  if (!taken.size) return { seat: base };
  const numbers = [replicaOfSeat(stopped.seat) ?? 1, ...Array.from({ length: MAX_SEAT_REPLICAS }, (_, i) => i + 1)];
  const free = numbers.find(number => !taken.has(number));
  return free ? { seat: formatSeatReplica(base, free) } : { reason: ROLE_LIMIT };
}

async function reserveWriter(team, room, binding, role, findWriter) {
  if (!team) return;
  await team.locked(async () => {
    const blockedBy = await findWriter(team);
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
  not_logged_in: '这个角色使用的 CLI 在远程服务器上尚未登录，请先登录后重试。',
  permission: '远程角色启动被拒绝，请检查权限后再试。',
  refused: '远程角色启动被拒绝，请检查权限后再试。',
  invalid_request: '这次远程启动请求无效，请重新发送。',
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
// What remote-connection.cjs says of the channel itself comes before any words of the error.
const REMOTE_CHANNEL_REASONS = Object.freeze({
  ssh_disconnected: 'SSH 连接已断开，消息尚未发送。请先重新连接后再发。',
  ssh_worker_outdated: '服务器上的 Kapelo 组件版本过旧，请重新连接 SSH 后再试。',
});
const REMOTE_LAUNCH_UNSURE = 'SSH 连接已断开，无法确认角色是否已启动。请重新连接后查看，再决定是否重发。';
const REMOTE_LAUNCH_FALLBACK = '远程角色未能启动，请重试。';
const CLI_MISSING_EXACT = new RegExp(
  '\\b(?:codex|agy|claude)_cli_required\\b'
  + '|\\bresolve_executable(?:\\/|:\\s*)(?:ENOENT|codex_cli_required)\\b'
  + '|Codex app-server startup failed \\(spawn\\/(?:ENOENT|codex_cli_required)\\)'
  + '|\\b(?:Claude Code|Codex|Antigravity CLI \\(agy\\)|claude|codex|agy) was not found (?:outside the Agentrix shim folder|on the remote login PATH)\\b',
  'i',
);
const SPAWN_CMD = String.raw`(?:"[^"\r\n]+"|'[^'\r\n]+'|(?:\.\.?[\\/]|~[\\/]|\/|[A-Za-z]:[\\/])[^\r\n]*?|[^\s"']+)`;
const SPAWN_ENOENT = new RegExp(`\\bspawn\\s+(${SPAWN_CMD})\\s+ENOENT\\b`, 'gi');
const SPAWN_PERM = new RegExp(`\\bspawn\\s+(${SPAWN_CMD})\\s+(?:EACCES|EPERM)\\b`, 'gi');
const AUTH_CODE = /\b(?:not_logged_in|codex_auth_required|agy_auth_required|claude_login_required|claude_auth_required|auth_required|authentication_failed|capability_probe\/auth)\b/;
const PERMISSION_CODE = new Set(['permission', 'refused', 'permissions_policy_refused', 'EACCES', 'EPERM']);
const PERMISSION_DETAIL = /\b(?:permissions_policy_refused|(?:resolve_executable|spawn)\/(?:EACCES|EPERM))\b/;

function spawnMatchesCli(text, pattern, agent) {
  const allowed = agent && workerOf(agent) ? [agent] : workerIds();
  for (const match of text.matchAll(pattern)) {
    const base = match[1].trim().replace(/^["']|["']$/g, '').split(/[\\/]/).pop();
    if (!base || /\s/.test(base)) continue;
    if (allowed.includes(base.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase())) return true;
  }
  return false;
}

function missingCli(text, agent) {
  const value = String(text ?? '');
  return CLI_MISSING_EXACT.test(value) || spawnMatchesCli(value, SPAWN_ENOENT, agent);
}

function authFailure(code, text = '') {
  return AUTH_CODE.test(code) || AUTH_CODE.test(text);
}

function permissionFailure(code, text = '', agent) {
  return PERMISSION_CODE.has(code) || PERMISSION_DETAIL.test(text) || spawnMatchesCli(text, SPAWN_PERM, agent);
}

function remoteLaunchFailure(code, reason, agent) {
  const key = typeof code === 'string' ? code.trim() : '';
  if (key === 'image_unsupported') {
    return workerOf(agent)?.imageInputBySession
      ? `这个角色收不了图片：当前 ${workerManifest(agent).label} 会话没有提供图片输入。`
      : '这个角色收不了图片：当前使用的工具没有图片输入。';
  }
  if (key && Object.hasOwn(REMOTE_IMAGE_REASONS, key)) return REMOTE_IMAGE_REASONS[key];
  const raw = `${key} ${reason ?? ''}`;
  if (missingCli(raw, agent)) return '找不到这个角色需要的 CLI，请先在远程服务器上安装。';
  if (authFailure(key, raw)) return REMOTE_LAUNCH_REASONS.not_logged_in;
  if (permissionFailure(key, raw, agent)) return REMOTE_LAUNCH_REASONS.permission;
  if (/[一-鿿]/.test(reason ?? '')) return String(reason).trim();
  if (key && Object.hasOwn(REMOTE_LAUNCH_REASONS, key)) return REMOTE_LAUNCH_REASONS[key];
  return REMOTE_LAUNCH_FALLBACK;
}

function remoteErrorReason(error, agent) {
  if (Object.hasOwn(REMOTE_CHANNEL_REASONS, error?.code ?? '')) return REMOTE_CHANNEL_REASONS[error.code];
  const message = typeof error?.message === 'string' ? error.message.trim() : '';
  return /[一-鿿]/.test(message) ? message : remoteLaunchFailure(error?.code, message, agent);
}

const ownerInstructions = readOnly => `这是主人直接发起的${readOnly ? '只读对话' : '可改项目文件的任务'}。`
  + '若 reply_owner 尚未接受该消息编号，直接在最终答复里回答主人。';

// What the owner sees over a member's answer, in the app's language as it starts. A built-in member is named as the window names it.
function ownerRunTitle({ name }, translate) {
  const key = `席位 · ${name}`, label = translate(key);
  return `${label === key ? translate(name) : label} · ${translate('回答主人')}`;
}

async function prepareRemoteImages(room, role, runId, { images, imageIds }, { uploadRemoteImages, stashBrokerImages }) {
  if (!images.length && !imageIds?.length) return { ok: true, fields: {} };
  if (workerOf(role.agent)?.sshImages === 'broker') {
    if (!stashBrokerImages) return { ok: false, reason: '这个角色收不了图片：当前使用的工具没有图片输入。' };
    try {
      stashBrokerImages(room, runId, runId, images, { kind: 'launch' });
      return { ok: true, fields: { brokerImageRef: runId }, stashed: true };
    } catch (error) {
      return { ok: false, reason: remoteErrorReason(error, role.agent) };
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
    return { ok: false, reason: remoteErrorReason(error, role.agent) };
  }
}

const START_FALLBACK = '角色未能启动，请重试。';
// What a CLI itself prints when its account is signed out: it may stand inside a sentence of ours that quotes the process.
const SIGNED_OUT_TEXT = /\bnot logged in\b|please run \/login|oauth token (?:has )?expired/i;
// What the helper says of a start it refused or gave up on.
const START_REASONS = [
  [/\bdispatch\.seat_busy\b/, '这个角色正在做另一项任务，请等它结束后再发。'],
  [/\bdispatch\.role_limit\b/, ROLE_LIMIT],
  [/\bat capacity\b/i, '当前模型繁忙，请稍后再发，或给这个角色换一个模型。'],
  [/^timeout\b|\brpc_timeout\b|\bnot (?:reported|confirmed) within\b/, '角色启动超时，请稍后重新发送。'],
];

// What the owner reads of a start that failed: what happened and what to do, or the helper's own words where no sentence fits.
function startFailure(event, agent) {
  if (!event) return START_FALLBACK;
  const { code = '' } = event, message = (event.message ?? '').replace(/^run_failed: /, ''), raw = `${code} ${message}`;
  const signedOut = adapterOf(agent)?.manifest.signedOut ?? '这个角色使用的 CLI 尚未登录，请先登录后再发。';
  if (SIGNED_OUT_TEXT.test(message)) return signedOut;
  if (/[一-鿿]/.test(message)) return message.replace(/^Codex app-server startup failed \([^)]*\)：/, '');
  if (missingCli(raw, agent)) return '找不到这个角色需要的 CLI，请先安装。';
  if (authFailure(code, raw)) return signedOut;
  if (permissionFailure(code, raw, agent)) return '角色启动被拒绝，请检查权限后再试。';
  return START_REASONS.find(([pattern]) => pattern.test(raw))?.[1] ?? (message ? `角色未能启动。${message}` : START_FALLBACK);
}

const heldReason = ({ reason }) => reason === 'cpu' ? '电脑处理器繁忙，角色会在有空闲后自动启动，不用重发。' : '电脑内存不足，角色会在有空闲后自动启动，不用重发。';

// A start held until this computer has room goes on by itself with the message in its brief, so its wait is the answer.
// Any other start is awaited to its end.
async function startOrWait(dispatch, args, options, report) {
  const events = [], held = Promise.withResolvers();
  const start = dispatch.startDetached(args, { ...options, onEvent(event) {
    events.push(event);
    if (event.type === 'dispatch.waiting' && event.kind === 'resources') held.resolve(event);
  } });
  const waiting = await Promise.race([start.then(() => null), held.promise]);
  if (waiting) void start.catch(report);
  return { events, waiting };
}

// A run that ended with a message on its way goes on with the access it had, whatever its role may do now.
const TASK_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const SCOPE_UNKNOWN = '无法确认这个角色刚结束的任务能改哪些文件，所以没有接着它的对话，请再发一次。';
const READ_ONLY_ROLES = ['审查', '调查', 'review', 'investigate'];
const EVERY_FILE = ['**'], EVERY_FILE_DIGEST = createHash('sha256').update(JSON.stringify(EVERY_FILE)).digest('hex');

async function receiptOf(dispatch, { id, cwd }, env) {
  try { return await dispatch.detachedRuns(cwd, false, (await locateTeam(cwd, { details: true })).team ?? runReceipts(id), env).readNow(id) ?? {}; }
  catch { return {}; /* The signed list may still know. */ }
}

const valuesOf = (argv, flag) => argv.filter((_, i) => argv[i - 1] === flag);

// The files a run of this computer could change, none for a read-only one: its receipt keeps the arguments it ran with and the tests its helper
// added to them, the lead's signed list what was asked for. Null when neither tells.
function localScope({ argv = [], started }, signed, { readOnly }) {
  const [permission] = valuesOf(argv, '--permission'), declared = valuesOf(argv, '--allow');
  if (readOnly === true || signed?.readOnly === true || isReadOnly({ readOnly: argv.includes('--read-only'), permission })
    || valuesOf(argv, '--role').some(role => READ_ONLY_ROLES.includes(role))) return [];
  if (declared.length) return [...new Set([...declared, ...started?.autoAllowedTests ?? []])];
  return signed?.allow?.length ? signed.allow : null;
}

// The very files a run at work may change: its row on the team board, else its receipt once that tells which tests were added. Null when neither does.
function scopeAtWork(team, receipt, signed, run) {
  const asked = localScope(receipt, signed, run), row = team?.live().find(({ id }) => id === run.id);
  if (row?.readOnly || asked && !asked.length) return [];
  if (row?.allow.length) return row.allow;
  return receipt.started || receipt.argv?.includes('--no-auto-tests') ? asked : null;
}

// A server starts a room run read-only or with every file. The owner's own runs that write had every file, a lead's run says so by its digest.
const remoteCall = (room, { id }) => room.session?.calls?.calls?.get(id);
const remoteWritesAll = (room, { id, origin, readOnly }) => readOnly === false
  && (origin === 'owner' || remoteCall(room, { id })?.allowDigest === EVERY_FILE_DIGEST);

// The roster takes a run for a writer where nothing says what it was: only its own word, or the owner's start of it, tells for sure.
const remoteWrote = (room, run) => run.readOnly === false && (run.origin === 'owner' || remoteCall(room, run)?.readOnly === false);

// A run that is ended to go on keeps its files under a role that may write some. An ordinary message writes only where its role may write all.
const mayWrite = (role, stopped) => role.access === 'all' || !!stopped && role.access === 'scoped';
const SCOPE_LOST = '没法按原来的文件范围让它接着做，所以没有结束它。可以先结束这次任务，再让总指挥重新派一次。';
const NOW_READ_ONLY = '这个角色已改成只读，没法按原来的权限接着做，所以没有结束它。可以先让它重新能改文件，或结束这次任务，再让总指挥重新派一次。';
const TURNED_READ_ONLY = '这个角色已改成只读，没法按原来的权限接着做。';
const RESUME_GONE = '上一段对话已无法继续，请重新 @ 该角色。';
const helperOf = dir => ({ dispatch: require(path.join(dir, 'dispatch.cjs')), ...require(path.join(dir, 'role-artifacts.cjs')) });
const isFolder = folder => fs.stat(folder).then(stat => stat.isDirectory(), () => false);

// The files a run at work goes on with once it is ended ({ allow }, none for a read-only one; null on a server, where it has every file or none),
// or what keeps it from going on ({ reason }, or the member that writes its files: { blockedBy }).
// Asked while it still works: a refusal takes nothing from it, and its row on the team board, which goes with it, still tells its files.
function createCarryOnCheck({ integrationDir, remoteWriters, tempRoot = os.tmpdir() }) {
  const held = blockedBy => blockedBy && { blockedBy };
  return async function check(room, role, run) {
    if (room.project.kind === 'ssh') {
      if (run.readOnly === true) return null;
      if (!mayWrite(role, run)) return remoteWrote(room, run) ? { reason: NOW_READ_ONLY } : null;
      if (role.access !== 'all' || !remoteWritesAll(room, run)) return { reason: SCOPE_LOST };
      const { writers } = await remoteWriters?.(room, run.cwd).catch(() => null) ?? {};
      return held(blockedByOf(Array.isArray(writers) ? writers.find(row => row.id !== run.id) : null, room));
    }
    if (!await isFolder(run.cwd)) return { reason: RESUME_GONE };
    if (run.readOnly === true) return { allow: [] };
    const { dispatch, readRoleBinding } = helperOf(integrationDir), runs = new Map();
    await leadRunRegistry(room.session?.bootstrapFile, tempRoot, runs, Date.now, readRoleBinding)?.load();
    const team = await writerBoard(run.cwd), allow = scopeAtWork(team, await receiptOf(dispatch, run), runs.get(run.id), run);
    if (!allow) return { reason: SCOPE_LOST };
    if (allow.length && !mayWrite(role, run)) return { reason: NOW_READ_ONLY };
    return allow.length && held(await sharingWriter(team, room, { ...run, allow })) || { allow };
  };
}

async function launchRemoteRole(room, role, request, deps) {
  const { current, admit, unadmit, remoteLaunch, clearBrokerImages, now, translate, leadTask } = deps;
  const { previous: prev, messageId, text, images = [], imageIds, includeBackground, stopped } = request;
  if (!remoteLaunch || !current(room)) return { reason: noLead(room.project, room.terminalId) };
  if (!workerOf(role.agent)?.sshImages) return { reason: '这个角色使用的工具暂不支持远程启动。' };
  const readOnly = request.readOnly === true || role.access !== 'all';
  if (stopped && readOnly && remoteWrote(room, prev)) return { reason: TURNED_READ_ONLY };
  if (prev && (prev.agent !== role.agent || typeof prev.session !== 'string' || !RESUME_SESSION.test(prev.session))) {
    return { resumeUnavailable: true };
  }
  if (request.sameAccess && !readOnly && !remoteWritesAll(room, prev)) return { reason: SCOPE_UNKNOWN };
  const rawCwd = prev?.cwd ?? room.cwd;
  const cwd = typeof rawCwd === 'string' && rawCwd.startsWith('/') && !rawCwd.includes('\0') ? rawCwd : undefined;
  const title = (stopped && prev?.title || ownerRunTitle(role, translate)).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 1024);
  const prompt = `${String(text ?? '').replace(/\0/g, '')}\n\n${ownerInstructions(readOnly)}`
    + (includeBackground ? '\n先阅读随任务提供的项目记录背景。' : '');
  if (prompt.length > 4500 || Buffer.byteLength(prompt, 'utf8') > 16384) return { reason: '消息内容过长，请精简后再发。' };
  // A resume continues the run its caller found stopped (the roster may still list it as running); any other live run holds the seat.
  const start = await seatToStart((room.runs ?? []).filter(run => run.id !== prev?.id), room, role.id,
    async ({ state, session }) => ['starting', 'running', 'waiting'].includes(state) && { state, ...(session && { session }) }, request);
  if (!start.seat) return start;
  const runId = randomUUID(), started = now();
  const prepared = await prepareRemoteImages(room, role, runId, { images, imageIds }, deps);
  if (!prepared.ok) return prepared.offline ? { offline: prepared.offline } : { reason: prepared.reason };
  const binding = {
    id: runId, seat: start.seat, title, cwd: cwd ?? room.cwd, agent: role.agent,
    allow: readOnly ? [] : EVERY_FILE, readOnly, calledAt: started, observedStartAt: started,
    origin: 'owner', ownerMessageId: messageId, ...(stopped && leadTask?.(room, stopped.id) && { leadTask: true }),
  };
  if (!await admit(room, binding)) {
    if (prepared.stashed) clearBrokerImages?.(room, runId);
    return { reason: '项目记录暂时无法保存投递凭据。' };
  }
  const payload = {
    runId, messageId, seat: start.seat, agent: role.agent, title, text: prompt, readOnly,
    ...(cwd ? { cwd } : {}), resume: prev?.session ?? null, includeBackground: includeBackground === true,
    ...prepared.fields,
  };
  let response;
  try {
    response = await remoteLaunch(room, payload);
  } catch (error) {
    if (room.launchAttempt?.handoff && room.launchAttempt.binding.signed === 'started') return { runId };
    await unadmit?.(room, binding);
    if (prepared.stashed) clearBrokerImages?.(room, runId);
    if (error?.conductorOff || error?.prepareAgain) throw error;
    // Written to the server before the channel went: the role may be at work, so the message is not called unsent.
    if (error?.code === 'ssh_disconnected' && room.launchAttempt?.handoff) return { status: 'unknown', reason: REMOTE_LAUNCH_UNSURE };
    return { reason: remoteErrorReason(error, role.agent) };
  }
  if (response?.status === 'started' && response.runId === runId) return { runId };
  await unadmit?.(room, binding);
  if (prepared.stashed) clearBrokerImages?.(room, runId);
  if (response?.status === 'offline') return { offline: response.reason || 'ssh' };
  if (response?.status === 'blocked') return { blockedBy: blockedByOf(response.blockedBy, room) ?? { seat: 'unknown', name: '其他角色' } };
  if (response?.status === 'resume_unavailable') return { resumeUnavailable: true, reason: RESUME_GONE };
  return { reason: remoteLaunchFailure(response?.code, response?.reason, role.agent) };
}

async function localSeatRun(dispatch, runs, room, role, request) {
  // A dead helper never holds the seat. Check the role itself before checking other writers.
  const env = { ...process.env, AGENTRIX_BOOTSTRAP: room.session.bootstrapFile };
  return seatToStart(runs.values(), room, role.id, async run => {
    const location = await locateTeam(run.cwd, { details: true });
    if (!['found', 'outside_git'].includes(location.status)) return null;
    const receipt = await dispatch.readDetachedRun(dispatch.detachedRuns(run.cwd, false, location.team, env), run.id, { env });
    if (!receipt || receipt.ended || receipt.settled) return null;
    const { started, argv = [] } = receipt, session = started?.session ?? argv[argv.indexOf('--resume') + 1 || argv.length];
    return { state: started ? 'running' : 'starting', ...(session && { session }) };
  }, request);
}

async function cleanupFailedLaunch({ admitted, registered, unadmit, room, binding, registry, team, artifacts, stampRoleArtifacts, report }) {
  // A run that never started leaves no roster line, writer hold or open artifacts, and the start's own error is the one reported.
  if (admitted) {
    try { await unadmit?.(room, binding); } catch (error) { report(error); }
  }
  if (registered) await registry.save([], binding.id).catch(report);
  if (team && binding) {
    try {
      await team.locked(() => {
        if (team.live().some(row => row.id === binding.id && row.pid === process.pid)) team.release(binding.id);
      });
    } catch (error) { report(error); }
  }
  await stampRoleArtifacts(artifacts, 'ended').catch(report);
}

// In the lead's own list a run that goes on with a task of the lead's is one more member of the lead's: it reads, waits for and hears of it as of any other.
const asLeadRun = ({ ownerMessageId: _message, leadTask: _task, ...run }) => ({ ...run, origin: 'lead' });

function createRoomLaunch({ integrationDir, current, checkTarget, admit, unadmit, leadTask, remoteLaunch, uploadRemoteImages, stashBrokerImages, clearBrokerImages,
  report, translate = text => text, tempRoot = os.tmpdir(), now = Date.now }) {
  const remote = { current, admit, unadmit, leadTask, remoteLaunch, uploadRemoteImages, stashBrokerImages, clearBrokerImages, now, translate };
  return async function launch(room, role, request) {
    const { session, project } = room;
    if (project.kind === 'ssh') return launchRemoteRole(room, role, request, remote);
    if (!session?.bootstrapFile || !current(room)) return { reason: noLead(room.project, room.terminalId) };
    const { previous, messageId, includeBackground, stopped } = request;
    const cwd = previous?.cwd ?? room.cwd;
    let readOnly = request.readOnly === true || !mayWrite(role, stopped), allow = readOnly ? [] : EVERY_FILE;
    // A run of a discussion that goes on as itself keeps its own model. Any other message to its seat starts what the seat has.
    const route = request.sameAccess ? previous?.route : undefined, agent = route?.agent ?? role.agent;
    if (previous && previous.agent !== agent) return { resumeUnavailable: true };
    if (previous?.cwd && !await isFolder(previous.cwd)) return { resumeUnavailable: true };
    const { dispatch, createRoleArtifacts, readRoleBinding, stampRoleArtifacts } = helperOf(integrationDir);
    const runs = new Map(), registry = leadRunRegistry(session.bootstrapFile, tempRoot, runs, Date.now, readRoleBinding);
    if (!registry) return { reason: '角色运行无法绑定到这个窗格。' };
    await registry.load();
    const start = await localSeatRun(dispatch, runs, room, role, request), { seat } = start;
    if (!seat) return start;
    if (stopped?.allow?.length && readOnly) return { reason: TURNED_READ_ONLY };
    if (stopped) allow = stopped.allow ?? (readOnly ? [] : null);
    else if (request.sameAccess && !readOnly) allow = localScope(await receiptOf(dispatch, previous, { AGENTRIX_BOOTSTRAP: session.bootstrapFile }), runs.get(previous.id), previous);
    if (!allow) return { reason: SCOPE_UNKNOWN };
    readOnly = !allow.length;
    const findWriter = team => stopped ? sharingWriter(team, room, { id: stopped.id, cwd, allow }) : blockingWriter(team, room);
    const blockedBy = !readOnly && await findWriter(await writerBoard(cwd));
    if (blockedBy) return { blockedBy };
    const artifacts = await createRoleArtifacts(tempRoot);
    const out = path.join(artifacts.folder, 'answer.md'), brief = path.join(artifacts.folder, 'brief.md');
    const title = stopped && previous.title || ownerRunTitle(role, translate), taskId = stopped && TASK_ID.test(previous.taskId) && previous.taskId;
    const listed = stopped && leadTask?.(room, stopped.id) ? asLeadRun : run => run;
    const env = { ...process.env, ...session.nativeSpec?.env, ...session.usageEnv, AGENTRIX_BOOTSTRAP: session.bootstrapFile,
      ELECTRON_RUN_AS_NODE: '1', AGENTRIX_ROOM_OWNER_MESSAGE_ID: messageId };
    let binding, result, team, admitted = false, registered = false;
    try {
      const { text, images } = await fitMessage({ text: request.text, messageId, images: request.images ?? [] }, START_ROOM, (name, data) => writeFile(artifacts.folder, name, data));
      if (images.length) await fs.writeFile(path.join(artifacts.folder, 'room-images.json'), JSON.stringify(images), { flag: 'wx', mode: 0o600 });
      await fs.writeFile(brief, `${text}\n\n${ownerInstructions(readOnly)}`
        + (includeBackground ? '\n先阅读随任务提供的项目记录背景。' : ''), { mode: 0o600 });
      if (checkTarget) room = checkTarget(room, role.id) ?? room;
      else if (!current(room)) throw new Error('窗格会话已变化，请重试。');
      const store = dispatch.detachedRuns(cwd, true, undefined, env), create = store.create.bind(store);
      if (!readOnly) team = await writerBoard(cwd);
      store.create = value => {
        const saved = create(value);
        binding = { id: value.id, seat, title, cwd, out, artifacts, agent, allow, readOnly, segmentId: room.segmentId, ...(route && { route }),
          calledAt: value.createdAt, observedStartAt: value.createdAt, origin: 'owner', ownerMessageId: messageId,
          ...(taskId && { taskId }), ...(listed === asLeadRun && { leadTask: true }) };
        return saved;
      };
      const args = [agent, '--detach', '--seat', seat, '--role', readOnly ? 'investigate' : 'exec', '--title', title,
        ...workerOf(agent).roleArgs(readOnly), ...allow.flatMap(glob => ['--allow', glob]),
        '--cwd', cwd, '--brief', brief, '--out', out, ...(previous ? ['--resume', previous.session] : []),
        ...(taskId ? ['--task-id', taskId] : []), ...(request.sameAccess && !readOnly ? ['--no-auto-tests'] : [])];
      const { events, waiting } = await startOrWait(dispatch, args, { env, store, route, roleArtifacts: artifacts, stdout: null,
        async beforeLaunch(_id, options) {
          try {
            if (!readOnly && options?.roleAccess && !mayWrite({ access: options.roleAccess }, stopped)) throw new Error('角色权限已变化，请重新发送。');
            if (!readOnly) await reserveWriter(team, room, binding, role, findWriter);
            room = checkTarget?.(room, role.id) ?? room;
            if (!await admit(room, binding)) throw new Error('项目记录暂时无法保存投递凭据。');
            admitted = true;
            await registry.save([listed(binding)]);
            registered = true;
            room = checkTarget?.(room, role.id) ?? room;
          } catch (error) {
            if (registered || admitted) { registered = false; await registry.save([], binding.id).catch(report); }
            await store.update(binding.id, { settled: true, exitCode: 1 }).catch(report);
            throw error;
          }
        } }, report);
      result = waiting ?? events.find(event => ['dispatch.started', 'dispatch.detached'].includes(event.type));
      if (result && binding?.id === result.id) return { runId: result.id, ...(waiting && { status: 'waiting', reason: heldReason(waiting) }) };
      const failure = events.find(event => event.type === 'dispatch.start-failed' || event.type === 'dispatch.failed');
      if (previous && /thread_resume|resume|session.*not found/i.test(`${failure?.code} ${failure?.message}`)
        && !/timeout|timed out/i.test(`${failure?.code} ${failure?.message}`)) return { resumeUnavailable: true };
      return { reason: startFailure(failure, agent) };
    } catch (error) {
      if (error.blockedBy) return { blockedBy: error.blockedBy };
      throw error;
    } finally {
      if (!result) await cleanupFailedLaunch({ admitted, registered, unadmit, room, binding, registry, team, artifacts, stampRoleArtifacts, report });
    }
  };
}

module.exports = {
  createRoomLaunch, createCarryOnCheck, RESUME_GONE, ownerText, fitMessage, saveBesideRole, uploadToServer, inboxRoom, SERVER_ROOM,
  writerBoard, blockingWriter, blockedByOf, seatOf, roomSeatName, missingCli, authFailure, permissionFailure, startFailure, remoteLaunchFailure,
};
