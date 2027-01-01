import { CaretDown, Warning, X } from '@phosphor-icons/react';
import type { DiscussionSetting } from '../../shared/types';
import { effortWord } from '../../shared/fast-mode.ts';
import { Select } from '../../shared/Select';
import { t } from '../../shared/i18n';
import { addModel, CROWD, DISCUSSION, PEOPLE, people, removeModel, setModel, setPeople, toggleMember, type DiscussionProblem } from './discussion-setting.ts';
import { allowedEffortsFor } from './routing-seats';
import { routingError } from './RoutingReview';
import { listed } from './SeatsBatch';
import { ChangedMark } from './SeatsDetails';
import type { SettingsState } from './TeamSettings';
import { modelOptions } from './TeamColumnSeat';

// The row of the right column's settings for how the project's researchers discuss a question: how many, who and on which models. It is part of the team's draft.

type Part = { state: SettingsState };
const headcount = (count: number) => t('{count} 人', { count });
const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => ({ value: String(from + at), label: headcount(from + at) }));

function settingText({ source }: SettingsState, setting?: DiscussionSetting) {
  const { members, models } = setting ?? {}, several = !!models && models.length > 1;
  const modelText = models?.map(({ model, effort, count }) => [source.label(model), effortWord(effort, t)].filter(Boolean).join(' ') + (several ? ` × ${count ?? '?'}` : ''));
  return [!setting && t('默认'), headcount(people(setting)), members && listed(members.map(source.seatName)), modelText ? listed(modelText) : t('各用自己的模型')].filter(Boolean).join(' · ');
}

function problemText({ source }: SettingsState, problem: DiscussionProblem) {
  switch (problem.code) {
    case 'nobody': return t('团队里没有只读成员，现在讨论不了。请先添加一个只读角色。');
    case 'members': return t('{names} 已停用或能改文件，不能参加讨论。请在上面取消选择。', { names: listed(problem.ids.map(source.seatName)) });
    case 'model': return t('{model} 现在用不了，请换一个模型。', { model: source.label(problem.model) }) + (problem.reason ?? '');
    case 'effort': return routingError({ code: 'invalid-effort' });
    case 'crowd': return t(CROWD);
    case 'number': return routingError({ code: 'discussion-number' });
  }
}

function Models({ state }: Part) {
  const { source, draft, discuss } = state, setting = draft.config.discussion ?? {}, { models = [] } = setting, total = people(setting);
  return <div className="team-edit-row is-top"><span aria-hidden="true">{t('模型')}</span>
    <div className="team-discussion-models" role="group" aria-label={t('讨论用的模型')}>
      {!models.length && <p>{t('各用自己的模型')}</p>}
      {models.map(({ model, effort, count = 1 }, index) => {
        const efforts = allowedEffortsFor(model, source.catalog), shown = effort && !efforts.includes(effort) ? [effort, ...efforts] : efforts, name = source.label(model);
        // A depth the new model does not have goes back to that model's own.
        const pick = (next: string) => discuss(setModel(setting, index, { model: next, effort: effort && allowedEffortsFor(next, source.catalog).includes(effort) ? effort : undefined }));
        return <div key={index} className="team-discussion-model" data-discussion-model={index}>
          <Select value={model} options={modelOptions(state, false, model, false)} onChange={pick} label={t('模型')} className="team-model-select" />
          <button type="button" className="seats-btn is-small" data-discussion-remove={index} aria-label={t('移除 {name}', { name })} title={t('移除 {name}', { name })}
            onClick={() => discuss(removeModel(setting, index), true)}><X size={14} aria-hidden="true" /></button>
          <Select value={effort ?? ''} options={[{ value: '', label: t('默认强度') }, ...shown.map(value => ({ value, label: effortWord(value, t) }))]}
            onChange={value => discuss(setModel(setting, index, { effort: value || undefined }))} label={t('{seat}的推理强度', { seat: name })} className="team-discussion-effort" />
          {models.length > 1 && <Select value={String(count)} options={numbers(1, Math.max(count, PEOPLE.max - total + count))} className="team-discussion-share"
            onChange={value => discuss(setModel(setting, index, { count: Number(value) }))} label={t('用 {name} 的人数', { name })} />}
        </div>;
      })}
      {(models.length < 2 || total < PEOPLE.max || models.some(({ count = 1 }) => count > 1)) && <Select value="" options={modelOptions(state, false, undefined, false)}
        onChange={model => discuss(addModel(setting, model))} label={t('添加模型')} className="team-pane-add" icon={<span>{t('添加模型')}</span>} />}
    </div></div>;
}

