import { useState } from 'react';
import { ArrowsClockwise, DotsThree, LockSimple, MagnifyingGlass, Warning, X } from '@phosphor-icons/react';
import type { AgentProvider } from '../../shared/agent-events';
import { agentShortLabel } from '../../shared/agent-label.ts';
import type { FastMode, SeatId, SeatIssue, SeatModel, SeatsInfo, TeamRole } from '../../shared/types';
import { effortWord, fastTiers, fastWord, isFast } from '../../shared/fast-mode.ts';
import { aliasTarget, modelLabel, routingModelName } from '../../shared/routing-command.ts';
import { currentLanguage, t } from '../../shared/i18n';
import {
  agentOfModel, allowedEffortsFor, allowsUltracode, defaultEffortFor, getSlot, issuesOf, listReadFailed, modelRow, paletteGroups, refusedEffort, RESEARCHER, rowFor,
  runningFast, sameSeat, setEffort, setFast, unreadSpeed, withSlot, type SlotId,
} from './routing-seats';
import { adapterOf, adapterOfModel, adapters } from '../../../electron/features/cli-adapters/registry.mjs';
import { canLead, support } from '../../../electron/features/cli-adapters/capabilities.mjs';
import { EFFORT } from '../../../electron/features/routing/seat-rules.mjs';
import { roleBrandIcons } from './AgentBrandIcon.ts';
import { accessSummary, FAST_REASONS, roleDefinition, roleName } from './RoleEditor';
import { BatchModels, CustomModel } from './SeatsBatchModels';
import type { ModelChoices } from './seats-batch-models.ts';
import type { DialogPart, DialogState } from './SeatsDialog';

// The team dialog's right column: the chosen member with its models and settings, the picked members' shared settings, or the 模型盘. It draws the state
// SeatsDialog holds and asks for its changes.

// What a member's settings need of that state: the right column of two positions (TeamColumn) holds the same and shows them too.
type SeatView = Pick<DialogState, 'source' | 'edits'> & { draft: Omit<DialogState['draft'], 'memoryUnsaved'> };

export const roleSeparator = () => currentLanguage() === 'en' ? ', ' : '、';
const ROLE_NAMES: Record<string, string> = {
  owner: 'Owner', orchestrator: 'Orchestrator', product: 'Product', architect: 'Architect', designer: 'Designer', developer: 'Developer',
  reviewer: 'Reviewer', qa: 'QA / Tester', researcher: 'Researcher', devops: 'DevOps', security: 'Security',
  frontend: 'Frontend', backend: 'Backend', desktop: 'Desktop', database: 'Database', ai: 'AI', docs: 'Docs', performance: 'Performance', a11y: 'Accessibility',
  'game-designer': 'Game Designer', gameplay: 'Gameplay', 'engine-tools': 'Engine & Tools', 'game-qa': 'Game QA', 'tech-art': 'Tech Art', 'level-content': 'Level & Content',
};
// The English name beside a Chinese one.
export const englishName = (id: string) => currentLanguage() === 'zh' ? ROLE_NAMES[id] : undefined;
// What the role is for: a shipped role's short text, or the first line of the owner's own description, which the role's settings show whole.
export const roleDuty = (role: TeamRole) => role.source === 'custom' ? role.duty.trim().replace(/\n[^]*/, '') : t(role.detail || role.duty);

// Why the lead cannot leave the team. One of two positions goes with their switch.
export const leadLocked = (split: boolean) => t(split ? '要合回一个总指挥，关掉「两个岗位」。' : '总指挥必须保留。');
export const LeadLock = ({ split }: { split: boolean }) => <span className="seats-lead-lock" title={leadLocked(split)}><LockSimple size={14} aria-hidden="true" /></span>;

export function catalogError(code: NonNullable<SeatsInfo['catalogErrors']>[AgentProvider], agent: string) {
  if (code === 'auth_required') return t('请登录 {agent} 以获取模型。', { agent });
  if (code === 'cli_outdated') return t('请升级 {agent} 以获取模型。', { agent });
  if (code === 'cli_required') return t('找不到 {agent}，请检查安装。', { agent });
  if (code === 'no_models') return t('{agent} 未返回可用模型。', { agent });
  return t('无法读取 {agent} 的模型。', { agent });
}
const agentOfIssue = (issue: SeatIssue) => 'family' in issue && issue.family
  ? adapterOf(issue.family)?.manifest.label ?? agentShortLabel(issue.family) : '';

