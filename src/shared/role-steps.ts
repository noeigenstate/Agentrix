// The conductor's role tools (integration/role-tools.cjs) as a conversation tells them: which role, which task and what happened, in plain
// words, in place of "MCP agentrix · start_role". Everything is read from the call's structured fields: the tool's name, its arguments and
// the JSON it returned. A role or title that none of them gives is left out ("角色"), never guessed.
// The words come through the caller's t (src/shared/i18n.ts), so this module loads without the locale file.
import type { AgentActionBrief, SeatsInfo } from './types';
import { routingRoleName } from './routing-command.ts';
import { baseSeatId, formatReplicaName, replicaOfSeat } from '../../electron/features/routing/seat-rules.mjs';

// The replica rules, for the views whose module may read src/shared but not main's seat rules.
export { baseSeatId, formatReplicaName, replicaOfSeat };

// answer_role is retired; it stays so older conversations still read its calls as role steps.
const ROLE_TOOLS = ['start_role', 'start_roles', 'discuss', 'suggest_scope', 'waive_check', 'long_wait', 'reply_owner', 'wait_roles', 'stop_role', 'role_result', 'roles_status',
  'answer_role', 'edit_team'] as const;
// The project record tools served beside them: the lead's (LEAD_MEMORY, with watch_ci and cancel_ci_watch: a CI run watched in the background until it
// ends) and a role's own (ROLE_MEMORY and finish_role). A step says what it looks up or records; it tells no role run.
const RECORD_TOOLS = ['plan_task', 'update_task', 'record_commit', 'sync_ci', 'watch_ci', 'cancel_ci_watch', 'report_bug', 'update_bug', 'memory_search', 'memory_get', 'task_board',
  'file_history', 'check_result', 'my_task', 'update_my_task', 'propose_memory', 'settle_memory', 'schedule', 'finish_role'] as const;
const TOOLS: readonly string[] = [...ROLE_TOOLS, ...RECORD_TOOLS];
export type RoleTool = typeof ROLE_TOOLS[number] | typeof RECORD_TOOLS[number];
// What a call's arguments name: the seat and title (start_role, plan_task), the run ids (the other role tools), or what a record step looks up
// (query, command, path, a commit's sha). A field the call did not give is absent.
export type RoleCall = { call: RoleTool; seat?: string; title?: string; id?: string; ids?: string[]; query?: string; command?: string; path?: string; sha?: string };
// A seat id's role name as the team has it (产品, 前端…), and whether its owner wrote it (a custom role's name is never translated).
export type SeatNames = ReadonlyMap<string, { name: string; custom: boolean }>;
type Translate = (text: string, values?: Record<string, string | number>) => string;
// What the conversation's role calls told of each run, by its run id.
export type RoleRuns = ReadonlyMap<string, { seat?: string; title?: string }>;
type Row = { id: string; seat?: string; title?: string; state?: string; reason?: string; waiting: boolean; changed: boolean };

// The servers the lead's role tools come from (agentrix for the lead, agentrix_role in a worker's spelling), and each CLI's name for a server's
// tool: Claude and Codex mcp__server__tool, a Codex script server.tool, agy mcp_server_tool. Codex app-server gives the server apart.
// Main reads terminal transcripts with the same names and arguments (electron/agent-actions.cjs ROLE_NAMES, roleCall); change both together.
const SERVERS: readonly string[] = ['agentrix', 'agentrix_role'];
const NAMES = new Map<string, RoleTool>(SERVERS.flatMap(server => TOOLS.flatMap(tool =>
  [`mcp__${server}__${tool}`, `${server}.${tool}`, `mcp_${server}_${tool}`].map(name => [name, tool as RoleTool] as const))));

export function roleToolOf(name: string, server?: string | null): RoleTool | null {
  if (server) return SERVERS.includes(server) && TOOLS.includes(name) ? name as RoleTool : null;
  return NAMES.get(name) ?? null;
}
const isRecord = (call: RoleTool) => (RECORD_TOOLS as readonly string[]).includes(call);

const word = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const record = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);