function Editor({ state }: Part) {
  const { source, draft, discuss } = state, { discussion: setting } = draft.config, { readers, changed, problem } = draft.discussion;
  const chosen = setting?.members ?? [], ids = [...readers.map(role => role.id), ...chosen.filter(id => !readers.some(role => role.id === id))];
  return <div className="team-edit" id="team-edit-discussion" role="group" aria-label={t('{seat}的设置', { seat: t('讨论') })}>
    <div className="team-edit-row is-top"><span aria-hidden="true">{t('人数')}</span>
      {setting?.models && setting.models.length > 1 ? <p>{t('{count} 人，由下面各模型的人数相加', { count: people(setting) })}</p>
        : <Select value={String(people(setting))} options={numbers(PEOPLE.min, PEOPLE.max)} onChange={value => discuss(setPeople(setting, Number(value)))} label={t('讨论人数')}
          className="team-discussion-count" />}</div>
    {ids.length > 0 && <div className="seats-picker-efforts" role="group" aria-label={t('参加讨论的成员')}><span aria-hidden="true">{t('成员')}</span>
      {ids.map(id => <button key={id} type="button" className="seats-btn is-small" data-discussion-member={id} aria-pressed={chosen.includes(id)}
        onClick={() => discuss(toggleMember(setting, id))}>{source.seatName(id)}</button>)}</div>}
    {readers.length > 0 && !chosen.length && <p className="team-edit-note">{t('没有指定成员：只读成员按团队顺序轮流参加。')}</p>}
    <Models state={state} />
    {problem && <p className="team-edit-note is-bad" role="status"><Warning size={14} aria-hidden="true" /><span>{problemText(state, problem)}</span></p>}
    {(setting || changed) && <div className="team-edit-acts">
      {setting && <button type="button" className="seats-btn is-small" data-discussion-default onClick={() => discuss(undefined, true)}>{t('恢复默认')}</button>}
      {changed && <button type="button" className="seats-btn is-small" data-discussion-undo onClick={() => discuss(draft.saved.discussion, true)}>{t('撤回')}</button>}</div>}
  </div>;
}

export function DiscussionRow({ state }: Part) {
  const { problem, changed } = state.draft.discussion, open = state.open === DISCUSSION, setting = settingText(state, state.draft.clean.discussion), name = t('讨论');
  const title = problem ? `${setting} · ${problemText(state, problem)}` : setting;
  return <li className="team-seat" data-team-discussion>
    <div className="team-seat-row">
      <span className="team-seat-who" title={t('几个研究员各自回答同一个问题，再由发起的人汇总')}><b>{name}</b>{changed && <ChangedMark />}</span>
      <button type="button" className="team-seat-run" data-edit-seat={DISCUSSION} aria-expanded={open} aria-controls={open ? 'team-edit-discussion' : undefined} title={title}
        aria-label={t('{seat}：{setting}，更改', { seat: name, setting: title })} onClick={() => state.unfold(open ? null : DISCUSSION)}>
        {problem && <Warning className="team-seat-warn" size={12} aria-hidden="true" />}<span>{setting}</span><CaretDown size={12} aria-hidden="true" /></button>
    </div>
    {open && <Editor state={state} />}
  </li>;
}
