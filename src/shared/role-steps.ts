// The conductor's role tools (integration/role-tools.cjs) as a conversation tells them: which role, which task and what happened, in plain
// words, in place of "MCP agentrix · start_role". Everything is read from the call's structured fields: the tool's name, its arguments and
// the JSON it returned. A role or title that none of them gives is left out ("角色"), never guessed.
// The words come through the caller's t (src/shared/i18n.ts), so this module loads without the locale file.
import type { AgentActionBrief, SeatsInfo } from './types';
import { routingRoleName } from './routing-command.ts';

const ROLE_TOOLS = ['start_role', 'wait_roles', 'stop_role', 'role_result', 'roles_status', 'answer_role'] as const;
export type RoleTool = typeof ROLE_TOOLS[number];
// What a role call's arguments name: the seat and title (start_role) or the run ids (the others). A field the call did not give is absent.
export type RoleCall = { call: RoleTool; seat?: string; title?: string; id?: string; ids?: string[] };
// A seat id's role name as the team has it (产品, 前端…), and whether its owner wrote it (a custom role's name is never translated).
export type SeatNames = ReadonlyMap<string, { name: string; custom: boolean }>;
type Translate = (text: string, values?: Record<string, string | number>) => string;
// What the conversation's role calls told of each run, by its run id.
export type RoleRuns = ReadonlyMap<string, { seat?: string; title?: string }>;
type Row = { id: string; seat?: string; title?: string; state?: string; reason?: string; waiting: boolean; changed: boolean };

// The servers the lead's role tools come from (agentrix for the lead, agentrix_role in a worker's spelling), and each CLI's name for a server's
// tool: Claude and Codex mcp__server__tool, a Codex script server.tool, agy mcp_server_tool. Codex app-server gives the server apart.
// Main reads terminal transcripts with the same names (electron/agent-actions.cjs ROLE_NAMES); change both together.
const SERVERS: readonly string[] = ['agentrix', 'agentrix_role'];
const NAMES = new Map<string, RoleTool>(SERVERS.flatMap(server => ROLE_TOOLS.flatMap(tool =>
  [`mcp__${server}__${tool}`, `${server}.${tool}`, `mcp_${server}_${tool}`].map(name => [name, tool] as const))));

export function roleToolOf(name: string, server?: string | null): RoleTool | null {
  if (server) return SERVERS.includes(server) && (ROLE_TOOLS as readonly string[]).includes(name) ? name as RoleTool : null;
  return NAMES.get(name) ?? null;
}

const word = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const record = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);

// A role call with the arguments it was given, or null for any other tool.
export function roleCallOf(name: string, server: string | null | undefined, input: Record<string, unknown>): RoleCall | null {
  const call = roleToolOf(name, server);
  if (!call) return null;
  const seat = word(input.seat), title = word(input.title), id = word(input.id);
  const ids = Array.isArray(input.ids) ? input.ids.map(word).filter((value): value is string => !!value) : undefined;
  return { call, ...(seat && { seat }), ...(title && { title }), ...(id && { id }), ...(ids?.length && { ids }) };
}

// A step's role call: native sessions and terminal transcripts both name its arguments (role); a step without them names only the tool.
export function roleOf(tool: AgentActionBrief): RoleCall | null {
  if (tool.role) return tool.role;
  const call = tool.kind === 'mcp' ? roleToolOf(tool.tool) : null;
  return call ? { call } : null;
}