// Several notes on one line: only the last keeps its full stop.
const joinSentences = (notes: string[]) => notes.map((note, i) => i < notes.length - 1 ? note.replace(/[。.]$/, '') : note).join(t('；'));

// Why a chosen seat cannot run right now and what to do, or how its speed or depth was adjusted. Never replaces the chosen model or effort.
function issueText(issue: SeatIssue) {
  const agent = agentOfIssue(issue);
  switch (issue.code) {
    case 'cli-missing': return t('无法运行：{agent} 未安装，请先安装后再使用，或改选其他模型。', { agent });
    case 'cli-unknown': return t('正在检查 {agent}…', { agent });
    case 'cli-outdated': return t('无法运行：{agent} 版本过低，请先在设置中升级，或改选其他模型。', { agent });
    case 'cli-incomplete': return t('无法运行：{agent} 安装不完整，请重新安装，或改选其他模型。', { agent });
    case 'cli-refused': return issue.reason ? t('无法运行：{reason}', { reason: issue.reason })
      : t('无法运行：{agent} 在当前环境不可用，请检查环境或改选其他模型。', { agent });
    case 'auth-required': return t('无法运行：{agent} 尚未登录，请先登录 {agent}，或改选其他模型。', { agent });
    case 'catalog-loading': return t('正在读取 {agent} 的模型列表，已保留你的选择。', { agent });
    case 'catalog-empty': return t('{agent} 未返回模型列表，已保留你的选择；请点击刷新模型列表或检查登录状态。', { agent });
    case 'catalog-error': return t('无法读取 {agent} 的模型列表，已保留你的选择；请点击刷新重试。', { agent });
    case 'model-unlisted': return t('此模型不在当前列表里，仍会保留你的选择；如启动失败，请刷新列表或更换模型。');
    case 'effort-unsupported':
      if (issue.substitute) return t('已调整：这个模型不支持所存的强度，实际使用 {substitute}', { substitute: effortWord(issue.substitute, t) });
      return issue.efforts?.length
        ? t('无法运行：这个模型不支持当前强度（支持：{efforts}），请改选强度或更换模型。', {
          efforts: issue.efforts.map(item => effortWord(item, t)).join(roleSeparator()),
        })
        : t('无法运行：这个模型不支持当前强度，请改选强度或更换模型。');
    case 'fast-unsupported': return issue.substitute === true
      ? t('已调整：这个模型不支持极速，实际使用快速') : t('已调整：这个模型不支持快速，已自动关闭');
  }
}

function issueShort(issue: SeatIssue) {
  const agent = agentOfIssue(issue);
  switch (issue.code) {
    case 'cli-missing': return t('{agent} 未安装', { agent });
    case 'cli-unknown': return t('正在检查 {agent}…', { agent });
    case 'cli-outdated': return t('{agent} 版本过低', { agent });
    case 'cli-incomplete': return t('{agent} 安装不完整', { agent });
    case 'cli-refused': return t('{agent} 不可用', { agent });
    case 'auth-required': return t('{agent} 未登录', { agent });
    case 'catalog-loading': return t('正在读取列表');
    case 'catalog-empty': return t('列表为空');
    case 'catalog-error': return t('读取列表失败');
    case 'model-unlisted': return t('不在最新列表');
    case 'effort-unsupported': return issue.substitute ? t('已调整 · {substitute}', { substitute: effortWord(issue.substitute, t) }) : t('强度不支持');
    case 'fast-unsupported': return issue.substitute === true ? t('已调整 · 已降为快速') : t('已调整 · 已关闭快速');
  }
}

