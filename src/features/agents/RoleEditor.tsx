import { CaretDown, CaretRight, Warning, X } from '@phosphor-icons/react';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { AgentProvider } from '../../shared/agent-events';
import type { RoleConfig, RoleDefinition, RoleTools, Seat, SeatMap, SeatModel, TeamRole } from '../../shared/types';
import { t } from '../../shared/i18n';
import { Select } from '../../shared/Select';
import { routingRoleName } from '../../shared/routing-command.ts';
import {
  checkTeamRules, nextRoleId, normalizeRoleText, ROLE_TEXT_LIMITS, validCustomRoleId,
} from '../../../electron/features/routing/role-rules.mjs';
import { assignModel, rowFor } from './routing-seats';
import { RoleTemplateBar } from './RoleTemplateBar';
import { escapeRoutingText, routingError } from './RoutingReview';
import {
  charCount, definitionIssues, LIST_LIMITS, normalizeDefinition, OWNER, PEER_LIMIT, selfBrief,
  TEXT_LIMITS, toolWords, type DefinitionField, type DefinitionIssue, type ListKey, type PeerKey, type TextKey,
} from './role-definition';

export const roleName = (role: TeamRole) => role.source === 'custom' ? role.name : routingRoleName(role.name, t);
export function sameRoleConfig(a?: RoleConfig, b?: RoleConfig) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a) as (keyof RoleConfig)[];
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key)
    && (key === 'definition' ? JSON.stringify(a[key]) === JSON.stringify(b[key]) : a[key] === b[key]));
}

export const blankDefinition = (): RoleDefinition => ({
  objective: '', upstream: [], downstream: [], doNot: [], inputs: [], workflow: [], output: '',
  tools: { write: 'none', commands: false }, doneWhen: '', escalateWhen: [],
});

// Main fills an older role's definition when it reads the file; a config that still has none shows its old duty and output.
export function definitionOf(config: RoleConfig, base?: RoleDefinition): RoleDefinition {
  if (config.definition) return config.definition;
  const start = structuredClone(base ?? blankDefinition());
  return { ...start, objective: config.duty ?? start.objective, output: [start.output, config.outputs].filter(Boolean).join('\n') };
}

// A team card's short line for the role's permissions.
export const toolSummary = (tools: RoleTools, words = t) =>
  [words(tools.write === 'scoped' ? '可改文件' : '只读'), words(tools.commands ? '可执行命令' : '不执行命令')].join(' · ');

// A role's definition as the editor starts from it: its own, else the one main shipped, else its older duty and output.
export const roleDefinition = (role: TeamRole) =>
  structuredClone(role.definition ?? definitionOf({ duty: role.detail || role.duty, outputs: role.outputs }));

function copyName(from: TeamRole, id: string, roles: TeamRole[], replace?: string) {
  const base = roleName(from).replace(/[,.()]/g, '');
  const copy = t('副本'), others = roles.filter(role => role.id !== replace);
  for (let number = 1; ; number++) {
    const suffix = number === 1 ? copy : copy + number;
    const name = [...base].slice(0, ROLE_TEXT_LIMITS.name[1] - [...suffix].length).join('').trimEnd() + suffix;
    if (checkTeamRules([...others, { ...from, id, source: 'custom', name, enabled: true }])?.code !== 'role-text') return name;
  }
}

// Copying takes the role's content once; `from` stays only as the model the copy inherits until it picks its own.
export function copyRole(id: string, draft: { from: TeamRole; roles: TeamRole[]; replace?: string }): RoleConfig {
  const { from } = draft, parent = from.source === 'custom' ? from.from : from.id;
  return { ...(parent && { from: parent }), name: copyName(from, id, draft.roles, draft.replace), definition: roleDefinition(from), enabled: true };
}

