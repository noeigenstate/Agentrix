import { useContext, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { CaretDown, CircleNotch, Image as ImageIcon, XCircle } from '@phosphor-icons/react';
import { omitted as omittedPicture, unavailable as unavailablePicture } from '../../../electron/picture-values.json';
import { t } from '../../shared/i18n';
import { shownMarks } from '../../shared/app-name.ts';
import { goToMessage, jumpToMessage, pressFor } from '../../shared/message-jump.ts';
import { QuotedMessages, quoteLine } from '../../shared/room-types.ts';
import { useTeam } from '../../shared/useSeatNames.ts';
import { showPopup } from '../files/file-popup';
import { ownWords, placePictures, quoteExcerpt } from './message-quote';
import { apartNotes, splitNotes } from '../../shared/message-notes.ts';
import { attachedName } from './attached-words.ts';
import { withPictures } from './pasted-pictures';
import { stepTime } from './Timeline';
import { markedWords, type TeamName } from './room-mentions.ts';
import { leadName, memberNames, userSpeaker } from './user-speaker.ts';
import { scrollKey } from './useStickToBottom.ts';
import { failureReason, type LatestResult, type RoundAsk } from './result-round';
import './reading-quote.css';
import './reply-quote.css';

// Agentrix attaches at most four pictures to a message; a terminal may hold more, and the fourth cell then counts the rest.
const SHOWN = 4, FLASH_MS = 1200;
// A cell with no picture to show, and why: left out for size, gone from disk, or never kept by the record ('').
const REASONS = new Map([[omittedPicture, '图片较大，未在此显示'], [unavailablePicture, '图片文件已不存在或无法读取'], ['', '图片未保留']]);
// The messages a quote has something to show of: words of their own (one that opens with a quote may hold nothing else), pictures, a video or files.
const saysAny = (text: string) => text.startsWith('>') ? !!quoteExcerpt(ownWords(text)) : !!text.trim();
export const quotedAsks = (asks: readonly RoundAsk[]) => asks.filter(ask => !!ask.images?.length || !!attachedName(splitNotes(ask.text), 0, t) || saysAny(ask.text));

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

// The way of the quote clicked last to its message; another click of a quote ends it.
let newest: AbortController | undefined;
// The message a quote answers, in the feed it sits in: gone to and lit for a moment, so the eye finds it. With motion reduced it is there at once, still
// lit: the light is a background that does not move. One above what a long conversation draws is looked for first (bringIn), told by search until that is
// over. idOf: read anew for each step, as the view names the bubble once it has it (NativeSessionView.tsx). A quote that led nowhere is plain text by then:
// the focus its button had stays in the conversation.
function jumpTo(from: Element, idOf: () => string, search: (way: AbortController | null) => void) {
  const feed = from.closest('.conversation-feed'), view = from.closest<HTMLElement>('.reading-scroll'), focused = document.activeElement;
  const find = () => feed?.querySelector<HTMLElement>(`[data-reading-entry="${CSS.escape(idOf())}"]`), target = find();
  newest?.abort();
  const way = newest = new AbortController(), { signal } = way;
  let looking = !target;
  endWithReader(from, view, way, () => looking);
  if (target) { void arrive(target, view, way); return; }
  if (!feed) return;
  const over = () => { looking = false; search(null); };
  signal.addEventListener('abort', over, { once: true });
  search(way);
  void bringIn(feed, find, idOf, signal).then(found => {
    if (signal.aborted) return;
    over();
    if (found) { void arrive(found, view, way); return; }
    way.abort();
    if (focused && !focused.isConnected) feed.closest<HTMLElement>('[tabindex]')?.focus({ preventScroll: true });
  });
}

// What the reader does that ends a quote's way: moving the view, a press outside the quote, Enter elsewhere (a message sent goes to the end) and Escape, which
// does nothing else while the quote is looking, but in a field, where it has work of its own.
function endWithReader(quote: Element, view: Element | null, way: AbortController, looking: () => boolean) {
  const on = <K extends keyof DocumentEventMap>(name: K, ends: (event: DocumentEventMap[K], at: Element) => boolean) => document.addEventListener?.(name, event => {
    if (ends(event, event.target as Element)) way.abort();
  }, { capture: true, passive: name !== 'keydown', signal: way.signal });
  const inView = (_event: Event, at: Element) => !!view?.contains(at);
  on('wheel', inView); on('touchmove', inView);
  on('pointerdown', (_event, at) => !quote.contains(at));
  on('keydown', (event, at) => {
    if (event.isComposing) return false;
    if (event.key !== 'Escape') return event.key === 'Enter' ? !quote.contains(at) : inView(event, at) && !!scrollKey(event);
    if (looking() && !at.closest('input, textarea, select, [contenteditable="true"]')) { event.preventDefault(); event.stopPropagation(); }
    return true;
  });
}

// Brings a message the feed has not drawn into it, a step with each press of its 显示更早的对话: the view loads the earlier parts one by one and draws up to the
// message once it has it (useVisibleTail.ts reach). null: it is not there, a part could not be loaded, or the reader ended it.
async function bringIn(feed: Element, find: () => HTMLElement | null | undefined, idOf: () => string, ended: AbortSignal) {
  const drawn = () => feed.querySelectorAll('[data-reading-entry]').length;
  while (feed.isConnected && !ended.aborted) {
    const earlier = feed.querySelector<HTMLButtonElement>(':scope > .reading-earlier'), before = drawn();
    if (!earlier) return null;
    // A page asked for by the reader's own scrolling is on its way.
    if (earlier.disabled) { await nextFrame(); continue; }
    const answer = pressFor(earlier, idOf(), ended);
    if (answer ? !await answer : drawn() === before) return null;
    if (answer) await nextFrame();
    const found = find();
    if (found) return found;
  }
  return null;
}

// Goes to the message, and lights it once it is in view.
async function arrive(target: HTMLElement, view: HTMLElement | null, way: AbortController) {
  if (!view || typeof IntersectionObserver === 'undefined') { jumpToMessage(target); light(target); way.abort(); return; }
  // Folded with its round's words on the way it has no place yet: lit, it is unfolded (round-notes.ts openOnJump).
  if (!target.getClientRects().length) { light(target); await nextFrame(); }
  if (way.signal.aborted) return;
  const seen = new IntersectionObserver(entries => { if (entries.at(-1)!.isIntersecting) { seen.disconnect(); light(target); } }, { root: view });
  way.signal.addEventListener('abort', () => seen.disconnect());
  seen.observe(target);
  goToMessage(target, view, way);
}

// Lit again, a message is lit for the whole moment from then.
const lights = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
function light(target: HTMLElement) {
  target.classList.add('is-flash');
  clearTimeout(lights.get(target));
  lights.set(target, setTimeout(() => target.classList.remove('is-flash'), FLASH_MS));
}

// A message's pictures as 48px squares, in the order its words named them; a click shows one large in the popup a message's pictures use.
function Thumbs({ cells }: { cells: string[] }) {
  const shown = cells.length > SHOWN ? cells.slice(0, SHOWN - 1) : cells;
  return <span className="reply-quote-thumbs">{shown.map((src, index) => {
    const name = t('附加的图片 {n}', { n: index + 1 }), reason = REASONS.get(src);
    return reason ? <span key={index} className="reply-quote-thumb is-gone" role="img" title={t(reason)} aria-label={`${name}：${t(reason)}`}><ImageIcon size={16} /></span>
      : <button key={index} type="button" className="reply-quote-thumb" title={t('点击放大')} aria-label={t('放大 {name}', { name })}
        onClick={() => showPopup({ kind: 'picture', src, path: name })}><img src={src} alt="" loading="lazy" decoding="async" /></button>;
  })}{cells.length > shown.length && <span className="reply-quote-thumb is-more">+{cells.length - shown.length}</span>}</span>;
}

// One message of the quote as "<who>：<words>": its pictures where its "[Image #N]" words stood, and its words (a quote it carried left out), as many as a quote may hold.
// lead, members: the team's names, by which the marks the owner's words begin with are shown (null: not the owner's words). Words that lead to no message are no button.
function AskRow({ ask, who, many, lead, members }: { ask: RoundAsk; who: string; many: boolean; lead: string | null; members: readonly TeamName[] }) {
  const own = apartNotes(ask.text, ask.images), shown = withPictures(own.text, own.images), placed = placePictures(shown.text, shown.images, () => true);
  const cells = [...shown.images, ...Array<string>(placed.missing).fill('')], said = ask.sender?.kind === 'system' ? shownMarks(placed.text) : placed.text;
  const words = markedWords(quoteExcerpt(ownWords(said)), lead, members), leads = useContext(QuotedMessages)(ask.id);
  const line = <span><b className="reply-quote-who">{who}{t('：')}</b>{words || <span className="is-quiet">{attachedName(own, cells.length, t)}</span>}</span>;
  return <div className={`reply-quote-item${many ? ' is-multi' : ''}`} data-ask={leads ? ask.id : undefined}>
    {many && <span className="reply-quote-meta">{stepTime(ask.at)}{ask.inserted && <em>{t('中途补充')}</em>}</span>}
    <span className={`reply-quote-row${cells.length > 1 ? ' is-many' : ''}`}>
      {cells.length > 0 && <Thumbs cells={cells} />}
      {leads ? <button type="button" className="reply-quote-text" title={t('跳到原消息')}>{line}</button> : <span className="reply-quote-text">{line}</span>}
    </span>
  </div>;
}

// What the latest answer answers, quoted above it as one person quotes another: a rule at its side, smaller and quieter words, two lines until 展开 at its end.
// Each line starts with whose it is: 我 for the owner, the lead's or role's name, Agentrix 通知; a quote with any non-owner message has a dashed rule.
// A click on the words goes back to that message, one beside them to the first there is; a click on a picture shows it large. While its message is looked for
// the quote says so at its end, and a second click ends that.
export function ReplyQuote({ asks: all, projectId }: { asks: readonly RoundAsk[]; projectId: string }) {
  const team = useTeam(projectId), lead = leadName(team, t), members = memberNames(team, t);
  const items = useRef<HTMLDivElement>(null), asks = quotedAsks(all), shown = asks.length > 0;
  const [open, setOpen] = useState(false), [long, setLong] = useState(false), [looking, setLooking] = useState(false), search = useRef<AbortController | null>(null);
  // Whether the folded lines hold more than they show is read only right after the browser has laid the quote out: when it first shows, when its width
  // changes, and when its words or pictures change. A render that changes neither reads nothing, so it never makes the page lay itself out again.
  useLayoutEffect(() => {
    const element = items.current; if (!element || open) return;
    const measure = () => setLong([...element.querySelectorAll('.reply-quote-text > span')].some(line => line.scrollHeight > line.clientHeight + 1));
    const sized = new ResizeObserver(measure); sized.observe(element);
    // Folded words that change can keep the box's size; observing it anew asks for one more reading after the next layout.
    const changed = new MutationObserver(() => { sized.unobserve(element); sized.observe(element); });
    changed.observe(element, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });
    return () => { sized.disconnect(); changed.disconnect(); };
  }, [open, shown]);
  if (!asks.length) return null;
  const speakers = asks.map(ask => userSpeaker(ask.sender, lead, t)), owner = speakers.every(speaker => speaker.kind === 'owner');
  const names = speakers.map(({ kind, who }) => kind === 'owner' ? t('我') : kind === 'system' ? t('Kapelo 通知') : who);
  const jump = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as Element;
    if (target.closest('button:not(.reply-quote-text), .reply-quote-item:not([data-ask])')) return;
    if (search.current) { if (!(event.detail > 1)) search.current.abort(); return; }
    // A line that led nowhere names no message any more: what it named then is still the one asked for.
    const line = quoteLine(target), asked = line?.dataset.ask ?? asks[0].id;
    jumpTo(event.currentTarget, () => line?.dataset.ask ?? asked, way => { search.current = way; setLooking(!!way); });
  };
  return <div className={`reply-quote${owner ? '' : ' is-system'}${open ? ' is-open' : ''}`} aria-busy={looking || undefined} onClick={jump}>
    <div ref={items} className="reply-quote-items">{asks.map((ask, index) => <AskRow key={ask.id} ask={ask} who={names[index]} many={asks.length > 1}
      lead={speakers[index].kind === 'owner' ? lead : null} members={members} />)}</div>
    {(long || open) && <button type="button" className="reply-quote-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t('收起') : t('展开')}</button>}
    {looking && <span className="reply-quote-looking" role="status" title={t('正在查找…')}>
      <CircleNotch size={14} className="loading-spinner" role="img" aria-label={t('正在查找…')} /></span>}
  </div>;
}

