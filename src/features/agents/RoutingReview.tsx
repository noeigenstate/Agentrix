import type {
  RoutingAction, RoutingAdjustment, RoutingFlag, RoutingReview as Review, RoutingRoleChange, RoutingRoleState, RoutingSource, RoutingStop, SeatRole,
} from '../../shared/types';
import { t } from '../../shared/i18n';
import { effortWord } from '../../shared/fast-mode.ts';
import { routingModelName, routingRoleName } from '../../shared/routing-command.ts';

const actions = { apply: '应用', keep: '保留当前', overwrite: '用当前设置覆盖文件' } as const;
const layers = { file: '本项目路由文件', accepted: '上次接受的配置', local: '本机项目设置', template: '我的默认模板' } as const;
const errors: Record<string, string> = {
  'too-large': '路由文件太大（不能超过 4 MB），请精简角色说明或减少角色后再试。',
  'role-card-too-large': '角色说明太大（不能超过 256 KB），请精简后再保存。',
  'seat-map-too-large': '已启用团队配置表太大（不能超过 15 KB），请停用部分角色或缩短角色 ID 与模型名后再保存。',
  'ssh-guide-too-large': 'SSH 路由指南太大（不能超过 4 MB），请停用部分角色或精简角色说明后再保存。',
  'too-deep': '路由文件嵌套过深。',
  'bad-utf8': '路由文件的文字编码不对，无法读取。请用文本编辑器重新保存，或用当前设置覆盖它。',
  'bad-json': '路由文件的格式写错了，无法读取。请检查是否漏了逗号、引号或括号。',
  'unknown-key': '路由文件包含未知字段。',
  'newer-version': '需要更新的 Kapelo 版本。',
  link: '路由路径是链接。',
  'not-file': '路由路径不是普通文件。',
  'bad-format': '路由文件格式无效。',
  'invalid-role': '角色 ID 或来源无效。',
  'invalid-model': '这个角色不能使用所选模型。',
  'invalid-effort': '此模型不支持这个思考强度。',
  'fast-not-allowed': '此模型不支持快速模式。',
  'discussion-number': '讨论要 2 到 12 人；分了几个模型时，每个模型都要有人数，加起来就是总人数。',
  'role-text': '角色文字无效，或已启用角色的名称重复。',
  'lead-locked': '总指挥必须保留。',
  'ultracode-not-allowed': 'Ultracode 只支持 Claude 总指挥，而且只能设为开或关。',
  'file-changed': '文件已在磁盘上更改，请重新查看。',
  'file-unwritable': '无法写入路由文件。',
  'action-unavailable': '此操作已不可用。',
};
// Main names the part of a role's definition it refused (`definition.<field>`); the owner reads the field's own name.
const definitionFields: Record<string, string> = { definition: '角色定义', description: '这个角色是干什么的', access: '权限' };
const flagLabels: Record<RoutingFlag['code'], string> = {
  'expensive-model': '较高成本的模型',
  'fast-on': '开启快速模式',
  'high-effort': '高强度设置',
  'unlisted-model': '模型未列出',
  'custom-text': '自定义角色文字',
};
function valueText(value: string | boolean | undefined) {
  if (value === undefined) return '—';
  return typeof value === 'boolean' ? t(value ? '是' : '否') : value;
}
const sizeKb = (bytes: number) => Math.ceil(bytes / 1024);
const sizeMb = (bytes: number) => (Math.ceil((bytes / (1024 * 1024)) * 10) / 10).toFixed(1);
export const routingLayer = (source: RoutingSource) => t(layers[source.layer]);
export function routingError(error: { code: string; message?: string; field?: string; speed?: string; bytes?: number; limit?: number }) {
  if (error.speed !== undefined) return t('保存的速度“{value}”读不出来，请选择一个速度。', { value: escapeRoutingText(error.speed) });
  if (error.code === 'role-definition') {
    const field = (error.field ?? '').replace(/^definition\.?/, '') || 'definition';
    return t('角色定义里“{field}”不符合要求，请打开这个角色修改。', { field: t(definitionFields[field] ?? definitionFields.definition) });
  }
  if (typeof error.bytes === 'number' && error.bytes > 0) {
    if (error.code === 'too-large') return t('路由文件太大（当前 {size} MB，上限 4 MB），请精简角色说明或减少角色后再试。', { size: sizeMb(error.bytes) });
    if (error.code === 'role-card-too-large') return t('角色说明太大（当前 {size} KB，上限 256 KB），请精简后再保存。', { size: sizeKb(error.bytes) });
    if (error.code === 'seat-map-too-large') {
      return t('已启用团队配置表太大（当前 {size} KB，上限 15 KB），请停用部分角色或缩短角色 ID 与模型名后再保存。', { size: sizeKb(error.bytes) });
    }
    if (error.code === 'ssh-guide-too-large') {
      return t('SSH 路由指南太大（当前 {size} MB，上限 4 MB），请停用部分角色或精简角色说明后再保存。', { size: sizeMb(error.bytes) });
    }
  }
  return t(Object.hasOwn(errors, error.code) ? errors[error.code] : error.message || '路由文件无法使用。');
}

