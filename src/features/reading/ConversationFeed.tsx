import { createContext, Fragment, useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { CaretDown, CaretUp, Robot } from '@phosphor-icons/react';
import type { AgentActionBrief, ConversationEntry, GeneratedPicture } from '../../shared/types';
import type { AgentProvider } from '../../shared/agent-events';
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import { t } from '../../shared/i18n';
import { UserAvatar } from '../../shared/UserAvatar';
import { modelName } from '../../shared/model-name.ts';
import { routingNotice, type LeadRoutingNotice } from '../../shared/lead-routing-notices.ts';
import { recordedStep, roleLines, roleOf, roleRuns, type RoleRuns } from '../../shared/role-steps.ts';
import { useSeatNames } from '../../shared/useSeatNames.ts';
import { actionText, stepVerb } from '../agents/action-text';
import { showPopup } from '../files/file-popup.ts';
import { withoutDelivery } from '../home/delivery.ts';
import { Markdown } from './Markdown';
import { PathText } from './PathText';
import { useReadingPaths } from './useReadingPaths';
import { generatedCopies, openReplyLink, replyLinkPath } from './reply-links.ts';
import { pathTooltip } from './reading-paths';
import { UserMessage, type MessageEntry } from './PendingPromptEntries';
import { MessageCard } from './MessageMenu';
import { AgentMark, AgentTurnItem, stepTime, TimelineStep } from './Timeline';
import { groupSummary, ImageProgress, StepState } from './ResultCard';
import { latestResult, unconfirmed, writtenBy } from './result-round';
import { FileCards, previewable } from './FileCards';
import { replyFiles } from './reply-files';
import { blocks, conversationTurns } from './useVisibleTail';
import './reading.css';
import './reading-flow.css';

// The interactive reader supplies presentation slots; standalone feeds need no reader, terminal or composer.
// quote: the reader's 引用 action, offered in a message's right-click menu (disabled holds the reason it cannot be used now); a feed without it offers none.
export const ConversationDecorations = createContext<{
  start: number; status: ReactNode; running: boolean; anchor?: string; beforeResult: ReactNode; afterResult: ReactNode;
  notices?: ReadonlyMap<string, LeadRoutingNotice | null>;
  quote?: { disabled: string | null; pick: (who: string, text: string) => void };
  frame?: { ref: RefObject<HTMLDivElement | null>; style: CSSProperties; before: ReactNode };
} | null>(null);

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
// (features/generated-images), then shown as any generated picture is.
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

// A message card with the right-click menu (引用 / 复制, and 复制路径 on a reply's file link when pathOf is given). A message
// with words of its own can be quoted; one that was left out for size, or holds only a picture, has no menu.
function Message({ entry, text = entry.text, who, className, pathOf, onError, children }: { entry: ConversationEntry; text?: string; who: string; className: string; pathOf?: PathOf; onError: (message: string) => void; children: ReactNode }) {
  const quote = useContext(ConversationDecorations)?.quote;
  return <MessageCard id={entry.id} className={className} text={entry.omitted ? undefined : text} who={who} quote={quote} pathOf={pathOf} onError={onError}>{children}</MessageCard>;
}

// A reply card inside its agent's turn, with the local pictures, pages and videos it names shown under it
// (the agents are told they can show one this way: reading-note.cjs).
export function AssistantReply({ entry, agent, projectId, result = false, pathOf, onError }: {
  entry: ConversationEntry; agent: AgentProvider; projectId: string; result?: boolean; pathOf?: PathOf; onError: (message: string) => void;
}) {
  // The closing 【交付】 block is read by the homework card, not shown here; what is shown is also what 复制 and 引用 take.
  const shown = useMemo(() => withoutDelivery(entry.text || ''), [entry.text]);
  // File cards come from the whole reply: agents name their deliverables in the block's 结果.
  const named = useMemo(() => entry.text ? replyFiles(entry.text) : [], [entry.text]);
  const words = shown ? <Markdown text={entry.omitted ? t('此条对话过大，未在此显示。') : shown} /> : null;
  // The latest result shows its picture first with the words under it; anywhere else the words come first. A picture
  // waiting to be read back shows its button in place of the words that say so.
  const deferred = !entry.images?.[0] && entry.generated?.deferred;
  const picture = entry.generated && entry.images?.[0] ? <GeneratedImage src={entry.images[0]} picture={entry.generated} projectId={projectId} result={result} onError={onError}>{result && words}</GeneratedImage>
    : deferred ? <DeferredPicture picture={entry.generated!} projectId={projectId} result={result} onError={onError} /> : null;
  const name = adapterOf(agent)!.manifest.label;
  return <Message entry={entry} text={shown} who={name} className={`reading-assistant is-${agent}`} pathOf={pathOf} onError={onError}>
      {result && picture}{!(result && picture) && !deferred && words}
      {entry.generated && !picture && <GeneratedCopy picture={entry.generated} projectId={projectId} onError={onError} />}
      {named.length > 0 && <FileCards projectId={projectId} files={named} excludeImages={picture && entry.generated ? [entry.generated.path] : []} renderMarkdown={text => <Markdown text={text} />} onError={onError} quiet />}
      {!result && picture}</Message>;
}

// The native view hides what a tool printed: the step line stays, and a failed step keeps one short reason. A "!" line's card (shell:), a change's diff and the plan (native:) keep theirs.
const quietOutput = (entry: ConversationEntry) => !entry.id.startsWith('shell:') && !entry.id.startsWith('native:') && entry.tool?.kind !== 'edit';
const failureReason = (output: string) => { const line = output.split(/\r?\n/).find(row => row.trim())?.trim() || ''; return line.length > 140 ? `${line.slice(0, 139)}…` : line; };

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

function ToolGroup({ entries, live, projectId, runs, hideToolOutput = false, onError }: {
  entries: ConversationEntry[]; live: boolean; projectId: string; runs: RoleRuns; hideToolOutput?: boolean; onError: (message: string) => void;
}) {
  const running = entries.some(entry => !entry.tool?.done);
  const [open, setOpen] = useState(false);
  const failed = entries.filter(entry => entry.tool?.failed).length;
  const shown = open || (live && running);
  // A picture being generated: Codex reports no progress, so the wait is shown as such, with the time it has taken.
  const drawing = entries.find(entry => !entry.tool?.done && /image_?gen/i.test(`${entry.tool?.tool} ${entry.tool?.target}`));
  // The documents, pages and videos these steps finished writing, each once.
  const files = useMemo(() => writtenBy(entries).filter(previewable), [entries]);
  // The files its edits changed, by name, a few of them on the pill itself.
  const edited = useMemo(() => [...new Set(entries.flatMap(entry => entry.tool?.kind === 'edit' ? entry.tool.written?.length ? entry.tool.written : entry.tool.target.split('、') : []))]
    .map(file => file.split(/[\\/]/).pop() || file).filter(Boolean), [entries]);
  return <div data-reading-entry={entries[0]?.id} className={`reading-tools${running ? ' is-running' : ''}${shown ? ' is-open' : ''}${failed ? ' has-failed' : ''}`}>
    <button type="button" className="reading-tools-head" aria-expanded={shown} onClick={() => setOpen(!open)}>
      <StepState running={running} failed={failed > 0} unconfirmed={entries.some(entry => unconfirmed(entry.tool))} />
      <span>{groupSummary(entries)}</span>
      {failed > 0 && <em>{t('{count} 个失败', { count: failed })}</em>}
      {edited.slice(0, 3).map(file => <code key={file} className="reading-tools-file"><PathText text={file} literal /></code>)}
      {edited.length > 3 && <small className="reading-tools-more">+{edited.length - 3}</small>}
      {shown ? <CaretUp size={13} weight="bold" className="reading-tools-caret" /> : <CaretDown size={13} weight="bold" className="reading-tools-caret" />}
    </button>
    {shown && <ul className="reading-tools-tree">{entries.flatMap(entry => {
      // A role call reads as what its role does, a line for each role a wait returned; the JSON it returned is never shown, a failure keeps one reason.
      const tool = entry.tool!, role = !!roleOf(tool), quiet = role || hideToolOutput && quietOutput(entry);
      const output = quiet ? '' : tool.output || '', reason = quiet && tool.failed ? failureReason(tool.output || '') : '';
      const step = (key: string, head: ReactNode) => <li key={key} className={`${tool.done ? '' : 'is-running'} ${tool.failed ? 'is-failed' : ''} reading-tool-${tool.kind}${role ? ' is-role' : ''}`}>
        <StepState running={!tool.done} failed={tool.failed} unconfirmed={unconfirmed(tool)} filled />
        {head}{tool.detail && <small title={tool.detail}><PathText text={tool.detail} /></small>}
        {reason && <small className="reading-tool-reason" title={reason}>{reason}</small>}
        {output && <pre className="reading-tool-output">{output}</pre>}
      </li>;
      return role ? <RoleLines key={entry.id} tool={tool} projectId={projectId} runs={runs}>{(line, index) => step(`${entry.id}:${index}`, <b title={line}>{line}</b>)}</RoleLines>
        : [step(entry.id, <><b>{stepVerb(tool)}</b><code title={tool.target}><PathText text={tool.target} literal={tool.kind === 'read' || tool.kind === 'edit'} /></code></>)];
    })}</ul>}
    {drawing && <ImageProgress step={drawing.id} />}
    {files.length > 0 && <FileCards projectId={projectId} files={files} renderMarkdown={text => <Markdown text={text} />} onError={onError} />}
  </div>;
}

export function ConversationFeed({ entries, agent: kind, projectId, live, hideToolOutput = false, onError, onOpenLink, children }: {
  entries: ConversationEntry[]; agent: AgentProvider; projectId: string; live: boolean; hideToolOutput?: boolean;
  onError: (message: string) => void; onOpenLink?: (target: string) => void; children?: ReactNode;
}) {
  const decorations = useContext(ConversationDecorations);
  const pathLinks = useReadingPaths(projectId, onError, decorations?.frame?.ref);
  const grouped = useMemo(() => blocks(entries), [entries]);
  const turns = useMemo(() => conversationTurns(grouped, decorations?.start ?? 0, decorations?.notices), [grouped, decorations?.start, decorations?.notices]);
  const result = useMemo(() => decorations ? null : latestResult(entries, { idle: !live, interrupted: false }), [entries, live, decorations]);
  const copies = useMemo(() => generatedCopies(entries), [entries]);
  const pathOf = useMemo(() => (target: string) => replyLinkPath(projectId, target, copies), [projectId, copies]);
  const agent = adapterOf(kind)!.manifest.label;
  // The role calls' names and tasks come from the whole conversation: a stop or a wait names only a run id that an earlier call told.
  const runs = useMemo(() => roleRuns(entries.flatMap(entry => entry.tool ? [entry.tool] : [])), [entries]);
  // The newest round is the one after your last message; earlier ones keep their words but speak more quietly.
  let latestUser = -1, latestAgent = -1;
  for (let index = turns.length - 1; index >= 0; index--) {
    if (turns[index].kind === 'user') { latestUser = index; break; }
    if (turns[index].kind === 'agent' && latestAgent < 0) latestAgent = index;
  }
  // Every rail node, including pending messages, stays in one content container for spacing and scroll anchoring.
  return <div className="reading-content conversation-feed" data-agent={kind} style={decorations?.frame?.style} {...pathLinks} onClick={event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-copy-code]');
    const toggle = (event.target as Element).closest<HTMLButtonElement>('[data-code-source]');
    if (toggle) { const source = toggle.closest('.reading-code')!.classList.toggle('is-source'); toggle.textContent = t(source ? '预览' : '源码'); return; }
    if (button) { const code = button.closest('.reading-code')?.querySelector(':scope > pre')?.textContent || ''; void window.agentrix.copy(code).then(result => { if (result.ok) { button.textContent = t('已复制'); setTimeout(() => { button.textContent = t('复制'); }, 1400); } else onError(result.error); }); return; }
    const link = (event.target as Element).closest<HTMLAnchorElement>('.reading-markdown a');
    if (link) { event.preventDefault(); const href = link.getAttribute('data-reading-path') || link.getAttribute('href') || ''; if (href) void openReplyLink(projectId, href, copies, onOpenLink, onError); }
  }}>
      {decorations?.frame?.before}
      {turns.map((turn, index) => {
        if (turn.kind === 'routing') return <p key={turn.id} data-reading-entry={turn.id} className="reading-status reading-routing-notice">{routingNotice(turn.notice, t)}</p>;
        if (turn.kind === 'user') {
          const sender = turn.entry.sender, planner = sender?.kind === 'planner';
          const identified = planner && sender.agent && sender.model;
          const who = identified ? modelName(sender.model!) : planner ? t('主模型') : t('你');
          const mark = planner ? identified ? <AgentMark agent={sender.agent!} /> : <Robot size={18} /> : <UserAvatar />;
          return <TimelineStep key={turn.entry.id} at={turn.entry.at} kind="user" who={who} latest={index === latestUser} mark={mark}>
            <Message entry={turn.entry} who={who} className={`reading-user${turn.entry.answer ? ' is-answer' : ''}`} onError={onError}>
              {turn.entry.answer && <span className="reading-user-label">{planner ? t('{name} 回答了它的问题', { name: who }) : t('你回答了它的问题')}</span>}<UserMessage text={turn.entry.text || ''} images={turn.entry.images} imagesOmitted={(turn.entry as MessageEntry).imagesOmitted} rendered={planner} /></Message>
          </TimelineStep>;
        }
        const liveStatus = index === latestAgent ? decorations?.status : null;
        const tools = turn.blocks.flatMap(block => block.kind === 'tools' ? block.entries : []);
        const state = liveStatus && decorations?.running || tools.some(entry => !entry.tool?.done) ? 'running' : tools.some(entry => entry.tool?.failed) ? 'failed' : null;
        let shownTime = stepTime(turn.at);
        return <TimelineStep key={turn.id} at={turn.at} kind="agent" agent={kind} who={agent} state={state} latest={index === latestAgent} mark={<AgentMark agent={kind} />}>
          <div className="reading-turn">
            {turn.blocks.map(block => {
              const at = block.kind === 'tools' ? block.entries[0]?.at : block.entry.at, time = stepTime(at), showTime = time !== shownTime;
              shownTime = time;
              if (block.kind === 'tools') {
                const state = block.entries.some(entry => !entry.tool?.done) ? 'running' : block.entries.some(entry => entry.tool?.failed) ? 'failed' : null;
                return <Fragment key={block.id}>
                  <AgentTurnItem at={at} showTime={showTime} kind="tools" state={state}>
                    <ToolGroup entries={block.entries} live={block === grouped.at(-1) && (live || decorations !== null)} projectId={projectId} runs={runs} hideToolOutput={hideToolOutput} onError={onError} />
                  </AgentTurnItem>
                  {index === latestAgent && block.entries.some(entry => entry.id === decorations?.anchor) && <div className="result-block">{decorations?.beforeResult}{decorations?.afterResult}</div>}
                </Fragment>;
              }
              const holdsResult = index === latestAgent && block.entry.id === (decorations ? decorations.anchor : result?.anchor);
              // The status row says when the round ended: the result's own entry needs no stamp of its own.
              return <AgentTurnItem key={block.entry.id} at={at} showTime={showTime && !holdsResult} kind="message">
                {holdsResult && decorations?.beforeResult}
                <AssistantReply entry={block.entry} agent={kind} projectId={projectId} result={holdsResult} pathOf={pathOf} onError={onError} />
                {holdsResult && decorations?.afterResult}
              </AgentTurnItem>;
            })}
            {liveStatus}
          </div>
        </TimelineStep>;
      })}
      {children}
  </div>;
}
