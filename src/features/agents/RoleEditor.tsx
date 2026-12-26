import { CaretDown, CaretRight, LockSimple, Warning, X } from '@phosphor-icons/react';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { RoleConfig, RoleDefinition, Seat, SeatMap, SeatModel, TeamRole } from '../../shared/types';
import { currentLanguage, t } from '../../shared/i18n';
import { Select } from '../../shared/Select';
import { effortWord, fastTiers, fastValue, fastWord, isFast } from '../../shared/fast-mode.ts';
import { aliasTarget, modelLabel, routingRoleName } from '../../shared/routing-command.ts';
import {
  checkTeamRules, nextRoleId, normalizeRoleText, ROLE_TEXT_LIMITS, validCustomRoleId,
} from '../../../electron/features/routing/role-rules.mjs';
import { allowedEffortsFor, assignModel, keepSeat, refusedEffort, rowFor, sameSeat, seatOf, unreadSpeed } from './routing-seats';
import { escapeRoutingText, routingError } from './RoutingReview';
import {
  ACCESS_TIERS, accessLabel, charCount, descriptionIssue, normalizeDefinition, SHARED_RULES, type DescriptionIssue,
} from './role-definition';

export const roleColon = () => currentLanguage() === 'en' ? ': ' : '：';
// Why a model has no fast switch.
export const FAST_REASONS = { unsupported: '这个模型不支持快速', unknown: '还不确定这个模型是否支持快速', 'agent-tool': '通过 Agent 工具运行，没有快速模式' };
// What another model changed in a seat's settings beside the model, in words: a depth, speed or Ultracode never goes unsaid.
export function fitNotes(catalog: SeatModel[], before: Seat | undefined, after: Seat | undefined): string[] {
  if (!before || !after) return [];
  const notes: string[] = [], note = (why: string, from: string, to: string) => notes.push(`${why}${roleColon()}${from} → ${to}`);
  if (before.effort !== after.effort) {
    // A model that takes the depth has another one only when it comes back with what the role held on it before.
    note(t(allowedEffortsFor(after.model, catalog).includes(before.effort) ? '强度' : '这个模型不支持该强度'), effortWord(before.effort, t), effortWord(after.effort, t));
  }
  const unread = unreadSpeed(before.fast) && !unreadSpeed(after.fast), speed = fastValue(before.fast), now = fastValue(after.fast), row = rowFor(catalog, after.model);
  if (unread) note(t('速度'), String(before.fast), fastWord(now, t, t('普通')));
  else if (speed !== now) {
    const why = fastTiers(row).includes(speed) ? '速度' : row?.fast ? '这个模型不能开极速' : FAST_REASONS[row?.fastReason ?? 'unsupported'];
    note(t(why), fastWord(speed, t, t('普通')), fastWord(now, t, t('普通')));
  }
  if (!!before.ultracode !== !!after.ultracode) note('Ultracode', t(before.ultracode ? '开' : '关'), t(after.ultracode ? '开' : '关'));
  return notes;
}
export const roleName = (role: TeamRole) => role.source === 'custom' ? role.name : routingRoleName(role.name, t);
export function sameRoleConfig(a?: RoleConfig, b?: RoleConfig) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a) as (keyof RoleConfig)[];
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key)
    && (key === 'definition' ? JSON.stringify(a[key]) === JSON.stringify(b[key]) : a[key] === b[key]));
}

export const blankDefinition = (): RoleDefinition => ({ description: '', access: 'read' });

// Main merges an older role's sections into one description when it reads the file; a config with none inherits its parent's.
export const definitionOf = (config: RoleConfig, base?: RoleDefinition): RoleDefinition =>
  structuredClone(config.definition ?? base ?? blankDefinition());

// A team card's short line for the role's permissions.
export const accessSummary = (definition: RoleDefinition) => accessLabel(definition.access, t);

// Main sends a role it ships in both languages (team-roles.cjs). A draft's own role is spread from its parent, so there the English is the parent's.
type ShippedRole = TeamRole & { definitionEnglish?: RoleDefinition };
const ownWords = ({ source, definition, definitionEnglish }: ShippedRole) =>
  source !== 'custom' && currentLanguage() === 'en' && definitionEnglish || definition;