function nameIssue(text: string) {
  const length = charCount(text), [min, max] = ROLE_TEXT_LIMITS.name;
  if (length < min) return t('请输入名称。');
  if (length > max) return t('{field}最多可填 {max} 个字符，当前为 {count} 个。', { field: t('名称'), max, count: length });
  if (normalizeRoleText('name', text) !== null) return;
  const refused = [...text].find(char => normalizeRoleText('name', 'A' + char + 'A') === null);
  return refused ? t('不允许字符 {character}。', { character: escapeRoutingText(refused) }) : t('请检查连续空格或组合字符。');
}

const EMPTY_WORDS: Partial<Record<DefinitionField, string>> = {
  objective: '请用一句话写清它唯一要交出的东西。', output: '请写出它的输出格式。', doneWhen: '请写清做到什么程度算完成。',
};
function issueWords(field: DefinitionField, issue: DefinitionIssue) {
  switch (issue.code) {
    case 'empty': return t(EMPTY_WORDS[field] ?? '请填写这一项。');
    case 'long': return t('最多 {max} 个字，现在 {count} 个。', issue);
    case 'few': return t('至少写 {min} 条。', issue);
    case 'many': return t(field === 'upstream' || field === 'downstream' ? '最多选 {max} 个，现在选了 {count} 个。' : '最多 {max} 条，现在有 {count} 条。', issue);
    case 'item-long': return t('第 {index} 条太长：最多 {max} 个字，现在 {count} 个。', issue);
    case 'control': return t('有看不见的控制字符，请删掉后重新输入。');
  }
}

function conflictingRole(candidate: TeamRole, others: TeamRole[]) {
  // Isolate name checks from team size and membership checks while keeping the shared name comparison.
  const probe: TeamRole[] = [
    { ...candidate, id: 'orchestrator', kind: 'lead', name: '\0lead', enabled: true },
    { ...candidate, id: 'reviewer', kind: 'reviewer', name: '\0reviewer', enabled: true },
    { ...candidate, enabled: true },
  ];
  return others.find(role => {
    if (role.source === 'custom' && !(role.enabled && candidate.enabled)) return false;
    const names = role.source === 'custom' ? [role.name] : [role.name, roleName(role)];
    return checkTeamRules(probe, names)?.code === 'role-text';
  });
}

type FieldProps = { id: string; label: string; hint: string; counter?: string; error?: string; children: ReactNode };
// One field: its name, a light line on how to write it, the control, and the plain-words problem after a save attempt.
function Field({ id, label, hint, counter, error, children }: FieldProps) {
  return <div className="seats-role-field" data-role-field={id}>
    <label htmlFor={'role-' + id} id={'role-label-' + id}>{label}</label>
    {counter && <span className="seats-role-counter">{counter}</span>}
    <p className="seats-role-hint" id={'role-hint-' + id}>{hint}</p>
    {children}
    {error && <p id={'role-error-' + id} className="seats-role-error" data-role-error={id}>{error}</p>}
  </div>;
}
const described = (id: string, error?: string) => ({
  id: 'role-' + id, 'aria-invalid': !!error || undefined, 'aria-describedby': ['role-hint-' + id, error && 'role-error-' + id].filter(Boolean).join(' '),
});

function Section({ id, step, title, hint, children }: { id: string; step?: number; title: string; hint: string; children: ReactNode }) {
  return <section className="seats-role-section" aria-labelledby={'role-section-' + id} data-role-section={id}>
    <div className="seats-role-section-head">
      <h4 id={'role-section-' + id}>{step && <span className="seats-role-step" aria-hidden="true">{step}</span>}{title}</h4>
      <p className="seats-role-hint">{hint}</p>
    </div>
    {children}
  </section>;
}

type DefinitionPart = { definition: RoleDefinition; locked: boolean; errors: Partial<Record<DefinitionField, string>>; update: (next: RoleDefinition) => void };