// A role or record call with the arguments it was given, or null for any other tool.
export function roleCallOf(name: string, server: string | null | undefined, input: Record<string, unknown>): RoleCall | null {
  const call = roleToolOf(name, server);
  if (!call) return null;
  const fields = { seat: word(input.seat), title: word(input.title), id: word(input.id), query: word(input.query), command: word(input.command),
    path: word(input.path), sha: word(input.sha) ?? word(input.commit_sha) };
  const ids = Array.isArray(input.ids) ? input.ids.map(word).filter((value): value is string => !!value) : undefined;
  return { call, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value)), ...(ids?.length && { ids }) };
}

// A step's role call: native sessions and terminal transcripts both name its arguments (role); a step without them names only the tool.
export function roleOf(tool: AgentActionBrief): RoleCall | null {
  if (tool.role) return tool.role;
  const call = tool.kind === 'mcp' ? roleToolOf(tool.tool) : null;
  return call ? { call } : null;
}
// A terminal's live step (electron/app/public-state.cjs briefAction) carries its role call but no result; the conversation's own record of that
// call, still running, is preferred, and the live step is the fallback while the conversation has not recorded it.
export function recordedStep(live: AgentActionBrief, steps: readonly AgentActionBrief[]) {
  for (let index = steps.length - 1; index >= 0; index--) if (!steps[index].done && steps[index].tool === live.tool) return steps[index];
  return live;
}
// The part of a group a step counts in: a role's progress, a project record step, or neither.
export function rolePart(tool: AgentActionBrief): 'role' | 'record' | null {
  const role = roleOf(tool);
  return role ? isRecord(role.call) ? 'record' : 'role' : null;
}

// One run a result names. wait_roles gives the roles that changed in full (with startSeconds) and the rest in one line.
function rowOf(value: unknown): Row | null {
  const row = record(value), id = word(row?.id);
  if (!row || !id) return null;
  // Only results kept by older versions say a run waits on an answer (waiting or menu).
  return { id, seat: word(row.seat), title: word(row.title), state: word(row.state), reason: word(row.reason),
    waiting: row.waiting != null || row.menu != null, changed: 'startSeconds' in row };
}
// The runs a role call returned: none when it returned no JSON (a refusal, or a step whose result was not kept), and none for tools that return no run rows.
const RUN_RESULT_TOOLS = new Set<RoleTool>(['start_role', 'start_roles', 'discuss', 'wait_roles', 'stop_role', 'role_result', 'roles_status', 'answer_role']);
function resultRows(call: RoleTool, output: string | undefined): Row[] {
  if (!RUN_RESULT_TOOLS.has(call)) return [];
  let value: unknown;
  try { value = JSON.parse(output ?? ''); } catch { return []; }
  const rows = call === 'wait_roles' ? value : call === 'roles_status' ? record(value)?.roles : call === 'start_roles' || call === 'discuss' ? record(value)?.started : [value];
  return Array.isArray(rows) ? rows.map(rowOf).filter((row): row is Row => !!row) : [];
}

// Each run's seat and title, from every role call of the conversation: start_role's arguments and the rows the calls returned.
export function roleRuns(tools: readonly AgentActionBrief[]): RoleRuns {
  const runs = new Map<string, { seat?: string; title?: string }>();
  for (const tool of tools) {
    const role = roleOf(tool);
    if (!role) continue;
    const own: Partial<RoleCall> = role.call === 'start_role' ? role : {};
    for (const row of resultRows(role.call, tool.output)) {
      const known = runs.get(row.id);
      runs.set(row.id, { seat: row.seat ?? own.seat ?? known?.seat, title: row.title ?? own.title ?? known?.title });
    }
  }
  return runs;
}
// The runs read before when the new reading names the same runs with the same seats and titles: a view that compares them by identity (a memo) is left alone.
export const keepRuns = (before: RoleRuns, after: RoleRuns): RoleRuns => before.size === after.size
  && [...after].every(([id, run]) => { const was = before.get(id); return !!was && was.seat === run.seat && was.title === run.title; }) ? before : after;

