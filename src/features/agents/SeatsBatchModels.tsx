import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { CaretDown, Warning } from '@phosphor-icons/react';
import type { FastMode, SeatId, TeamRole } from '../../shared/types';
import { effortWord, fastValue, fastWord } from '../../shared/fast-mode.ts';
import { t } from '../../shared/i18n';
import { assignCustom, rowFor, runningFast, seatSettingText, type Edit } from './routing-seats';
import { FAST_REASONS, roleColon, roleName } from './RoleEditor';
import { listed, useBusyRoles } from './SeatsBatch';
import {
  acceptFit, choicesFor, commonOf, fastNotesOf, offeredChoices, planModels, withChoice, type Fit, type ModelChange, type ModelChoices, type ModelPlan, type TeamDraft,
} from './seats-batch-models.ts';

// One model setting for the picked roles, in the dialog's right column. Its model list is the one of a single role, handed in by SeatsDetails.

export type CustomText = { text: string; error: string };
// The box of 其他模型…: a refused id stays in it with its reason.
export function CustomModel({ custom, setCustom, submit }: { custom: CustomText; setCustom: (custom: CustomText) => void; submit: () => void }) {
  return <div className="seats-menu-custom">
    <input type="text" data-custom-input maxLength={160} autoFocus spellCheck={false} aria-label={t('模型名')} placeholder={t('模型名，例如 gpt-6.3-sol')} value={custom.text}
      onChange={event => setCustom({ text: event.target.value, error: '' })}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        submit();
      }} />
    <button type="button" className="seats-btn is-small is-filled" data-custom-apply onClick={submit}>{t('使用')}</button>
    {custom.error && <small className="seats-menu-error" role="alert" data-custom-error>{custom.error}</small>}
  </div>;
}

// Saving another model, depth or speed for the lead stops the reply it is at: the dialog's strip and this form say so in the same words.
// name: the position it is about, where there are two.
const leadStopNotice = (name?: string) => <div className="seats-banner is-warn" role="status" data-batch-lead-stop><Warning size={16} aria-hidden="true" />
  <span>{name ? t('{name}正在工作：保存后它现在的回复会立即停下。', { name }) : t('总指挥正在工作：保存对它的改动后，它现在的回复会立即停下。')}</span></div>;
// In the strip while the draft changes the lead: it follows the lead's work until the draft is saved or taken back.
export function LeadStop({ projectId, lead, name }: { projectId?: string; lead: SeatId; name?: string }) {
  return useBusyRoles(projectId, [lead])[lead] ? leadStopNotice(name) : null;
}

const KEEP = '保持各自原样';
const nowWords = <T,>(values: T[], word: (value: T) => string) => {
  const { mixed, value } = commonOf(values);
  return t('现在：{value}', { value: mixed ? t('不一致') : value === undefined ? t('未设置') : word(value) });
};

type SettingProps<T> = { name: string; label: string; now: string; options: T[]; value?: T; word: (value: T) => string; note?: string; choose: (value?: T) => void };
// One setting of all of them: kept as each role has it, or the same for every role.
function Setting<T>({ name, label, now, options, value, word, note, choose }: SettingProps<T>) {
  if (!options.length) return null;
  return <div className="seats-batch-setting" data-batch-setting={name}>
    <p><b>{label}</b><span data-batch-now>{now}</span></p>
    <div className="seats-picker-efforts" role="group" aria-label={`${label} · ${now}`}>
      <button type="button" className="seats-btn is-small" data-batch-keep aria-pressed={value === undefined} onClick={() => choose()}>{t(KEEP)}</button>
      {options.map(option => <button key={String(option)} type="button" className="seats-btn is-small" data-batch-choice={String(option)}
        aria-pressed={value === option} onClick={() => choose(option)}>{word(option)}</button>)}
    </div>
    {note && <small className="seats-menu-note">{note}</small>}
  </div>;
}