function TextField({ field, label, hint, rows, definition, locked, errors, update }: DefinitionPart & { field: TextKey; label: string; hint: string; rows?: number }) {
  const text = definition[field], error = errors[field];
  const props = { ...described(field, error), value: text, readOnly: locked, 'data-role-text': field,
    onChange: (event: { target: { value: string } }) => update({ ...definition, [field]: event.target.value }) };
  return <Field id={field} label={t(label)} hint={t(hint)} counter={`${charCount(text)}/${TEXT_LIMITS[field]}`} error={error}>
    {rows ? <textarea {...props} rows={rows} /> : <input {...props} />}
  </Field>;
}

function ListField({ field, label, hint, rows, definition, locked, errors, update }: DefinitionPart & { field: ListKey; label: string; hint: string; rows: number }) {
  const list = definition[field], error = errors[field], count = list.filter(item => item.trim()).length;
  return <Field id={field} label={t(label)} hint={t(hint)} error={error}
    counter={t('{count}/{max} 条', { count, max: LIST_LIMITS[field].max })}>
    <textarea {...described(field, error)} rows={rows} value={list.join('\n')} readOnly={locked} data-role-list={field}
      onChange={event => update({ ...definition, [field]: event.target.value.split('\n') })} />
  </Field>;
}

type Member = { id: string; name: string };
function PeerTags({ field, label, hint, members, definition, locked, errors, update }: DefinitionPart & { field: PeerKey; label: string; hint: string; members: Member[] }) {
  const chosen = definition[field], error = errors[field];
  const shown = [...members, ...chosen.filter(id => !members.some(member => member.id === id)).map(id => ({ id, name: id }))];
  const toggle = (id: string) => update({ ...definition, [field]: chosen.includes(id) ? chosen.filter(item => item !== id) : [...chosen, id] });
  return <Field id={field} label={t(label)} hint={t(hint)} error={error} counter={`${chosen.length}/${PEER_LIMIT}`}>
    <div className="seats-role-chips" role="group" tabIndex={-1} aria-labelledby={'role-label-' + field} {...described(field, error)} data-role-peers={field}>
      {shown.map(member => {
        const on = chosen.includes(member.id);
        return <label key={member.id} className="seats-role-chip"><input type="checkbox" checked={on} data-peer={member.id}
          disabled={locked || !on && chosen.length >= PEER_LIMIT} onChange={() => toggle(member.id)} />{member.name}</label>;
      })}
    </div>
  </Field>;
}

type SwitchProps = { id: string; label: string; on: boolean; consequence: string; locked: boolean; change: (on: boolean) => void; notes?: ReactNode };
function ToolSwitch({ id, label, on, consequence, locked, change, notes }: SwitchProps) {
  return <div className="seats-role-field seats-role-switch" data-role-field={id}>
    <label className="seats-check"><input type="checkbox" role="switch" checked={on} disabled={locked} data-role-tool={id}
      aria-describedby={['role-hint-' + id, notes && 'role-notes-' + id].filter(Boolean).join(' ')} onChange={event => change(event.target.checked)} />{t(label)}</label>
    <p className="seats-role-hint" id={'role-hint-' + id}>{consequence}</p>
    {notes && <div className="seats-role-notes" id={'role-notes-' + id}>{notes}</div>}
  </div>;
}

// How far each CLI can really keep a role from running commands; the seat's own CLI is marked.
function CommandLimits({ cli }: { cli?: AgentProvider }) {
  const limits: [AgentProvider, string][] = [
    ['claude', t('Claude：直接拿掉命令工具，它运行不了任何命令。')],
    ['codex', t('Codex：读文件本身就要用命令工具，所以改为只读沙箱（命令改不了文件）加上文字要求，不是硬隔离，它仍可能运行命令。')],
    ['agy', t('Antigravity：只能拦住需要它提交审批的命令，不需要审批的命令照样能运行。')],
  ];
  return <>
    <p className="seats-role-hint">{t('审查这类要看改动内容的角色，建议保持打开。')}</p>
    <p className="seats-role-hint">{t('关掉后，各 CLI 能拦住的程度不同：')}</p>
    <ul className="seats-role-cli-limits" data-role-cli-limits>
      {limits.map(([id, text]) => <li key={id} data-cli={id} className={id === cli ? 'is-current' : undefined}>
        {id === cli && <span className="seats-role-cli-now">{t('当前席位')}</span>}{text}</li>)}
    </ul>
  </>;
}

