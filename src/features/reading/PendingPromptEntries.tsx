import { Fragment, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { TimelineStep } from './Timeline';
import type { PendingPrompt } from './pending-prompts';
import { withPictures } from './pasted-pictures';
import { placePictures, splitQuote } from './message-quote';
import { apartNotes } from '../../shared/message-notes.ts';
import { videoLength, type VideoNote } from '../../shared/message-video.ts';
import { AttachedFiles, isPictureFile, usePictureFiles, type OpensFiles } from './AttachedFiles';
import { Markdown } from './Markdown';
import './reading-quote.css';
import { omitted as omittedPicture, unavailable as unavailablePicture } from '../../../electron/picture-values.json';
import { showPopup } from '../files/file-popup';
import { t } from '../../shared/i18n';
import { shownName } from '../../shared/app-name.ts';
import { savedWords } from '../../shared/source-sentence.ts';
import { dayClock } from '../../shared/time';
import { resourceWords } from '../../shared/project-state.ts';
import { UserAvatar } from '../../shared/UserAvatar';
import { CaretDown, FilmStrip, Image as ImageIcon, X } from '@phosphor-icons/react';
import type { AttachedFile, ConversationEntry } from '../../shared/types';
import { leadingMark, markedWords, memberLabel, shippedLabel, type DeliveryNote, type RoomSent, type TeamName } from './room-mentions.ts';
import { quotedSpeaker } from './quoted-speaker.ts';
import { isStart, type RoomDeliveryStatus } from '../../shared/room-types.ts';
import type { FeedInsert } from './ConversationFeed';
import './pending-prompts.css';
import './room-mentions.css';
import './attached-card.css';

// What the user wrote, folded to three lines when it runs longer (a pasted log, a long brief), with a button to read
// all of it. Whether it runs longer is measured on the laid-out text, so a long line that wraps counts too. It is read
// right after the browser lays the text out (when it shows, its width changes or its words change), never in the middle
// of a render, so a page of earlier messages loading at once makes the page lay itself out only the once it must.

// rendered: a model wrote it (a lead's brief to a worker), so it is laid out as Markdown like an agent's reply; yours stays plain.
// before: what opens the words on their own line (the marks of whom it went to).
export function UserText({ text, rendered = false, before = null }: { text: string; rendered?: boolean; before?: ReactNode }) {
  const node = useRef<HTMLDivElement & HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false), [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const element = node.current; if (!element || open) return;
    // Told only when it differs: React keeps every value told, an unchanged one too, until the message is drawn again.
    let told: boolean | null = null;
    const sized = new ResizeObserver(() => {
      const longer = element.scrollHeight > element.clientHeight + 1;
      if (longer !== told) setLong(told = longer);
    });
    // The folded box keeps its height when words come into it after it was laid out (a model's Markdown drawn late), and so gets no size report:
    // a change inside it asks for one after the next layout, so it is still read only then.
    const changed = new MutationObserver(() => { sized.unobserve(element); sized.observe(element); });
    sized.observe(element); changed.observe(element, { childList: true, subtree: true, characterData: true });
    return () => { sized.disconnect(); changed.disconnect(); };
  }, [text, open]);
  return <>
    {rendered ? <div ref={node} className={`reading-user-rendered${open ? '' : ' is-folded'}`}>{before}<Markdown text={text} cards={false} /></div>
      : <p ref={node} className={open ? undefined : 'is-folded'}>{before}{text}</p>}
    {(long || open) && <button type="button" className="text-button reading-user-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t('收起') : t('展开全文')}</button>}
  </>;
}