// One run a result names. wait_roles gives the roles that changed in full (with startSeconds) and the rest in one line.
function rowOf(value: unknown): Row | null {
  const row = record(value), id = word(row?.id);
  if (!row || !id) return null;
  return { id, seat: word(row.seat), title: word(row.title), state: word(row.state), reason: word(row.reason),
    waiting: row.waiting != null || row.menu != null, changed: 'startSeconds' in row };
}
// The runs a role call returned: none when it returned no JSON (a refusal, or a step whose result was not kept).
function resultRows(call: RoleTool, output: string | undefined): Row[] {
  let value: unknown;
  try { value = JSON.parse(output ?? ''); } catch { return []; }
  const rows = call === 'wait_roles' ? value : call === 'roles_status' ? record(value)?.roles : [value];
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

// The team's role names by seat id, from the routing the project shows.
export function seatNames(info: Pick<SeatsInfo, 'roles' | 'currentRoles'> | null): SeatNames {
  return new Map([...info?.roles ?? [], ...info?.currentRoles ?? []].map(role => [role.id, { name: role.name, custom: role.source === 'custom' }]));
}
// A seat's name; developer/frontend runs as frontend when the team has it (electron/features/agents/call-seat.cjs launchSeat).
function nameOf(names: SeatNames, seat: string | undefined, t: Translate) {
  const [head = '', tail] = seat?.split('/') ?? [];
  const role = names.get(seat ?? '') ?? (head === 'developer' && tail ? names.get(tail) : undefined) ?? names.get(head);
  return !role ? t('角色') : role.custom ? role.name : routingRoleName(role.name, t);
}

// What one run's row says once a wait returned.
function rowLine(row: Row, role: string, title: string | undefined, t: Translate) {
  if (row.state === 'running') return row.waiting ? t('{role} 在等回答', { role }) : title ? t('{role} 还在进行：{title}', { role, title }) : t('{role} 还在进行', { role });
  if (row.reason === 'killed') return title ? t('{role} 已停止：{title}', { role, title }) : t('{role} 已停止', { role });
  if (row.reason === 'exit') return title ? t('{role} 已完成：{title}', { role, title }) : t('{role} 已完成', { role });
  if (row.reason) return title ? t('{role} 没能完成：{title}', { role, title }) : t('{role} 没能完成', { role });
  return title ? t('{role} 已结束：{title}', { role, title }) : t('{role} 已结束', { role });
}

// The lines a role step reads as: one, or for a wait that returned, one for each role that changed (each role when none did).
export function roleLines(tool: AgentActionBrief & { failed?: boolean }, names: SeatNames, runs: RoleRuns, t: Translate): string[] | null {
  const role = roleOf(tool);
  if (!role) return null;
  const rows = tool.done ? resultRows(role.call, tool.output) : [];
  const runId = role.id ?? (role.call === 'start_role' ? rows[0]?.id : undefined), run = runId ? runs.get(runId) : undefined;
  const seat = role.seat ?? rows[0]?.seat ?? run?.seat, title = role.title ?? rows[0]?.title ?? run?.title, who = nameOf(names, seat, t);
  const said = { role: who, ...(title && { title }) };
  switch (role.call) {
    case 'start_role':
      if (!tool.done) return [title ? t('{role} 正在接受任务：{title}', said) : t('{role} 正在接受任务', said)];
      return [tool.failed ? title ? t('{role} 没能开始：{title}', said) : t('{role} 没能开始', said) : title ? t('{role} 已开始：{title}', said) : t('{role} 已开始', said)];
    case 'wait_roles': {
      const shown = rows.filter(row => row.changed).length ? rows.filter(row => row.changed) : rows;
      if (shown.length) return shown.map(row => rowLine(row, nameOf(names, row.seat ?? runs.get(row.id)?.seat, t), row.title ?? runs.get(row.id)?.title, t));
      const waited = [...new Set((role.ids ?? []).map(id => nameOf(names, runs.get(id)?.seat, t)))];
      return [waited.length && !waited.includes(t('角色')) ? t('等待 {roles} 完成', { roles: waited.join(t('、')) }) : t('等待角色完成')];
    }
    case 'stop_role':
      return [tool.done && !tool.failed && rows[0]?.state !== 'running' ? title ? t('{role} 已停止：{title}', said) : t('{role} 已停止', said)
        : title ? t('让 {role} 停止：{title}', said) : t('让 {role} 停止', said)];
    case 'role_result': return [title ? t('查看 {role} 的结果：{title}', said) : t('查看 {role} 的结果', said)];
    case 'roles_status': return [t('查看各角色进度')];
    case 'answer_role': return [t('回答 {role} 的提问', said)];
  }
}