// The owner's role template in its order (role-definition-contract.md): 1 mission and position, 2 strict boundaries, 3 workflow, 4 output
// contract, then the tools and the exit. The preview and the task card read in the same order.
function DefinitionSections({ part, members, name, cli }: { part: DefinitionPart; members: Member[]; name: ReactNode; cli?: AgentProvider }) {
  const { definition, locked, update } = part, tools = definition.tools, words = toolWords(tools, t);
  const setTools = (next: Partial<RoleDefinition['tools']>) => update({ ...definition, tools: { ...tools, ...next } });
  return <>
    <Section id="mission" step={1} title={t('核心使命与协作位置')} hint={t('它是谁、唯一要交出什么、从谁那里接活、交给谁。')}>
      {name}
      <TextField {...part} field="objective" label="唯一目标" hint="用一句话写清它唯一要交出的东西，动词开头，例如“审查改动并给出结论”。只写一个目标。" />
      <PeerTags {...part} field="upstream" label="上游（输入来自谁）" hint="点选给它交来任务或材料的成员，可多选。" members={members} />
      <ListField {...part} field="inputs" rows={3} label="只信任的输入" hint="每行一条，可不填。它只把这些材料当依据，例如“派发时给的任务卡”。" />
      <PeerTags {...part} field="downstream" label="下游（结果交给谁）" hint="点选接收它结果的成员，可多选。" members={members} />
    </Section>
    <Section id="boundaries" step={2} title={t('职责红线（严禁越界）')} hint={t('最关键的一节：划清哪些事属于别的角色，它能做也不许做。')}>
      <ListField {...part} field="doNot" rows={4} label="严禁事项" hint="每行一条，例如“不直接修改代码”“不写具体函数”。" />
    </Section>
    <Section id="workflow" step={3} title={t('标准执行步骤')} hint={t('它每次按什么顺序做。')}>
      <ListField {...part} field="workflow" rows={4} label="执行步骤" hint="每行一步，按顺序写它每次怎么做。" />
    </Section>
    <Section id="output" step={4} title={t('输出契约')} hint={t('它交出什么格式，下游才能稳定读取。')}>
      <TextField {...part} field="output" rows={6} label="输出格式" hint="写出固定的结构（固定小标题或 JSON）。“禁止输出任何开场白、客套话或总结性废话”会自动加上。" />
    </Section>
    <Section id="tools" step={5} title={t('工具权限')} hint={t('由系统直接限制，比文字约定更硬。')}>
      <ToolSwitch id="write" label="可以修改文件（限派发时给的范围）" on={tools.write === 'scoped'} locked={locked}
        consequence={t(tools.write === 'scoped' ? '开：{words}范围外的文件一律不能改。' : '关：{words}', { words: words.write })}
        change={on => setTools({ write: on ? 'scoped' : 'none' })} />
      <ToolSwitch id="commands" label="可以执行命令" on={tools.commands} locked={locked}
        consequence={tools.commands ? t('开：它能运行命令，比如跑测试、构建和 git diff。')
          : t('关：它不能运行测试、构建和 git diff 这类命令，只能读文件和搜索。')}
        change={commands => setTools({ commands })} notes={<CommandLimits cli={cli} />} />
    </Section>
    <Section id="exit" step={6} title={t('完工与上报')} hint={t('什么时候算完成，什么时候必须停下来交回。')}>
      <TextField {...part} field="doneWhen" rows={2} label="完工标准" hint="写成一句能检查的话，例如“新行为的测试通过并交回报告”。" />
      <ListField {...part} field="escalateWhen" rows={3} label="必须停下来上报" hint="每行一条，例如“信息缺失”“前置条件不满足”“连续两次修复失败”。" />
    </Section>
  </>;
}

