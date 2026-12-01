import { useLayoutEffect, useRef, useState } from 'react';
import { TimelineStep } from './Timeline';
import type { PendingPrompt } from './pending-prompts';
import { withPictures } from './pasted-pictures';
import { placePictures, splitQuote } from './message-quote';
import { Markdown } from './Markdown';
import './reading-quote.css';
import { omitted as omittedPicture, unavailable as unavailablePicture } from '../../../electron/picture-values.json';
import { showPopup } from '../files/file-popup';
import { t } from '../../shared/i18n';
import { UserAvatar } from '../../shared/UserAvatar';
import { Image as ImageIcon, X } from '@phosphor-icons/react';
import type { ConversationEntry } from '../../shared/types';
import type { RoomSent } from './room-mentions.ts';
import type { FeedInsert } from './ConversationFeed';
import './pending-prompts.css';
import './room-mentions.css';

// What the user wrote, folded to three lines when it runs longer (a pasted log, a long brief), with a button to read
// all of it. Whether it runs longer is measured on the laid-out text, so a long line that wraps counts too.

// rendered: a model wrote it (a lead's brief to a worker), so it is laid out as Markdown like an agent's reply; yours stays plain.
export function UserText({ text, rendered = false }: { text: string; rendered?: boolean }) {
  const node = useRef<HTMLDivElement & HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false), [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const element = node.current; if (!element) return;
    const measure = () => { if (!element.classList.contains('is-folded')) return; setLong(element.scrollHeight > element.clientHeight + 1); };
    measure();
    const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, [text, open]);
  return <>
    {rendered ? <div ref={node} className={`reading-user-rendered${open ? '' : ' is-folded'}`}><Markdown text={text} /></div>
      : <p ref={node} className={open ? undefined : 'is-folded'}>{text}</p>}
    {(long || open) && <button type="button" className="text-button reading-user-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t('收起') : t('展开全文')}</button>}
  </>;
}

// A message's quote (the "> " lines it began with), words and pictures; the path of a picture pasted for an SSH project
// shows as that picture. Only the words fold: the quote is bounded when it is made.
// imagesOmitted: the message had pictures the session's record could not keep; the words are all there is, and it says so.
// A CLI's "[Image #N]" words go where their picture shows under them, and stay where it cannot, so the owner still sees there was one.
// to: the team members a message to the room went to, by name (→ 后端).
export type MessageEntry = ConversationEntry & { imagesOmitted?: boolean; to?: readonly string[] };
// Whom the owner's message went to, small above its words: "→ 后端、前端".
export const RoomTo = ({ names }: { names: readonly string[] }) => names.length ? <small className="reading-room-to">{`→ ${names.join('、')}`}</small> : null;
const showable = (src: string) => !!src && src !== omittedPicture && src !== unavailablePicture;
export function UserMessage({ text, images, imagesOmitted = false, rendered = false }: { text: string; images?: readonly string[]; imagesOmitted?: boolean; rendered?: boolean }) {
  const { quote, rest } = splitQuote(text), shown = withPictures(rest, images), words = placePictures(shown.text, shown.images, showable).text;
  return <>{quote && <blockquote className="reading-user-quote"><Markdown text={quote} /></blockquote>}
    {words && <UserText text={words} rendered={rendered} />}{shown.images.length > 0 && <UserImages images={shown.images} />}
    {imagesOmitted && !shown.images.length && <small className="reading-user-note" role="note">{t('图片已省略，文字仍然保留。')}</small>}</>;
}

// A click shows the picture larger, in the popup over the conversation.
export function UserImages({ images, numbers, onRemove }: { images: readonly string[]; numbers?: readonly number[]; onRemove?: (index: number) => void }) {
  return <div className="reading-user-images">{images.map((src, index) => {
    const name = t('附加的图片 {n}', { n: numbers?.[index] ?? index + 1 });
    const unavailable = src === omittedPicture || src === unavailablePicture;
    const reason = unavailable ? t(src === omittedPicture ? '图片较大，未在此显示' : '图片文件已不存在或无法读取') : '';
    return <span key={index} className="reading-user-image"><button type="button" className={`reading-user-image-zoom${unavailable ? ' is-unavailable' : ''}`} disabled={!src || unavailable} title={reason || t('点击放大')} aria-label={reason ? `${name}：${reason}` : t('放大 {name}', { name })} onClick={() => { if (src && !unavailable) showPopup({ kind: 'picture', src, path: name }); }}>
      {unavailable ? <span className="reading-image-placeholder"><ImageIcon size={24} /><span>{reason}</span></span> : src ? <img src={src} alt={name} loading="lazy" decoding="async" /> : <ImageIcon size={24} aria-label={name} />}</button>
      {onRemove && <button type="button" className="reading-user-image-remove" title={t('移除这张图片')} aria-label={t('移除这张图片')} onClick={() => onRemove(index)}><X size={12} weight="bold" /></button>}</span>;
  })}</div>;
}

