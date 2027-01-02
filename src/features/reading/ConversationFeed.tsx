import { createContext, Fragment, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { CaretDown, CaretUp, ChatText, ClipboardText, FileText, Info, ListChecks, Question, Robot } from '@phosphor-icons/react';
import { POSITION_NAMES } from '../../shared/position-panes.ts';
import type { AgentActionBrief, ConversationEntry, GeneratedPicture, Letter } from '../../shared/types';
import type { AgentProvider } from '../../shared/agent-events';
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import { currentLanguage, t } from '../../shared/i18n';
import { leadsToTask, showTask, watchTasks } from '../../shared/message-jump.ts';
import { shownMarks } from '../../shared/app-name.ts';
import { UserAvatar } from '../../shared/UserAvatar';
import { speakerOf } from '../../shared/speaker.ts';
import { keepRuns, recordedStep, roleLines, roleOf, roleRuns, type RoleRuns } from '../../shared/role-steps.ts';
import { cliMemoryFile, memoryLine, memoryOf } from '../../shared/memory-steps.ts';
import { useSeatNames, useTeam } from '../../shared/useSeatNames.ts';
import { actionText, stepVerb } from '../agents/action-text';
import { showPopup } from '../files/file-popup.ts';
import { withoutDelivery } from '../home/delivery.ts';
import { Markdown } from './Markdown';
import { PathText } from './PathText';
import { useReadingPaths } from './useReadingPaths';
import { generatedCopies, openReplyLink, replyLinkPath } from './reply-links.ts';
import { pathTooltip } from './reading-paths';
import { DeliveryNotes, OmittedPictures, UserImages, UserMessage, type MessageEntry } from './PendingPromptEntries';
import { leadName, memberNames, userSpeaker } from './user-speaker.ts';
import type { TeamName } from './room-mentions.ts';
import { plainNames, type PlainNames } from './member-names.ts';
import { MessageCard, type MessageQuoteAction } from './MessageMenu';
import { AgentMark, AgentTurnItem, stepTime, TimelineStep } from './Timeline';
import { groupSummary, ImageProgress, ReplyFacts, RunningStatus, StepState } from './ResultCard';
import { failureReason, latestResult, roundStartAt, unconfirmed, writtenBy, type RoundAsk, type RoundFacts } from './result-round';
import { cutOff, wentWrong } from './step-end.ts';
import { endedReplies, lastSaid, ownerShell, provesAny } from './reply-lead.ts';
import { asksByReply, splitAnswer, type AnswerPart, type AsksByReply } from './answer-parts.ts';
import { MessageOptions } from './MessageOptions';
import { foldWhenFree, isNote, openOnJump, sawEnd, wasAnswer, wasCut, type ReaderPlace } from './round-notes.ts';
import { quotedAsks, ReplyQuote } from './ReplyQuote';
import { splitNotes } from '../../shared/message-notes.ts';
import { FileCards, previewable } from './FileCards';
import { MemoryLines } from './MemoryLine';
import { replyFiles } from './reply-files';
import { copyTold } from './useStickToBottom.ts';
import { blocks, conversationTurns, joinedWakes, keepTurns, type JoinedWake, type KeptTurns } from './useVisibleTail';
import { advance, emptyArrival, insertEnter, itemEnter, ownInsert, turnEnter, type ArrivalState, type ArrivalTurn } from './live-arrival.ts';
import { InsertEnter, InsertLatest } from './insert-enter.ts';
import './reading.css';
import './reading-flow.css';
import './held-blocks.css';
import './reading-motion.css';
import './reply-lead.css';
import './position-line.css';

// The interactive reader supplies presentation slots; standalone feeds need no reader, terminal or composer.
// quote: the reader's 引用 action, offered in a message's right-click menu (disabled holds the reason it cannot be used now); a feed without it offers none.
// ended: the latest result's state, drawn in the name line of the turn that holds it; while that turn runs, the line says since when.
// hasEarlier: the conversation has more before what is shown (the window's own, main's pages, or none shown yet), so the room's older items wait with it.
// asks: what the latest round answers, quoted at the head of the turn that holds its result, before anything the agent said in that round.
// unfinished: the latest round failed, was stopped, or its source could not say how it ended: what it said on the way stays in sight.
// reader: the scroll the feed stands in, asked as a round's words on the way fold and as a jump opens them (round-notes.ts).
// restoring: the conversation is still being replayed or restored, so nothing in it enters with motion (live-arrival.ts).
// stopped: the latest round was cut off, not failed, so a step that went wrong in it does not mark its turn as failed.
type Decorations = {
  start: number; hasEarlier?: boolean; restoring?: boolean; status: ReactNode; running: boolean; anchor?: string; ended?: ReactNode; beforeResult: ReactNode; afterResult: ReactNode;
  asks?: readonly RoundAsk[]; unfinished?: boolean; stopped?: boolean; reader?: ReaderPlace;
  quote?: MessageQuoteAction;
  frame?: { ref: RefObject<HTMLDivElement | null>; style: CSSProperties; before: ReactNode };
};
export const ConversationDecorations = createContext<Decorations | null>(null);
// The 引用 action a feed's messages take, drawn from its decorations under one identity (useQuote): a message reads this, never the decorations, so
// a reader's new decorations object redraws no message. Undefined: the feed offers no menu.
const FeedQuote = createContext<MessageQuoteAction | undefined>(undefined);

// A function of one identity that always runs the caller's newest one, for props a memoised turn compares: a parent's new callback redraws no turn.
function useSteady<A extends unknown[], R>(run: (...args: A) => R) {
  const latest = useRef(run);
  latest.current = run;
  return useMemo(() => (...args: A) => latest.current(...args), []);
}
const noPick = () => {};
function useQuote(quote: MessageQuoteAction | undefined) {
  const pick = useSteady(quote?.pick ?? noPick), offered = !!quote, disabled = quote?.disabled ?? null;
  return useMemo(() => offered ? { disabled, pick } : undefined, [offered, disabled, pick]);
}

// The rail runs from an agent's step down to the next one in its column, so the column's last step and one before your message draw none. They are
// marked here whenever the column's children change, in place of a later-sibling selector the style engine checks again for every step on each change
// of a long conversation. An attribute, not a class: React rewrites a step's class names whenever its own change, and would drop the mark.
// From a lead's answer it goes on through the members it started to the last of them (data-rail), which stand under it as items of the room. started: their items' keys.
function useRailEnd(column: RefObject<HTMLDivElement | null>, started: ReadonlySet<string>) {
  const members = [...started].join('\n');
  useLayoutEffect(() => {
    const node = column.current;
    if (!node || typeof MutationObserver === 'undefined') return;
    let ends = new Set<Element>(), joined = new Set<Element>();
    const mark = () => {
      const steps = [...node.querySelectorAll(':scope > .reading-step')], last = steps.at(-1);
      const now = new Set(steps.filter(step => step === last || step.nextElementSibling?.matches('.reading-step.is-user')));
      for (const step of ends) if (!now.has(step)) step.removeAttribute('data-rail-end');
      for (const step of now) if (!ends.has(step)) step.setAttribute('data-rail-end', '');
      ends = now;
      const on = new Set(started.size ? steps.flatMap(step => toLastMember(step, started)) : []);
      for (const part of joined) if (!on.has(part)) part.removeAttribute('data-rail');
      for (const part of on) if (!joined.has(part)) part.setAttribute('data-rail', '');
      joined = on;
    };
    mark();
    const observer = new MutationObserver(mark);
    observer.observe(node, { childList: true });
    // With other members it is all marked anew: a mark left behind would lead the line on past its end.
    return () => {
      observer.disconnect();
      for (const step of ends) step.removeAttribute('data-rail-end');
      for (const part of joined) part.removeAttribute('data-rail');
    };
  }, [column, members]);
}
// The parts the line goes on from: the answer and what stands between it and the last member it started, none without one. A member another answer started ends the
// search: on the line it would read as started here.
function toLastMember(answer: Element, started: ReadonlySet<string>) {
  const parts = [answer];
  let last = 0;
  for (let next = answer.nextElementSibling; next?.matches('.room-live'); next = next.nextElementSibling) {
    const key = (next as HTMLElement).dataset.roomEntry ?? '', ours = started.has(key);
    if (!ours && key.startsWith('run:')) break;
    if (ours && next.querySelector(':scope > .reading-step')) last = parts.length;
    parts.push(next);
  }
  return parts.slice(0, last);
}

// Where a generated picture's copy in the project is, as a path a click shows in the file tree (a modifier click previews
// it), or the line on that copy: being made, or why it could not be.
function GeneratedCopy({ picture, projectId, onError }: { picture: GeneratedPicture; projectId: string; onError: (message: string) => void }) {
  const { copied, copyNote } = picture;
  if (copied) return <p className="reading-generated-copy">{t('已复制到项目：')}<button type="button" data-reading-path={copied} title={pathTooltip(copied)}
    onClick={() => void openReplyLink(projectId, copied, new Map(), undefined, onError)}>{copied}</button></p>;
  return copyNote ? <p className="reading-generated-copy" role="status">{copyNote}</p> : null;
}

// A picture the agent generated, shown where it answered; a click shows it full size in a popup (read where the project is).
// Its prompt is a two-line summary under it; when the summary is cut off, a text toggle shows the whole prompt (not
// remembered); its copy in the project is named last. The latest result's picture is larger and carries the agent's
// one-sentence reply (children) between itself and its prompt.
export function GeneratedImage({ src, picture, projectId, result = false, onError, children }: {
  src: string; picture: GeneratedPicture; projectId: string; result?: boolean; onError: (message: string) => void; children?: ReactNode;
}) {
  const { path, prompt } = picture;
  const open = () => showPopup({ kind: 'image', projectId, path });
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const caption = useRef<HTMLElement>(null);
  const captionId = useId();
  useEffect(() => {
    const element = caption.current;
    if (!element || expanded) return;
    const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [prompt, expanded]);
  return <figure className={`reading-generated${result ? ' is-result' : ''}`}>
    <button type="button" className="reading-generated-picture" title={t('打开原图')} aria-label={t('打开原图')} onClick={open}><img src={src} alt={prompt || t('生成的图片')} /></button>
    {children}
    {prompt && <figcaption id={captionId} ref={caption} className={expanded ? 'is-expanded' : undefined}>{prompt}</figcaption>}
    {prompt && (clipped || expanded) && <button type="button" className="reading-generated-toggle" aria-expanded={expanded} aria-controls={captionId} onClick={() => setExpanded(!expanded)}>
      {expanded ? t('收起') : t('展开提示词')}{expanded ? <CaretUp size={12} aria-hidden="true" /> : <CaretDown size={12} aria-hidden="true" />}
    </button>}
    <GeneratedCopy picture={picture} projectId={projectId} onError={onError} />
  </figure>;
}

// A picture from the older part of a resumed SSH conversation: read back over the connection only when asked
// (features/generated-images), then shown as any generated picture is. What it read back and its button's words belong to one picture of one
// project: its caller keys it by both, so another starts from its button again.
function DeferredPicture({ picture, projectId, result, onError }: { picture: GeneratedPicture; projectId: string; result: boolean; onError: (message: string) => void }) {
  const [src, setSrc] = useState<string | null>(null), [loading, setLoading] = useState(false);
  if (src) return <GeneratedImage src={src} picture={picture} projectId={projectId} result={result} onError={onError} />;
  const load = () => {
    setLoading(true);
    void window.agentrix.agentImage(picture.path, projectId).then(found => { if (found.ok) setSrc(found.value.url); else onError(found.error); })
      .catch(error => onError(String(error))).finally(() => setLoading(false));
  };
  return <>
    <p className="reading-generated-copy"><button type="button" className="reading-generated-load" disabled={loading} onClick={load}>{t(loading ? '正在取回图片…' : '点击加载图片')}</button></p>
    <GeneratedCopy picture={picture} projectId={projectId} onError={onError} />
  </>;
}

// The full path a reply's file link opens, for its right-click 复制路径 (replyLinkPath, with the feed's project and copies).
type PathOf = (target: string) => Promise<string | null>;

// A message card with the right-click menu (引用 / 复制, and 复制路径 on a reply's file link when pathOf is given), with the feed's 引用 action: any
// speaker's words in the feed, the room's roles included (who names them), are quoted the one way. A message with words of its own can be quoted;
// one that was left out for size (text undefined), or holds only a picture, has no menu.
export function Message(props: Omit<Parameters<typeof MessageCard>[0], 'quote'>) {
  return <MessageCard {...props} quote={useContext(FeedQuote)} />;
}

// The line main closes a message it cut for size with (electron/oversized-record.cjs), alone or after a line break; the record keeps main's words
// and the feed says them in the reader's language, which 复制 and 引用 then take as shown.
const OMITTED = '（内容过大，其余部分已省略）';
const OMITTED_WORDS = '（内容太长，为避免界面卡顿只显示了开头；完整内容仍保存在对话记录里）';
// What stands in place of the messages a server did not send (claude-sdk/history.cjs).
const EARLIER_LEFT_OUT = '（更早的消息没有读取；完整内容仍保存在服务器的对话记录里）';
const RECORD_LOST = '（这里有内容的保存记录缺失或已损坏，无法显示）';
const readable = (text: string) => text === EARLIER_LEFT_OUT || text === RECORD_LOST ? t(text) : text === OMITTED || text.endsWith(`\n${OMITTED}`) ? text.slice(0, -OMITTED.length) + t(OMITTED_WORDS) : text;

// The words every heading of a closing block has (withoutDelivery, home/delivery.ts): a reply with neither has no block to hide.
const DELIVERY_HEADING = /交付|delivery/i, NO_FILES: string[] = [], NO_ASKS: readonly RoundAsk[] = [];
// A reply card inside its agent's turn, with the local pictures, pages and videos it names shown under it
// (the agents are told they can show one this way: reading-note.cjs). progress: a line said on the way to the round's answer, drawn quieter than it.
// growing: the reply the agent is still writing, whose words are laid out again at Markdown's pace. Each streamed piece would read all of it again, so
// the closing block is looked for only once words its heading needs are there, and the files it names are read once it is written.
// lead: the answer an ended round closed on, with what the round's steps prove: Markdown leads it with its conclusion and the row of tags (ReplyFacts),
// whose list stays as the reader left it. No other reply is given one.
// asks: the messages it may answer. One it quotes heads the part that answers it (answer-parts.ts), each part led by its own conclusion; with more than one
// part the tags are the whole answer's, under all of it. The parts have no box, so an answer that comes to a second one keeps the first as it stands.
// runId: the run that said it, for a member's reply. Its open questions have their answers in it as buttons; what is copied is always all of it.
// plain: how the words name the team's members: "@后端" as a mark where a paragraph or an item opens with it, else the name alone (member-names.ts).
export function AssistantReply({ entry, agent, who, projectId, result = false, progress = false, growing = false, lead, asks = NO_ASKS, plain, runId, pathOf, onError }: {
  entry: ConversationEntry; agent: AgentProvider; who: string; projectId: string; runId?: string; result?: boolean; progress?: boolean; growing?: boolean; lead?: RoundFacts;
  asks?: readonly RoundAsk[]; plain?: PlainNames; pathOf?: PathOf; onError: (message: string) => void;
}) {
  // The closing 【交付】 block is read by the homework card, not shown here; what is shown is also what 复制 and 引用 take.
  const shown = useMemo(() => {
    const text = entry.text || '', words = readable(DELIVERY_HEADING.test(text) ? withoutDelivery(text) : text);
    return plain ? plain(words, growing) : words;
  }, [entry.text, plain, growing]);
  // File cards come from the whole reply: agents name their deliverables in the block's 结果.
  const named = useMemo(() => entry.text && !growing ? replyFiles(entry.text) : NO_FILES, [entry.text, growing]);
  const [open, setOpen] = useState(false), tags = lead && (provesAny(lead) ? <ReplyFacts facts={lead} open={open} onToggle={() => setOpen(!open)} /> : null);
  const said = entry.omitted ? t('这条内容太长，为避免界面卡顿没有显示；完整内容仍保存在对话记录里。') : shown;
  const parts = useMemo(() => splitAnswer(said, entry.omitted ? NO_ASKS : asks, growing), [said, entry.omitted, asks, growing]);
  const calls = entry.mentionsOwner === true && !entry.omitted;
  const drawn = (parts: readonly AnswerPart[], slots?: readonly ReactNode[]) => { const several = parts.length > 1; return <>{parts.map(({ ask, text }, index) => <Fragment key={index}>
    {ask && <ReplyQuote asks={[ask]} projectId={projectId} />}
    {(text || !ask) && <Markdown text={text} whole={growing ? '' : entry.text} ownerAsk={calls} growing={growing && index === parts.length - 1}
      lead={several && lead ? null : tags} names={plain} quiet={progress} slots={slots} />}
  </Fragment>)}{several && tags && <div className="reading-proof is-whole">{tags}</div>}</>; };
  const words = !shown ? null : !calls ? drawn(parts) : <MessageOptions projectId={projectId} entryId={entry.id} runId={runId} text={said} growing={growing} onError={onError}>
    {(text, slots) => drawn(slots ? splitAnswer(text, asks) : parts, slots)}</MessageOptions>;
  // The latest result shows its picture first with the words under it; anywhere else the words come first. A picture
  // waiting to be read back shows its button in place of the words that say so.
  const deferred = !entry.images?.[0] && entry.generated?.deferred;
  const picture = entry.generated && entry.images?.[0] ? <GeneratedImage src={entry.images[0]} picture={entry.generated} projectId={projectId} result={result} onError={onError}>{result && words}</GeneratedImage>
    : deferred ? <DeferredPicture key={`${projectId}\n${entry.generated!.path}`} picture={entry.generated!} projectId={projectId} result={result} onError={onError} />
    : null;
  return <Message id={entry.id} text={entry.omitted ? undefined : shown} who={who} className={`reading-assistant is-${agent}${progress ? ' is-progress' : ''}`} pathOf={pathOf} onError={onError}>
      {result && picture}{!(result && picture) && !deferred && words}
      {entry.generated && !picture && <GeneratedCopy picture={entry.generated} projectId={projectId} onError={onError} />}
      {named.length > 0 && <FileCards projectId={projectId} files={named} excludeImages={picture && entry.generated ? [entry.generated.path] : []} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet />}
      {!result && picture}</Message>;
}

type Tool = NonNullable<ConversationEntry['tool']>;
// A role call's lines, with the team's names for its roles (role-steps.ts): the step it is drawn as gives each line its row.
function RoleLines({ tool, projectId, runs, children }: { tool: Tool; projectId: string; runs: RoleRuns; children: (line: string, index: number) => ReactNode }) {
  const names = useSeatNames(projectId);
  return <>{(roleLines(tool, names, runs, t) ?? []).map(children)}</>;
}
// What a role step in hand reads as, on the working line.
export function RoleStepLabel({ tool, projectId, runs }: { tool: Tool; projectId: string; runs: RoleRuns }) {
  return <RoleLines tool={tool} projectId={projectId} runs={runs}>{(line, index) => index ? null : line}</RoleLines>;
}
// A terminal working line's words for the step in hand: a role call as the feed says it, from the conversation's steps, any other step by what it does.
export function StepLabel({ tool, projectId, steps }: { tool: AgentActionBrief; projectId: string; steps: readonly AgentActionBrief[] }) {
  const runs = useMemo(() => roleRuns(steps), [steps]), step = recordedStep(tool, steps);
  return roleOf(step) ? <RoleStepLabel tool={{ failed: false, ...step }} projectId={projectId} runs={runs} /> : <>{t('正在{step}', { step: actionText(step) })}</>;
}

// Two lists of the same records in the same order; a regrouped conversation hands its steps on in new lists.
const sameEntries = (a: readonly ConversationEntry[], b: readonly ConversationEntry[]) => a.length === b.length && a.every((entry, index) => entry === b[index]);
// Whether a memoised part's props match: `key` by `same`, every other prop by identity (each part is always given every prop).
const propsMatch = <P extends object, K extends keyof P>(key: K, same: (a: P[K], b: P[K]) => boolean) => (before: P, after: P) =>
  same(before[key], after[key]) && (Object.keys(after) as (keyof P)[]).every(name => name === key || Object.is(before[name], after[name]));

// paused: the feed is out of sight, so a picture being drawn stops counting. A group draws again only when its steps or another prop changed.
type ToolGroupProps = { entries: ConversationEntry[]; live: boolean; paused: boolean; projectId: string; runs: RoleRuns; onError: (message: string) => void };
const ToolGroup = memo(function ToolGroup({ entries, live, paused, projectId, runs, onError }: ToolGroupProps) {
  const running = entries.some(entry => !entry.tool?.done);
  // Open while its step runs, until the reader folds or unfolds it: from then on it stays as they left it.
  const [choice, setChoice] = useState<boolean | null>(null);
  const failed = entries.filter(entry => wentWrong(entry.tool)).length;
  const shown = choice ?? (live && running);
  // A picture being generated: Codex reports no progress, so the wait is shown as such, with the time it has taken.
  const drawing = entries.find(entry => !entry.tool?.done && /image_?gen/i.test(`${entry.tool?.tool} ${entry.tool?.target}`));
  // The documents, pages and videos these steps finished writing, each once, and the memory they kept or took back as its lines.
  const files = useMemo(() => writtenBy(entries).filter(previewable), [entries]), memory = useMemo(() => memoryParts(entries), [entries]);
  // The files its edits changed, by name, a few of them on the pill itself.
  const edited = useMemo(() => [...new Set(entries.flatMap(entry => entry.tool?.kind === 'edit' ? entry.tool.written?.length ? entry.tool.written : entry.tool.target.split('、') : []))]
    .map(file => file.split(/[\\/]/).pop() || file).filter(Boolean), [entries]);
  return <div data-reading-entry={entries[0]?.id} className={`reading-tools${running ? ' is-running' : ''}${shown ? ' is-open' : ''}${failed ? ' has-failed' : ''}`}>
    <button type="button" className="reading-tools-head" aria-expanded={shown} onClick={() => setChoice(!shown)}>
      <StepState running={running} failed={failed > 0} stopped={entries.some(entry => cutOff(entry.tool))} unconfirmed={entries.some(entry => unconfirmed(entry.tool))} />
      <span>{groupSummary(entries)}</span>
      {failed > 0 && <em>{t('{count} 个失败', { count: failed })}</em>}
      {edited.slice(0, 3).map(file => <code key={file} className="reading-tools-file"><PathText text={file} literal /></code>)}
      {edited.length > 3 && <small className="reading-tools-more">+{edited.length - 3}</small>}
      {shown ? <CaretUp size={12} weight="bold" className="reading-tools-caret" /> : <CaretDown size={12} weight="bold" className="reading-tools-caret" />}
    </button>
    {shown && <ul className="reading-tools-tree">{entries.flatMap(entry => {
      // A role call reads as what its role does, a line for each role a wait returned; the JSON it returned is never shown, a failure keeps one reason.
      // A role's line and a memory line are words alone (is-role: no target column), a role's with its reason when it failed.
      const tool = entry.tool!, role = !!roleOf(tool), note = memoryOf(tool), said = note && memoryLine(note, t);
      const output = role ? '' : tool.output || '', reason = role && tool.failed ? failureReason(tool.output || '') : '', words = role || said ? ' is-role' : '';
      const step = (key: string, head: ReactNode) => <li key={key} className={`${tool.done ? '' : 'is-running'} ${wentWrong(tool) ? 'is-failed' : ''} reading-tool-${tool.kind}${words}`}>
        <StepState running={!tool.done} failed={wentWrong(tool)} stopped={cutOff(tool)} unconfirmed={unconfirmed(tool)} filled />
        {head}{tool.detail && <small title={tool.detail}><PathText text={tool.detail} /></small>}
        {reason && <small className="reading-tool-reason" title={reason}>{reason}</small>}
        {output && <pre className="reading-tool-output">{output}</pre>}
        {!!entry.images?.length && <UserImages images={entry.images} />}
        {(entry as MessageEntry).imagesOmitted && <OmittedPictures some={!!entry.images?.length} />}
      </li>;
      return role ? <RoleLines key={entry.id} tool={tool} projectId={projectId} runs={runs}>{(line, index) => step(`${entry.id}:${index}`, <b title={line}>{line}</b>)}</RoleLines>
        : said ? [step(entry.id, <b title={said}>{said}</b>)]
        : [step(entry.id, <><b>{stepVerb(tool)}</b><code title={tool.target}><PathText text={tool.target} literal={tool.kind === 'read' || tool.kind === 'edit'} /></code></>)];
    })}</ul>}
    {drawing && <ImageProgress step={drawing.id} paused={paused} />}
    {files.length > 0 && <FileCards projectId={projectId} files={files} renderMarkdown={text => <Markdown text={text} />} onError={onError} />}
    {memory.notes.length + memory.files.length > 0 && <MemoryLines {...memory} projectId={projectId} onError={onError} />}
  </div>;
}, propsMatch<ToolGroupProps, 'entries'>('entries', sameEntries));

type Block = ReturnType<typeof blocks>[number];
const atOf = (block: Block) => block.kind === 'tools' ? block.entries[0]?.at : block.entry.at;
const holds = (block: Block, id: string | undefined) => !!id && (block.kind === 'tools' ? block.entries.some(entry => entry.id === id) : block.entry.id === id);

// The main conversation is the agents' words: their steps are their own work, told while they run by the working line and in full in a role's split. Of a
// group of steps it keeps only what belongs to the answer: the card of a "!" line the owner ran, the documents, pages and videos the steps wrote, and
// the memory they kept or took back, one line each (a memory call, or a file written into a CLI's own memory folder, which gets no card).
const memoryParts = (entries: readonly ConversationEntry[]) => ({ notes: entries.filter(entry => !!entry.tool && !!memoryOf(entry.tool)), files: writtenBy(entries).filter(cliMemoryFile) });
const answerParts = (entries: readonly ConversationEntry[]) => {
  const own = entries.filter(entry => !ownerShell(entry));
  return { shell: entries.filter(ownerShell), files: writtenBy(own).filter(previewable), memory: memoryParts(own) };
};
const keepsAnswer = (entries: readonly ConversationEntry[]) => {
  const { shell, files, memory } = answerParts(entries);
  return shell.length + files.length + memory.notes.length + memory.files.length > 0;
};

// A group of steps in its turn: whole in a split, in the main conversation (main) only its answer parts, then the latest result when the round ended on it.
// It draws again only when its steps or another prop changed.
type StepsBlockProps = {
  block: Extract<Block, { kind: 'tools' }>; main: boolean; live: boolean; paused: boolean; showTime: boolean; projectId: string; runs: RoleRuns; result: ReactNode;
  enter: 'item' | undefined; onError: (message: string) => void;
};
const sameBlock = (a: Block, b: Block) => a.kind === 'message' ? b.kind === 'message' && a.entry === b.entry
  : b.kind === 'tools' && a.id === b.id && sameEntries(a.entries, b.entries);
const StepsBlock = memo(function StepsBlock({ block, main, live, paused, showTime, projectId, runs, result, enter, onError }: StepsBlockProps) {
  const at = atOf(block), group = (entries: ConversationEntry[]) => <ToolGroup entries={entries} live={live} paused={paused} projectId={projectId} runs={runs}
    onError={onError} />;
  if (!main) {
    const state = block.entries.some(entry => !entry.tool?.done) ? 'running' : block.entries.some(entry => wentWrong(entry.tool)) ? 'failed' : null;
    return <AgentTurnItem at={at} showTime={showTime} kind="tools" state={state} enter={enter}>{group(block.entries)}</AgentTurnItem>;
  }
  const { shell, files, memory } = answerParts(block.entries), remembered = memory.notes.length + memory.files.length > 0;
  return <>
    {shell.length > 0 && <AgentTurnItem at={at} showTime={showTime} kind="tools" enter={enter}>{group(shell)}</AgentTurnItem>}
    {files.length > 0 && <AgentTurnItem at={at} showTime={showTime && !shell.length} kind="message" enter={enter}>
      <div className="reading-produced"><FileCards projectId={projectId} files={files} renderMarkdown={text => <Markdown text={text} />} onError={onError} /></div>
    </AgentTurnItem>}
    {remembered && <AgentTurnItem at={at} showTime={showTime && !shell.length && !files.length} kind="tools" enter={enter}>
      <MemoryLines {...memory} projectId={projectId} onError={onError} />
    </AgentTurnItem>}
    {result}
  </>;
}, propsMatch<StepsBlockProps, 'block'>('block', sameBlock));

// Each agent turn's model: the first its own records name, else the nearest one named before it, else the one the caller knows (a split's call).
function turnModels(turns: Turns, known: string | null) {
  const models = new Map<string, string | null>();
  for (const turn of turns) if (turn.kind === 'agent') {
    known = turn.blocks.flatMap(block => block.kind === 'tools' ? block.entries : [block.entry]).find(entry => entry.model)?.model ?? known;
    models.set(turn.id, known);
  }
  return models;
}

// A notice (an entry Agentrix tells about the session) is no one's words: it is a turn of its own between the others, and the agent's turn it fell in
// goes on after it as a turn of its own, named by its first block. kept: the ids turns had before a page came above them (keepTurns), by the new ones.
type NoticeTurn = { kind: 'notice'; entry: ConversationEntry };
type Turn = ReturnType<typeof conversationTurns>[number] | NoticeTurn;
type AgentTurn = Extract<Turn, { kind: 'agent' }>;
const noticeBlock = (block: Block): block is Extract<Block, { kind: 'message' }> => block.kind === 'message' && block.entry.notice === true;
function apartNotices(turns: ReturnType<typeof conversationTurns>, kept: KeptTurns['ids']): Turn[] {
  const named = (id: string) => kept.get(id) ?? id;
  return turns.flatMap((turn): Turn[] => {
    if (turn.kind !== 'agent') return [turn];
    if (!turn.blocks.some(noticeBlock)) return [{ ...turn, id: named(turn.id) }];
    const parts: Turn[] = [];
    let part: AgentTurn | null = null;
    for (const block of turn.blocks) {
      if (noticeBlock(block)) { parts.push({ kind: 'notice', entry: block.entry }); part = null; }
      else if (part) part.blocks.push(block);
      else {
        // Only the first part is the turn its message opened; one after a notice begins with its own block.
        const own = { kind: 'agent' as const, id: named(parts.length ? blockKey(block) : turn.id), at: parts.length ? atOf(block) ?? turn.at : turn.at, blocks: [block] };
        part = parts.some(made => made.kind === 'agent') ? own : { ...turn, ...own };
        parts.push(part);
      }
    }
    return parts;
  });
}

// A notice's line: no speaker, mark, model or menu, its small sign in the avatars' column and its words quiet (reading-flow.css).
const NoticeLine = memo(function NoticeLine({ entry, enter }: { entry: ConversationEntry; enter: 'user' | 'reply' | undefined }) {
  return <div className="reading-system-row" data-reading-entry={entry.id} data-enter={enter}>
    <span className="reading-system-mark" aria-hidden="true"><Info size={14} /></span>
    <p className="reading-system-note" role="note">{entry.text}</p>
  </div>;
});
// What the letter is, before its title: nothing for a new task, a report by how the task ended.
const LETTER_WORDS: Partial<Record<Letter['kind'], string>> = { change: '改动', word: '意见', report: '汇报', question: '提问', objection: '反对意见' };
const REPORT_WORDS: Record<string, string> = { done: '已完成', failed: '未完成', question: '提问', objection: '反对意见' };
const LETTER_ICONS = { task: ClipboardText, change: ClipboardText, word: ChatText, objection: ChatText, question: Question, report: FileText };
// What one position told the other: a quiet line of who, what and when, which unfolds to its words. A task is named by its title, any other letter by what it says.
// Beside it a way back to its task, while the column lists that one. language: a new one draws it again.
const LetterLine = memo(function LetterLine({ entry, letter, newest, enter, projectId }: {
  entry: ConversationEntry; letter: Letter; newest: boolean; enter: 'user' | 'reply' | undefined; projectId: string; language: string;
}) {
  const [open, setOpen] = useState(false), id = useId(), { kind, status, title, text } = letter, task = letter.task ?? (kind === 'task' ? letter.no : null);
  const word = kind === 'report' && REPORT_WORDS[status ?? ''] || LETTER_WORDS[kind], says = text.trim().replace(/\n[^]*/, ''), time = stepTime(entry.at);
  const listed = () => leadsToTask(projectId, task), leads = useSyncExternalStore(watchTasks, listed, listed), back = t('看这个任务');
  const name = kind === 'task' || kind === 'change' ? title.trim() || says : says || title.trim();
  const Icon = LETTER_ICONS[kind === 'report' && (status === 'question' || status === 'objection') ? status : kind];
  const what = [task !== null && t('任务 {no}', { no: task }), word && t(word), name].filter(Boolean).join(' · ');
  return <div className={`position-line${newest ? ' is-newest' : ''}`} data-reading-entry={entry.id} data-enter={enter}>
    <span className="position-line-mark" aria-hidden="true"><Icon size={14} /></span>
    <div><button type="button" className="position-line-head" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <span className="position-line-who">{t(POSITION_NAMES[letter.from])} → {t(POSITION_NAMES[letter.to])}</span><span className="position-line-what">{what}</span>
      {time && <time dateTime={new Date(entry.at).toISOString()}>{time}</time>}<CaretDown size={12} aria-hidden="true" />
    </button>
      {leads && <button type="button" className="icon-button" title={back} aria-label={`${back} ${task}`} onClick={() => showTask(projectId, task!)}><ListChecks size={16} /></button>}</div>
    <p id={id} className="position-line-text" hidden={!open}>{text || title}</p>
  </div>;
});
const Reply = memo(AssistantReply);

// Your message, or a planner's or Agentrix's on your side of the rail.
const UserTurnStep = memo(function UserTurnStep({ entry, lead, members, latest, enter, projectId, onError }: {
  entry: ConversationEntry; projectId: string; lead: string | null; members: readonly TeamName[]; latest: boolean; enter: 'user' | 'reply' | undefined; onError: (message: string) => void;
}) {
  const speaker = userSpeaker(entry.sender, lead, t), { who } = speaker, planner = speaker.kind === 'planner';
  const words = readable(entry.text || ''), text = speaker.kind === 'system' ? shownMarks(words) : words;
  const mark = planner && speaker.agent ? <AgentMark agent={speaker.agent} model={speaker.model} /> : speaker.kind === 'owner' ? <UserAvatar /> : <Robot size={18} />;
  return <TimelineStep at={entry.at} kind="user" who={who} detail={speaker.detail} latest={latest} mark={mark} enter={enter}>
    <Message id={entry.id} text={entry.omitted ? undefined : splitNotes(text).text} who={who} className={`reading-user${entry.answer ? ' is-answer' : ''}`} onError={onError}>
      {entry.answer && <span className="reading-user-label">{planner ? t('{name} 回答了它的问题', { name: who }) : t('你回答了它的问题')}</span>}
      <UserMessage text={text} images={entry.images} imagesOmitted={(entry as MessageEntry).imagesOmitted} rendered={planner}
        to={(entry as MessageEntry).to} lead={speaker.kind === 'owner' ? lead : null} members={members} projectId={projectId} onError={onError} />
      {(entry as MessageEntry).deliveries?.length ? <DeliveryNotes deliveries={(entry as MessageEntry).deliveries!} members={members} /> : null}</Message>
  </TimelineStep>;
});

// The words an ended round said on the way (closed: its turn holds the answer), folded until the reader opens them. A turn drawn when its round is over folds
// them at once; one seen ending keeps them while the reader is on them (foldWhenFree). notes: how many there are.
function useNotes(closed: boolean, notes: number, reader: ReaderPlace | undefined) {
  const box = useRef<HTMLDivElement>(null), [open, setOpen] = useState(false), [folded, setFolded] = useState(closed), shown = !closed || !folded || open;
  useLayoutEffect(() => {
    if (!closed) setFolded(false);
    else if (!folded && box.current) return foldWhenFree(box.current, () => reader?.atEnd() ?? false, () => setFolded(true));
  }, [closed, folded]);
  // The view stops following the end first, or what the notes add to the page would take the reader there.
  useLayoutEffect(() => shown || !notes || !box.current ? undefined
    : openOnJump(box.current, () => { reader?.hold(); flushSync(() => setOpen(true)); }), [shown, !notes]);
  return { box, shown, settled: closed && folded, toggle: () => { setFolded(true); setOpen(!shown); } };
}

// main: the main conversation (the reader's decorations are there). round: those decorations, given to the newest agent turn of the main conversation
// only, which draws the live line, the result row and the round's quote; anchor: the entry that holds the latest result, given to the newest turn only.
// liveTools: the turn ends on the conversation's last block, which may still run; growing: that block is a reply the agent is still writing.
// runs: the role calls' names, given only to a turn that draws a role call. statusBelow: the room's items come after this turn, so the feed draws the
// working line under them and the turn leaves it out. enter: the turn began while the feed was shown; itemEnter: of one identity, whether a block
// came into it after (live-arrival.ts). lead: the turn's last words are the answer its round ended on, with what the round's steps prove; cut: that round
// failed or was stopped, so its words on the way are not folded. asks: the messages its words may quote. reader: the scroll the feed stands in (useNotes).
// paused: the feed is out of sight, given to the turn that ends it, where a step may still run. Every prop is always passed, so the memo compares them all.
type AgentTurnProps = {
  turn: AgentTurn; agent: AgentProvider; who: string; detail: string | null; model: string | null; projectId: string; main: boolean; latest: boolean;
  round: Decorations | null; anchor: string | undefined; liveTools: boolean; growing: boolean; paused: boolean; runs: RoleRuns | undefined; statusBelow: boolean;
  lead: RoundFacts | undefined; cut: boolean; asks: readonly RoundAsk[] | undefined; reader: ReaderPlace | undefined; pathOf: PathOf;
  plain: PlainNames | undefined;
  enter: 'user' | 'reply' | undefined; itemEnter: (id: string) => 'item' | undefined; onError: (message: string) => void;
};
const NO_RUNS: RoleRuns = new Map();
function AgentTurnStep({ turn, agent, who, detail, model, projectId, main, latest, round, anchor, liveTools, growing, paused, runs = NO_RUNS, statusBelow, lead, cut, asks,
  reader, pathOf, plain, enter, itemEnter, onError }: AgentTurnProps) {
  const live = round?.status ?? null, liveStatus = statusBelow ? null : live, tail = turn.blocks.at(-1);
  const tools = turn.blocks.flatMap(block => block.kind === 'tools' ? block.entries : []);
  const state = liveStatus && round?.running || tools.some(entry => !entry.tool?.done) ? 'running' : !round?.stopped && tools.some(entry => wentWrong(entry.tool)) ? 'failed' : null;
  const holdsAnchor = turn.blocks.some(block => holds(block, anchor));
  // The main conversation leaves out a turn that was steps alone: nothing it keeps of them, no result on them and nothing live in it.
  const shown = main ? turn.blocks.filter(block => block.kind === 'message' || holds(block, anchor) || keepsAnswer(block.entries)) : turn.blocks;
  const lastWords = shown.map(block => block.kind).lastIndexOf('message'), closed = !!lead && !cut;
  // Once the round is over, the messages each of its words quotes. Words before the last ones are an answer too, and stay in sight, when they quote a message the
  // last ones do not, or when a round was seen to end on them.
  const quotes = shown.map(block => (closed || holdsAnchor) && block.kind === 'message' ? splitAnswer(block.entry.text ?? '', asks ?? NO_ASKS).flatMap(({ ask }) => ask?.id ?? []) : []);
  const answers = shown.map((block, order) => block.kind === 'message' && order < lastWords
    && (wasAnswer(projectId, block.entry.id) || quotes[order].some(id => !quotes[lastWords].includes(id))));
  const onTheWay = shown.map((block, order) => closed && order < lastWords && !answers[order] && block.kind === 'message' && isNote(block.entry));
  const count = onTheWay.filter(Boolean).length;
  const notes = useNotes(closed, count, reader);
  if (!shown.length && !liveStatus) return null;
  // The name line says when the round's answer came, else the first thing shown under it, so a step left out gives it no time of its own.
  const firstAt = shown[0] ? atOf(shown[0]) : turn.at, headAt = closed ? atOf(shown[lastWords]) : firstAt;
  let shownTime = stepTime(firstAt);
  const headStatus = !round ? undefined : holdsAnchor && round.ended ? round.ended : state === 'running' ? <RunningStatus at={turn.at} /> : undefined;
  // What the round answers comes first, but what the answer quotes itself; in the main conversation what the agent said before its last words is progress, and all of it while it still works.
  const quoted = holdsAnchor ? quotedAsks(round?.asks ?? []).filter(({ id }) => !quotes.flat().includes(id)) : [], working = !!live && !!round?.running;
  return <TimelineStep at={headAt} kind="agent" agent={agent} who={who} detail={detail} status={headStatus} state={state} latest={latest}
    aside={count > 0 && <button type="button" className="reading-notes" aria-expanded={notes.shown} onClick={notes.toggle}>
      {t('过程 {count} 条', { count })}<CaretDown size={12} aria-hidden="true" /></button>}
    mark={<AgentMark agent={agent} model={model} />} enter={enter}>
    <div className="reading-turn" ref={notes.box}>
      {quoted.length > 0 && <AgentTurnItem at={headAt} showTime={false} kind="message"><ReplyQuote asks={quoted} projectId={projectId} /></AgentTurnItem>}
      {shown.map((block, order) => {
        const at = atOf(block), time = stepTime(at), showTime = time !== shownTime;
        shownTime = time;
        if (block.kind === 'tools') return <StepsBlock key={block.id} block={block} main={main} live={liveTools && block === tail} paused={paused} showTime={showTime}
          projectId={projectId} runs={runs} onError={onError} enter={itemEnter(block.id)}
          result={holds(block, anchor) && <div className="result-block">{round?.beforeResult}{round?.afterResult}</div>} />;
        // The answer of an ended round stays one while the owner's next message is on its way, when the view is at work again.
        const holdsResult = holds(block, anchor), answer = order === lastWords ? lead : undefined;
        // The name line says when the round ended: its answer needs no stamp of its own. It goes with the words on the way, so while the reader is still on
        // them nothing under their eyes moves. Folded words that open again do not enter a second time.
        const note = onTheWay[order], stamped = closed ? !answer || !notes.settled : !holdsResult;
        return <AgentTurnItem key={block.entry.id} at={at} showTime={showTime && stamped} kind="message"
          note={note ? notes.shown ? 'shown' : 'folded' : undefined} enter={note ? undefined : itemEnter(block.entry.id)}>
          {holdsResult && round?.beforeResult}
          <Reply entry={block.entry} agent={agent} who={who} projectId={projectId} result={holdsResult} pathOf={pathOf} onError={onError}
            progress={main && !answer && (working || order < lastWords && !answers[order])} growing={growing && !answer && block === tail} lead={answer} asks={asks} plain={plain} />
          {holdsResult && round?.afterResult}
        </AgentTurnItem>;
      })}
      {liveStatus}
    </div>
  </TimelineStep>;
}

// A turn draws again only when what it shows changed: its records by identity (each change regroups the conversation, so the same records come in
// new turn objects) and every other prop by value.
const sameTurn = (a: AgentTurn, b: AgentTurn) => a.id === b.id && a.at === b.at && a.blocks.length === b.blocks.length
  && a.blocks.every((block, index) => sameBlock(block, b.blocks[index]));
const AgentTurnView = memo(AgentTurnStep, propsMatch<AgentTurnProps, 'turn'>('turn', sameTurn));

// Whether a turn draws a role call, whose lines read the conversation's runs: a split draws every step, the main conversation only the owner's "!" lines.
const drawsRoles = (turn: AgentTurn, main: boolean) =>
  turn.blocks.some(block => block.kind === 'tools' && block.entries.some(entry => (!main || ownerShell(entry)) && !!entry.tool && !!roleOf(entry.tool)));

// Something said outside this conversation that goes into it by time (the room's roles, src/features/room): before the first turn that began after it,
// else after the last turn; a turn is split only at a message main sent that joined it (cutAtWakes). One older than the shown
// part waits with the earlier pages, unless the view keeps it (a message not in the conversation yet, a run in progress).
// With earlier pages and no time in the shown part, only the newest few go in. It is no turn, so the latest round stays.
// A run the lead sent (dispatchedAt) is said after the lead's words that sent it, never above them: below the turn whose start_role started it (runId),
// else the newest turn opened by then, even when its time says earlier (a replay, or a dispatch recorded before the lead's first words). While the lead
// still works, a run its current round sent waits and comes under its words once it stops, unless it waits on the owner (urgent). room: something the
// room said (not a message waiting for the lead), which the working line goes under. pending: a message the lead has not taken yet, which is always
// after the last turn (by time among the room's items there), never above a turn it came before: the reply it waits behind may have begun earlier.
// A change of the team that waits for the owner is pending too, so it is found without scrolling.
// text: the owner's words in a bubble not in the conversation yet, so the conversation's copy of them does not enter a second time (live-arrival.ts).
export type FeedInsert = {
  key: string; at: number | null; node: ReactNode; keep?: boolean; runId?: string; dispatchedAt?: number | null; urgent?: boolean; room?: boolean; pending?: boolean;
  text?: string;
};
const UNTIMED_INSERTS = 12;
type Turns = readonly Turn[];
// A turn's part from a message main sent that joined it on. from: when it began, for what is placed by time.
type Part = Turn & { from?: number };
// A block cut before each record that such a message came before.
function cutBlock(block: Block, wakes: ReadonlyMap<string, JoinedWake>): Block[] {
  if (block.kind === 'message' || !block.entries.some(({ id }, index) => index && wakes.has(id))) return [block];
  const cut: Extract<Block, { kind: 'tools' }>[] = [];
  for (const entry of block.entries) {
    if (!cut.length || wakes.has(entry.id)) cut.push({ kind: 'tools', id: cut.length ? entry.id : block.id, entries: [entry] });
    else cut.at(-1)!.entries.push(entry);
  }
  return cut;
}
// The turns cut at the messages main sent that joined them, each part placed as the turn it would be had the one before ended; joined: the parts that go on
// with the turn before them. Nothing is cut after the latest result (anchor), which only the newest turn draws.
function cutAtWakes(turns: Turns, wakes: ReadonlyMap<string, JoinedWake>, anchor: string | undefined) {
  const parts: Part[] = [], joined = new Set<number>();
  for (const turn of turns) {
    if (turn.kind !== 'agent' || !wakes.size) { parts.push(turn); continue; }
    let part: AgentTurn | undefined, closed = false;
    for (const block of turn.blocks.flatMap(block => cutBlock(block, wakes))) {
      const wake = closed ? undefined : wakes.get(block.kind === 'tools' ? block.entries[0].id : block.entry.id);
      closed ||= holds(block, anchor);
      if (part && !wake) { part.blocks.push(block); continue; }
      const from = atOf(block), rest = part && { id: blockKey(block), at: from ?? turn.at };
      if (part) joined.add(parts.length);
      part = { ...turn, ...rest, ...(wake && { from, openedAt: wake.at, told: wake.told }), blocks: [block] };
      parts.push(part);
    }
  }
  return { parts, joined };
}
// The parts nothing was placed between are one turn again, with its steps one group; placed: what goes before each part, then before each turn.
function joinParts(turns: Turns, { parts, joined }: ReturnType<typeof cutAtWakes>, placed: ReadonlyMap<number, FeedInsert[]>) {
  if (!joined.size) return { turns, before: placed };
  const whole: Turn[] = [], before = new Map<number, FeedInsert[]>();
  parts.forEach((part, index) => {
    const inserts = placed.get(index), last = whole.at(-1);
    if (joined.has(index) && !inserts && last?.kind === 'agent' && part.kind === 'agent') {
      const tail = last.blocks.at(-1), [head, ...rest] = part.blocks;
      const blocks = tail?.kind === 'tools' && head.kind === 'tools' ? [...last.blocks.slice(0, -1), { ...tail, entries: [...tail.entries, ...head.entries] }, ...rest]
        : [...last.blocks, ...part.blocks];
      whole[whole.length - 1] = { ...last, blocks };
      return;
    }
    if (inserts) before.set(whole.length, inserts);
    whole.push(part);
  });
  return { turns: whole, before };
}
// The runs a turn's start_role calls started, by the ids they returned.
const startedRuns = (turn: AgentTurn) => new Set(roleRuns(turn.blocks.flatMap(block => block.kind === 'tools'
  ? block.entries.flatMap(entry => entry.tool && roleOf(entry.tool)?.call === 'start_role' ? [entry.tool] : []) : [])).keys());
const openedAt = (turn: AgentTurn) => turn.openedAt ?? turn.at;
// The turn that sent a run: the one that started it by id, else the newest opened before it was sent; -1 when none is shown.
function senderOf(turns: Turns, started: ReadonlyMap<number, ReadonlySet<string>>, insert: FeedInsert) {
  const sent = insert.dispatchedAt;
  if (sent == null) return -1;
  for (const [index, runs] of started) if (insert.runId && runs.has(insert.runId)) return index;
  let found = -1;
  turns.forEach((turn, index) => { if (turn.kind === 'agent' && openedAt(turn) <= sent) found = index; });
  return found;
}
// The turn opened by main telling the lead that this run ended (its notice names the run's id), or -1.
function toldOf(turns: Turns, insert: FeedInsert) {
  const id = insert.runId;
  if (!id) return -1;
  const named = new RegExp(`(?:^|[^\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[^\\w-]|$)`);
  return turns.findIndex(turn => turn.kind === 'agent' && !!turn.told && named.test(turn.told));
}
// running: the lead still works on what began at roundStart (null: none began), its round or what a message main sent that joined it set going. turns: the
// turns as they are drawn, cut only where an item stands.
// under: the runs that stand right under the turn that sent them. below: how many items under the last turn the working line goes after (0: it stays in the
// turn). arrival: which inserts entered, handed to the step each draws with no box of its own (InsertEnter).
function placeInserts(whole: Turns, inserts: readonly FeedInsert[], earlier: boolean, running: boolean, roundStart: number | null, cut: ReturnType<typeof cutAtWakes>) {
  const turns = cut.parts, times = turns.map(turn => turn.kind === 'agent' ? turn.from ?? turn.at : turn.entry.at), first = times.find(at => at != null);
  const started = new Map(turns.flatMap((turn, index) => turn.kind === 'agent' ? [[index, startedRuns(turn)] as const] : []));
  const current = turns.reduce((found, turn, index) => turn.kind === 'agent' && (roundStart == null || openedAt(turn) >= roundStart) ? index : found, -1);
  const thisRound = (insert: FeedInsert) => insert.dispatchedAt != null && (roundStart != null && insert.dispatchedAt >= roundStart
    || !!insert.runId && current >= 0 && !!started.get(current)?.has(insert.runId));
  const placed = new Map<number, FeedInsert[]>(), after: FeedInsert[] = [], under = new Set<string>();
  const sorted = [...inserts].sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  const waiting = new Set(earlier && first == null ? sorted.filter(insert => !insert.keep).slice(0, -UNTIMED_INSERTS) : []);
  for (const insert of sorted) {
    if (running && !insert.urgent && thisRound(insert)) continue;
    if (insert.pending) { after.push(insert); continue; }
    const at = insert.at, byTime = at == null ? -1 : times.findIndex(time => time != null && time > at);
    if (waiting.has(insert) || earlier && !insert.keep && at != null && first != null && at < first) continue;
    const sender = senderOf(turns, started, insert), caused = toldOf(turns, insert);
    let index = byTime < 0 ? -1 : Math.max(byTime, sender + 1);
    // A run's line comes before the turn its end opened (main told the lead of it), whatever the clocks of a replay say.
    if (caused > sender && (index < 0 || index > caused)) index = caused;
    if (insert.runId && sender >= 0 && sender + 1 === (index < 0 ? turns.length : index)) under.add(insert.key);
    if (index < 0 || index >= turns.length) after.push(insert); else placed.set(index, [...placed.get(index) ?? [], insert]);
  }
  const { turns: shown, before } = joinParts(whole, cut, placed);
  // What came before the owner's last message is of an earlier round, and its speakers are as quiet as the lead's there.
  const newest = shown.reduce((found, turn, index) => turn.kind === 'user' ? index : found, -1);
  const drawn = (arrival: ArrivalState, list: readonly FeedInsert[] = [], latest = true) => list.map(insert => <InsertLatest.Provider key={`insert:${insert.key}`} value={latest}>
    <InsertEnter.Provider key={`insert:${insert.key}`} value={insertEnter(arrival, insert.key)}>{insert.node}</InsertEnter.Provider></InsertLatest.Provider>);
  // The room's items under the last turn come above the working line; a message still waiting for the lead stays under it.
  const below = after.reduce((last, insert, index) => insert.room ? index + 1 : last, 0);
  return { turns: shown, below, under, interleave: (arrival: ArrivalState, nodes: ReactNode[], status?: ReactNode) => [
    ...nodes.flatMap((node, index) => [...drawn(arrival, before.get(index), index > newest), node]),
    ...drawn(arrival, after.slice(0, below)), ...status ? [<Fragment key="insert:working">{status}</Fragment>] : [], ...drawn(arrival, after.slice(below))] };
}

// The newest turn's working line drawn after the room's items that came under it, in that turn's name, so it is always the last line.
function TrailingStatus({ agent, speaking, cli, model, at, running, children }: {
  agent: AgentProvider; speaking: string | null; cli: string; model: string | null; at: number | undefined; running: boolean; children: ReactNode;
}) {
  const speaker = speakerOf(speaking, model, cli);
  return <TimelineStep at={at} kind="agent" agent={agent} who={speaker.name} detail={speaker.detail} state={running ? 'running' : null}
    mark={<AgentMark agent={agent} model={model} />}>{children}</TimelineStep>;
}

// Who speaks for the main conversation on a line a view draws after the feed (the working line, a native request card): the lead's role and the model's
// mark as the feed's own turns name it, never the CLI unless no model is known. lead: the lead's role name (null without a team), whose mark a message
// to it may begin with; members: the team's names, whose marks may follow the lead's in that message.
// The names are made anew with the team and with the window's language, which the lead's name is in.
export function useLeadSpeaker(projectId: string, agent: AgentProvider, model: string | null, terminalId?: string) {
  const team = useTeam(projectId, terminalId), lead = leadName(team, t), speaker = speakerOf(lead, model, adapterOf(agent)!.manifest.label);
  const members = useMemo(() => memberNames(team, t), [team, lead]);
  return { ...speaker, lead, members, mark: <AgentMark agent={agent} model={model} /> };
}
// What of the feed arrived while it was shown (live-arrival.ts), from the state its last commit left: a render that is thrown away learns nothing.
const NO_INSERTS: readonly FeedInsert[] = [], NO_WAKES: ReturnType<typeof joinedWakes> = { before: new Map(), last: null };
const blockKey = (block: Block) => block.kind === 'tools' ? block.id : block.entry.id;
// What of the first talk a shown feed gets, and of the first items of the room, was there before the feed opened (since) is known already: a resumed session is
// ready a moment before its earlier talk is read back, and that is no news. What stands above an old record is as old, whatever time it gives.
function withStanding(state: ArrivalState, turns: Turns, inserts: readonly FeedInsert[], since: number): ArrivalState {
  const old = ({ at }: { at?: number | null }) => !!at && at < since;
  const records = state.knownIds.size ? [] : turns.flatMap(turn => turn.kind !== 'agent' ? [turn.entry]
    : [{ id: turn.id, at: turn.at }, ...turn.blocks.map(block => ({ id: blockKey(block), at: atOf(block) }))]);
  const talk = records.slice(0, records.map(old).lastIndexOf(true) + 1).map(({ id }) => id);
  const items = [...state.knownInsertKeys].some(key => !ownInsert(key)) ? [] : inserts.filter(insert => !ownInsert(insert.key) && old(insert)).map(({ key }) => key);
  if (!talk.length && !items.length) return state;
  return { ...state, knownIds: new Set([...state.knownIds, ...talk]), knownInsertKeys: new Set([...state.knownInsertKeys, ...items]) };
}
function useArrival(live: boolean, restoring: boolean, turns: Turns, inserts: readonly FeedInsert[]) {
  const committed = useRef(emptyArrival()), [since] = useState(Date.now);
  const shown = useMemo(() => turns.map((turn): ArrivalTurn => turn.kind === 'user' ? { id: turn.entry.id, kind: 'user', text: turn.entry.text }
    : turn.kind === 'notice' ? { id: turn.entry.id, kind: 'agent' } : { id: turn.id, kind: 'agent', blocks: turn.blocks.map(blockKey) }), [turns]);
  const next = useMemo(() => advance(withStanding(committed.current, turns, inserts, since), { live, restoring, turns: shown, inserts }), [live, restoring, shown, inserts]);
  useLayoutEffect(() => { committed.current = next; }, [next]);
  return next;
}

// The answers the lead's ended rounds closed on (never a role's words: leads). The newest round, once seen
// ended, stays ended until something new is recorded: the owner's next message sets the view to work before it is in the conversation, and the answer above
// must not change under them meanwhile.
function useAnswers(entries: ConversationEntry[], idle: boolean, leads: boolean) {
  const newest = lastSaid(entries), closed = useRef<ConversationEntry | undefined>(undefined), over = idle || !!newest && closed.current === newest;
  closed.current = over ? newest : undefined;
  const answers = useRef<ReadonlyMap<string, RoundFacts>>(new Map());
  return useMemo(() => (answers.current = leads ? endedReplies(entries, over, answers.current) : new Map()), [entries, over, leads]);
}

// The messages each of the lead's replies may quote (never a role's: leads), a list of one identity while it reads the same.
const NO_REPLIES: AsksByReply = new Map();
function useAsks(entries: ConversationEntry[], leads: boolean) {
  const last = useRef(NO_REPLIES);
  return useMemo(() => (last.current = leads ? asksByReply(entries, last.current) : NO_REPLIES), [entries, leads]);
}

// The model the latest entry that names one spoke with.
export const latestModel = (entries: readonly ConversationEntry[]) => [...entries].reverse().find(entry => entry.model)?.model ?? null;

// role: who the agent side is in the team (a split's role, null for none); left out, it is the main conversation's: the lead in conductor mode.
// model: the model the caller knows the agent runs, for turns no record names one in.
// The interactive reader (its decorations) makes the feed the main conversation; a feed without it is a split and keeps every step.
// inserts: what the room's roles said, placed between the turns by time (placeInserts).
// grouped: the entries as blocks(entries, main) groups them, from a view that groups them for itself (the native session's window over them), so a
// change of a long conversation is grouped once; left out, the feed groups them.
// paused: the feed is out of sight (its card behind an expanded project). Shown again, it is drawn as a restored one: nothing in it enters with motion,
// what entered before included, which the browser would otherwise play again as the card shows. A picture being drawn meanwhile stops counting.
// terminalId: the pane of a main conversation, whose lead may be the Researcher.
export function ConversationFeed({ entries, grouped: given, agent: kind, projectId, terminalId, live, paused = false, role, model, inserts, onError, onOpenLink, children }: {
  entries: ConversationEntry[]; grouped?: readonly Block[]; agent: AgentProvider; projectId: string; terminalId?: string; live: boolean; paused?: boolean; role?: string | null;
  model?: string | null; inserts?: readonly FeedInsert[]; onError: (message: string) => void; onOpenLink?: (target: string) => void; children?: ReactNode;
}) {
  const decorations = useContext(ConversationDecorations);
  const pathLinks = useReadingPaths(projectId, onError, decorations?.frame?.ref);
  const main = decorations !== null, grouped = useMemo(() => given ?? blocks(entries, main), [given, entries, main]);
  const keptTurns = useRef<KeptTurns | undefined>(undefined), kept = useMemo(() => (keptTurns.current = keepTurns(keptTurns.current, grouped)).ids, [grouped]);
  const whole = useMemo(() => apartNotices(conversationTurns(grouped, decorations?.start ?? 0, main), kept), [grouped, decorations?.start, main, kept]);
  const result = useMemo(() => decorations ? null : latestResult(entries, { idle: !live, interrupted: false }), [entries, live, decorations]);
  const copies = useMemo(() => generatedCopies(entries), [entries]);
  // The turns take these under one identity, so a new error handler or a new picture copy redraws no finished turn; a link reads the copies when clicked.
  const pathOf = useSteady((target: string) => replyLinkPath(projectId, target, copies)), report = useSteady(onError);
  const quote = useQuote(decorations?.quote);
  const team = useTeam(projectId, terminalId), lead = leadName(team, t), members = useMemo(() => memberNames(team, t), [team, lead]);
  const cli = adapterOf(kind)!.manifest.label, speaking = role === undefined ? lead : role;
  const earlier = (decorations?.start ?? 0) > 0 || !!decorations?.hasEarlier;
  const running = !!decorations?.running, roundStart = useMemo(() => main ? roundStartAt(entries) : null, [main, entries]);
  // A round goes on with a message main sent that joined it, and what was started before that message is no longer waited for.
  const wakes = useMemo(() => main && inserts?.length ? joinedWakes(entries) : NO_WAKES, [main, entries, !inserts?.length]);
  const heldFrom = roundStart != null && wakes.last != null ? Math.max(roundStart, wakes.last) : roundStart, anchored = decorations?.anchor;
  const cut = useMemo(() => cutAtWakes(whole, wakes.before, anchored), [whole, wakes, anchored]);
  const placed = useMemo(() => placeInserts(whole, inserts ?? NO_INSERTS, earlier, running, heldFrom, cut), [whole, inserts, earlier, running, heldFrom, cut]);
  useRailEnd(pathLinks.ref, placed.under);
  const { turns } = placed, models = useMemo(() => turnModels(turns, model ?? null), [turns, model]);
  // The main conversation is live while a reader shows it; a split while its agent runs.
  const arrival = useArrival(main || live, !!decorations?.restoring || paused, turns, inserts ?? NO_INSERTS);
  const turnIn = useSteady((id: string) => itemEnter(arrival, id));
  // The working line stays under what the room said: with the room's items under the newest turn, it is drawn after them in that turn's name.
  const statusBelow = !!decorations?.status && placed.below > 0;
  // The role calls' names and tasks come from the whole conversation: a stop or a wait names only a run id that an earlier call told.
  // A new reading that names the same runs keeps the one before, so a streamed piece does not redraw every turn that draws a role call.
  const ran = useRef(NO_RUNS);
  const runs = useMemo(() => (ran.current = keepRuns(ran.current, roleRuns(entries.flatMap(entry => entry.tool ? [entry.tool] : [])))), [entries]);
  const leads = main && role === undefined, idle = !live && !running, replies = useAnswers(entries, idle, leads);
  const asks = useAsks(entries, leads), newest = lastSaid(entries), plain = useMemo(() => plainNames(members), [members]);
  // How a round ended is told only while it is the latest: noted at once, but not while the records may be older than what is told of them (paused,
  // restoring). A "!" line that failed is told as the result's failure, and is none of the round above it.
  if (leads && newest && !paused && !decorations?.restoring) sawEnd(projectId, newest, { idle, unfinished: !!decorations?.unfinished && !ownerShell(entries.at(-1)!) });
  // The newest round is the one after your last message; earlier ones keep their words but speak more quietly.
  const last = grouped.at(-1);
  let latestUser = -1, latestAgent = -1;
  for (let index = turns.length - 1; index >= 0; index--) {
    if (turns[index].kind === 'user') { latestUser = index; break; }
    if (turns[index].kind === 'agent' && latestAgent < 0) latestAgent = index;
  }
  // A small card shows only the newest letter.
  const letter = turns.reduce<Turn | null>((found, turn) => turn.kind === 'notice' && turn.entry.letter ? turn : found, null);
  // For the scroll of the reader's conversation (useStickToBottom): the answer it ended on, '' while it works or where it ended on none; out of sight it says nothing.
  // opening: its records are still being read, so the last words may yet be followed by others.
  const opening = !!decorations?.restoring, ended = opening || idle && !decorations?.unfinished;
  const answer = !leads || !decorations?.frame || paused ? undefined : ended && newest?.role === 'assistant' && newest.text ? newest.id : '';
  // Every rail node, including pending messages, stays in one content container for spacing and scroll anchoring.
  return <div className="reading-content conversation-feed" data-agent={kind} data-answer={answer} data-opening={opening ? '' : undefined}
    style={decorations?.frame?.style} {...pathLinks} onClick={event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-copy-code]');
    const toggle = (event.target as Element).closest<HTMLButtonElement>('[data-code-source]');
    if (toggle) { const source = toggle.closest('.reading-code')!.classList.toggle('is-source'); toggle.textContent = t(source ? '预览' : '源码'); return; }
    if (button) {
      copyTold(button, button.closest('.reading-code')?.querySelector(':scope > pre')?.textContent || '', copied => {
        button.textContent = t(copied ? '已复制' : '复制');
        if (copied) button.dataset.copied = 'true'; else delete button.dataset.copied;
      }, onError);
      return;
    }
    const link = (event.target as Element).closest<HTMLAnchorElement>('.reading-markdown a');
    if (link) { event.preventDefault(); const href = link.getAttribute('data-reading-path') || link.getAttribute('href') || ''; if (href) void openReplyLink(projectId, href, copies, onOpenLink, onError); }
  }}>
    <FeedQuote.Provider value={quote}>
      {decorations?.frame?.before}
      {placed.interleave(arrival, turns.map((turn, index) => {
        if (turn.kind === 'user') return <UserTurnStep key={turn.entry.id} entry={turn.entry} lead={lead} members={members} latest={index === latestUser}
          enter={turnEnter(arrival, turn.entry.id)} projectId={projectId} onError={report} />;
        if (turn.kind === 'notice' && turn.entry.letter) return <LetterLine key={turn.entry.id} entry={turn.entry} letter={turn.entry.letter} newest={turn === letter}
          enter={turnEnter(arrival, turn.entry.id)} projectId={projectId} language={currentLanguage()} />;
        if (turn.kind === 'notice') return <NoticeLine key={turn.entry.id} entry={turn.entry} enter={turnEnter(arrival, turn.entry.id)} />;
        const spoke = models.get(turn.id) ?? null, speaker = speakerOf(speaking, spoke, cli), latest = index === latestAgent, tail = turn.blocks.at(-1) === last;
        const words = turn.blocks.filter(block => block.kind === 'message').at(-1), said = words && blockKey(words);
        // A new round drops the old result's parts at once, as the owner's message comes: kept until its first reply, they would leave then, under
        // the eyes of a reader waiting for it.
        return <AgentTurnView key={turn.id} turn={turn} agent={kind} who={speaker.name} detail={speaker.detail} model={spoke} projectId={projectId} main={main}
          latest={latest} round={latest ? decorations : null} anchor={latest ? decorations ? decorations.anchor : result?.anchor : undefined}
          liveTools={tail && (live || main)} growing={tail && live} paused={tail && paused} runs={drawsRoles(turn, main) ? runs : undefined}
          statusBelow={latest && statusBelow} lead={said ? replies.get(said) : undefined} cut={!!said && wasCut(projectId, said)} asks={said ? asks.get(said) : undefined}
          reader={decorations?.reader} pathOf={pathOf} plain={plain} enter={turnEnter(arrival, turn.id)} itemEnter={turnIn} onError={report} />;
      }), statusBelow && <TrailingStatus agent={kind} speaking={speaking} cli={cli} at={entries.at(-1)?.at}
        model={latestAgent >= 0 ? models.get((turns[latestAgent] as AgentTurn).id) ?? null : model ?? null} running={running}>{decorations!.status}</TrailingStatus>)}
      {children}
    </FeedQuote.Provider>
  </div>;
}
