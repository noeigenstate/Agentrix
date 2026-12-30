// The activity pane's one bar and the figures around it, shared by the pane's pieces (the main model, each agent's run mode and allowance) so none imports another.
import type { ReactNode } from 'react';
import { usageLevel } from '../../shared/usage-level.ts';
import './activity-pane.css';

export const exactCount = (value: number) => value.toLocaleString('en-US');

// When a window starts over: the time today, else the date and time.
export function resetTime(at: number) {
  const date = new Date(at), today = new Date().toDateString() === date.toDateString();
  return date.toLocaleString([], today ? { hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

// One metric on an 88 | meter | 48 grid: a label, an optional meter, the figure in the pane's one right-hand number column, and a caption under the meter.
// The meter's fill says how much is used (usageLevel); in the red part the figure takes its colour too.
// `labelTitle` is the whole name of a label that is shortened or may be cut.
export function Metric({ label, labelTitle, value, valueTitle, percent, meterLabel, note, title, className }: {
  label: ReactNode; labelTitle?: string; value?: string; valueTitle?: string; percent?: number | null; meterLabel?: string; note?: string; title?: string; className?: string;
}) {
  return <div className={`activity-metric${percent != null && usageLevel(Math.round(percent)) === 'high' ? ' is-high' : ''}${className ? ` ${className}` : ''}`} title={title}>
    <span className="activity-metric-label" title={labelTitle}>{label}</span>
    {percent !== undefined && <Meter percent={percent} label={meterLabel ?? ''} />}
    {value && <b title={valueTitle}>{value}</b>}
    {note && <small>{note}</small>}
  </div>;
}

export function Meter({ percent, label }: { percent: number | null; label: string }) {
  if (percent === null) return <span className="activity-meter is-expired" aria-hidden="true" />;
  const value = Math.max(0, Math.min(100, percent));
  return <span className="activity-meter" data-level={usageLevel(Math.round(value))} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)} aria-label={label}><i style={{ width: `${value}%` }} /></span>;
}
