import { useEffect, useRef, useSyncExternalStore, type ComponentType } from 'react';
import { SpinnerGap } from '@phosphor-icons/react';
import { showModalHeld } from './held-turns.ts';
import { t } from './i18n';

// page: the view covers the workspace. overlay: it lies over the window. inline: it is a part of another view.
type Place = 'page' | 'overlay' | 'inline';
type NoticeProps = { place: Place; waiting: string; error?: string; retry: () => void; close?: () => void };

// The views to load ahead, one in each idle moment. Those defined in a chunk join as the chunk arrives.
const ahead: Array<() => Promise<void>> = [];
let started = false, busy = false;
function loadNext() {
  if (!started || busy) return;
  const load = ahead.shift();
  if (!load) return;
  busy = true;
  requestIdleCallback(() => void load().then(() => { busy = false; loadNext(); }));
}
export function loadViewsAhead() { started = true; loadNext(); }

// The window remembers a module it could not fetch: every later import of that address fails unasked. Another try asks for the address named in the error
// with a query, which the window has not seen.
const UNFETCHED = /dynamically imported module: ([^\s?]+)/;

function Failure({ error, retry, close }: { error: string; retry: () => void; close?: () => void }) {
  return <div className="file-preview-message" role="alert"><p>{t('读取失败：{message}', { message: error })}</p>
    <button type="button" className="button secondary small" onClick={retry}>{t('重试')}</button>
    {close && <button type="button" className="text-button" onClick={close}>{t('关闭')}</button>}</div>;
}

function FailureDialog({ close, ...failure }: { error: string; retry: () => void; close?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => showModalHeld(dialog.current), []);
  return <dialog ref={dialog} className="settings-dialog" aria-label={t('读取失败')} onCancel={event => { event.preventDefault(); close?.(); }}>
    <Failure {...failure} close={close} /></dialog>;
}

function Notice({ place, waiting, error, retry, close }: NoticeProps) {
  if (place === 'overlay') return error === undefined ? <div className="notice-toast" role="status">{t(waiting)}</div> : <FailureDialog error={error} retry={retry} close={close} />;
  const notice = error === undefined
    ? <div className="file-preview-message" role="status"><SpinnerGap size={22} className="loading-spinner" />{t(waiting)}</div>
    : <Failure error={error} retry={retry} close={close} />;
  return place === 'page' ? <section className="file-preview">{notice}</section> : notice;
}

// A view whose code is a chunk of its own, shown at once when that code is in. React's lazy always suspends on its first render, also with the code in, and
// holds back what it then shows for some 300 ms after its fallback. Until the code is in, or when it fails to load, a notice takes the view's place.
export function readyView<M, P extends object>(read: () => Promise<M>, pick: (module: M) => ComponentType<P>,
  { place = 'inline', waiting = '正在读取…', close }: { place?: Place; waiting?: string; close?: (props: P) => void } = {}) {
  let state: { View?: ComponentType<P>; error?: string } = {};
  let loading: Promise<void> | null = null, tries = 0;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const tell = (next: typeof state) => { state = next; listeners.forEach(listener => listener()); };
  const load = () => {
    if (loading) return loading;
    const address = UNFETCHED.exec(state.error ?? '')?.[1];
    if (state.error !== undefined) tell({});
    const code: Promise<M> = address ? import(/* @vite-ignore */ `${address}?retry=${++tries}`) : read();
    return loading = code.then(module => tell({ View: pick(module) })).catch(error => { loading = null; tell({ error: error instanceof Error ? error.message : String(error) }); });
  };
  ahead.push(load);
  loadNext();
  return function ReadyView(props: P) {
    const shown = useSyncExternalStore(subscribe, () => state), { View } = shown;
    // A failure from before this view opened is not told: it tries again.
    const opened = useRef(state), error = shown === opened.current ? undefined : shown.error;
    useEffect(() => { void load(); }, []);
    if (View) return <View {...props} />;
    return <Notice place={place} waiting={waiting} error={error} retry={() => void load()} close={close && (() => close(props))} />;
  };
}