export function escapeRoutingText(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, char => {
    const hex = char.codePointAt(0)!.toString(16);
    return hex.length > 4 ? '\\u{' + hex + '}' : '\\u' + hex.padStart(4, '0');
  });
}

export function resolveRouting(api: Pick<Window['agentrix'], 'resolveRouting'>, projectId: string, source: RoutingSource, action: RoutingAction) {
  if (!source.digest || !source.actions.includes(action)) return;
  return api.resolveRouting(projectId, action, source.digest);
}

const groups = { added: '新增角色', removed: '移除或停用的角色', changed: '修改的角色' } as const;

const roleFields = { model: '模型', effort: '强度', fast: '快速', ultracode: 'Ultracode', enabled: '启用', from: '基于' } as const;

// A file may still hold a role's old fresh setting, which the dialog no longer shows: a role that differs in it alone is no change to review.
function isShown({ before, after }: RoutingRoleChange) {
  const [from, to] = [before, after].map(state => state && JSON.stringify({ ...state, fresh: undefined }));
  return from !== to;
}

function RoleSettingsDiff({ before, after }: Pick<RoutingRoleChange, 'before' | 'after'>) {
  // Fast keeps its yes/no; ultrafast is named.
  const value = (state: RoutingRoleState | null, field: keyof typeof roleFields) =>
    field === 'ultracode' && state ? state.ultracode === true : field === 'fast' && state?.fast === 'ultrafast' ? t('极速')
      : field === 'effort' && state?.effort ? effortWord(state.effort, t) : state?.[field];
  return <div className="seats-review-settings">
    {(Object.keys(roleFields) as (keyof typeof roleFields)[]).filter(field => before?.[field] !== after?.[field]).map(field =>
      <span key={field}>{t(roleFields[field])} <span>{valueText(value(before, field))}</span> → <span>{valueText(value(after, field))}</span></span>)}
  </div>;
}

function roleTitle(change: RoutingRoleChange, roles: readonly SeatRole[]) {
  if (change.source === 'custom') return (change.after ?? change.before)?.custom?.name ?? change.role;
  return routingRoleName(roles.find(role => role.id === change.role)?.name ?? change.role, t);
}

// A role by its name; one the window does not know keeps its id.
function roleLabel(id: string, review: Review, roles: readonly SeatRole[]) {
  const change = review.roleChanges.find(item => item.role === id), role = roles.find(item => item.id === id);
  return change ? roleTitle(change, roles) : role ? routingRoleName(role.name, t) : id;
}

function RiskPills({ flags }: { flags: RoutingFlag[] }) {
  return <div className="seats-review-pills">{flags.map(({ code, text }, index) =>
    <span key={index} className="seats-risk-pill" data-routing-flag={code} title={text}>{t(flagLabels[code])}</span>)}</div>;
}

function RiskSummary({ flags }: { flags: RoutingFlag[] }) {
  const counts = new Map<RoutingFlag['code'], number>();
  for (const { code } of flags) counts.set(code, (counts.get(code) ?? 0) + 1);
  return <div className="seats-review-pills" aria-label={t('风险摘要')}>
    {[...counts].map(([code, count]) => <span key={code} className="seats-risk-pill" data-routing-risk-count={code}>
      {t('{label} × {count}', { label: t(flagLabels[code]), count })}
    </span>)}
  </div>;
}