// What a seat says beside its model: why it cannot run right now or what was adjusted.
export function slotState({ source: { info, catalog, label }, draft: { working, accepted, scope } }: Pick<SeatView, 'source' | 'draft'>, slot: SlotId) {
  const seat = getSlot(working, slot);
  if (!seat) return null;
  const judged = sameSeat(seat, getSlot(accepted, slot)) && !!getSlot(info.effective, slot), issues = judged ? issuesOf(info, slot) : [];
  if (issues.length) return { kind: 'warn', short: issueShort(issues[0]), title: joinSentences(issues.map(issueText)) };
  const row = modelRow(catalog, seat.model);
  if (row && row.available === false) {
    const reason = row.reason ?? '';
    return { kind: 'warn', short: t('不可用'), title: reason ? t('{model}（{reason}）', { model: label(seat.model), reason }) : label(seat.model) };
  }
  const family = row?.family ?? agentOfModel(seat.model);
  if (info.remoteRefusals?.[family]) {
    const issue: SeatIssue = { slot, code: 'cli-refused', family, reason: info.remoteRefusals[family] };
    return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
  }
  const cliState = info.cliStates?.[family];
  if (cliState === 'unknown' || cliState === 'missing' || cliState === 'outdated' || cliState === 'incomplete') {
    const issue: SeatIssue = { slot, code: `cli-${cliState}`, family };
    return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
  }
  if (!row?.available && info.installed && info.installed[family] === false) {
    const issue: SeatIssue = { slot, code: 'cli-missing', family };
    return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
  }
  if (info.catalogErrors?.[family] === 'auth_required') {
    const issue: SeatIssue = { slot, code: 'auth-required', family };
    return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
  }
  if (row && refusedEffort(seat, catalog)) {
    const issue: SeatIssue = { slot, code: 'effort-unsupported', family, model: seat.model, effort: seat.effort, efforts: row.efforts,
      ...(slot === info.lead && EFFORT.test(seat.effort) && { substitute: defaultEffortFor(seat.model, catalog) }) };
    return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
  }
  // Main tells this of what is saved: a model just picked, or one of the template beside a project, is told here.
  const untold = !judged && (scope === 'template' || getSlot(accepted, slot)?.model !== seat.model);
  if (untold && (!row || row.listed === false)) {
    const issue: SeatIssue = info.catalogPending?.[family] ? { slot, code: 'catalog-loading', family } : { slot, code: 'model-unlisted', family, model: seat.model };
    return { kind: 'warn', short: issueShort(issue), title: issueText(issue) };
  }
  return null;
}

export function StateMark({ mark }: { mark: ReturnType<typeof slotState> }) {
  return mark && <span className={`seats-state is-${mark.kind}`} title={mark.title}><Warning size={14} aria-hidden="true" /><span>{mark.short}</span></span>;
}

// Why a provider's list could not be read, and, where models known before are still offered, that they may be out of date.
function listNotes({ info, catalog, remoteRefusals }: DialogState['source'], family: AgentProvider): string[] {
  const { label, models: { catalogBackground } } = adapterOf(family)!.manifest, error = info.catalogErrors?.[family];
  const failed = listReadFailed(info, family), stale = failed && catalog.some(row => row.family === family && row.available);
  const told = stale ? error !== 'probe_failed' : failed || catalogBackground;
  const why = remoteRefusals[family] ?? (info.installed[family] && error && told ? catalogError(error, label) : null);
  return [...(why ? [why] : []), ...(stale ? [t('没能刷新 {agent} 的模型列表，这里显示的可能不是最新的。', { agent: label })] : [])];
}

function ProviderMark({ family }: { family: AgentProvider }) {
  const Logo = roleBrandIcons[family];
  return Logo ? <Logo size={12} /> : <i className="seats-mk" data-family={family} aria-hidden="true" />;
}

// The notes of a provider's list with the refresh beside them; in a model list the button is one of its items.
export function ListNote({ state, family, menu }: DialogPart & { family: AgentProvider; menu?: boolean }) {
  const { refreshing, refresh } = state.source, notes = listNotes(state.source, family), busy = refreshing === 'manual';
  if (!notes.length) return null;
  return <div className="seats-none" data-list-note={family}>
    <div role="status">{notes.map(note => <p key={note}>{note}</p>)}</div>
    <button type="button" className={menu ? 'seats-menu-item' : 'seats-btn is-small'} role={menu ? 'menuitem' : undefined} tabIndex={menu ? -1 : undefined} data-refresh-list={family}
      aria-disabled={busy || undefined} aria-busy={busy} onClick={() => { if (!busy) void refresh(); }}>
      <ArrowsClockwise size={14} aria-hidden="true" />{t('刷新模型列表')}</button>
  </div>;
}

// A model as something to choose. An alias runs its family's newest release, so it is told apart from that release.
export function choiceLabel(catalog: SeatModel[], model: string, grouped = false) {
  const name = modelLabel(catalog, model, grouped);
  return aliasTarget(catalog, model) ? t('{name} 最新版（现为 {release}）', { name: routingModelName(model), release: name }) : name;
}

