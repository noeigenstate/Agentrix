import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { keepUnchanged } from '../../shared/keep-unchanged.ts';
import type { AppUpdateState, Result } from '../../shared/types';
import { wakeAt } from '../../shared/useNow';
import { POSTPONE_HOURS } from './postpone.ts';
import { useTopWindow } from './top-window.ts';
import { UpdateCover } from './UpdateCover';
import './update-countdown.css';

// The whole countdown (main starts it), and how long the pop-up says what was chosen.
const COUNTDOWN_MS = 10_000, CHOSEN_MS = 2500;

type Countdown = { installAt: number; version: string };
const countdownOf = ({ auto, version }: AppUpdateState): Countdown | null => auto && 'installAt' in auto ? { installAt: auto.installAt, version: version ?? '' } : null;

// Read here, not from a prop: the pop-up also shows over a window that could not open its workspace. lock: the number of the restart under way, 0 for none.
function useUpdate() {
  const [countdown, setCountdown] = useState<Countdown | null>(null), [lock, setLock] = useState(0);
  useEffect(() => {
    let heard = false, restarting = false, locks = 0;
    const take = (state: AppUpdateState) => {
      heard = true; setCountdown(previous => keepUnchanged(previous, countdownOf(state)));
      if (state.restarting && !restarting) locks++;
      restarting = state.restarting; setLock(restarting ? locks : 0);
    };
    const off = window.agentrix.onUpdateState(take);
    // An answer that comes after a push is older than what the push said.
    void window.agentrix.getUpdateState().then(result => { if (!heard && result.ok) take(result.value); }, () => {});
    return () => { heard = true; off(); };
  }, []);
  return { countdown, lock };
}

// Only this is drawn again each second, at the moment its number changes.
export function SecondsLeft({ installAt }: { installAt: number }) {
  const [woken, wake] = useState(0);
  const left = Math.max(0, Math.ceil((installAt - Date.now()) / 1000));
  useEffect(() => wakeAt(left ? installAt - (left - 1) * 1000 : null, () => wake(count => count + 1)), [installAt, left, woken]);
  return <span className="update-countdown-left" aria-hidden="true"><b>{left}</b>{t('秒')}</span>;
}

// One animation of the browser for the whole countdown. One drawn anew in another window goes on from where it was.
function CountdownLine({ installAt }: { installAt: number }) {
  const [left] = useState(() => Math.max(0, installAt - Date.now()));
  return <i className="update-countdown-line" aria-hidden="true"><i style={{ '--from': Math.min(1, left / COUNTDOWN_MS), animationDuration: `${left}ms` } as CSSProperties} /></i>;
}

// opener: what had the focus as the pop-up came gets it back once the buttons go, if Tab had brought it to them.
export function Choices({ opener, error, onCancel, onPostpone }: {
  opener: RefObject<HTMLElement | null>; error: string; onCancel: () => void; onPostpone: (hours: 1 | 2 | 6 | 12) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const buttons = root.current;
    return () => { if (buttons?.contains(document.activeElement)) queueMicrotask(() => opener.current?.focus({ preventScroll: true })); };
  }, [opener]);
  return <div ref={root} className="update-countdown-choices">
    <div className="update-countdown-delays" role="group" aria-label={t('推迟')}><span aria-hidden="true">{t('推迟')}</span>
      {POSTPONE_HOURS.map(hours => <button key={hours} type="button" className="button secondary" aria-label={t('推迟 {n} 小时', { n: hours })}
        onClick={() => onPostpone(hours)}>{t('{n} 小时', { n: hours })}</button>)}</div>
    <button type="button" className="button secondary" onClick={onCancel}>{t('取消')}</button>
    {error && <p className="form-error" role="alert">{t(error)}</p>}
  </div>;
}

// A manual popover: it lies over everything, and showing it moves no focus. A screen reader hears the words once: they come after the box stands there, and
// one drawn anew in another window stays silent (said outlives it).
export function Box({ box, opener, said, words, children }: {
  box: RefObject<HTMLDivElement | null>; opener: RefObject<HTMLElement | null>; said: RefObject<string>; words: string; children: ReactNode;
}) {
  const [spoken, setSpoken] = useState('');
  useLayoutEffect(() => { opener.current = document.activeElement as HTMLElement | null; box.current?.showPopover(); }, [box, opener]);
  useEffect(() => {
    if (said.current === words) return;
    said.current = words; setSpoken(words);
  }, [said, words]);
  // A press on it leaves the focus, and so the typing, where it is.
  return <div ref={box} popover="manual" className="update-countdown" role="region" aria-label={t('自动安装更新')} onMouseDown={event => event.preventDefault()}>
    <p className="update-countdown-spoken" role="alert">{spoken}</p>
    {children}
  </div>;
}

export function PopUp({ countdown, chosen, onChosen }: { countdown: Countdown | null; chosen: string; onChosen: (words: string) => void }) {
  const place = useTopWindow(), box = useRef<HTMLDivElement>(null), opener = useRef<HTMLElement>(null), said = useRef(''), busy = useRef(false);
  const [error, setError] = useState('');
  const version = countdown?.version ?? '';
  const words = chosen || t('Kapelo v{version} 将在 10 秒后自动安装，软件会重启并接着做没做完的工作。可以取消或推迟。', { version });
  const choose = async (ask: () => Promise<Result<void>>, words: string) => {
    if (busy.current) return;
    busy.current = true; setError('');
    try {
      const result = await ask();
      if (result.ok) onChosen(words); else setError(result.error);
    } catch (reason) { setError(String(reason)); }
    finally { busy.current = false; }
  };
  return createPortal(<Box box={box} opener={opener} said={said} words={words}>
    {chosen ? <p className="update-countdown-chosen"><CheckCircle size={18} weight="fill" />{chosen}</p> : countdown && <>
      <div className="update-countdown-head"><span><b>{t('Kapelo v{version} 即将自动安装', { version })}</b><small>{t('软件会重启，并接着做没做完的工作。')}</small></span>
        <SecondsLeft installAt={countdown.installAt} /></div>
      <CountdownLine key={countdown.installAt} installAt={countdown.installAt} />
      <Choices opener={opener} error={error} onCancel={() => void choose(() => window.agentrix.cancelAutoUpdate(), t('已取消，这个版本不会自动安装。'))}
        onPostpone={hours => void choose(() => window.agentrix.postponeAutoUpdate(hours), t('已推迟 {n} 小时。', { n: hours }))} />
    </>}
  </Box>, place);
}

// The last ten seconds before an update installs itself: over every page and window, with a way to stop it or put it off. It takes neither the focus nor a key.
// Then the cover, while the app restarts.
export function UpdateCountdown() {
  const { countdown, lock } = useUpdate(), [chosen, setChosen] = useState('');
  useEffect(() => {
    if (!chosen) return;
    const timer = setTimeout(() => setChosen(''), CHOSEN_MS);
    return () => clearTimeout(timer);
  }, [chosen]);
  // The cover comes with the drawing that takes the pop-up away, so the page never shows between them.
  if (lock) return <UpdateCover key={lock} />;
  return (countdown || chosen) && <PopUp countdown={countdown} chosen={chosen} onChosen={setChosen} />;
}