function CustomSnapshot({ state, heading }: { state: RoutingRoleState | null; heading?: string }) {
  if (!state?.custom) return null;
  const { name, duty, outputs } = state.custom;
  return <div className="seats-review-text">
    {heading && <b>{heading}</b>}
    <dl><dt>{t('名称')}</dt><dd>{name}</dd><dt>{t('职责')}</dt><dd>{duty}</dd><dt>{t('产出')}</dt><dd>{outputs || '—'}</dd></dl>
  </div>;
}

function ReviewRoleRow({ change, roles, flags }: { change: RoutingRoleChange; roles: readonly SeatRole[]; flags: RoutingFlag[] }) {
  const { before, after, role, source } = change;
  const compareCustom = before?.custom && after?.custom && JSON.stringify(before.custom) !== JSON.stringify(after.custom);
  return <tr data-review-role={role} data-risk={flags.length > 0 || undefined}>
    <th scope="row"><span>{roleTitle(change, roles)}</span><span className="seats-review-id">{role}</span></th>
    <td><RoleSettingsDiff before={before} after={after} />
      {source === 'custom' && (compareCustom ? <>
        <CustomSnapshot state={before} heading={t('当前')} /><CustomSnapshot state={after} heading={t('应用后')} />
      </> : <CustomSnapshot state={after ?? before} />)}
    </td>
    <td>{flags.length > 0 && <RiskPills flags={flags} />}</td>
  </tr>;
}

function ReviewTable({ review, roles }: { review: Review; roles: readonly SeatRole[] }) {
  return <table aria-label={t('与当前配置的差异')}>
    <colgroup><col className="seats-review-role-col" /><col /><col className="seats-review-risk-col" /></colgroup>
    <thead><tr><th scope="col">{t('角色')}</th><th scope="col">{t('变化')}</th><th scope="col">{t('风险')}</th></tr></thead>
    {(Object.keys(groups) as (keyof typeof groups)[]).map(group => {
      const changes = review.roleChanges.filter(change => change.status === group);
      return changes.length ? <tbody key={group} data-review-group={group}>
        <tr className="seats-review-group"><th colSpan={3} scope="rowgroup">{t(groups[group])}</th></tr>
        {changes.map(change => <ReviewRoleRow key={change.role} change={change} roles={roles} flags={review.flags.filter(flag => flag.role === change.role)} />)}
      </tbody> : null;
    })}
  </table>;
}

function OtherRisks({ review, roles }: { review: Review; roles: readonly SeatRole[] }) {
  const flags = review.flags.filter(flag => flag.role && !review.roleChanges.some(change => change.role === flag.role));
  if (!flags.length) return null;
  return <ul className="seats-review-other-risks" aria-label={t('风险')}>
    {flags.map((flag, index) => <li key={index}><span>{roleLabel(flag.role!, review, roles)}</span><RiskPills flags={[flag]} /></li>)}
  </ul>;
}

function adjustmentWords({ model: id, effort, fast }: RoutingAdjustment, role: string) {
  const model = routingModelName(id), words: string[] = [];
  if (effort) words.push(t('{role}：{model} 不支持强度「{from}」，实际使用「{to}」', { role, model, from: effortWord(effort.from, t), to: effortWord(effort.to, t) }));
  if (fast?.from === 'ultrafast') {
    words.push(fast.to ? t('{role}：{model} 不支持极速，实际使用快速', { role, model }) : t('{role}：{model} 不支持极速，实际使用标准速度', { role, model }));
  } else if (fast) words.push(t('{role}：{model} 不支持快速，实际使用标准速度', { role, model }));
  return words;
}

const unreadableWords = {
  model: '{role}：保存的模型「{value}」不是有效的模型名，请选择一个模型',
  effort: '{role}：保存的强度「{value}」无法识别，请选择一个强度',
  fast: '{role}：保存的速度「{value}」无法识别，请选择一个速度',
} as const;