// A message's quote (the "> " lines it began with, under whose words they are), words and pictures; the path of a picture pasted for an SSH project
// shows as that picture. Only the words fold: the quote is bounded when it is made.
// imagesOmitted: the message had pictures the session's record could not keep; the words are all there is, and it says so.
// The note a video travels with and the sheets of its frames are drawn as one card, and each file of the files' note as one that opens it (projectId, onError:
// where that is, and what is told when it cannot).
// A CLI's "[Image #N]" words go where their picture shows under them, and stay where it cannot, so the owner still sees there was one.
// to: the team members a message to the room went to, by name (@后端); deliveries: main's receipt for each, as the room's record keeps it.
export type MessageEntry = ConversationEntry & { imagesOmitted?: boolean; to?: readonly string[]; deliveries?: Receipts };
// Whom the owner's message went to, as the box showed it: "@后端 @前端" at the start of its words, each name lightly marked.
export const RoomTo = ({ names }: { names: readonly string[] }) => names.length ? <span className="reading-room-to">
  {names.map((name, index) => <Fragment key={index}>{index > 0 && ' '}<span className="reading-room-mark">@{name}</span></Fragment>)}</span> : null;
const showable = (src: string) => !!src && src !== omittedPicture && src !== unavailablePicture;
// to: whom a message to the room went to; lead: the lead's name, whose mark the owner's words to it begin with ("@总指挥 帮我看下"), followed by the
// marks of the members (members: the team's names) the same message went to ("@总指挥 @测试 帮我看下"). All are drawn as marks at the start of the
// words, under the quote, with the number after a name only where to names that copy; a message of pictures alone shows its marks on a line of their own.
export function UserMessage({ text, images, imagesOmitted = false, rendered = false, to = [], lead, members, ...opens }: {
  text: string; images?: readonly string[]; imagesOmitted?: boolean; rendered?: boolean; to?: readonly string[]; lead?: string | null; members?: readonly TeamName[];
} & OpensFiles) {
  const { video, sheets, files, ...said } = apartNotes(text, images), { quote, who, rest } = splitQuote(said.text), shown = withPictures(rest, said.images);
  const marked = leadingMark(placePictures(shown.text, shown.images, showable).text, lead, members, to);
  const names = [...marked.names, ...to.filter(name => !marked.names.includes(name))], words = marked.rest;
  const marks = names.length > 0 && <><RoomTo names={names} />{words && ' '}</>;
  const card = video && <VideoCard video={video} sheets={sheets}><UserImages images={sheets} sheets /></VideoCard>;
  const some = shown.images.length + sheets.length > 0 || files.some(file => isPictureFile(file));
  return <>{quote && <blockquote className="reading-user-quote">{who && <cite className="reading-user-quote-who">{quotedSpeaker(who, members, t)}{t('：')}</cite>}
    <Markdown text={markedWords(quote, lead, members)} cards={false} /></blockquote>}
    {(words || marks) && <UserText text={words} rendered={rendered} before={marks} />}
    {files.length > 0 ? <WithFiles images={shown.images} files={files} {...opens}>{card}</WithFiles> : <>{shown.images.length > 0 && <UserImages images={shown.images} />}{card}</>}
    {imagesOmitted && <OmittedPictures some={some} />}</>;
}
// All that goes with a message that has files: every picture in one row, those that went as files after the others (the message tells no order between the two),
// then its video (children) and the card of each other file.
function WithFiles({ images, files, children, ...opens }: { images: readonly string[]; files: readonly AttachedFile[]; children: ReactNode } & OpensFiles) {
  const { thumbs, others } = usePictureFiles(files, opens);
  return <>{(images.length > 0 || thumbs) && <UserImages images={images}>{thumbs}</UserImages>}{children}<AttachedFiles files={others} {...opens} /></>;
}
const isShown = (src: string | undefined) => !!src?.startsWith('data:');

// The video of a sent message: a frame sheet as its picture (the message keeps no other), its name and its length. A click opens the sheets the agent got
// under it (children), and each of those opens large as any picture does. sheets: those the record still has; with none there is nothing to open, and it says so.
function VideoCard({ video, sheets, children }: { video: VideoNote; sheets: readonly string[]; children: ReactNode }) {
  const [open, setOpen] = useState(false), id = useId(), poster = sheets.find(isShown), length = videoLength(video.seconds);
  return <div className="attached-card">
    <button type="button" className="attached-face" disabled={!sheets.length} aria-expanded={sheets.length ? open : undefined} aria-controls={open ? id : undefined}
      title={sheets.length ? t(open ? '收起视频画面' : '查看视频画面') : undefined} aria-label={t('视频 {name}，时长 {length}', { name: video.name, length })} onClick={() => setOpen(!open)}>
      <span className="video-poster">{poster ? <img src={poster} alt="" loading="lazy" decoding="async" /> : <FilmStrip size={20} aria-hidden="true" />}</span>
      <span className="attached-words"><b title={video.name}>{video.name}</b><small>{length}{!sheets.length && ` · ${t('画面未保留')}`}</small></span>
      {sheets.length > 0 && <CaretDown size={12} className="attached-caret" aria-hidden="true" />}
    </button>
    {open && <div id={id}>{children}</div>}
  </div>;
}