export type BatchModelsProps = {
  // split: the lead is one of two positions, and goes by its name.
  roles: TeamRole[]; lead?: TeamRole; split?: boolean; team: TeamDraft; label: (model: string) => string;
  // The project whose running conversation and roles these settings reach; none for a template beside a project.
  projectId?: string; live: boolean;
  // The strip says already that a save stops the lead's reply.
  stopTold?: boolean;
  // What was picked so far, and what it is set to.
  picked: ModelChoices; setPicked: (change: (previous: ModelChoices) => ModelChoices) => void;
  models: (selected: string | undefined, pick: (model: string) => void) => ReactNode;
  menuKeys: (event: KeyboardEvent<HTMLDivElement>) => void; refusal: (result: Extract<Edit, { ok: false }>, model: string) => string | null;
  // leave: gives the focus back to the bar over the members.
  leave: () => void; apply: (plan: ModelPlan) => void;
};

function ModelSetting({ targets, choices, choose, close, open, setOpen, ...props }: Pick<BatchModelsProps, 'team' | 'label' | 'models' | 'menuKeys' | 'refusal'> & {
  targets: TeamRole[]; choices: ModelChoices; choose: (model?: string, custom?: boolean) => void; close: () => void; open: boolean; setOpen: (open: boolean) => void;
}) {
  const { team, label, models, menuKeys, refusal } = props, [custom, setCustom] = useState<CustomText | null>(null), list = useRef<HTMLDivElement>(null);
  const now = nowWords(targets.map(role => team.working[role.id]?.model), model => model ? label(model) : t('未设置'));
  const pick = (model?: string, typed = false) => { choose(model, typed); close(); };
  const submit = () => {
    const text = (custom?.text ?? '').trim(), result = assignCustom({}, 'custom', text, team.catalog);
    if (result.ok) pick(result.map.custom.model, true); else setCustom({ text, error: refusal(result, text) ?? '' });
  };
  useEffect(() => {
    if (!open) { setCustom(null); return; }
    const item = list.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    item?.focus({ preventScroll: true });
    item?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  const { model } = choices;
  return <div className="seats-batch-setting" data-batch-setting="model">
    <p><b>{t('模型')}</b><span data-batch-now>{now}</span></p>
    <button type="button" className="seats-gem" data-batch-model aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}
      aria-label={`${t('模型')}${roleColon()}${model ? label(model) : t(KEEP)}`}>
      {model && <i className="seats-mk" data-family={rowFor(team.catalog, model)?.family} aria-hidden="true" />}
      <span className="seats-gem-words"><span className="seats-gem-name">{model ? label(model) : t(KEEP)}</span></span><CaretDown size={14} aria-hidden="true" />
    </button>
    {open && <div ref={list} className="seats-batch-models">
      <div className="seats-menu-list seats-model-list" role="menu" aria-label={t('模型')} onKeyDown={menuKeys}>
        <button type="button" role="menuitemradio" className="seats-menu-item" data-batch-keep tabIndex={model ? -1 : 0} aria-checked={!model} onClick={() => pick()}>{t(KEEP)}</button>
        {models(model, item => pick(item))}
        {!custom && <button type="button" role="menuitem" className="seats-menu-item" data-custom onClick={() => setCustom({ text: '', error: '' })}>{t('其他模型…')}</button>}
      </div>
      {custom && <CustomModel custom={custom} setCustom={setCustom} submit={submit} />}
    </div>}
  </div>;
}

type Refusal = ModelPlan['skipped'][number]['refusal'];
function refusalWords({ code, model, effort }: Refusal, label: BatchModelsProps['label'], catalog: TeamDraft['catalog']) {
  const name = model ? label(model) : '';
  switch (code) {
    case 'effort': return t('{model} 不支持强度「{effort}」', { model: name, effort: effortWord(effort, t) ?? '' });
    case 'fast': return t(model && rowFor(catalog, model)?.fastReason === 'unknown' ? '还不确定 {model} 是否支持快速' : '{model} 不能开快速', { model: name });
    case 'ultrafast': return t('{model} 不能开极速', { model: name });
    case 'ultracode': return t('{model} 不能开 Ultracode', { model: name });
    case 'lead': return t('{model} 现在不能用作总指挥', { model: name });
    case 'speed': return t('已存的速度读不出，请同时选一个速度');
    default: return t('{model} 不可用', { model: name });
  }
}

function fitWords({ code, effort }: Refusal, fit: Fit) {
  if (fit.effort) return t('改用该模型支持的最接近强度：{from} → {to}', { from: effortWord(effort, t) ?? '', to: effortWord(fit.effort, t) });
  if (fit.fast) return t('把它们的极速改成快速');
  return t(code === 'ultrafast' ? '也关掉它们的极速' : '也关掉它们的快速');
}

type Accept = (ids: SeatId[], fit: Fit) => void;
// The roles left out, by reason, each group with the one change that would let it in.
function Skipped({ skipped, catalog, label, accept }: { skipped: ModelPlan['skipped']; catalog: TeamDraft['catalog']; label: BatchModelsProps['label']; accept: Accept }) {
  const groups = new Map<string, { why: string; refusal: Refusal; roles: TeamRole[] }>();
  for (const { role, refusal } of skipped) {
    const why = refusalWords(refusal, label, catalog), key = why + JSON.stringify(refusal.fit), group = groups.get(key) ?? { why, refusal, roles: [] };
    group.roles.push(role); groups.set(key, group);
  }
  return <div className="seats-batch-skipped" data-batch-skipped><Warning size={16} aria-hidden="true" />
    <span>{t('这些角色用不了所选设置，会跳过并保持原样：')}
      {[...groups].map(([key, { why, refusal, roles }]) => {
        const { fit } = refusal, names = listed(roles.map(roleName)), words = fit && fitWords(refusal, fit);
        return <span key={key}>{names}{t('（{reason}）', { reason: why })}
          {fit && <button type="button" className="seats-btn is-small is-filled" data-batch-fit={fit.effort ? 'effort' : 'fast'} aria-label={`${words}${t('（{reason}）', { reason: names })}`}
            onClick={() => accept(roles.map(role => role.id), fit)}>{words}</button>}</span>;
      })}</span></div>;
}

// Every role the pick changes, from what to what, after those it leaves out and why.
function Changes({ plan, team, label, idle, accept }: { plan: ModelPlan; team: TeamDraft; label: BatchModelsProps['label']; idle: boolean; accept: Accept }) {
  const { changed, followers, skipped, same } = plan;
  if (idle) return <p className="seats-batch-idle" role="status" data-batch-idle>{t('选好要改的设置后，这里会列出每个角色从什么改到什么。')}</p>;
  const words = ({ seat }: ModelChange['before']) => seat ? seatSettingText({ ...seat, fast: runningFast(team.info, seat) }, label(seat.model), t) : t('未设置');
  const list = (changes: ModelChange[]) => <ul>{changes.map(({ role, before, after }) => <li key={role.id} data-batch-change={role.id}>
    <b>{roleName(role)}</b><span>{words(before)} </span><span className="is-after">→ {words(after)}</span></li>)}</ul>;
  return <>
    <p role="status" data-batch-summary>{t('会改 {count} 个角色', { count: changed.length })}{skipped.length > 0 && ` · ${t('跳过 {count} 个', { count: skipped.length })}`}</p>
    {skipped.length > 0 && <Skipped skipped={skipped} catalog={team.catalog} label={label} accept={accept} />}
    {changed.length > 0 && list(changed)}
    {followers.length > 0 && <div data-batch-followers><p>{t('这些角色没有选中，但沿用上面角色的模型，会跟着变：')}</p>{list(followers)}</div>}
    {same.length > 0 && <p data-batch-same><span>{t('已经是这样，不用改：')}</span>{listed(same.map(roleName))}</p>}
  </>;
}

function Settings({ team, targets, choices, set, plan }: { team: TeamDraft; targets: TeamRole[]; choices: ModelChoices; set: (next: ModelChoices) => void; plan: ModelPlan }) {
  const { working, info, catalog } = team, offered = choicesFor(team, targets, choices), row = choices.model ? rowFor(catalog, choices.model) : undefined;
  const lead = targets.find(role => role.kind === 'lead'), onOff = (value: boolean) => t(value ? '开' : '关');
  const speed = (value: FastMode) => fastWord(value, t, t('关')) || t('关');
  const seats = targets.flatMap(role => working[role.id] ?? []);
  return <>
    <Setting name="effort" label={t('强度')} now={nowWords(seats.map(seat => seat.effort), effort => effortWord(effort, t))} options={offered.efforts}
      value={choices.effort} word={effort => effortWord(effort, t)} choose={effort => set({ effort })} />
    <Setting name="fast" label={t('速度')} now={nowWords(seats.map(seat => fastValue(runningFast(info, seat))), speed)} options={offered.speeds} value={choices.fast} word={speed}
      note={row && !row.fast ? t(FAST_REASONS[row.fastReason ?? 'unsupported']) : fastNotesOf(plan).map(note => t(note)).join(' ')} choose={fast => set({ fast })} />
    <Setting name="ultracode" label="Ultracode" now={nowWords([!!(lead && working[lead.id]?.ultracode)], onOff)} options={offered.ultracode} value={choices.ultracode} word={onOff}
      note={t('只对总指挥生效。每个任务都用多代理工作流，消耗更多')} choose={ultracode => set({ ultracode })} />
  </>;
}

export function BatchModels(props: BatchModelsProps) {
  const { roles, lead, split, team, label, projectId, live, stopTold, picked, setPicked, leave, apply } = props, leadName = split && lead ? roleName(lead) : undefined;
  const [withLead, setWithLead] = useState(false), [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null), busy = useBusyRoles(projectId, team.roles.map(role => role.id));
  const targets = withLead && lead ? [lead, ...roles] : roles, choices = offeredChoices(team, targets, picked), plan = planModels(team, targets, choices);
  const set = (next: ModelChoices) => setPicked(previous => withChoice(previous, next));
  const button = () => box.current?.querySelector<HTMLElement>('[data-batch-model]')?.focus({ preventScroll: true });
  // The list's button takes the focus before the list that held it goes.
  const closeList = () => { button(); setOpen(false); };
  // The pressed button goes with its group: the preview it changed takes the focus.
  const accept: Accept = (ids, fit) => {
    box.current?.querySelector<HTMLElement>('[data-batch-plan]')?.focus({ preventScroll: true });
    setPicked(previous => acceptFit(previous, ids, fit));
  };
  const working = [...plan.changed, ...plan.followers].filter(({ role }) => role.kind !== 'lead' && busy[role.id]).map(({ role }) => roleName(role)), count = plan.changed.length;
  const idle = [choices.model, choices.effort, choices.fast, choices.ultracode].every(value => value === undefined);
  const cancel = () => { leave(); setOpen(false); setPicked(() => ({})); };
  const keys = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    if (open) closeList(); else leave();
  };
  return <aside ref={box} className="seats-side is-batch" id="seats-details" aria-labelledby="seats-batch-models-title" data-batch-models-box onKeyDown={keys}>
    <header><h3 id="seats-batch-models-title">{t('设置 {count} 个角色的模型', { count: targets.length })}</h3></header>
    <div className="seats-role-editor-body">
      <div className="seats-batch-settings" data-batch-settings>
        <ModelSetting {...props} targets={targets} choices={choices} open={open} setOpen={setOpen} close={closeList} choose={(model, custom) => set({ model, custom })} />
        <Settings team={team} targets={targets} choices={choices} set={set} plan={plan} />
        {lead && <label className="seats-batch-lead"><input type="checkbox" data-batch-lead checked={withLead} onChange={event => setWithLead(event.target.checked)} />
          <span>{leadName ? t('{name}也一起改', { name: leadName }) : t('总指挥也一起改')}{withLead && live && <small data-batch-lead-note>
            {t('会影响这个对话：保存后，同一款 CLI 直接换模型；换成另一款 CLI，会带着交接搬过去。')}</small>}</span></label>}
        {withLead && live && !stopTold && lead && busy[lead.id] && leadStopNotice(leadName)}
      </div>
      <div className="seats-batch-plan" data-batch-plan role="region" aria-label={t('会改什么')} tabIndex={0}>
        <Changes plan={plan} team={team} label={label} idle={idle} accept={accept} /></div>
      <p className="seats-batch-effect" data-batch-effect>
        <span>{live ? t('正在工作的角色照常做完手上的任务，新设置从下一次派活起生效。') : t('新项目默认沿用此模板')}</span>
        {working.length > 0 && <span>{t('现在正在工作：{names}', { names: listed(working) })}</span>}
        <span>{t('保存前这只是草稿，可以一次撤回。')}</span></p>
    </div>
    <footer>
      <button type="button" className="seats-btn" data-batch-cancel disabled={idle && !open} onClick={cancel}>{t('取消')}</button>
      <button type="button" className="seats-btn is-primary" data-batch-apply disabled={!count} onClick={() => apply(plan)}>
        {count ? t('应用到 {count} 个角色', { count }) : t('应用')}</button>
    </footer>
  </aside>;
}
