import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Hammer, Lightning } from '@phosphor-icons/react';
import type { Seat, SeatId, SeatsInfo } from '../../shared/types';
import { t } from '../../shared/i18n';
import { fastValue, fastWord } from '../../shared/fast-mode.ts';
import { modelLabel, routingRoleName } from '../../shared/routing-command.ts';
import { displayedSeat, seatSettingText } from './routing-seats';

export function RoutingKeyCard({ projectId, terminalId, sessionId, workingSeats, leadWorking }: {
  projectId?: string; terminalId: string; sessionId: string | null; workingSeats?: ReadonlySet<SeatId>; leadWorking?: boolean;
}) {
  const [info, setInfo] = useState<SeatsInfo | null>(null);
  const rowsRef = useRef<HTMLSpanElement>(null);
  // Whether the list was last tightened: a list that is not, and still fits, is left as it is.
  const tightened = useRef(false);
  // A new session of the same terminal keeps the last roles until its own come: a switch never takes the card away.
  useEffect(() => setInfo(null), [projectId, terminalId]);
  useEffect(() => {
    const api = window.agentrix;
    if (!api?.routingSeats) return;
    let active = true, request = 0;
    const load = () => {
      const mine = ++request;
      void api.routingSeats(projectId ?? null, terminalId).then(
        next => { if (active && request === mine) setInfo(next); },
        () => { if (active && request === mine) setInfo(null); },
      );
    };
    load();
    const off = api.onRouting?.(load);
    return () => { active = false; off?.(); };
  }, [projectId, terminalId, sessionId]);
  // How tightly the list sits is worked out only when the browser reports the pane and its cards' sizes: right after it lays them out, when they
  // first show or the roles change, and when one changes size. Never in the middle of a render, and a list that still fits as it is gets no write.
  // A report only asks for the next frame; the frame measures and settles the list once, so its new size is reported later, not in a loop.
  useLayoutEffect(() => {
    const rows = rowsRef.current, pane = rows?.closest('.activity-pane');
    if (!rows || !pane) return;
    let frame = 0;
    const overflows = () => pane.scrollHeight > pane.clientHeight;
    const fit = () => {
      if (!tightened.current && !overflows()) return;
      // Usage and wrapped labels take their measured space before the routing list changes columns.
      rows.removeAttribute('data-compact');
      rows.removeAttribute('data-dense');
      tightened.current = rows.toggleAttribute('data-dense', overflows());
      if (tightened.current) rows.toggleAttribute('data-compact', overflows());
    };
    const resize = new ResizeObserver(() => { frame ||= requestAnimationFrame(() => { frame = 0; fit(); }); });
    const observe = () => {
      resize.disconnect();
      resize.observe(pane);
      for (const child of pane.children) resize.observe(child);
    };
    const mutation = new MutationObserver(observe);
    mutation.observe(pane, { childList: true });
    observe();
    return () => { cancelAnimationFrame(frame); mutation.disconnect(); resize.disconnect(); };
  }, [info]);
  if (!info?.roles?.length) return null;
  const roles = info.roles.filter(role => role.enabled !== false);
  const pending = info.routing?.state === 'pending' || info.routing?.state === 'invalid';
  const titleOf = (role: typeof roles[number]) => role.source === 'custom' ? role.name : routingRoleName(role.name, t);
  const workingRoles = info.conductor ? roles.filter(role => workingSeats?.has(role.id) || leadWorking && role.id === info.lead) : [];
  const working = t('正在工作');
  const title = t('模型路由'), badge = pending ? t('路由文件待确认') : '';
  // The lead row shows what the conversation runs; a saved model, effort or fast setting it does not run yet follows as its target.
  const words = (seat: Seat) => seatSettingText(seat, modelLabel(info.catalog, seat.model), t);
  const leadNow = info.current?.[info.lead], leadSaved = info.effective[info.lead];
  const leadTarget = leadNow && leadSaved && (modelLabel(info.catalog, leadNow.model) !== modelLabel(info.catalog, leadSaved.model)
    || leadNow.effort !== leadSaved.effort || fastValue(leadNow.fast) !== fastValue(leadSaved.fast)) ? words(leadSaved) : '';
  const leadTip = leadTarget && t('已设为 {target}，当前对话仍在用 {current}', { target: leadTarget, current: words(leadNow!) });
  const description = [workingRoles.length > 0 && [working, ...workingRoles.map(titleOf)].join(' · '), leadTip].filter(Boolean).join('\n');
  // Read-only summary: the team settings open from the Team and models entry at the bottom left.
  return <section className="activity-card activity-routing-key" aria-label={badge ? `${title} · ${badge}` : title}
    aria-description={description || undefined}>
    <span className="activity-card-title activity-routing-title">{title}{badge && <span data-routing-pending>{badge}</span>}</span>
    <span ref={rowsRef} className="activity-routing-rows">{roles.map(role => {
      const seat = displayedSeat(info, role.id);
      const name = titleOf(role), effort = seat?.effort ?? '—';
      const ultracode = role.id === info.lead && info.effective[role.id]?.ultracode === true;
      const fast = fastWord(seat?.fast, t);
      const settingTitle = [seat?.effort, fast, ultracode && 'Ultracode'].filter(Boolean).join(' · ');
      return <span key={role.id} className={`activity-routing-row${info.conductor ? '' : ' is-unavailable'}`} data-seat={role.id}>
        <span className="activity-routing-role" title={name}>{name}</span>
        <strong className="activity-routing-model" title={seat?.model}>
          <span className="activity-routing-model-name">{seat ? modelLabel(info.catalog, seat.model) : '—'}</span>
          {workingRoles.includes(role) && <Hammer className="activity-routing-hammer" size={14} role="img" aria-label={working} focusable="false" />}
        </strong>
        <span className="activity-routing-setting" title={settingTitle || undefined}>
          {effort}{fast && <><span className="activity-routing-fast"> · {fast}</span>
            <Lightning className="activity-routing-fast-icon" size={14} aria-hidden="true" /></>}
          {ultracode && ' · Ultracode'}
          {role.id === info.lead && leadTarget && <span className="activity-routing-target" data-routing-target title={leadTip}> → {leadTarget}</span>}
        </span>
      </span>;
    })}</span>
  </section>;
}