function RoleModel({ catalog, seat, inherited, update }: {
  catalog: SeatModel[]; seat?: Seat; inherited?: Seat; update: (seat: Seat | undefined) => void;
}) {
  const selected = seat && rowFor(catalog, seat.model);
  const options = [{ value: '', label: t('继承模型') + (inherited ? ` · ${inherited.model}` : '') },
    ...(seat && !catalog.some(row => row.model === seat.model) ? [{ value: seat.model, label: seat.model }] : []),
    ...catalog.map(row => ({ value: row.model, label: row.label, disabled: !row.available }))];
  const choose = (model: string) => {
    if (!model) { update(undefined); return; }
    const prior = seat ?? inherited, result = assignModel(prior ? { role: prior } : {}, 'role', model, catalog);
    if (result.ok) update({ ...result.map.role, fast: !!prior?.fast && !!result.map.role.fast });
  };
  return <div className="seats-role-model">
    <Select label={t('模型')} value={seat?.model ?? ''} options={options} onChange={choose} />
    {seat && selected && <>
      <Select label={t('强度')} value={seat.effort} options={selected.efforts.map(effort => ({ value: effort, label: effort }))}
        onChange={effort => update({ ...seat, effort })} />
      <label className="seats-check">
        <input type="checkbox" checked={!!seat.fast} disabled={!selected.fast} onChange={event => update({ ...seat, fast: event.target.checked })} />{t('快速')}
      </label>
    </>}
  </div>;
}

type EditorProps = {
  id: string; initial: RoleConfig; existing?: TeamRole; replace?: string; roles: TeamRole[]; taken: string[];
  catalog: SeatModel[]; models: SeatMap; idLocked?: boolean; close: () => void; save: (id: string, value: RoleConfig) => void; copy: (role: TeamRole) => void;
};
type Form = { id: string; value: RoleConfig & { definition: RoleDefinition }; start: RoleConfig; editedId: boolean; source: string; tried: number; advanced: boolean };

// A new role opened from 复制后自定义 shows the role it was copied from; one already saved keeps its content and has no copy choice.
function startForm({ id, initial, roles, existing }: EditorProps): Form {
  const parent = roles.find(role => role.id === initial.from);
  const value = { ...initial, definition: definitionOf(initial, parent && roleDefinition(parent)) };
  const source = !existing && parent ? parent.id : '';
  return { id, value, start: initial.definition ? initial : value, editedId: false, source, tried: 0, advanced: false };
}

function useChecks(form: Form, { existing, replace, roles, taken, id }: EditorProps) {
  const { id: roleId, value } = form, definition = value.definition;
  const name = normalizeRoleText('name', value.name) ?? '';
  const candidate: TeamRole = { id: roleId, name, duty: '', detail: '', outputs: '', source: 'custom', locked: [],
    kind: definition.tools.write === 'scoped' ? 'author' : 'member', enabled: value.enabled !== false, fresh: !!value.fresh };
  const others = roles.filter(role => role.id !== existing?.id).map(role => role.id === replace ? { ...role, enabled: false } : role);
  const errors: Partial<Record<DefinitionField | 'name' | 'id', string>> = {};
  for (const [field, issue] of Object.entries(definitionIssues(definition)) as [DefinitionField, DefinitionIssue][]) errors[field] = issueWords(field, issue);
  errors.name = nameIssue(value.name ?? '');
  const collision = !errors.name && conflictingRole(candidate, others);
  if (collision) errors.name = t('名称与角色「{role}」重复。', { role: roleName(collision) });
  if (!validCustomRoleId(roleId)) errors.id = t('角色 ID 要以 x- 开头，后面用小写字母、数字或连字符，共 4–24 个字符。');
  else if (roleId !== existing?.id && roleId !== id && taken.includes(roleId)) errors.id = t('这个 ID 已被别的角色使用，换一个。');
  const invalid = Object.values(errors).some(Boolean);
  const team = invalid ? null : checkTeamRules([...others, candidate]);
  return { errors, invalid, team };
}

