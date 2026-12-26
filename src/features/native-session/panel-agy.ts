// Antigravity's /status, /usage and /context as result panels. The facts are what its session already knows, in the send receipt's `local` field:
//   session { model, effort, cwd, version, permissions }   context { tokens, window }   limits: the account's LimitsPayload (src/shared/agent-events.ts),
//   whose windows main read earlier: a panel that shows them tells that time
// A value that is not there is left out; an answer that knows nothing is no panel. Pure: facts in, panel out.
import { t } from '../../shared/i18n';
import { isAgyPermissions } from '../../shared/agy-permissions.ts';
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import { compact, number, object, panelTitle, percentWords, resetWords, share, word, type Panel, type PanelGroup, type Quota, type Row } from './native-panel.ts';

type Window = Quota & { resetsAtMs: number | null };

// The windows with a number, each named by its group of models and its length. One past its reset says nothing about now.
function windows(limits: unknown, now: number): Window[] {
  const names: Record<string, string> = adapterOf('agy')!.manifest.usage?.quotaGroups ?? {};
  return Object.entries(object(object(limits).limitsById)).flatMap(([id, group]) => [object(group).primary, object(group).secondary].map(object).flatMap((row): Window[] => {
    const used = row.usedPercent, at = number(row.resetsAtMs);
    if (typeof used !== 'number' || !Number.isFinite(used) || at !== null && at <= now) return [];
    const percent = Math.min(100, Math.max(0, used)), full = percent === 100, time = at === null ? null : resetWords(at, now);
    const length = row.windowDurationMins === 300 ? t('5 小时') : row.windowDurationMins === 10080 ? t('每周') : null;
    return [{ name: [t(names[id] ?? id), length].filter(Boolean).join(' · '), percent, full, resetsAtMs: at, used: percentWords(percent),
      when: time === null ? '' : full ? t('恢复于 {time}', { time }) : t('重置于 {time}', { time }) }];
  }));
}

// The used-up window that recovers last holds its models up the longest. Without one, the limit its last refused prompt named.
function alertOf(list: Window[], limits: unknown, now: number): Panel['alert'] {
  const blocked = list.filter(window => window.full).sort((a, b) => (b.resetsAtMs ?? Infinity) - (a.resetsAtMs ?? Infinity))[0];
  const notice = word(object(object(limits).notice).message);
  if (!blocked) return notice === null ? undefined : { strong: t(notice), text: '' };
  return { strong: t('{name}额度已用完', { name: blocked.name }),
    text: blocked.resetsAtMs === null ? '' : t('，{time} 恢复', { time: resetWords(blocked.resetsAtMs, now) }) };
}

function sessionRows(session: Record<string, unknown>): Row[] {
  const { permissions } = session;
  const known = [[t('模型'), word(session.model)], [t('思考强度'), word(session.effort)], [t('工作目录'), word(session.cwd)], [t('版本'), word(session.version)],
    [t('权限'), isAgyPermissions(permissions) ? t(permissions === 'full' ? '自动允许（默认）' : '先询问') : null]] as const;
  return known.flatMap(([label, value]) => value === null ? [] : [{ label, value }]);
}

export function agyPanel(local: Record<string, unknown> | null, now = Date.now()): Panel | null {
  const command = local?.command;
  if (command !== 'status' && command !== 'usage' && command !== 'context') return null;
  const context = object(local!.context), tokens = number(context.tokens), window = number(context.window), percent = share(tokens, window);
  const list = command === 'context' ? [] : windows(local!.limits, now);
  if (command === 'usage') list.sort((a, b) => Number(b.full) - Number(a.full));
  const alert = command === 'context' ? undefined : alertOf(list, local!.limits, now);
  const hero: Panel['hero'] = tokens === null || command === 'usage' ? undefined : { value: compact(tokens), unit: window === null ? undefined : `/ ${compact(window)}`,
    caption: percent === null ? t('上下文') : t('上下文已用 {value}', { value: percentWords(Math.round(percent)) }), percent };
  const used: Row[] = tokens === null ? [] : [{ label: t('上下文'), value: window === null ? compact(tokens) : `${compact(tokens)} / ${compact(window)}` }];
  const rows = command === 'status' ? sessionRows(object(local!.session)) : command === 'usage' ? used : [];
  const groups: PanelGroup[] = [
    ...(list.length ? [{ kind: 'quota', title: t('额度'), quotas: list.map(({ resetsAtMs, ...quota }) => quota) } as const] : []),
    ...(rows.length ? [{ kind: 'rows', title: t('会话'), rows } as const] : []),
  ];
  const readAt = list.length ? number(object(local!.limits).observedAtMs) ?? now : now;
  return alert || hero || groups.length ? { agent: 'agy', title: panelTitle('agy', command), command: `/${command}`, alert, hero, groups, readAt } : null;
}