// some: others of the same message or step are shown.
export const OmittedPictures = ({ some }: { some: boolean }) =>
  <small className="reading-user-note" role="note">{some ? t('部分图片已省略。') : t('图片已省略，文字仍然保留。')}</small>;

// A click shows the picture larger, in the popup over the conversation.
// sheets: they are the sheets of a video's frames, and named so. children: the pictures that went as files (usePictureFiles), after them; all have one size then.
export function UserImages({ images, numbers, sheets = false, onRemove, children }: {
  images: readonly string[]; numbers?: readonly number[]; sheets?: boolean; onRemove?: (index: number) => void; children?: ReactNode;
}) {
  return <div className={`reading-user-images${children ? ' is-even' : ''}`}>{images.map((src, index) => {
    const name = t(sheets ? '视频画面 {n}' : '附加的图片 {n}', { n: numbers?.[index] ?? index + 1 });
    const unavailable = src === omittedPicture || src === unavailablePicture;
    const reason = unavailable ? t(src === omittedPicture ? '图片较大，未在此显示' : '图片文件已不存在或无法读取') : '';
    return <span key={index} className="reading-user-image"><button type="button" className={`reading-user-image-zoom${unavailable ? ' is-unavailable' : ''}`} disabled={!src || unavailable} title={reason || t('点击放大')} aria-label={reason ? `${name}：${reason}` : t('放大 {name}', { name })} onClick={() => { if (src && !unavailable) showPopup({ kind: 'picture', src, path: name }); }}>
      {unavailable ? <span className="reading-image-placeholder"><ImageIcon size={24} /><span>{reason}</span></span> : src ? <img src={src} alt={name} loading="lazy" decoding="async" /> : <ImageIcon size={24} aria-label={name} />}</button>
      {onRemove && <button type="button" className="reading-user-image-remove" title={t('移除这张图片')} aria-label={t('移除这张图片')} onClick={() => onRemove(index)}><X size={12} weight="bold" /></button>}</span>;
  })}{children}</div>;
}

