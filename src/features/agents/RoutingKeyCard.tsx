import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Hammer, Lightning } from '@phosphor-icons/react';
import type { Seat, SeatId, SeatsInfo } from '../../shared/types';
import { agentOfModel } from '../../../electron/features/cli-adapters/registry.mjs';
import { t } from '../../shared/i18n';
import { effortWord, fastValue, fastWord } from '../../shared/fast-mode.ts';
import { modelLabel, routingRoleName } from '../../shared/routing-command.ts';
import { displayedSeat, namedRoles, seatSettingText } from './routing-seats';
import { followSeats } from './routing-store.ts';

// What the wheel moves: nothing, the list, or the whole pane where the cards above leave the list less than four rows (activity-pane.css).
type Scroll = 'list' | 'pane' | '';
// How each card shown scrolls now: kept by its element, so a team sent again finds it and a new card starts unscrolled.
const scrolling = new WeakMap<Element, Scroll>();
// Two members share a line where both names and settings are this short: a Chinese character is two wide.
const wide = (words: string) => [...words].reduce((sum, char) => sum + (char > '\u2e7f' ? 2 : 1), 0) > 15;
const FOUR_ROWS = 4 * 24, PANE_END = 8;

// How a list was last fitted, by all that decides it: the pane's size, the heights of the cards above and the list's own words. A project gone back to is
// fitted as it was, without a measurement. looser: what the card, the pane's last, needed below its top one step looser than it is, at which width of the
// pane, and whether it is at its tightest. scroll: what scrolls where the tightest list still does not fit.
type Fit = { dense: boolean; compact: boolean; scroll: Scroll; looser: { width: number; height: number; tightest: boolean } };
const fits = new Map<string, Fit>(), FITS = 100;