// stop: the one row the Tab key reaches; the arrows go on from it.
function modelMenuItems(catalog: SeatModel[], selected: string | undefined, pick: (model: string) => void, stop?: string) {
  return catalog.map(row => <button key={row.model} type="button" role="menuitemradio" className="seats-menu-item" aria-checked={row.model === selected}
    tabIndex={row.model === stop ? 0 : -1}
    data-assign={row.model} title={choiceLabel(catalog, row.model, true)} disabled={!row.available} onClick={() => pick(row.model)}>
    <i className="seats-mk" data-family={row.family} />
    <span className="seats-menu-model">{choiceLabel(catalog, row.model, true)}</span>
    <span className="seats-menu-details">
      {!row.available && <small>{row.reason}</small>}
      {row.listed === false && <small data-unlisted>{t('不在最新列表')}</small>}
      {row.available && row.listed !== false && row.model === selected && <small>{t('当前')}</small>}
    </span>
  </button>);
}

// The models offered for a role by provider, and the providers with none to offer, which say why (not signed in, not installed).
export function offeredModels(source: DialogState['source'], lead: boolean) {
  const { catalog, info, remoteRefusals } = source, offered = adapters().filter(({ manifest }) => !lead || canLead(manifest)).map(({ manifest }) => manifest.id);
  // A CLI the server cannot run (its check said why) offers no models there; one whose list merely could not be read keeps those known before.
  const groups = paletteGroups(catalog).filter(({ family, lines }) => lines.length > 0 && offered.includes(family)
    && (!remoteRefusals[family] || listReadFailed(info, family)));
  return { groups, unread: offered.filter(family => !groups.some(group => group.family === family)).flatMap(family => {
    const notes = listNotes(source, family);
    return notes.length ? [{ family, notes }] : [];
  }) };
}

export function TeamModelOptions({ state, selected, pick, lead }: DialogPart & {
  selected?: string; pick: (model: string) => void; lead: boolean;
}) {
  const { modelFolds, setModelFolds } = state.popup, { groups, unread: silent } = offeredModels(state.source, lead);
  // A CLI with no model to offer keeps its group.
  const unread = silent.map(({ family }) => <div key={family} className="seats-picker-family" role="group" aria-label={agentShortLabel(family)} data-picker-unread={family}>
      <span aria-hidden="true">{roleBrandIcons[family] && <ProviderMark family={family} />}{agentShortLabel(family)}</span>
      <ListNote state={state} family={family} menu />
    </div>);
  // A chosen older model shows above its fold; in an open fold it stays in its place.
  const listed = groups.map(({ family, shortLabel, lines }) => {
    const open = !!modelFolds[family], lifted = (row: SeatModel) => !open && row.model === selected;
    return { family, shortLabel, open, current: lines.flatMap(line => [...(line.latest ? [line.latest] : []), ...line.shown, ...line.older.filter(lifted)]),
      older: lines.flatMap(line => line.older.filter(row => !lifted(row))) };
  });
  const reached = listed.flatMap(({ open, current, older }) => [...current, ...(open ? older : [])]).filter(row => row.available);
  const stop = (reached.find(row => row.model === selected) ?? reached[0])?.model;
  return [...listed.map(({ family, shortLabel, open, current, older }) => {
    return <div key={family} className="seats-picker-family" role="group" aria-label={shortLabel}>
      <span aria-hidden="true">{roleBrandIcons[family] && <ProviderMark family={family} />}{shortLabel}</span>
      <ListNote state={state} family={family} menu />
      {modelMenuItems(current, selected, pick, stop)}
      {older.length > 0 && <>
        <button type="button" className="seats-menu-item seats-menu-fold" role="menuitem" tabIndex={-1} data-picker-fold={family} aria-expanded={open}
          onClick={() => setModelFolds(previous => ({ ...previous, [family]: !open }))}>
          {open ? t('收起更早版本') : t('更早版本 ({count})', { count: older.length })}
        </button>
        {open && modelMenuItems(older, selected, pick, stop)}
      </>}
    </div>;
  }), ...unread];
}