// A role's definition as the editor starts from it: its own in the interface's language, else its older duty with the access its kind had.
export const roleDefinition = (role: TeamRole): RoleDefinition => structuredClone(ownWords(role)
  ?? { description: role.detail || role.duty, access: role.kind === 'author' ? 'scoped' : 'read' });

// A role's name with only the characters a saved name allows, one space between words (QA / Tester → QA Tester).
function nameChars(text: string) {
  return [...text].map(char => normalizeRoleText('name', 'A' + char + 'A') === null ? ' ' : char).join('').replace(/\s+/gu, ' ').trim();
}

function copyName(from: TeamRole, id: string, roles: TeamRole[]) {
  const base = nameChars(roleName(from)) || t('角色');
  const copy = t('副本'), others = roles;
  for (let number = 1; ; number++) {
    const suffix = number === 1 ? copy : copy + number;
    const name = [...base].slice(0, ROLE_TEXT_LIMITS.name[1] - [...suffix].length).join('').trimEnd() + suffix;
    if (checkTeamRules([...others, { ...from, id, source: 'custom', name, enabled: true }])?.code !== 'role-text') return name;
  }
}

const runOf = (seat?: Seat) => seat && { model: seat.model, effort: seat.effort, ...(seat.fast !== undefined && { fast: seat.fast }) };
// What a copy takes along. Main refuses a speed that is none on a new role: the copy starts without one.
const copiedRun = (seat?: Seat) => runOf(seat && unreadSpeed(seat.fast) ? { ...seat, fast: false } : seat);

// Copying takes the role's content once; `from` stays only as the model the copy inherits until it picks its own. A source that
// runs another model than the copy would inherit passes it on.
export function copyRole(id: string, draft: { from: TeamRole; roles: TeamRole[]; models?: SeatMap }): RoleConfig {
  const { from, models = {} } = draft, parent = from.source === 'custom' ? from.from : from.id;
  const own = models[from.id], run = own && !sameSeat(own, models[parent ?? 'developer']) ? copiedRun(own) : undefined;
  return { ...(parent && { from: parent }), name: copyName(from, id, draft.roles), definition: roleDefinition(from), enabled: true, ...run };
}

// `stem` cut to fit, then `gap` and the first free number from `start`; nothing once the number leaves no room or the name is refused.
function numbered(stem: string, gap: string, start: number, free: (name: string) => boolean) {
  const max = ROLE_TEXT_LIMITS.name[1];
  for (let number = start; [...gap + number].length + (stem ? 1 : 0) <= max; number++) {
    const name = [...stem].slice(0, max - [...gap + number].length).join('').trimEnd() + gap + number;
    if (normalizeRoleText('name', name) === null) return;
    if (free(name)) return name;
  }
}

// 派遣同角色 numbers the copy: 后端 → 后端 2; a name already ending in a number keeps its form (校对员1 → 校对员2, 前端 2 → 前端 3).
// The name keeps only allowed characters (QA / Tester → QA Tester 2); a number that outgrows it starts over (999999999999 → 9999999999 2).
function spawnName(from: TeamRole, id: string, roles: TeamRole[]) {
  const fallback = t('角色'), name = nameChars(roleName(from)) || fallback;
  const [, stem, gap, tail] = /^(.*?)(\s*)(\d+)$/u.exec(name) ?? [name, name, ' ', '1'];
  const used = new Set(roles.flatMap(role => [role.name, roleName(role)]).map(text => text.toLocaleLowerCase()));
  const free = (text: string) => !used.has(text.toLocaleLowerCase()) && !conflictingRole({ ...from, id, source: 'custom', name: text, enabled: true }, roles);
  return numbered(stem, gap, Number(tail) + 1, free) ?? numbered(name, ' ', 2, free) ?? numbered(fallback, ' ', 2, free)!;
}

