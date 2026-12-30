import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { WarningCircle, X } from '@phosphor-icons/react';
import { currentLanguage, t } from '../../shared/i18n';
import { excerptShown } from '../../shared/message-notes.ts';
import { knownTime, relativeTime } from '../../shared/time';
import type { NativeHistorySession } from '../../shared/types';
import { nativeBridge, type NativeAgent } from './native-bridge.ts';
import { escapeFrom, showPanel } from './panel-keys.ts';
import { earlierRefusal } from './useComposerActions.ts';

type Read = { rows: readonly NativeHistorySession[]; cursor: string | null; state: 'loading' | 'ready' | 'failed'; error: string };

// The project's earlier conversations, a page at a time: what is read here is dropped once the list closes, and an answer that comes later is nobody's.
function useEarlier(terminalId: string, agent: NativeAgent, sessionId: string) {
  const [read, setRead] = useState<Read>({ rows: [], cursor: null, state: 'loading', error: '' }), asked = useRef(0);
  const more = async (cursor: string | null) => {
    const mine = ++asked.current;
    setRead(now => ({ ...now, state: 'loading', error: '' }));
    const result = await Promise.resolve().then(() => nativeBridge()?.history?.(terminalId, agent, { runtimeSessionId: sessionId, ...(cursor && { cursor }) }))
      .catch(error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
    if (mine !== asked.current) return;
    if (!result?.ok) {
      setRead(now => ({ ...now, state: 'failed', error: earlierRefusal(result ?? { error: '' }, t('没能读取以前的对话。')) }));
      return;
    }
    const { sessions, nextCursor } = result.value;
    setRead(({ rows }) => ({ rows: [...rows, ...sessions.filter(({ id }) => !rows.some(row => row.id === id))], cursor: nextCursor === cursor ? null : nextCursor, state: 'ready', error: '' }));
  };
  useEffect(() => { void more(null); return () => { asked.current++; }; }, []);
  return { ...read, more: () => { if (read.state !== 'loading') void more(read.cursor); } };
}

// The list over the conversation, in the result window's frame and with its keys (NativePanel.tsx): Esc, the button and a press outside close it, ↑↓ Home End
// move through it and Enter or one click opens a conversation. The list itself takes the focus first, never a row: a second Enter of /resume opens nothing.
export function EarlierConversations({ agent, terminalId, sessionId, onOpen, onClose }: {
  agent: NativeAgent; terminalId: string; sessionId: string; onOpen: (id: string) => void; onClose: (refocus: boolean) => void;
}) {
  const { rows, cursor, state, error, more } = useEarlier(terminalId, agent, sessionId);
  const dialog = useRef<HTMLDialogElement>(null), close = useRef(onClose), title = t('以前的对话'), now = Date.now();
  close.current = onClose;
  // How many rows there were when the button under them was pressed: the focus goes on to the first new one, and never falls off the list with the button.
  const pressed = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = pressed.current, focused = document.activeElement;
    if (at === null || focused !== document.body && !dialog.current?.contains(focused)) return;
    const next = dialog.current?.querySelectorAll<HTMLElement>('.earlier-row')[at];
    if (next) next.focus(); else if (focused === document.body) dialog.current?.focus();
    if (state !== 'loading') pressed.current = null;
  }, [state]);
  useEffect(() => {
    dialog.current?.focus({ preventScroll: true });
    const keys = (event: KeyboardEvent) => {
      const target = event.target as Node | null, node = dialog.current;
      if (event.key === 'Escape') {
        const from = event.isComposing ? null : escapeFrom(dialog, target);
        if (from) { event.preventDefault(); event.stopPropagation(); close.current(from === 'view'); }
        return;
      }
      if (!node?.contains(target)) return;
      if (event.key === 'Enter' && event.repeat) { event.preventDefault(); return; }
      const tab = event.key === 'Tab', stops = [...node.querySelectorAll<HTMLElement>(tab ? 'button' : '.earlier-row, .earlier-more')], at = stops.indexOf(document.activeElement as HTMLElement);
      const step = event.key === 'ArrowDown' || tab && !event.shiftKey ? at + 1 : event.key === 'ArrowUp' || tab ? (at < 0 ? stops.length : at) - 1
        : event.key === 'Home' ? 0 : event.key === 'End' ? stops.length - 1 : null;
      if (step === null) return;
      event.preventDefault();
      stops[(step + stops.length) % stops.length]?.focus();
    };
    window.addEventListener('keydown', keys, true);
    const forget = showPanel(dialog);
    // A view that is not drawn (its project is hidden) has no box: the list goes with it.
    const hidden = new ResizeObserver(() => { if (!dialog.current?.getClientRects().length) close.current(false); });
    if (dialog.current) hidden.observe(dialog.current);
    return () => { window.removeEventListener('keydown', keys, true); hidden.disconnect(); forget(); };
  }, []);
  const loading = state === 'loading';
  return <div className="native-panel-scrim" onMouseDown={event => {
    if (event.button === 0 && event.target === event.currentTarget) { event.preventDefault(); onClose(true); }
  }}>
    <dialog open ref={dialog} tabIndex={-1} className="native-panel" aria-modal="true" aria-label={title} aria-busy={loading} onCancel={event => event.preventDefault()}>
      <header className="native-panel-head">
        <strong className="native-panel-title">{title}</strong><span className="native-panel-spacer" />
        <button type="button" className="icon-button" title={t('关闭（Esc）')} aria-label={t('关闭')} onClick={() => onClose(true)}><X size={16} /></button>
      </header>
      <div className="native-panel-body earlier-body">
        {rows.length > 0 && <ul className="earlier-list">{rows.map(({ id, title: name, at }) => {
          const words = excerptShown(name?.trim() ?? '', t) || t('未命名对话'), used = knownTime(at), day = used && new Date(used);
          return <li key={id}><button type="button" className="earlier-row" onClick={() => onOpen(id)}><span title={words}>{words}</span>
            {day && <time dateTime={day.toISOString()} title={day.toLocaleString(currentLanguage() === 'en' ? 'en-US' : 'zh-CN')}>{relativeTime(used, now)}</time>}</button></li>;
        })}</ul>}
        {loading && !rows.length && <div className="native-panel-skeleton" aria-hidden="true">{[70, 52, 64].map(width => <i key={width} style={{ width: `${width}%` }} />)}</div>}
        {state === 'ready' && !rows.length && !cursor && <p className="earlier-note" role="status">{t('还没有以前的对话')}</p>}
        {state === 'failed' && <div className="native-panel-alert" role="alert"><WarningCircle size={16} /><span>{error}</span></div>}
        {(state === 'failed' || cursor && (rows.length > 0 || !loading)) && <button type="button" className="button secondary small earlier-more" aria-disabled={loading}
          onClick={() => { pressed.current = rows.length; more(); }}>{state === 'failed' ? t('重试') : t('加载更多')}</button>}
      </div>
      <footer className="native-panel-foot">
        <span role="status">{loading ? t('正在读取…') : ''}</span><span className="native-panel-spacer" />
        <span><kbd>Esc</kbd> {t('关闭')}</span>
      </footer>
    </dialog>
  </div>;
}