// The team's role names by seat id, from the routing the project shows. A role without a name is left out, so it reads 角色.
export function seatNames(info: Pick<SeatsInfo, 'roles' | 'currentRoles'> | null): SeatNames {
  return new Map([...info?.roles ?? [], ...info?.currentRoles ?? []].flatMap(role => {
    const name = word(role.name);
    return name ? [[role.id, { name, custom: role.source === 'custom' }] as const] : [];
  }));
}
// A seat's name, or null when the team has none for it; developer/frontend runs as frontend when the team has it (electron/features/agents/call-seat.cjs launchSeat).
// A temporary replica (developer#2) is named by its base seat's translated name with its number after it (开发 #2).
export function roleName(names: SeatNames, seat: string | undefined, t: Translate) {
  const base = baseSeatId(seat), [head = '', tail] = base.split('/');
  const role = names.get(base) ?? (head === 'developer' && tail ? names.get(tail) : undefined) ?? names.get(head);
  return !role ? null : formatReplicaName(role.custom ? role.name : routingRoleName(role.name, t), replicaOfSeat(seat));
}
const nameOf = (names: SeatNames, seat: string | undefined, t: Translate) => roleName(names, seat, t) ?? t('角色');

// What one run's row says once a wait returned. A run waiting on an answer names its task too: one seat can run two.
function rowLine(row: Row, role: string, title: string | undefined, t: Translate) {
  const said = { role, ...(title && { title }) };
  if (row.state === 'running') return row.waiting ? title ? t('{role} 在等回答：{title}', said) : t('{role} 在等回答', said)
    : title ? t('{role} 还在进行：{title}', said) : t('{role} 还在进行', said);
  switch (row.reason) {
    case undefined: return title ? t('{role} 已结束：{title}', said) : t('{role} 已结束', said);
    case 'exit': return title ? t('{role} 已完成：{title}', said) : t('{role} 已完成', said);
    case 'killed': return title ? t('{role} 已停止：{title}', said) : t('{role} 已停止', said);
    case 'restart-interrupted': return title ? t('{role} 应用重启时中断：{title}', said) : t('{role} 应用重启时中断', said);
    // Agentrix lost the run (role-tools.cjs: an unknown run), and a run whose start was never confirmed never began.
    case 'lost': return title ? t('{role} 已失去联系：{title}', said) : t('{role} 已失去联系', said);
    case 'unconfirmed': return title ? t('{role} 没能开始：{title}', said) : t('{role} 没能开始', said);
    default: return title ? t('{role} 没能完成：{title}', said) : t('{role} 没能完成', said);
  }
}

// What a project record step reads as: what it looks up or records, with the one argument that says which (a commit by its short SHA).
function recordLine(role: RoleCall, names: SeatNames, t: Translate) {
  const { title, query, command, path } = role, sha = role.sha?.slice(0, 7);
  switch (role.call) {
    case 'plan_task': return role.seat && title ? t('为 {role} 安排任务：{title}', { role: nameOf(names, role.seat, t), title }) : title ? t('安排任务：{title}', { title }) : t('安排任务');
    case 'update_task': return t('更新任务状态');
    case 'record_commit': return sha ? t('记录提交：{sha}', { sha }) : t('记录提交');
    case 'sync_ci': return sha ? t('同步 CI 结果：{sha}', { sha }) : t('同步 CI 结果');
    case 'watch_ci': return sha ? t('在后台等 CI 跑完：{sha}', { sha }) : t('在后台等 CI 跑完');
    case 'cancel_ci_watch': return t('不再等 CI 跑完');
    case 'report_bug': return title ? t('记录一个缺陷：{title}', { title }) : t('记录一个缺陷');
    case 'update_bug': return t('更新缺陷记录');
    case 'memory_search': return query ? t('搜索项目记录：{query}', { query }) : t('搜索项目记录');
    case 'memory_get': return t('读取一条项目记录');
    case 'task_board': return t('查看任务安排');
    case 'file_history': return path ? t('查看文件记录：{path}', { path }) : t('查看改动记录');
    case 'check_result': return command ? t('查看检查结果：{command}', { command }) : t('查看检查结果');
    case 'my_task': return t('查看自己的任务');
    case 'update_my_task': return t('更新任务状态');
    case 'propose_memory': return title ? t('提交待核实记录：{title}', { title }) : t('提交待核实记录');
    case 'settle_memory': return t('整理团队记忆');
    case 'schedule': return t('安排定时任务');
    default: return t('交回最终结果');
  }
}
// A record tool answers { available: false } when the project record cannot be reached (an SSH project, no database): the step ran, nothing was read or kept.
const unavailable = (output: string | undefined) => { try { return record(JSON.parse(output ?? ''))?.available === false; } catch { return false; } };