// One enabled copy of the role with its whole definition; `seat` is the model it passes on, without one the copy inherits.
export function spawnRole(id: string, from: TeamRole, roles: TeamRole[], seat?: Seat & { fresh?: boolean }): RoleConfig {
  const parent = from.source === 'custom' ? from.from : from.id;
  return { ...(parent && { from: parent }), name: spawnName(from, id, roles), definition: roleDefinition(from), enabled: true,
    ...copiedRun(seat), fresh: seat?.fresh ?? from.fresh };
}

function nameIssue(text: string) {
  const length = charCount(text), [min, max] = ROLE_TEXT_LIMITS.name;
  if (length < min) return t('请输入名称。');
  if (length > max) return t('{field}最多可填 {max} 个字符，当前为 {count} 个。', { field: t('名称'), max, count: length });
  if (normalizeRoleText('name', text) !== null) return;
  const refused = [...text].find(char => normalizeRoleText('name', 'A' + char + 'A') === null);
  return refused ? t('不允许字符 {character}。', { character: escapeRoutingText(refused) }) : t('请检查连续空格或组合字符。');
}

function descriptionWords(issue: DescriptionIssue) {
  switch (issue.code) {
    case 'empty': return t('请写几句话说明这个角色是干什么的，这是唯一必须填的内容。');
    case 'too-large': return t('角色说明太大（当前 {size} KB，上限 256 KB），请精简后再保存。', { size: Math.ceil(issue.bytes / 1024) });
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
// One field: its name, a light line on how to write it, the control, and the plain-words problem once it shows.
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

// The three tiers as a radio list drawn as rows: the picked row is filled and its dot solid, so it reads without colour.
function AccessChoice({ access, locked, change }: { access: RoleDefinition['access']; locked: boolean; change: (access: RoleDefinition['access']) => void }) {
  return <fieldset className="seats-role-access" data-role-field="access">
    <legend>{t('权限')}</legend>
    {ACCESS_TIERS.map(tier => <label key={tier.id} className="seats-role-access-option">
      <input type="radio" name="role-access" value={tier.id} checked={access === tier.id} disabled={locked} data-role-access={tier.id}
        aria-describedby={'role-access-' + tier.id} onChange={() => change(tier.id)} />
      <span className="seats-role-access-dot" aria-hidden="true" />
      <span className="seats-role-access-name">{t(tier.label)}</span>
      <span className="seats-role-hint" id={'role-access-' + tier.id}>{t(tier.detail)}</span>
    </label>)}
  </fieldset>;
}

// One quiet line that opens the rules Agentrix adds to every role; they are read-only here.
function SharedRules() {
  const [open, setOpen] = useState(false);
  return <div className="seats-role-rules">
    <button type="button" className="seats-role-rules-toggle" aria-expanded={open} aria-controls="role-shared-rules" data-role-rules
      onClick={() => setOpen(!open)}>
      <LockSimple size={14} aria-hidden="true" />
      <span className="seats-grow">{t('通用规矩会自动加上：怎么汇报、不提交不推送、什么时候算做完和要上报')}</span>
      <span>{t(open ? '收起' : '查看')}</span>
      {open ? <CaretDown size={14} aria-hidden="true" /> : <CaretRight size={14} aria-hidden="true" />}
    </button>
    {open && <div className="seats-role-rules-list" id="role-shared-rules" data-role-rules-list>
      <ol>{SHARED_RULES.map(rule => <li key={rule}>{t(rule)}</li>)}</ol>
      <p>{t('由程序统一加在每个角色的说明后面，这里不能改。')}</p>
    </div>}
  </div>;
}

// The model menu's rows, as the dialog's own: a listed release stands for the alias that runs it.
function modelOptions(catalog: SeatModel[], shown?: string) {
  const rows = catalog.filter(row => !aliasTarget(catalog, row.model));
  return [...(shown && !rows.some(row => row.model === shown) ? [{ value: shown, label: modelLabel(catalog, shown) }] : []),
    ...rows.map(row => ({ value: row.model, label: modelLabel(catalog, row.model), disabled: !row.available,
      description: !row.available ? row.reason : row.listed === false ? t('不在最新列表') : undefined }))];
}

type RoleModelProps = { catalog: SeatModel[]; seat?: Seat; inherited?: Seat; kept: { current: Seat[] }; told?: string[]; update: (seat: Seat | undefined, told?: string[]) => void };
function RoleModel({ catalog, seat, inherited, kept, told, update }: RoleModelProps) {
  const selected = seat && rowFor(catalog, seat.model), shown = seat && (aliasTarget(catalog, seat.model) ?? seat.model);
  const options = [{ value: '', label: t('继承模型') + (inherited ? ` · ${modelLabel(catalog, inherited.model)}` : '') }, ...modelOptions(catalog, shown)];
  const change = (next: Seat | undefined, told?: string[]) => { kept.current = keepSeat(kept.current, seat); update(next, told); };
  const choose = (model: string) => {
    if (!model) { change(undefined); return; }
    const prior = seat ?? inherited, result = assignModel(prior ? { role: prior } : {}, 'role', model, catalog, kept.current);
    if (result.ok) change(result.map.role, fitNotes(catalog, prior, result.map.role));
    else if (result.reason === 'same') change(prior);
  };
  // The chosen depth is listed even where the model's list lacks it, with the note that says so.
  const efforts = seat ? allowedEffortsFor(seat.model, catalog) : [], missing = !!seat && !efforts.includes(seat.effort);
  return <>
    <div className="seats-role-model">
      <Select label={t('模型')} value={shown ?? ''} options={options} onChange={choose} />
      {seat && selected && <>
        <Select label={t('强度')} value={seat.effort} onChange={effort => change({ ...seat, effort })}
          options={[...efforts, ...(missing ? [seat.effort] : [])].map(effort => ({ value: effort, label: effortWord(effort, t) }))} />
        <RoleFast seat={seat} row={selected} update={next => change(next)} />
      </>}
    </div>
    {!!told?.length && <p className="seats-role-hint" role="status" data-role-adjusted>{told.join(t('；'))}</p>}
    {seat && refusedEffort(seat, catalog) && <p className="seats-role-hint" role="status" data-role-effort-note>
      {t('当前强度「{effort}」不被此模型支持，请改选上方强度或更换模型。', { effort: effortWord(seat.effort, t) })}</p>}
  </>;
}

// A model with ultrafast picks off, fast or ultrafast from a list; any other keeps the one fast check box.
// A saved speed that is none is listed as it reads until the owner picks another.
function RoleFast({ seat, row, update }: { seat: Seat; row: SeatModel; update: (seat: Seat) => void }) {
  const tiers = fastTiers(row), value = fastValue(seat.fast), unread = unreadSpeed(seat.fast) ? [{ value: String(seat.fast), label: String(seat.fast) }] : [];
  if (tiers.length > 2 || unread.length) {
    return <Select label={t('快速')} value={String(seat.fast ?? false)}
      options={[...tiers.map(tier => ({ value: String(tier), label: fastWord(tier, t, t('关')) })), ...unread]}
      onChange={next => update({ ...seat, fast: tiers.find(tier => String(tier) === next) ?? false })} />;
  }
  return <label className="seats-check">
    <input type="checkbox" checked={isFast(value)} disabled={!row.fast && !isFast(value)} onChange={event => update({ ...seat, fast: event.target.checked })} />{t('快速')}
  </label>;
}

type EditorProps = {
  id: string; initial: RoleConfig; existing?: TeamRole; roles: TeamRole[]; taken: string[];
  catalog: SeatModel[]; models: SeatMap; idLocked?: boolean; close: () => void; save: (id: string, value: RoleConfig) => void;
  // What the dialog says about model lists that could not be read.
  listNotes?: ReactNode;
};
type Shown = 'name' | 'description';
type Form = {
  id: string; value: RoleConfig & { definition: RoleDefinition }; start: RoleConfig; editedId: boolean; source: string; tried: number; advanced: boolean;
  touched: Shown[];
  // What the last picked model changed beside itself.
  told?: string[];
};

// A new role started from another shows the role it was copied from; one already saved keeps its content and has no copy choice.
function startForm({ id, initial, roles, existing }: EditorProps): Form {
  const parent = roles.find(role => role.id === initial.from);
  const value = { ...initial, definition: definitionOf(initial, parent && roleDefinition(parent)) };
  const source = !existing && parent ? parent.id : '';
  return { id, value, start: initial.definition ? initial : value, editedId: false, source, tried: 0, advanced: false, touched: [] };
}

function useChecks(form: Form, { existing, roles, taken, id }: EditorProps) {
  const { id: roleId, value } = form, definition = value.definition;
  const name = normalizeRoleText('name', value.name) ?? '';
  const candidate: TeamRole = { id: roleId, name, duty: '', detail: '', outputs: '', source: 'custom', locked: [],
    kind: definition.access === 'read' ? 'member' : 'author', enabled: value.enabled !== false, fresh: !!value.fresh };
  const others = roles.filter(role => role.id !== existing?.id);
  const description = descriptionIssue(definition.description, value.name ?? '', definition.access);
  const errors: Partial<Record<Shown | 'id', string>> = { name: nameIssue(value.name ?? ''), description: description && descriptionWords(description) };
  const collision = !errors.name && conflictingRole(candidate, others);
  if (collision) errors.name = t('名称与角色「{role}」重复。', { role: roleName(collision) });
  if (!validCustomRoleId(roleId)) errors.id = t('角色 ID 要以 x- 开头，后面用小写字母、数字或连字符，共 4–24 个字符。');
  else if (roleId !== existing?.id && roleId !== id && taken.includes(roleId)) errors.id = t('这个 ID 已被别的角色使用，换一个。');
  const invalid = Object.values(errors).some(Boolean);
  const team = invalid ? null : checkTeamRules([...others, candidate]);
  return { errors, invalid, team };
}

// Why 保存角色 cannot be pressed yet, in a few words beside it; nothing once it can.
function saveBlocker(value: Form['value'], changed: boolean, existing?: TeamRole) {
  const name = charCount(value.name ?? ''), description = charCount(value.definition.description);
  if (!name && !description) return t('填好名称和说明后可以保存');
  if (!name) return t('还差名称');
  if (!description) return t('还差说明');
  if (name > ROLE_TEXT_LIMITS.name[1]) return t('有一栏超出字数');
  if (descriptionIssue(value.definition.description, value.name ?? '', value.definition.access)?.code === 'too-large') {
    return t('角色说明超出 256 KB 上限');
  }
  if (existing && !changed) return t('还没有改动');
}

// The form after another source is picked. A name or a model the owner chose stays; what an earlier copy brought goes with it.
function copiedForm(previous: Form, source: TeamRole | undefined, id: string, prior: TeamRole | undefined, { roles, models, catalog }: EditorProps): Form {
  const { from, model, effort, fast, ultracode, ...kept } = previous.value;
  const own = seatOf(previous.value, false, catalog);
  const brought = prior && seatOf(copyRole(previous.id, { from: prior, roles, models }), false, catalog);
  const run = own && !sameSeat(own, brought) ? runOf(own) : undefined;
  if (!source) return { ...previous, source: '', value: { ...kept, ...run } };
  const { name, definition, enabled, ...copied } = copyRole(id, { from: source, roles, models });
  const keepName = !!kept.name?.trim() && (!prior || kept.name !== copyName(prior, previous.id, roles));
  return { ...previous, id, source: source.id, value: { ...kept, ...copied, ...run, name: keepName ? kept.name : name, definition: definition!, fresh: source.fresh } };
}

function useEditor(props: EditorProps, fieldset: RefObject<HTMLDivElement | null>) {
  const { existing, idLocked, roles, taken, save } = props, kept = useRef<Seat[]>([]);
  const [form, setForm] = useState(() => startForm(props));
  const locked = !!existing && existing.source !== 'custom';
  const { errors, invalid, team } = useChecks(form, props);
  const setValue = (value: Form['value'], field?: Shown) =>
    setForm(previous => ({ ...previous, value, touched: field && !previous.touched.includes(field) ? [...previous.touched, field] : previous.touched }));
  const sources = roles.filter(role => !role.locked.includes('copy') && role.id !== existing?.id);
  const copyFrom = (sourceId: string) => setForm(previous => {
    const source = sources.find(role => role.id === sourceId), prior = sources.find(role => role.id === previous.source);
    const base = source?.source === 'custom' ? source.from ?? 'role' : source?.id ?? 'role';
    return copiedForm(previous, source, !source || idLocked || previous.editedId ? previous.id : nextRoleId(base, taken), prior, props);
  });
  useEffect(() => {
    if (form.tried) fieldset.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [form.tried]);
  const changed = form.id !== props.id || !sameRoleConfig(form.value, form.start);
  const blocker = locked ? undefined : saveBlocker(form.value, changed, existing);
  const submit = () => {
    if (locked || blocker) return;
    if (invalid || team) { setForm(previous => ({ ...previous, tried: previous.tried + 1, advanced: previous.advanced || !!errors.id })); return; }
    const { duty, outputs, ultracode, ...rest } = form.value;
    save(form.id, { ...rest, name: normalizeRoleText('name', rest.name) ?? '', definition: normalizeDefinition(rest.definition) });
  };
  const shown = Object.fromEntries(Object.entries(errors).filter(([field]) => form.tried || form.touched.includes(field as Shown)));
  return { form, setForm, setValue, locked, sources, errors: shown as typeof errors, team, changed, blocker, copyFrom, submit, kept };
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
  const { value } = editor.form, { catalog, models, roles, idLocked } = props;
  const parent = roles.find(role => role.id === value.from);
  const seat = seatOf(value, false, catalog);
  const updateSeat = (next: Seat | undefined, told?: string[]) => {
    const { model, effort, fast, ultracode, ...rest } = value;
    editor.setForm(previous => ({ ...previous, value: { ...rest, ...runOf(next) }, told }));
  };
  return <section className="seats-role-section" aria-labelledby="role-section-run" data-role-section="run">
    <div className="seats-role-section-head">
      <h4 id="role-section-run">{t('运行设置')}</h4>
      <p className="seats-role-hint">{t('用哪个模型、是否加入团队、是否每次都用全新会话。')}</p>
    </div>
    <RoleModel seat={seat} catalog={catalog} inherited={models[value.from ?? 'developer']} kept={editor.kept} told={editor.form.told} update={updateSeat} />
    {props.listNotes}
    <div className="seats-role-model">
      <label className="seats-check"><input type="checkbox" checked={value.enabled !== false} data-role-enabled
        onChange={event => editor.setValue({ ...value, enabled: event.target.checked })} />{t('启用')}</label>
      <label className="seats-check"><input type="checkbox" checked={value.fresh ?? !!parent?.fresh} data-role-fresh
        onChange={event => editor.setValue({ ...value, fresh: event.target.checked })} />{t('新实例')}</label>
    </div>
    <p className="seats-role-hint">{t('新实例：每次派发都用全新的会话，不带之前的记忆；审查类角色建议打开。')}</p>
    <Advanced editor={editor} idLocked={idLocked} />
  </section>;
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

function EditorFooter({ editor, discard, keep, requestClose, prompt, close }: {
  editor: ReturnType<typeof useEditor>; close: () => void; discard: boolean; keep: () => void; requestClose: () => void; prompt: RefObject<HTMLDivElement | null>;
}) {
  if (discard) return <footer><div ref={prompt} className="seats-banner is-warn seats-editor-discard" role="alertdialog" aria-label={t('放弃未保存的修改？')}>
    <Warning size={14} aria-hidden="true" /><span>{t('关闭会丢掉未保存的修改。')}</span>
    <button type="button" className="seats-btn" onClick={keep}>{t('继续编辑')}</button>
    <button type="button" className="seats-btn" onClick={close}>{t('放弃修改')}</button>
  </div></footer>;
  return <footer><div className="seats-editor-actions">
    <button type="button" className="seats-btn" onClick={requestClose}>{t('取消')}</button>
    {!editor.locked && <div className="seats-editor-save">
        <span className="seats-role-save-note" id="role-save-note" aria-live="polite" data-role-save-note>{editor.blocker}</span>
        <button type="button" className="seats-btn is-primary" data-save-role disabled={!!editor.blocker}
          aria-describedby={editor.blocker ? 'role-save-note' : undefined} onClick={editor.submit}>{t('保存角色')}</button>
      </div>}
  </div></footer>;
}

export function RoleEditor(props: EditorProps) {
  const { existing } = props;
  const fieldset = useRef<HTMLDivElement>(null);
  const editor = useEditor(props, fieldset);
  const { form, locked, errors, team } = editor, { value } = form, definition = value.definition;
  const { requestClose, discard, keep, keys, prompt } = useEditorClose(editor.changed, props.close, fieldset);
  const setDefinition = (next: Partial<RoleDefinition>, field?: Shown) => editor.setValue({ ...value, definition: { ...definition, ...next } }, field);
  const touch = (field: Shown) => () => editor.setForm(previous => previous.touched.includes(field) ? previous : { ...previous, touched: [...previous.touched, field] });
  const shownName = locked && existing ? roleName(existing) : value.name ?? '';
  const copyOptions = [{ value: '', label: t('不复制，从空白开始') }, ...editor.sources.map(role => ({ value: role.id, label: roleName(role) }))];
  return <div className="seats-role-scrim" onMouseDown={event => { if (event.target === event.currentTarget) { event.preventDefault(); requestClose(); } }}>
    <div className="seats-role-editor" ref={fieldset} role="dialog" aria-modal="true" aria-labelledby="role-editor-title" onKeyDown={keys}>
      <header inert={discard}>
        <h3 id="role-editor-title">{existing ? t('角色设置 · {role}', { role: roleName(existing) }) : t('新建角色')}</h3>
        <button type="button" className="seats-btn is-icon" aria-label={t('关闭')} onClick={requestClose}><X size={16} aria-hidden="true" /></button>
      </header>
      <div className="seats-role-editor-body seats-role-fields" inert={discard}>
        {!existing && <Field id="copy" label={t('从现有角色开始（可选）')} hint={t('选一个角色，把它的说明和权限带过来，之后与它无关。')}>
          <Select label={t('从现有角色开始（可选）')} value={form.source} options={copyOptions} onChange={editor.copyFrom} className="seats-role-copy" />
        </Field>}
        <Field id="name" label={t('名称')} hint={t('团队里显示的名字，1–12 个字。')} counter={`${charCount(shownName)}/${ROLE_TEXT_LIMITS.name[1]}`} error={errors.name}>
          <input {...described('name', errors.name)} value={shownName} readOnly={locked} data-role-text="name" placeholder={t('例如：发布说明')}
            onChange={event => editor.setValue({ ...value, name: event.target.value }, 'name')} onBlur={touch('name')} />
        </Field>
        <Field id="description" label={t('这个角色是干什么的')} counter={String(charCount(definition.description))} error={errors.description}
          hint={t('用自己的话写：它负责什么、大概怎么做、交出什么、哪些事不归它管。几句话就够。')}>
          {locked && <p className="seats-role-hint" data-role-locked>{t('内置角色的内容不能直接改；要改就复制一份自己的。')}</p>}
          <textarea {...described('description', errors.description)} value={definition.description} readOnly={locked} aria-required="true" rows={12}
            data-role-text="description" placeholder={t('例如：负责界面实现。按设计稿改组件和样式，改完自己点一遍确认能用；不碰后端接口。')}
            onChange={event => setDefinition({ description: event.target.value }, 'description')} onBlur={touch('description')} />
        </Field>
        <AccessChoice access={definition.access} locked={locked} change={access => setDefinition({ access })} />
        <SharedRules />
        {!locked && <RunSettings editor={editor} props={props} />}
        {!locked && form.tried > 0 && team && <p role="status" className="seats-role-error">{routingError(team)}</p>}
      </div>
      <EditorFooter editor={editor} close={props.close} discard={discard} keep={keep} requestClose={requestClose} prompt={prompt} />
    </div>
  </div>;
}