export function PickerSettings({ state, role }: { state: SeatView; role: TeamRole }) {
  const { info, catalog, seatName } = state.source, { working } = state.draft;
  const { edit } = state.edits;
  const slot = role.id, seat = getSlot(working, slot);
  const unread = unreadSpeed(seat?.fast), [openedUnread] = useState(unread);
  if (!seat) return null;
  const model = rowFor(catalog, seat.model);
  const { manifest } = adapterOfModel(seat.model), running = runningFast(info, seat);
  const shownEfforts = allowedEffortsFor(seat.model, catalog);
  const unsupportedEffort = refusedEffort(seat, catalog);
  const showFast = support(manifest, 'fast').ok;
  const showUltracode = allowsUltracode(seat.model, role.kind === 'lead' && slot !== RESEARCHER);
  const ultracodeNote = showUltracode ? t('每个任务都用多代理工作流，消耗更多') : null;
  const notes = model?.fast ? manifest.models.fastNotes : undefined;
  const fastNote = showFast ? !model?.fast ? t(FAST_REASONS[model?.fastReason ?? 'unsupported']) : notes && t(notes.billing) : undefined;
  const chooseFast = (next: FastMode) => edit(setFast(working, slot, next, catalog), slot);
  const tiers = fastTiers(model), fastLabel = t('{seat}快速模式', { seat: seatName(slot) });
  // A saved speed that is none is neither on nor off: the model's speeds are listed, none pressed. They stay while the role is shown, so the pressed one keeps the focus.
  const listSpeeds = unread || openedUnread || showFast && tiers.length > 2;
  return <div className="seats-menu-list seats-menu-settings">
    <div className="seats-picker-efforts" data-effort={slot} data-tile-effort={slot} role="group" aria-label={t('{seat}的推理强度', { seat: seatName(slot) })}>
      <span>{t('强度')}</span>
      {shownEfforts.map(effort => <button key={effort} type="button" className="seats-btn is-small"
        data-pop-effort={effort} aria-pressed={effort === seat.effort}
        onClick={() => edit(setEffort(working, slot, effort, catalog), slot)}>{effortWord(effort, t)}</button>)}
    </div>
    {unsupportedEffort && <small className="seats-menu-note" data-effort-note role="status">
      {t('当前强度「{effort}」不被此模型支持，请改选上方强度或更换模型。', { effort: effortWord(seat.effort, t) })}
    </small>}
    {listSpeeds && <FastTiers slot={slot} tiers={tiers} value={running} label={fastLabel} note={fastNote} choose={chooseFast} />}
    {showFast && !listSpeeds && <button type="button" className="seats-switch" role="switch" aria-checked={isFast(running)} data-fast={slot} data-tile-fast={slot}
      disabled={!model?.fast && !isFast(running)} aria-label={fastLabel} title={fastNote}
      onClick={() => chooseFast(!isFast(running))}>{t('快速')}<i /></button>}
    {showUltracode && <button type="button" className="seats-switch" role="switch" aria-checked={!!seat.ultracode} data-ultracode={slot}
      aria-describedby="seats-ultracode-note"
      onClick={() => edit({ ok: true, map: withSlot(working, slot, { ...seat, ultracode: !seat.ultracode }) }, slot)}>Ultracode<i /></button>}
    {fastNote && fastNote !== ultracodeNote && <small className="seats-menu-note" data-fast-note>{fastNote}</small>}
    {ultracodeNote && <small className="seats-menu-note" id="seats-ultracode-note">{ultracodeNote}</small>}
  </div>;
}

// Off, fast and ultrafast for a model whose row offers ultrafast: one pressed choice, in the effort row's own buttons.
function FastTiers({ slot, tiers, value, label, note, choose }: {
  slot: SlotId; tiers: FastMode[]; value: FastMode; label: string; note?: string; choose: (fast: FastMode) => void;
}) {
  return <div className="seats-picker-efforts" data-fast-tiers={slot} data-tile-fast={slot} role="group" aria-label={label} title={note}>
    <span>{t('速度')}</span>
    {tiers.map(tier => <button key={String(tier)} type="button" className="seats-btn is-small" data-pop-fast={String(tier)}
      aria-pressed={tier === value} onClick={() => choose(tier)}>{fastWord(tier, t, t('关'))}</button>)}
  </div>;
}