export function RoutingKeyCard({ projectId, terminalId, sessionId, workingSeats, leadWorking }: {
  projectId?: string; terminalId: string; sessionId: string | null; workingSeats?: ReadonlySet<SeatId>; leadWorking?: boolean;
}) {
  const [info, setInfo] = useState<SeatsInfo | null>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  // Whether the list was last tightened: a list that is not, and still fits, is left as it is.
  const tightened = useRef(false);
  // A new session of the same terminal keeps the last roles until its own come: a switch never takes the card away.
  useEffect(() => setInfo(null), [projectId, terminalId]);
  useEffect(() => followSeats(projectId ?? null, terminalId, setInfo), [projectId, terminalId, sessionId]);
  // How tightly the list sits is worked out only when the browser reports the pane and its cards' sizes: right after it lays them out, when they
  // first show or the roles change, and when one changes size. Never in the middle of a render, and a list that still fits as it is gets no write.
  // A report only asks for the next frame; the frame measures and settles the list once, so its new size is reported later, not in a loop.
  useLayoutEffect(() => {
    const rows = rowsRef.current, pane = rows?.closest('.activity-pane'), card = rows?.closest<HTMLElement>('.activity-routing-key');
    if (!rows || !pane) return;
    let frame = 0, last: string | null = null, looser: Fit['looser'] = { width: 0, height: 0, tightest: false };
    // The sizes as the browser last reported them: reading them here would lay the page out.
    const sizes = new Map<Element, string>();
    const decides = () => card && sizes.size > pane.children.length
      ? [sizes.get(pane), ...[...pane.children].map(child => child === card ? '' : sizes.get(child)), document.documentElement.lang, card.textContent].join('|') : null;
    const overflows = () => pane.scrollHeight > pane.clientHeight;
    // A tight list stays as it is while it could not be looser: undoing it to measure laid the pane out twice more at every step of a resize.
    const settled = () => !!card && pane.clientWidth === looser.width && card.offsetTop + looser.height > pane.clientHeight && (looser.tightest || !overflows());
    const tooTall = (tightest: boolean) => {
      const over = overflows();
      if (over && card) looser = { width: pane.clientWidth, height: pane.scrollHeight - card.offsetTop, tightest };
      return over;
    };
    const scrollNow = () => card && scrolling.get(card) || '';
    const setScroll = (scroll: Scroll) => {
      if (!card || scroll === scrollNow()) return;
      scrolling.set(card, scroll);
      if (scroll) card.setAttribute('data-scroll', scroll);
      else card.removeAttribute('data-scroll');
    };
    // Reads only, the same in every state: a list that scrolls still tells its whole height.
    const place = () => {
      if (!card) return;
      const room = pane.clientHeight - PANE_END - card.offsetTop - (card.offsetHeight - rows.offsetHeight);
      setScroll(rows.scrollHeight > room ? room < FOUR_ROWS ? 'pane' : 'list' : '');
    };
    const measure = () => {
      if (!tightened.current && !overflows()) return;
      if (tightened.current && settled()) return place();
      // Measured unscrolled, then put back where the reader had it.
      const listTop = rows.scrollTop, paneTop = pane.scrollTop;
      setScroll('');
      // Usage and wrapped labels take their measured space before the routing list changes columns.
      rows.removeAttribute('data-compact');
      rows.removeAttribute('data-dense');
      tightened.current = rows.toggleAttribute('data-dense', tooTall(false));
      if (!tightened.current) return;
      rows.toggleAttribute('data-compact', tooTall(true));
      place();
      if (scrollNow() === 'list') rows.scrollTop = listTop;
      if (scrollNow() === 'pane') pane.scrollTop = paneTop;
    };
    const fit = () => {
      const key = decides(), known = key === null ? undefined : fits.get(key);
      // Kept only once the browser reports the same sizes again: a card that changed between a report and its frame was measured with its new size.
      if (key !== null && key === last) {
        if (fits.size >= FITS) fits.clear();
        fits.set(key, { dense: rows.hasAttribute('data-dense'), compact: rows.hasAttribute('data-compact'), scroll: scrollNow(), looser });
        return;
      }
      last = key;
      if (known) {
        tightened.current = known.dense; looser = known.looser;
        rows.toggleAttribute('data-dense', known.dense); rows.toggleAttribute('data-compact', known.compact);
        setScroll(known.scroll);
        return;
      }
      measure();
    };
    const resize = new ResizeObserver(entries => {
      for (const { target, contentRect } of entries ?? []) if (contentRect) sizes.set(target, `${contentRect.width}x${contentRect.height}`);
      frame ||= requestAnimationFrame(() => { frame = 0; fit(); });
    });
    const observe = () => {
      resize.disconnect(); sizes.clear();
      resize.observe(pane);
      for (const child of pane.children) resize.observe(child);
    };
    const mutation = new MutationObserver(observe);
    mutation.observe(pane, { childList: true });
    observe();
    return () => { cancelAnimationFrame(frame); mutation.disconnect(); resize.disconnect(); };
  }, [info]);
  if (!info?.roles?.length) return null;
  const roles = (info.positions ? namedRoles(info) : info.roles).filter(role => role.enabled !== false);
  const pending = info.routing?.state === 'pending' || info.routing?.state === 'invalid';
  const titleOf = (role: typeof roles[number]) => role.source === 'custom' ? role.name : routingRoleName(role.name, t);
  const workingRoles = info.conductor ? roles.filter(role => workingSeats?.has(role.id) || leadWorking && role.id === info.lead) : [];
  const working = t('正在工作');
  const title = t('模型路由'), badge = pending ? t('路由文件待确认') : '';
  // The lead row shows what the conversation runs; a saved model, effort or fast setting it does not run yet follows as its target.
  const words = (seat: Seat) => seatSettingText(seat, modelLabel(info.catalog, seat.model), t);
  const leadNow = info.current?.[info.lead], leadSaved = displayedSeat({ ...info, current: null }, info.lead);
  const leadTarget = leadNow && leadSaved && (modelLabel(info.catalog, leadNow.model) !== modelLabel(info.catalog, leadSaved.model)
    || leadNow.effort !== leadSaved.effort || fastValue(leadNow.fast) !== fastValue(leadSaved.fast)) ? words(leadSaved) : '';
  const leadTip = leadTarget && t('已设为 {target}，当前对话仍在用 {current}', { target: leadTarget, current: words(leadNow!) });
  const description = [workingRoles.length > 0 && [working, ...workingRoles.map(titleOf)].join(' · '), leadTip].filter(Boolean).join('\n');
  // One heading for each model, in the order the team first uses them, with the members that run it below.
  const groups: { label: string; model?: string; family: string; roles: typeof roles }[] = [];
  for (const role of roles) {
    const model = displayedSeat(info, role.id)?.model, label = model ? modelLabel(info.catalog, model) : '—';
    const group = groups.find(item => item.label === label);
    if (group) group.roles.push(role);
    else groups.push({ label, model, family: model ? info.catalog?.find(row => row.model === model)?.family ?? agentOfModel(model) : 'none', roles: [role] });
  }
  const member = (role: typeof roles[number]) => {
    const seat = displayedSeat(info, role.id), name = titleOf(role), effort = effortWord(seat?.effort, t) ?? '—';
    // A lead on its way to other settings shows the Ultracode it runs with; the target says its own.
    const target = role.id === info.lead ? leadTarget : '';
    const ultracode = role.id === info.lead && (target ? leadNow : leadSaved)?.ultracode === true;
    const fast = fastWord(seat?.fast, t), setting = [effort, fast, ultracode && 'Ultracode'].filter(Boolean).join(' · ');
    return <li key={role.id} data-seat={role.id}
      className={['activity-routing-row', !info.conductor && 'is-unavailable', (target || wide(name + setting)) && 'is-wide'].filter(Boolean).join(' ')}>
      <span className="activity-routing-role" title={name}>{name}</span>
      <span className="activity-routing-setting" title={target ? undefined : setting}>
        {effort}{fast && <><span className="activity-routing-fast"> · {fast}</span>
          <Lightning className="activity-routing-fast-icon" size={14} aria-hidden="true" /></>}
        {ultracode && ' · Ultracode'}
        {target && <span className="activity-routing-target" data-routing-target title={leadTip}> → {target}</span>}
      </span>
      {workingRoles.includes(role) && <span className="activity-routing-hammer"><Hammer size={14} role="img" aria-label={working} focusable="false" /></span>}
    </li>;
  };
  // Read-only summary: the team settings open from the Team and models entry at the bottom left.
  return <section className="activity-card activity-routing-key" aria-label={badge ? `${title} · ${badge}` : title}
    aria-description={description || undefined}>
    <p className="activity-card-title activity-routing-title">{title}{badge && <span data-routing-pending>{badge}</span>}</p>
    <div ref={rowsRef} className="activity-routing-rows">{groups.map(group => <div key={group.label} className="activity-routing-group">
      <p className="activity-routing-model">
        <i className="activity-routing-mark" data-family={group.family} aria-hidden="true" />
        <strong className="activity-routing-model-name" title={group.model}>{group.label}</strong>
      </p>
      <ul className="activity-routing-members">{group.roles.map(member)}</ul>
    </div>)}</div>
  </section>;
}