// Messages sent from here that no record has shown yet. One the agent holds in its queue says it waits there for the
// step in hand to finish; one the agent never took, even after it was sent again, says so and offers to send it once
// more or drop it. sendNow: the waiting message the owner may send at once by stopping the reply in hand (an agent that
// cannot read a message mid-turn); the stop is only ever the owner's click.
// lead: the lead's name, so a message the owner marked for it shows its mark as the box did. onOpenTerminal: the terminal
// popup, where the owner checks a message whose pictures may or may not have arrived. receipts: those of the members a message went to as well.
// missing: how many of an undelivered message's pictures are gone, said before it can be sent again.
// A view draws each one as an insert of the conversation (key pending:<id>, keep: true): placed by the time it was sent among the room's items, so one sent
// while the lead worked stays above what came after it, and never left with the earlier pages, since it may still need the owner.
export function PendingPromptEntries({ prompts, queued = () => false, queuedNote, unconfirmedNote, undelivered = () => false, missing = () => undefined,
  resendBlocked = false, onResend, onDiscard, sendNow = () => false, onSendNow, onOpenTerminal, lead, members, receipts = () => undefined, ...opens }: {
  prompts: readonly PendingPrompt[]; queued?: (prompt: PendingPrompt) => boolean; queuedNote?: string; unconfirmedNote?: string; lead?: string | null;
  members?: readonly TeamName[];
  resendBlocked?: boolean; sendNow?: (prompt: PendingPrompt) => boolean; onSendNow?: (prompt: PendingPrompt) => void;
  undelivered?: (prompt: PendingPrompt) => boolean; missing?: (prompt: PendingPrompt) => number | undefined; onResend?: (prompt: PendingPrompt) => void; onDiscard?: (prompt: PendingPrompt) => void;
  onOpenTerminal?: () => void; receipts?: (prompt: PendingPrompt) => Receipts | undefined;
} & OpensFiles) {
  return prompts.map(prompt => {
    const lost = undelivered(prompt), gone = lost && missing(prompt), waiting = queued(prompt), said = receipts(prompt), words = said?.withLead?.shown?.(prompt.text) ?? { text: prompt.text };
    return <TimelineStep key={prompt.id} at={prompt.at} kind="user" who={t('你')} mark={<UserAvatar />}><div className={`reading-user reading-pending${prompt.sending && !waiting ? ' is-sending' : ''}${waiting ? ' is-queued' : ''}${lost ? ' is-undelivered' : ''}`}>
      <UserMessage {...words} images={prompt.images} lead={lead} members={members} {...opens} />
      {waiting ? <small role="status">{queuedNote ?? t('正在送达，它会在当前这一步完成后读到')}</small> : prompt.sending && <small role="status">{t('发送中')}</small>}
      {said && <DeliveryNotes deliveries={said} members={members} />}
      {waiting && onSendNow && sendNow(prompt) && <button type="button" className="text-button" onClick={() => onSendNow(prompt)}>{t('打断当前回复并立刻发')}</button>}
      {lost && <div className="reading-undelivered" role="alert"><small>{prompt.undelivered
        ? t(prompt.imageCount ? '未送达：请重新附加图片后发送。' : '未送达：助手没有收到这条消息') : prompt.imageCount
        ? t('图片是否送达尚未确认。请先在终端中检查对话，再决定是否重新发送。') : unconfirmedNote ?? t('未送达：助手没有收到这条消息')}</small>
        {!!gone && <small>{t('原来的 {count} 张图片没有保留，请重新附图', { count: gone })}</small>}
        {!prompt.imageCount && <button type="button" className="text-button" disabled={resendBlocked}
          onClick={() => onResend?.(prompt)}>{t('重新发送')}</button>}
        {!!prompt.imageCount && !prompt.undelivered && onOpenTerminal && <button type="button" className="text-button" onClick={onOpenTerminal}>{t('打开终端小窗')}</button>}
        <button type="button" className="text-button" onClick={() => onDiscard?.(prompt)}>{t(prompt.undelivered ? '丢弃' : '移除')}</button></div>}
    </div></TimelineStep>;
  });
}

// One member's receipt: whom (by name) and what main said of it, with main's reason when it never arrived or waits for the member to come online.
export type { DeliveryNote };
// Every status main gives has its words; a new one fails the type check until it is said here. An unknown one is no failure and offers no 重新发送.
const DELIVERY_WORDS: Record<RoomDeliveryStatus, string> = { delivered: '已送达', queued: '已排队', started: '已启动', resumed: '已接着上次的会话',
  waiting: '等{name}上线', withdrawn: '已撤回', failed: '未送达', unknown: '送达状态未知' };
// The same with the member's name, where the receipt needs one and with main's reason: the name's place in the sentence is the language's.
const MISSED_WORDS: Partial<Record<RoomDeliveryStatus, { plain: string; why: string; named: string; namedWhy: string }>> = {
  failed: { plain: '未送达', why: '未送达：{reason}', named: '{name} 未送达', namedWhy: '{name} 未送达：{reason}' },
  unknown: { plain: '送达状态未知', why: '送达状态未知：{reason}', named: '{name} 送达状态未知', namedWhy: '{name} 送达状态未知：{reason}' } };