function useEditor(props: EditorProps, fieldset: RefObject<HTMLDivElement | null>) {
  const { existing, idLocked, replace, roles, taken, save } = props;
  const [form, setForm] = useState(() => startForm(props));
  const locked = !!existing && existing.source !== 'custom';
  const { errors, invalid, team } = useChecks(form, props);
  const setValue = (value: Form['value']) => setForm(previous => ({ ...previous, value }));
  const sources = roles.filter(role => !role.locked.includes('copy') && role.id !== existing?.id);
  const copyFrom = (sourceId: string) => setForm(previous => {
    const source = sources.find(role => role.id === sourceId), { from, ...kept } = previous.value;
    if (!source) return { ...previous, source: '', value: kept };
    const base = source.source === 'custom' ? source.from ?? 'role' : source.id;
    const id = idLocked || previous.editedId ? previous.id : nextRoleId(base, taken);
    const copied = copyRole(id, { from: source, roles, replace });
    const prior = sources.find(role => role.id === previous.source);
    const keepName = !!kept.name?.trim() && (!prior || kept.name !== copyName(prior, previous.id, roles, replace));
    return { ...previous, id, source: sourceId, value: { ...kept, ...(copied.from && { from: copied.from }),
      name: keepName ? kept.name : copied.name, definition: copied.definition!, fresh: source.fresh } };
  });
  useEffect(() => {
    if (form.tried) fieldset.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [form.tried]);
  const submit = () => {
    if (locked) return;
    if (invalid || team) { setForm(previous => ({ ...previous, tried: previous.tried + 1, advanced: previous.advanced || !!errors.id })); return; }
    const { duty, outputs, ...rest } = form.value;
    save(form.id, { ...rest, name: normalizeRoleText('name', rest.name) ?? '', definition: normalizeDefinition(rest.definition) });
  };
  return { form, setForm, setValue, locked, sources, errors: form.tried ? errors : {}, team, copyFrom, submit };
}

function useEditorClose(dirty: boolean, close: () => void, fieldset: RefObject<HTMLDivElement | null>) {
  const [discard, setDiscard] = useState(false);
  const prompt = useRef<HTMLDivElement>(null), previous = useRef<HTMLElement | null>(null);
  const requestClose = () => {
    if (!dirty) { close(); return; }
    if (discard) return;
    previous.current = document.activeElement as HTMLElement | null;
    setDiscard(true);
  };
  const keep = () => setDiscard(false);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.stopPropagation(); if (discard) keep(); else requestClose(); return; }
    if (event.key !== 'Tab') return;
    const controls = (discard ? prompt : fieldset).current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea, select');
    if (!controls?.length) return;
    const first = controls[0], last = controls[controls.length - 1];
    if (event.shiftKey ? document.activeElement !== first : document.activeElement !== last) return;
    event.stopPropagation(); event.preventDefault();
    (event.shiftKey ? last : first).focus();
  };
  useEffect(() => {
    if (discard) { prompt.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true }); return; }
    const target = previous.current?.isConnected ? previous.current : fieldset.current?.querySelector<HTMLElement>('input, button');
    target?.focus({ preventScroll: true });
    previous.current = null;
  }, [discard]);
  return { requestClose, discard, keep, keys, prompt };
}