function stopWords({ field, value, model, efforts = [] }: RoutingStop, role: string) {
  if (!model) return t(unreadableWords[field], { role, value });
  return t('{role}：{model} 不支持强度「{value}」，请改选强度（可选：{efforts}）或更换模型', {
    role, model: routingModelName(model), value: effortWord(value, t), efforts: efforts.map(effort => effortWord(effort, t)).join(' / '),
  });
}

function ReviewList({ heading, lines, kind }: { heading: string; lines: string[]; kind?: 'stopped' | 'adjusted' }) {
  if (!lines.length) return null;
  return <div className="seats-review-ignored" data-review-list={kind}><h4>{heading}</h4>
    <ul>{lines.map((line, index) => <li key={index}>{line}</li>)}</ul>
  </div>;
}

// What the file asks for and does not get: roles that cannot start, settings that run as something else, entries that are left out.
function ReviewLists({ review, roles }: { review: Review; roles: readonly SeatRole[] }) {
  const { stopped = [], adjusted = [], noModel = [], ignored } = review, name = (id: string) => roleLabel(id, review, roles);
  return <>
    <ReviewList kind="stopped" heading={t('这些角色要先选好设置才能启动')} lines={stopped.map(item => stopWords(item, name(item.role)))} />
    <ReviewList kind="adjusted" heading={t('已调整的设置')} lines={adjusted.flatMap(item => adjustmentWords(item, name(item.role)))} />
    <ReviewList heading={t('忽略的条目')} lines={[
      ...noModel.map(id => t('{role}：只保存了强度或速度，没有模型，所以没有采用；要使用它们，请选择一个模型', { role: name(id) })), ...ignored]} />
  </>;
}

export function RoutingReview({ source, roles = [], busy, refreshed, act, close, rawOpen, toggleRaw }: {
  source: RoutingSource; busy: boolean; refreshed?: boolean; act: (action: RoutingAction) => void;
  close?: () => void; rawOpen: boolean; toggleRaw: () => void;
  roles?: readonly SeatRole[];
}) {
  const review = source.review && { ...source.review, roleChanges: source.review.roleChanges.filter(isShown) };
  const reason = t(review?.reason === 'new-on-machine' ? '首次在此电脑打开' : '文件在 Kapelo 之外被修改（git、编辑器或代理）');
  return <section className="seats-routing-review" aria-labelledby="routing-review-heading" data-routing-review={source.state}>
    <div className="seats-review-main">
      <h3 id="routing-review-heading">{source.error ? t('这个文件没有被应用') : reason}</h3>
      {source.error && <p>{routingError(source.error)}</p>}
      {!!review?.flags.length && <RiskSummary flags={review.flags} />}
      <div className="seats-review-scroll" role="region" aria-label={t('与当前配置的差异')} tabIndex={0}>
        {!!review?.roleChanges.length && <ReviewTable review={review} roles={roles} />}
        {review && <OtherRisks review={review} roles={roles} />}
        {review && <ReviewLists review={review} roles={roles} />}
        {rawOpen && source.raw !== undefined && <pre id="routing-raw" tabIndex={0}>{escapeRoutingText(source.raw)}</pre>}
      </div>
    </div>
    <aside className="seats-review-control">
      <h3>{t('配置来源')}</h3><code>{source.path}</code>
      <p>{t('当前使用：{layer}', { layer: routingLayer(source) })}</p>
      {refreshed && <p role="status" data-review-refreshed>{t('文件已更改，已刷新')}</p>}
      {source.actions.map(action => <button type="button" data-routing-action={action} key={action}
        className={action === 'apply' ? 'seats-btn is-primary' : 'seats-btn'} disabled={busy || refreshed || !source.digest}
        onClick={() => act(action)}>{t(actions[action])}</button>)}
      {source.raw !== undefined && <button type="button" className="seats-btn" aria-expanded={rawOpen} aria-controls="routing-raw"
        onClick={toggleRaw}>{t('查看原文')}</button>}
      {close && <button type="button" className="seats-btn" disabled={busy} onClick={close}>{t('返回')}</button>}
    </aside>
  </section>;
}