// Why main lets a role called directly only read this time, by main's code.
const ACCESS_WORDS: Record<NonNullable<DeliveryNote['accessNote']>, string> = { scope_required: '这次只读：没有给它指定可改的文件范围' };
// The same where several copies of the member worked: which one got it.
const RECEIVED_WORDS: Partial<Record<RoomDeliveryStatus, string>> = { delivered: '已送达 {name}', queued: '已排队 {name}' };
// The member's name as shown; a note that knows no seat has only the name it came with.
const noteName = ({ name, seat }: Pick<DeliveryNote, 'name' | 'seat'>) => seat ? memberLabel({ seat, name }, t) : name;
// The role a receipt queues behind, as shown. A recorded receipt has only its name: one the team (members) shows by main's own word stays as it is.
const blockerName = ({ blockedBy = '', blockedOwn }: DeliveryNote, members?: readonly TeamName[]) =>
  blockedOwn || members?.includes(blockedBy.replace(/ #[2-9]$/, '')) ? blockedBy : shippedLabel(blockedBy, t);
// The words of one receipt. Waiting names the member in its own words, so it never takes the name before them, and says until when main waits (with
// its day when that is not today); a queued role behind another role's file changes names that role; one held until the computer has room for it says that it
// waits, by main's sentence where there is one; why the run is read-only follows.
const deliveryWords = (note: DeliveryNote, named: boolean, members?: readonly TeamName[]) => {
  const { status, reason: saved, expiresAt, blockedBy, accessNote, receiver, waitingFor } = note;
  const name = noteName({ ...note, name: receiver ?? note.name }), blocker = blockedBy ? blockerName(note, members) : '';
  // Main saves the reason as the source has it, and earlier versions in the language of that day, some under the app's former name.
  const reason = saved && savedWords(shownName(saved), t);
  const missed = MISSED_WORDS[status], takesName = named || receiver && !RECEIVED_WORDS[status];
  const words = status === 'waiting' ? t(reason ? '等{name}上线：{reason}' : DELIVERY_WORDS.waiting, { name, reason: reason ?? '' })
    : missed ? t(takesName ? reason ? missed.namedWhy : missed.named : reason ? missed.why : missed.plain, { name, reason: reason ?? '' })
    : isStart(status) && reason ? t('等待启动：{reason}', { reason })
    : isStart(status) && waitingFor ? resourceWords(waitingFor, t)
      : status === 'queued' && blocker ? t(/\d$/.test(blocker) ? '排队中：{who} 正在改文件' : '排队中：{who}正在改文件', { who: blocker })
        : receiver && !named && RECEIVED_WORDS[status] ? t(RECEIVED_WORDS[status], { name }) : t(DELIVERY_WORDS[status]);
  const facts = [words, status === 'waiting' && expiresAt ? t('最晚等到 {time}', { time: dayClock(expiresAt, Date.now()) }) : '', accessNote ? t(ACCESS_WORDS[accessNote]) : ''];
  const said = facts.filter(Boolean).join(' · ');
  return takesName && !missed && status !== 'waiting' ? `${name} ${said}` : said;
};
// The members a message the lead got as well never reached, by name ("测试 未送达：会话无法恢复"): that message has no bubble of its own to say it.
export const missedWords = (missed: readonly DeliveryNote[]) => missed.map(delivery => deliveryWords(delivery, true)).join(t('；'));

// What the owner can do about a receipt where the message is still in hand: take back a message waiting for an offline member, or send again to the
// members it never reached. Only a view that can do it passes it.
export type ReceiptActions = { onWithdraw?: (delivery: DeliveryNote) => void; onResend?: (failed: readonly DeliveryNote[]) => void };
// The receipts of a message's members. Those of a message the lead got as well are drawn on the lead's bubble, which the feed draws with no actions of its
// own: they carry the owner's 撤回 (withLead), and each names its member, since the bubble is the lead's too. shown: the lead's words with the copies the owner
// chose by their names now (leadShown), where there is one.
export type Receipts = readonly DeliveryNote[] & { withLead?: Pick<ReceiptActions, 'onWithdraw'> & { shown?: (text: string) => { text: string; to: string[] } } };

// Main's receipt for each member a message went to, in the pending bubbles' own words and colours: delivered, queued (and behind whom), started,
// resumed, waiting for an offline member to come online and withdrawn in the quiet status line, and in the warning colour with main's reason when one
// never arrived; each named when it went to more than one. A waiting message has 撤回 beside it, one that never arrived 重新发送, when the view passes
// them. A sent bubble and a recorded message share it.
export function DeliveryNotes({ deliveries, onWithdraw = deliveries.withLead?.onWithdraw, onResend, members }: {
  deliveries: Receipts; members?: readonly TeamName[];
} & ReceiptActions) {
  const named = deliveries.length > 1 || !!deliveries.withLead, failed = deliveries.filter(delivery => delivery.status === 'failed');
  const quiet = deliveries.filter(delivery => delivery.status !== 'failed'), waiting = onWithdraw ? deliveries.filter(delivery => delivery.status === 'waiting') : [];
  return <>
    {quiet.length > 0 && <small role="status">{quiet.map(delivery => deliveryWords(delivery, named, members)).join(t('；'))}</small>}
    {waiting.length > 0 && <div className="reading-receipt-actions">{waiting.map((delivery, index) => <button key={index} type="button" className="text-button"
      onClick={() => onWithdraw!(delivery)}>
      {named ? t('撤回给{name}的留言', { name: noteName(delivery) }) : t('撤回')}</button>)}</div>}
    {failed.length > 0 && <div className="reading-undelivered" role="alert"><small>{failed.map(delivery => deliveryWords(delivery, named)).join(t('；'))}</small>
      {onResend && <button type="button" className="text-button" onClick={() => onResend(failed)}>{t('重新发送')}</button>}</div>}
  </>;
}

// Your messages to team members, as your bubbles with whom they went to (@后端 before the words) and main's receipt for each (DeliveryNotes), after
// "sending" while main has said nothing of it. actions: what the owner can do about each receipt, given the message. Whoever refuses one waits among the unsent
// drafts (it was sent from this window), so it is sent again from there only, never from the bubble. entryIds: the room's ids of the messages, by the
// window's, where a member's answer quotes them: the bubble stands under it, so a click on that quote finds it (ReplyQuote).
export type SentActions = { withdraw: (message: RoomSent, delivery: DeliveryNote) => void };
export function RoomSentEntries({ messages, actions, entryIds, ...opens }: { messages: readonly RoomSent[]; actions?: SentActions; entryIds?: ReadonlyMap<string, string> } & OpensFiles) {
  return messages.map(message => {
    const sending = message.state === 'sending' && !message.deliveries.length, lost = !sending && message.deliveries.every(delivery => delivery.status === 'failed');
    const can = actions ? { onWithdraw: (delivery: DeliveryNote) => actions.withdraw(message, delivery) } : {};
    return <TimelineStep key={message.messageId} at={message.at} kind="user" who={t('你')} mark={<UserAvatar />}>
      <div data-reading-entry={entryIds?.get(message.messageId) ?? message.messageId} className={`reading-user reading-pending reading-room-sent${sending ? ' is-sending' : ''}${lost ? ' is-undelivered' : ''}`}>
        <UserMessage text={message.text} images={message.images} to={message.to.map((name, index) => noteName({ name, seat: message.seats?.[index] }))} {...opens} />
        {sending && <small role="status">{t('发送中')}</small>}
        <DeliveryNotes deliveries={message.deliveries} {...can} />
      </div>
    </TimelineStep>;
  });
}

// Your messages to members go into the conversation by time, among the room's own items. The bubble sent from here is drawn while this window holds it:
// it has the receipts and the pictures, so the room leaves its own copy of the message out (room-live's withoutSent). One the history above the
// switch line draws (`above`, by message id) is the history's to draw, and one the lead got as well is the lead's bubble (RoomSent.lead), unless the lead
// refused it (`alone`): no bubble of the lead's is there then.
export function withRoomSent(inserts: readonly FeedInsert[], messages: readonly RoomSent[], above: ReadonlySet<string> = new Set(),
  actions?: SentActions, alone?: ReadonlySet<string>, entryIds?: ReadonlyMap<string, string>, opens?: OpensFiles): readonly FeedInsert[] {
  return [...inserts, ...messages.filter(message => (!message.lead || alone?.has(message.messageId)) && !above.has(message.messageId))
    .map(message => ({ key: message.messageId, at: message.at, node: <RoomSentEntries messages={[message]} actions={actions} entryIds={entryIds} {...opens} /> }))];
}