// The lines a role step reads as: one, or for a wait that returned, one for each role that changed (each role when none did).
// A step its source could not confirm (unconfirmed) is never told as started or stopped.
export function roleLines(tool: AgentActionBrief & { failed?: boolean; unconfirmed?: boolean }, names: SeatNames, runs: RoleRuns, t: Translate): string[] | null {
  const role = roleOf(tool);
  if (!role) return null;
  if (isRecord(role.call)) {
    const line = recordLine(role, names, t);
    return [tool.done && !tool.failed && unavailable(tool.output) ? t('{step}，但项目记录不可用', { step: line }) : line];
  }
  const rows = tool.done ? resultRows(role.call, tool.output) : [];
  const runId = role.id ?? (role.call === 'start_role' ? rows[0]?.id : undefined), run = runId ? runs.get(runId) : undefined;
  // start_role's result names the seat main gave the run (developer#2 when the base seat was busy), the call only the one asked for.
  const seat = rows[0]?.seat ?? role.seat ?? run?.seat, title = role.title ?? rows[0]?.title ?? run?.title, who = nameOf(names, seat, t);
  const said = { role: who, ...(title && { title }) };
  switch (role.call) {
    case 'start_role':
      // A start main has not confirmed yet (state starting) is still being taken on.
      if (!tool.done || rows[0]?.state === 'starting') return [title ? t('{role} 正在接受任务：{title}', said) : t('{role} 正在接受任务', said)];
      if (tool.unconfirmed) return [title ? t('{role} 是否开始未能确认：{title}', said) : t('{role} 是否开始未能确认', said)];
      return [tool.failed ? title ? t('{role} 没能开始：{title}', said) : t('{role} 没能开始', said) : title ? t('{role} 已开始：{title}', said) : t('{role} 已开始', said)];
    case 'wait_roles': {
      const shown = rows.filter(row => row.changed).length ? rows.filter(row => row.changed) : rows;
      if (shown.length) return shown.map(row => rowLine(row, nameOf(names, row.seat ?? runs.get(row.id)?.seat, t), row.title ?? runs.get(row.id)?.title, t));
      const waited = [...new Set((role.ids ?? []).map(id => nameOf(names, runs.get(id)?.seat, t)))];
      return [waited.length && !waited.includes(t('角色')) ? t('等待 {roles} 完成', { roles: waited.join(t('、')) }) : t('等待角色完成')];
    }
    case 'stop_role': {
      const ended = tool.done && !tool.failed && !tool.unconfirmed && rows[0]?.state !== 'running';
      // A role that had already ended when the stop came says how it ended (stop_role returns it as it is).
      if (ended && rows[0]?.reason && rows[0].reason !== 'killed') return [rowLine(rows[0], who, title, t)];
      return [ended ? title ? t('{role} 已停止：{title}', said) : t('{role} 已停止', said) : title ? t('让 {role} 停止：{title}', said) : t('让 {role} 停止', said)];
    }
    case 'start_roles': return [t('同时安排角色')];
    case 'discuss': return [t('安排研究员讨论')];
    case 'suggest_scope': return [title ? t('确认可改范围：{title}', { title }) : t('确认可改范围')];
    case 'waive_check': return [t('跳过该项检查')];
    case 'long_wait': return [t('等待耗时任务')];
    case 'reply_owner': return [t('回复主人')];
    case 'role_result': return [title ? t('查看 {role} 的结果：{title}', said) : t('查看 {role} 的结果', said)];
    case 'roles_status': return [t('查看各角色进度')];
    case 'edit_team': return [t('调整团队角色')];
    default: return [title ? t('回答 {role} 的提问：{title}', said) : t('回答 {role} 的提问', said)];
  }
}
