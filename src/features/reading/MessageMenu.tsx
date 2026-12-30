import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Copy, FileText, Quotes } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { NativeToast } from '../native-session/NativeToast';
import { keepsOwnMenu, linkPath, menuPlace, menuText, onReaderScroll, opensMenu, reachesAcross, selectedWithin } from './message-menu';
import { focusedMessage, joinMessages, messageStart, moveMessage } from './message-focus.ts';
import { isGeneratedPicture, isPicture } from './reply-links.ts';
import { copyTold } from './useStickToBottom.ts';

// link: the full path of the file a reply link right-clicked opens, copied by 复制路径 (复制图片路径 for a picture).
type Place = { x: number; y: number; selected: string; link?: string };
export type MessageQuoteAction = { disabled: string | null; pick: (who: string, text: string) => void };

// The two actions of a message, 引用 and 复制, in the app's standard dropdown, and 复制路径 when it opened on a reply's file
// link. 引用 can be unavailable (the composer cannot take a message now); its reason is the title. The arrows, Home and End
// move between its items; Escape, Tab and a press outside close it, and focus returns to where it was.
export function MessageMenu({ place, text, who, quote, onCopy, onClose }: {
  place: Place; text: string; who: string; quote: MessageQuoteAction; onCopy: (text: string) => void; onClose: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const words = menuText(text, place.selected);
  // The listeners are set once per opening; they close through the latest onClose.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onClose = () => close.current();
    const previous = document.activeElement as HTMLElement | null;
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const away = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) onClose(); };
    // Capture phase: Escape closes the menu and nothing else (the composer's Escape would stop the agent). Tab closes it too, back to where the focus
    // was, rather than on past the end of the page, where the menu is drawn.
    const keys = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
      const items = [...menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      const target = ({ ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 } as Record<string, number>)[event.key];
      if (target === undefined || !items.length) return;
      event.preventDefault(); event.stopPropagation();
      items[(target + items.length) % items.length].focus();
    };
    const stopScroll = onReaderScroll(() => menu.current, onClose);
    document.addEventListener('pointerdown', away); document.addEventListener('keydown', keys, true);
    return () => {
      document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', keys, true); stopScroll();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  const run = (action: () => void) => { onClose(); action(); };
  return createPortal(<div ref={menu} className="dropdown reading-message-menu" role="menu" aria-label={t('消息操作')} style={{ left: place.x, top: place.y }} onContextMenu={event => event.preventDefault()}>
    <button type="button" role="menuitem" disabled={quote.disabled !== null} title={quote.disabled ?? undefined} onClick={() => run(() => quote.pick(who, words))}><Quotes size={16} />{t('引用')}</button>
    <button type="button" role="menuitem" onClick={() => run(() => onCopy(words))}><Copy size={16} />{t('复制')}</button>
    {place.link && <button type="button" role="menuitem" onClick={() => run(() => onCopy(place.link!))}><FileText size={16} />
      {t(isPicture(place.link) || isGeneratedPicture(place.link) ? '复制图片路径' : '复制路径')}</button>}
  </div>, document.body);
}

// A message card whose right click (or menu key, Shift+F10) opens MessageMenu. A reply's file link opens it too, with
// 复制路径 when pathOf finds the file the link opens (none for a link the click refuses); other links, pictures, code
// blocks and controls inside keep their own right click. What was copied is told by the session's light note for two
// seconds. A highlight that reaches across messages keeps the browser's own copy menu, which copies it as it is, and is not quoted. Without a quote action, or a message with no words of its own, the card is plain.
export function MessageCard({ id, className, text, who, quote, pathOf, onError, children }: {
  id: string; className: string; text: string | undefined; who: string; quote: MessageQuoteAction | undefined;
  pathOf?: (target: string) => Promise<string | null>; onError: (message: string) => void; children: ReactNode;
}) {
  const [place, setPlace] = useState<Place | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const [told, setTold] = useState('');
  // The right click a link's path is being found for: the next right click, or the card going away, voids it, so a late answer opens no menu.
  const asked = useRef(0);
  useEffect(() => () => { asked.current++; }, []);
  const plain = !quote || !text;
  useEffect(() => plain || !card.current ? undefined : joinMessages(card.current), [plain]);
  const open = (x: number, y: number, link?: string) => {
    const at = menuPlace(x, y, { width: window.innerWidth, height: window.innerHeight }, link ? 3 : 2);
    setPlace({ ...at, selected: card.current ? selectedWithin(card.current, window.getSelection()) : '', ...(link ? { link } : {}) });
  };
  // Told at once, as the menu goes; a copy that failed takes the note back and says why.
  const copy = (words: string) => copyTold(card, words, copied => setTold(copied ? t('已复制') : ''), onError, 2000);
  if (plain) return <div data-reading-entry={id} className={className}>{children}</div>;
  // The note sits where the session view shows its own, at the foot of the conversation.
  const noteArea = told ? card.current?.closest?.('.reading-scroll-area') : null;
  const across = () => !!card.current && reachesAcross(card.current, window.getSelection());
  const onContextMenu = (event: MouseEvent) => {
    if (across()) { asked.current++; return; }
    const link = pathOf && linkPath(event.target), ask = ++asked.current;
    if (link) {
      event.preventDefault();
      const { clientX, clientY } = event;
      void pathOf(link).catch(() => null).then(found => { if (asked.current === ask) open(clientX, clientY, found ?? undefined); });
      return;
    }
    if (keepsOwnMenu(event.target)) return;
    event.preventDefault(); open(event.clientX, event.clientY);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (moveMessage(event.currentTarget, event)) { event.preventDefault(); return; }
    if (!opensMenu(event) || across()) return;
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    open(box.left + 16, box.top + 16);
  };
  const onFocus = (event: FocusEvent<HTMLElement>) => { if (event.target === event.currentTarget) focusedMessage(event.currentTarget); };
  const start = messageStart(text);
  // tabIndex is what a message begins with: message-focus.ts then keeps it on one message of the conversation, past React.
  return <div ref={card} data-reading-entry={id} className={className} role="article" aria-label={start ? `${who}${t('：')}${start}` : who} tabIndex={0}
    aria-haspopup="menu" onContextMenu={onContextMenu} onKeyDown={onKeyDown} onFocus={onFocus}>
    {children}
    {place && <MessageMenu place={place} text={text} who={who} quote={quote} onCopy={copy} onClose={() => setPlace(null)} />}
    {noteArea && createPortal(<NativeToast text={told} />, noteArea)}
  </div>;
}