function RunSettings({ editor, props }: { editor: ReturnType<typeof useEditor>; props: EditorProps }) {
  const { value } = editor.form, { catalog, models, roles, replace } = props;
  const parent = roles.find(role => role.id === value.from);
  const seat = value.model && value.effort ? { model: value.model, effort: value.effort, fast: value.fast } : undefined;
  const updateSeat = (next: Seat | undefined) => {
    const { model, effort, fast, ...rest } = value;
    editor.setValue({ ...rest, ...next });
  };
  return <Section id="run" title={t('运行设置')} hint={t('用哪个模型、是否加入团队、是否每次都用全新会话。')}>
    <RoleModel seat={seat} catalog={catalog} inherited={models[value.from ?? 'developer']} update={updateSeat} />
    <div className="seats-role-model">
      <label className="seats-check"><input type="checkbox" checked={value.enabled !== false} disabled={!!replace} data-role-enabled
        onChange={event => editor.setValue({ ...value, enabled: event.target.checked })} />{t('启用')}</label>
      <label className="seats-check"><input type="checkbox" checked={value.fresh ?? !!parent?.fresh} data-role-fresh
        onChange={event => editor.setValue({ ...value, fresh: event.target.checked })} />{t('新实例')}</label>
    </div>
    <p className="seats-role-hint">{t('新实例：每次派发都用全新的会话，不带之前的记忆；审查类角色建议打开。')}</p>
  </Section>;
}

function Advanced({ editor, idLocked }: { editor: ReturnType<typeof useEditor>; idLocked?: boolean }) {
  const { form, setForm, errors } = editor, open = form.advanced;
  return <div className="seats-role-advanced">
    <button type="button" className="seats-btn is-small" aria-expanded={open} aria-controls="role-advanced" data-role-advanced
      onClick={() => setForm(previous => ({ ...previous, advanced: !open }))}>
      {open ? <CaretDown size={14} aria-hidden="true" /> : <CaretRight size={14} aria-hidden="true" />}{t('高级')}</button>
    {open && <div id="role-advanced">
      <Field id="id" label={t('角色 ID')} error={errors.id}
        hint={t(idLocked ? '已保存的角色不能改 ID。' : '自动生成，用来在配置文件和派发记录里认出这个角色，一般不用改。')}>
        <input {...described('id', errors.id)} value={form.id} readOnly={idLocked} data-role-id
          onChange={event => setForm(previous => ({ ...previous, id: event.target.value, editedId: true }))} />
      </Field>
    </div>}
  </div>;
}

function EditorFooter({ editor, props, discard, keep, requestClose, prompt }: {
  editor: ReturnType<typeof useEditor>; props: EditorProps; discard: boolean; keep: () => void; requestClose: () => void; prompt: RefObject<HTMLDivElement | null>;
}) {
  const { existing, replace, close, copy } = props;
  if (discard) return <footer><div ref={prompt} className="seats-banner is-warn seats-editor-discard" role="alertdialog" aria-label={t('放弃未保存的修改？')}>
    <Warning size={14} aria-hidden="true" /><span>{t('关闭会丢掉未保存的修改。')}</span>
    <button type="button" className="seats-btn" onClick={keep}>{t('继续编辑')}</button>
    <button type="button" className="seats-btn" onClick={close}>{t('放弃修改')}</button>
  </div></footer>;
  return <footer><div className="seats-editor-actions">
    <button type="button" className="seats-btn" onClick={requestClose}>{t('取消')}</button>
    {editor.locked ? !existing?.locked.includes('copy') && <button type="button" className="seats-btn is-primary"
      onClick={() => existing && copy(existing)}>{t('复制后自定义')}</button>
      : <button type="button" className="seats-btn is-primary" data-save-role onClick={editor.submit}>{t(replace ? '复制并替换' : '保存角色')}</button>}
  </div></footer>;
}

// The CLI the role's seat runs: its own model in the draft, else the seat it has now, else the model it inherits.
function seatCli({ catalog, models }: EditorProps, self: string, value: RoleConfig) {
  const model = value.model ?? models[self]?.model ?? models[value.from ?? 'developer']?.model;
  return model ? rowFor(catalog, model)?.family : undefined;
}