// Messages sent from here that no record has shown yet. One the agent holds in its queue says it waits there for the
// step in hand to finish; one the agent never took, even after it was sent again, says so and offers to send it once
// more or drop it. sendNow: the waiting message the owner may send at once by stopping the reply in hand (an agent that
// cannot read a message mid-turn); the stop is only ever the owner's click.
export function PendingPromptEntries({ prompts, queued = () => false, queuedNote, unconfirmedNote, undelivered = () => false,
  resendBlocked = false, onResend, onDiscard, sendNow = () => false, onSendNow }: {
  prompts: readonly PendingPrompt[]; queued?: (prompt: PendingPrompt) => boolean; queuedNote?: string; unconfirmedNote?: string;
  resendBlocked?: boolean; sendNow?: (prompt: PendingPrompt) => boolean; onSendNow?: (prompt: PendingPrompt) => void;
  undelivered?: (prompt: PendingPrompt) => boolean; onResend?: (prompt: PendingPrompt) => void; onDiscard?: (prompt: PendingPrompt) => void;
}) {
  return prompts.map(prompt => {
    const lost = undelivered(prompt), waiting = queued(prompt);
    return <TimelineStep key={prompt.id} at={prompt.at} kind="user" who={t('你')} mark={<UserAvatar />}><div className={`reading-user reading-pending${prompt.sending && !waiting ? ' is-sending' : ''}${waiting ? ' is-queued' : ''}${lost ? ' is-undelivered' : ''}`}>
      <UserMessage text={prompt.text} images={prompt.images} />
      {waiting ? <small role="status">{queuedNote ?? t('正在送达，它会在当前这一步完成后读到')}</small> : prompt.sending && <small role="status">{t('发送中')}</small>}
      {waiting && onSendNow && sendNow(prompt) && <button type="button" className="text-button" onClick={() => onSendNow(prompt)}>{t('打断当前回复并立刻发')}</button>}
      {lost && <div className="reading-undelivered" role="alert"><small>{prompt.undelivered
        ? t(prompt.imageCount ? '未送达：请重新附加图片后发送。' : '未送达：助手没有收到这条消息') : prompt.imageCount
        ? t('图片是否送达尚未确认。请先在终端中检查对话，再决定是否重新发送。') : unconfirmedNote ?? t('未送达：助手没有收到这条消息')}</small>
        {!prompt.imageCount && <button type="button" className="text-button" disabled={prompt.undelivered && resendBlocked}
          onClick={() => onResend?.(prompt)}>{t('重新发送')}</button>}
        <button type="button" className="text-button" onClick={() => onDiscard?.(prompt)}>{t(prompt.undelivered ? '丢弃' : '移除')}</button></div>}
    </div></TimelineStep>;
  });
}

const DELIVERY_WORDS = { delivered: '已送达', queued: '已排队', started: '已启动', resumed: '已接着上次的会话', failed: '未送达' } as const;
const deliveryWords = ({ name, status, reason }: RoomSent['deliveries'][number], named: boolean) => {
  const words = status === 'failed' && reason ? t('未送达：{reason}', { reason }) : t(DELIVERY_WORDS[status]);
  return named ? `${name} ${words}` : words;
};

// Your messages to team members, as your bubbles with whom they went to (→ 后端) and main's receipt for each, in the pending bubbles' own
// words and colours: sending, then delivered, started or resumed, and in the warning colour with its reason when one never arrived.
export function RoomSentEntries({ messages }: { messages: readonly RoomSent[] }) {
  return messages.map(message => {
    const named = message.to.length > 1, failed = message.deliveries.filter(delivery => delivery.status === 'failed');
    const reached = message.deliveries.filter(delivery => delivery.status !== 'failed'), lost = message.state === 'answered' && !reached.length;
    return <TimelineStep key={message.id} at={message.at} kind="user" who={t('你')} mark={<UserAvatar />}>
      <div className={`reading-user reading-pending reading-room-sent${message.state === 'sending' ? ' is-sending' : ''}${lost ? ' is-undelivered' : ''}`}>
        <RoomTo names={message.to} />
        <UserMessage text={message.text} images={message.images} />
        {message.state === 'sending' && <small role="status">{t('发送中')}</small>}
        {reached.length > 0 && <small role="status">{reached.map(delivery => deliveryWords(delivery, named)).join('；')}</small>}
        {failed.length > 0 && <div className="reading-undelivered" role="alert"><small>{failed.map(delivery => deliveryWords(delivery, named)).join('；')}</small></div>}
      </div>
    </TimelineStep>;
  });
}

// Your messages to members go into the conversation by time, among the room's own items. The bubble sent from here is drawn while this window holds it:
// it has the receipts and the pictures, so the room leaves its own copy of the message out (room-live's withoutSent). One the history above the
// switch line draws (`above`, main's message ids) is the history's to draw.
export function withRoomSent(inserts: readonly FeedInsert[], messages: readonly RoomSent[], above: ReadonlySet<string> = new Set()): readonly FeedInsert[] {
  return [...inserts, ...messages.filter(message => !message.messageId || !above.has(message.messageId))
    .map(message => ({ key: message.id, at: message.at, node: <RoomSentEntries messages={[message]} /> }))];
}