const NAME = '\0';
// The step a failed round ended on, in one line: what it did (its phrase, else its first line) and how it ended. The whole command and reason show once
// the line is opened; a step the line says whole has nothing to open.
function FailedStep({ target, phrase, reason }: NonNullable<LatestResult['failedStep']>) {
  const first = failureReason(target), name = phrase ? t(phrase) : first && first !== target.trim() && !first.endsWith('…') ? `${first}…` : first;
  // The sentence with the name taken out, so that a long name gives way before how the step ended does.
  const [before, after] = (reason ? t('{step} 失败：{reason}', { step: NAME, reason }) : t('{step} 失败', { step: NAME })).split(NAME);
  const line = <>{before}<span className="result-failure-step">{name}</span><span className="result-failure-end">{after}</span></>;
  if (name === target.trim() && !reason) return <p className="result-failure result-failure-line" role="note">{line}</p>;
  return <details className="result-failure"><summary className="result-failure-line">{line}<CaretDown size={12} aria-hidden="true" /></summary>
    <pre>{[target, reason].filter(Boolean).join('\n\n')}</pre></details>;
}
// What goes above the latest result: the sentence its source gave for a round that did not complete, and the step a failed round ended on with why, in a
// well where the answer would be (the conversation shows no step of its own). The quote heads the round's turn (ConversationDecorations.asks).
export function ResultLead({ result }: { result: LatestResult }) {
  const step = result.failedStep;
  return <>
    {result.facts?.message && <p className="result-sub">{result.failure && <XCircle size={16} weight="fill" aria-hidden="true" />}{result.facts.message}</p>}
    {step && <FailedStep {...step} />}
  </>;
}