export function RoleEditor(props: EditorProps) {
  const { existing, idLocked, roles } = props;
  const fieldset = useRef<HTMLDivElement>(null);
  const editor = useEditor(props, fieldset);
  const { form, locked, errors, team } = editor, { value } = form;
  const { requestClose, discard, keep, keys, prompt } = useEditorClose(form.id !== props.id || !sameRoleConfig(value, form.start), props.close, fieldset);
  const self = existing?.id ?? form.id;
  const members: Member[] = [{ id: OWNER, name: t('主人') },
    ...roles.filter(role => role.id !== self && (role.enabled || [...value.definition.upstream, ...value.definition.downstream].includes(role.id)))
      .map(role => ({ id: role.id, name: roleName(role) }))];
  const nameOf = (id: string) => members.find(member => member.id === id)?.name ?? id;
  // A pasted role's peers are kept only where they are members of this team (the template cannot know who is in it).
  const known = (pasted: string[] | undefined, current: string[]) => pasted ? pasted.filter(id => members.some(member => member.id === id)) : current;
  const part: DefinitionPart = { definition: value.definition, locked, errors, update: definition => editor.setValue({ ...value, definition }) };
  const shownName = locked && existing ? roleName(existing) : value.name ?? '';
  const name = <Field id="name" label={t('名称')} hint={t('团队里显示的名字，1–12 个字。')} counter={`${charCount(shownName)}/${ROLE_TEXT_LIMITS.name[1]}`} error={errors.name}>
    <input {...described('name', errors.name)} value={shownName} readOnly={locked} data-role-text="name"
      onChange={event => editor.setValue({ ...value, name: event.target.value })} />
  </Field>;
  const copyOptions = [{ value: '', label: t('不复制，从空白开始') }, ...editor.sources.map(role => ({ value: role.id, label: roleName(role) }))];
  return <div className="seats-role-scrim" onMouseDown={event => { if (event.target === event.currentTarget) { event.preventDefault(); requestClose(); } }}>
    <div className="seats-role-editor" ref={fieldset} role="dialog" aria-modal="true" aria-labelledby="role-editor-title" onKeyDown={keys}>
      <header inert={discard}>
        <h3 id="role-editor-title">{existing ? t('角色设置 · {role}', { role: roleName(existing) }) : t('新建角色')}</h3>
        <button type="button" className="seats-btn is-icon" aria-label={t('关闭')} onClick={requestClose}><X size={16} aria-hidden="true" /></button>
      </header>
      <div className="seats-role-editor-body seats-role-fields" inert={discard}>
        {locked ? <p className="seats-role-hint" data-role-locked>{t('内置角色的内容不能直接改；要改就复制一份自己的。')}</p>
          : <>{!existing && <Field id="copy" label={t('从现有角色复制内容（可选）')} hint={t('选一个角色，把它的各项内容填进下面，之后与它无关；不选也能建。')}>
            <Select label={t('从现有角色复制内容（可选）')} value={form.source} options={copyOptions} onChange={editor.copyFrom} className="seats-role-copy" />
          </Field>}
          <RoleTemplateBar members={members} example={{ name: value.name, definition: value.definition }} onFill={role => editor.setValue({ ...value,
            name: role.name ?? value.name, definition: { ...value.definition, ...role.definition, upstream: known(role.definition.upstream, value.definition.upstream),
              downstream: known(role.definition.downstream, value.definition.downstream) } })} /></>}
        <DefinitionSections part={part} members={members} name={name} cli={seatCli(props, self, value)} />
        {!locked && <RunSettings editor={editor} props={props} />}
        {!locked && <Advanced editor={editor} idLocked={idLocked} />}
        {!locked && form.tried > 0 && team && <p role="status" className="seats-role-error">{routingError(team)}</p>}
        <section className="seats-role-preview" aria-labelledby="role-preview-title" data-role-preview>
          <h4 id="role-preview-title">{t('这个角色开工时会看到的自我说明')}</h4>
          <pre>{selfBrief(shownName, value.definition, nameOf, t)}</pre>
        </section>
      </div>
      <EditorFooter editor={editor} props={props} discard={discard} keep={keep} requestClose={requestClose} prompt={prompt} />
    </div>
  </div>;
}