// The chosen member: who it is, what it may change, every model it could run, then its depth and speed.
function RoleDetails({ state, role }: DialogPart & { role: TeamRole }) {
  const { seatName } = state.source, { working, scope, baseline, config, split } = state.draft, { assign, submitCustom } = state.edits;
  const { custom, setCustom, menu, menuKeys, openMenu, detailsBox, detailsKeys, toCurrent } = state.popup;
  const id = role.id, name = roleName(role), english = split && role.kind === 'lead' ? undefined : englishName(id), mark = slotState(state, id), more = t('{seat}：角色操作', { seat: name });
  // A specialty is a library writer main derives from Developer; Developer itself sits in the library too.
  const specialties = id === 'developer'
    ? state.draft.roles.filter(item => item.source === 'library' && item.inherits === 'developer' && item.kind === 'author').map(roleName) : [];
  const count = specialties.length === 1 ? t('专长 1') : t('专长 {count}', { count: specialties.length }), names = specialties.join(roleSeparator());
  return <aside ref={detailsBox} className="seats-side" id="seats-details" aria-label={name} data-details={id} onKeyDown={detailsKeys}>
    <header>
      <div className="seats-side-name"><h3>{name}</h3>
        {english && <span className="seats-role-english" lang="en">{english}</span>}
        {specialties.length > 0 && <span className="seats-tag" title={names} role="group" tabIndex={0} aria-label={`${count} · ${names}`}>{count}</span>}
        {role.source === 'custom' && <span className="seats-tag">{t('项目角色')}</span>}
        {role.kind === 'lead' && <LeadLock split={split} />}
        {!sameSeat(working[id], baseline[id]) && <ChangedMark />}</div>
      {id !== RESEARCHER && <button type="button" className="seats-btn is-icon" data-role-more={id} aria-haspopup="menu" aria-expanded={menu?.slot === id} title={more} aria-label={more}
        onClick={event => openMenu(id, event.currentTarget)}><DotsThree size={20} weight="bold" aria-hidden="true" /></button>}
    </header>
    {/* Without conductor mode the lead does every task itself: it is not read-only. */}
    <p className="seats-side-duty">{(role.kind !== 'lead' || config.conductor) && <b>{accessSummary(roleDefinition(role))}</b>}{roleDuty(role)}</p>
    {mark && <p className="seats-side-warn" data-details-warning><Warning size={14} aria-hidden="true" /><span>{mark.title}</span></p>}
    <div className="seats-menu-list seats-model-list" role="menu" aria-label={t('{seat}：选择模型', { seat: seatName(id) })} onKeyDown={menuKeys}>
      <TeamModelOptions state={state} selected={working[id]?.model} pick={model => { assign(id, model); toCurrent(); }} lead={role.kind === 'lead'} />
      {/* A custom name may belong to another CLI; submitCustom refuses one of the running CLI. */}
      {!custom && <button type="button" role="menuitem" className="seats-menu-item" data-custom
        onClick={() => setCustom({ text: '', error: '' })}>{t('其他模型…')}</button>}
    </div>
    {custom && <CustomModel custom={custom} setCustom={setCustom} submit={() => submitCustom(id)} />}
    <PickerSettings key={`${scope}:${id}`} state={state} role={role} />
  </aside>;
}

export const ChangedMark = () => <span className="seats-chg" title={t('已改')}>●<span className="seats-sr-only">{t('已改')}</span></span>;

