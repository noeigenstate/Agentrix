import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { ArrowBendUpLeft, Image as ImageIcon, Robot } from '@phosphor-icons/react';
import { omitted as omittedPicture, unavailable as unavailablePicture } from '../../../electron/picture-values.json';
import { t } from '../../shared/i18n';
import { useTeam } from '../../shared/useSeatNames.ts';
import { showPopup } from '../files/file-popup';
import { placePictures, quoteExcerpt } from './message-quote';
import { withPictures } from './pasted-pictures';
import { stepTime } from './Timeline';
import { leadName, userSpeaker } from './user-speaker.ts';
import type { LatestResult, RoundAsk } from './result-round';
import './reading-quote.css';

// Agentrix attaches at most four pictures to a message; a terminal may hold more, and the fourth cell then counts the rest.
const SHOWN = 4, FLASH_MS = 1200;
// A cell with no picture to show, and why: left out for size, gone from disk, or never kept by the record ('').
const REASONS = new Map([[omittedPicture, '图片较大，未在此显示'], [unavailablePicture, '图片文件已不存在或无法读取'], ['', '图片未保留']]);
const hasContent = (ask: RoundAsk) => !!ask.text.trim() || !!ask.images?.length;

// The message a quote answers, in the feed it sits in: scrolled into view and lit for a moment, so the eye finds it.
function jumpTo(from: Element, id: string) {
  const target = from.closest('.conversation-feed')?.querySelector<HTMLElement>(`[data-reading-entry="${CSS.escape(id)}"]`);
  if (!target) return;
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  target.classList.add('is-flash');
  setTimeout(() => target.classList.remove('is-flash'), FLASH_MS);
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

// One message of the quote: its pictures where its "[Image #N]" words stood, and its words (a quote it carried left out), as many as a quote may hold.
function AskRow({ ask, many }: { ask: RoundAsk; many: boolean }) {
  const shown = withPictures(ask.text, ask.images), placed = placePictures(shown.text, shown.images, () => true);
  const cells = [...shown.images, ...Array<string>(placed.missing).fill('')], words = quoteExcerpt(placed.text);
  return <div className={`reply-quote-item${many ? ' is-multi' : ''}`} data-ask={ask.id}>
    {many && <span className="reply-quote-meta">{stepTime(ask.at)}{ask.inserted && <em>{t('中途补充')}</em>}</span>}
    <span className={`reply-quote-row${cells.length > 1 ? ' is-many' : ''}`}>
      {cells.length > 0 && <Thumbs cells={cells} />}
      <button type="button" className="reply-quote-text" title={t('跳到原消息')}>
        {words ? <span>{words}</span> : <span className="is-quiet">{t('{count} 张图片', { count: cells.length })}</span>}
      </button>
    </span>
  </div>;
}

// What the latest answer answers, quoted above it as one person quotes another: a rule at its side, smaller and quieter words, two lines until 展开.
// A message that was not the owner's (Agentrix's notice, a planner's brief) says whose it is, with its own mark and a dashed rule, never 你.
// A click on the words goes back to that message; a click on a picture shows it large.
export function ReplyQuote({ asks: all, projectId }: { asks: readonly RoundAsk[]; projectId: string }) {
  const lead = leadName(useTeam(projectId), t), items = useRef<HTMLDivElement>(null), asks = all.filter(hasContent);
  const [open, setOpen] = useState(false), [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const element = items.current; if (!element || open) return;
    const measure = () => setLong([...element.querySelectorAll('.reply-quote-text > span')].some(line => line.scrollHeight > line.clientHeight + 1));
    measure();
    const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, [all, open]);
  if (!asks.length) return null;
  const speakers = asks.map(ask => userSpeaker(ask.sender, lead, t)), owner = speakers.every(speaker => speaker.kind === 'owner');
  const names = new Set(speakers.map(({ kind, who }) => kind === 'system' ? t('Agentrix 通知') : who)), who = names.size === 1 ? [...names][0] : null;
  const label = asks.length === 1 ? `${t('回复 {who}', { who: who! })} · ${stepTime(asks[0].at)}`
    : who ? t('回复 {who} 的 {count} 条消息', { who, count: asks.length }) : t('回复 {count} 条消息', { count: asks.length });
  const jump = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as Element;
    if (target.closest('button:not(.reply-quote-text)')) return;
    jumpTo(event.currentTarget, (target.closest('[data-ask]') as HTMLElement | null)?.dataset.ask ?? asks[0].id);
  };
  return <div className={`reply-quote${owner ? '' : ' is-system'}${open ? ' is-open' : ''}`} onClick={jump}>
    <div className="reply-quote-head">{owner ? <ArrowBendUpLeft size={16} aria-hidden="true" /> : <Robot size={16} aria-hidden="true" />}<span>{label}</span>
      {(long || open) && <button type="button" className="reply-quote-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t('收起') : t('展开')}</button>}</div>
    <div ref={items} className="reply-quote-items">{asks.map(ask => <AskRow key={ask.id} ask={ask} many={asks.length > 1} />)}</div>
  </div>;
}

// What goes above the latest result: the quote, the sentence its source gave for a round that did not complete, and the step a failed round ended on with
// why, in a well where the answer would be (the conversation shows no step of its own).
export function ResultLead({ result, projectId }: { result: LatestResult; projectId: string }) {
  const step = result.failedStep;
  return <>
    <ReplyQuote asks={result.asks} projectId={projectId} />
    {result.facts?.message && <p className="result-sub">{result.facts.message}</p>}
    {step && <p className="result-failure" role="note">{step.reason ? t('{step} 失败：{reason}', { step: step.target, reason: step.reason }) : t('{step} 失败', { step: step.target })}</p>}
  </>;
}