// The models to drag onto a member, in the details' place.
function ModelPalette({ state }: DialogPart) {
  const { catalog } = state.source, { startDrag } = state.drag, { folds, setFolds, paletteButton, setPaletteOpen } = state.panels;
  // The search is the tray's own: a key typed draws the tray, not the dialog.
  const [query, setQuery] = useState(''), searching = query.trim() !== '', groups = paletteGroups(catalog, query);
  const chip = (row: SeatModel, old = false) => {
    const off = !row.available, name = modelLabel(catalog, row.model, true);
    const hint = off ? t('{model}（{reason}）不能放入座位', { model: name, reason: row.reason ?? '' }) : t('{model} · 拖到座位上', { model: name });
    return <span key={row.model} className={`seats-chip${old ? ' is-old' : ''}${off ? ' is-off' : ''}`}
      data-chip={row.model} data-family={row.family} aria-disabled={off || undefined} title={hint}
      onPointerDown={event => startDrag(event, row.model, null)}>
      <i className="seats-mk" data-family={row.family} /><span className="seats-chip-name">{name}</span>
      {row.listed === false && <small data-unlisted>{t('不在最新列表')}</small>}
    </span>;
  };
  const close = () => { setPaletteOpen(false); paletteButton.current?.focus(); };
  return <aside id="seats-model-tray" className="seats-side seats-palette" aria-label={t('模型盘')}>
    <header><div className="seats-side-name"><h3>{t('模型盘')}</h3><span className="seats-role-english">{t('拖到角色上')}</span></div>
      <button type="button" className="seats-btn is-icon" aria-label={t('关闭')} onClick={close}><X size={16} aria-hidden="true" /></button></header>
    <label className="seats-search"><MagnifyingGlass size={16} aria-hidden="true" />
      <input type="search" data-palette-search spellCheck={false} aria-label={t('搜索模型')} placeholder={t('搜索模型')}
        value={query} onChange={event => setQuery(event.target.value)} /></label>
    <div className="seats-groups">{adapters().map(({ manifest: { id } }) => <ListNote key={id} state={state} family={id} />)}
      {groups.map(group => {
        const key = group.family, older = group.lines.flatMap(line => line.older), open = searching || !!folds[key];
        return <section key={key} className="seats-group" data-group={key}>
          <h4><ProviderMark family={key} />{group.shortLabel} · {group.total}</h4>
          <div className="seats-line">{group.lines.flatMap(line => line.shown).map(row => chip(row))}
            {open && older.map(row => chip(row, true))}
            {older.length > 0 && !searching && <button type="button" className="seats-fold" data-fold={key} aria-expanded={open}
              onClick={() => setFolds(previous => ({ ...previous, [key]: !open }))}>
              {open ? t('收起更早版本') : t('更早版本 ({count})', { count: older.length })}</button>}</div>
        </section>;
      })}{!groups.length && <p className="seats-none">{t('没有匹配的模型')}</p>}</div>
  </aside>;
}

// The draft's own new roles a merge gave another id, from the old one to the new.
export type Renamed = ReadonlyMap<SeatId, SeatId>;
// Whatever a component holds by a role's id goes on meaning the same role: `follow` changes it before anything is drawn with the old id.
export function useRenamed(renamed: Renamed, follow: (now: (id: SeatId) => SeatId) => void) {
  const [seen, setSeen] = useState(renamed);
  if (seen === renamed) return;
  setSeen(renamed);
  follow(id => renamed.get(id) ?? id);
}

// The picked members' shared settings. What is chosen for them lasts while any is picked.
function PickedModels({ state, roles: picked }: DialogPart & { roles: TeamRole[] }) {
  const { selection, source, draft, props } = state, { info, whole, catalog } = source, { leads, split, scope, config, roles, working, renamed } = draft;
  const [choices, setChoices] = useState<ModelChoices>({}), live = !!props.projectId && (scope === 'project' || !whole.config);
  useRenamed(renamed, now => setChoices(({ fits, ...rest }) => ({ ...rest, fits: fits && Object.fromEntries(Object.entries(fits).map(([id, fit]) => [now(id), fit])) })));
  return <BatchModels roles={picked} lead={leads.at(-1)} split={split} team={{ info, catalog, config, roles, working }} label={model => choiceLabel(catalog, model)}
    projectId={live ? props.projectId : undefined} live={live} stopTold={draft.leadMoves}
    picked={choices} setPicked={setChoices} menuKeys={state.popup.menuKeys} refusal={state.edits.refusalText} leave={selection.toBar}
    models={(selected, pick) => <TeamModelOptions state={state} selected={selected} pick={pick} lead={false} />}
    apply={plan => { state.roles.setModels(plan); selection.toggle(); }} />;
}

// Their settings, or what to do first while none is picked.
function SelectionDetails({ state }: DialogPart) {
  const { selection, draft } = state, picked = draft.enabled.filter(role => selection.ids.includes(role.id));
  if (!picked.length) return <aside className="seats-side" id="seats-details" aria-label={t('批量修改或移除成员')}>
    <p className="seats-side-hint" data-batch-hint>{t('选中要一起改的成员，这里会出现它们共用的模型设置。')}</p></aside>;
  return <PickedModels state={state} roles={picked} />;
}

export function DetailsColumn({ state }: DialogPart) {
  if (state.selection.on) return <SelectionDetails state={state} />;
  if (state.panels.paletteOpen) return <ModelPalette state={state} />;
  return state.shown ? <RoleDetails state={state} role={state.shown} /> : null;
}
