import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowClockwise, ArrowCounterClockwise, Check, GitDiff as GitDiffIcon, GitMerge, PencilSimple, SpinnerGap, ChatsCircle, X, type Icon } from '@phosphor-icons/react';
import type { GitHunk, Result } from '../../shared/types';
import { t } from '../../shared/i18n';
import { useSlow } from '../../shared/useSlow';
import { nextPoll } from '../files/explorer-poll.ts';
import { checkInFront, FOLLOW_MS } from '../files/file-follow.ts';
import { decidedHunks, fileDiff, newFileModes, type FileDiff, type GitDiffMode } from './git-diff';
import { resolveConflicted, type ConflictChange, type ConflictStep } from './conflicts.ts';
import { gitMark, isNestedRepository, type ReadStatus } from './git-status';
import { shownText, wordMarks, type Span } from './word-marks.ts';

// conflict: the file's entry while a merge left it in conflict, when Git compares it with nothing. remote: on a server.
type Shown = { diff: FileDiff; mode: GitDiffMode; missing?: boolean; conflict?: ConflictChange; remote?: boolean };
// A diff is drawn this many lines at a time across its hunks, so a huge file never mounts all its rows at once.
const LINE_PAGE = 2000;
// Whether the file is gone from disk, so there is nothing to open. Lines added outside the index are on disk; a deletion, a staged change and no change at all
// do not say. A disk that cannot be asked counts as having the file.
async function isMissing(projectId: string, filePath: string, { diff, mode }: Shown) {
  if (mode !== 'staged' && diff.added) return false;
  const found = await window.agentrix.fileState?.(projectId, filePath, '').catch(() => null);
  return !!found?.ok && found.value.state === 'missing';
}
async function readChanges(projectId: string, filePath: string, mode: GitDiffMode, opening: boolean) {
  const read = (actual: GitDiffMode) => window.agentrix.gitDiff(projectId, filePath, { staged: actual === 'staged', untracked: actual === 'untracked' });
  // Main reads a file as new only while git lists it as untracked, so one that opens with changes needs no status. After a step the status goes first.
  if (mode === 'untracked' && opening) {
    const result = await read(mode), diff = result.ok ? fileDiff(result.value, filePath) : null;
    if (diff?.patch) return { ok: true as const, value: { diff, mode } as Shown };
  }
  const status = mode === 'untracked' ? await window.agentrix.gitStatus(projectId) : null;
  // A list that cannot be read (too long for the main process) says no more of this file than a cut-off one.
  // Keeping only the deletion of a type change takes the file out of the index: what is on disk is then a new file.
  const modes = status ? newFileModes(status.ok ? status.value : { files: [], truncated: true }, filePath) : mode === 'worktree' ? [mode, 'untracked' as const] : [mode];
  let value: Shown | null = null;
  for (const actual of modes) {
    const result = await read(actual);
    if (!result.ok) return result;
    const diff = fileDiff(result.value, filePath);
    value = { diff, mode: diff.patch || status ? actual : mode };
    if (diff.patch) break;
  }
  if (value && !value.diff.patch) {
    const known = status ?? await window.agentrix.gitStatus(projectId), list: ReadStatus | null = known.ok ? known.value : null;
    const conflict = list?.files.find(file => file.path === filePath && file.conflict);
    if (conflict) value = { ...value, conflict, remote: !!list?.remote };
  }
  return { ok: true as const, value: value && { ...value, missing: await isMissing(projectId, filePath, value) } };
}

// A step's buttons are disabled until the read after it is in, and the browser drops the focus of a disabled button on the page. So the bar of its block (the
// file's head for a step on the whole file) holds the focus meanwhile. Then the same button of the block now in that place has it, else that of the nearest
// block before, else the file's head. A focus that went elsewhere meanwhile stays there. Buttons are found by data-step, which is their step's name.
function useStepFocus(pending: string) {
  const view = useRef<HTMLElement>(null), head = useRef<HTMLSpanElement>(null), held = useRef<{ step: string; by: HTMLElement | null } | null>(null);
  const hold = (step: string) => {
    const button = view.current?.querySelector<HTMLElement>(`[data-step="${step}"]:focus`);
    if (!button) return;
    held.current = { step, by: button.closest<HTMLElement>('.git-hunk-bar') ?? head.current };
    held.current.by?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (pending || !held.current) return;
    const { step, by } = held.current, at = document.activeElement; held.current = null;
    if (at && at !== by && at !== document.body) return;
    const [kind, index] = step.split(':'), find = (name: string) => view.current?.querySelector<HTMLElement>(`[data-step="${name}"]:enabled`);
    let next = find(step);
    for (let before = Number(index) - 1; !next && before >= 0; before--) next = find(`${kind}:${before}`);
    (next ?? head.current)?.focus();
  }, [pending]);
  // Enter held down would press the next button as soon as the focus is there, and Space would scroll the changes while no button has the focus.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' ? event.repeat : event.key === ' ' && pending && !(event.target as HTMLElement).closest('button')) event.preventDefault();
  };
  return { view, head, hold, onKeyDown };
}

// One changed file from the Git sidebar, shown as git shows it: the lines that went away in red, the lines
// that came in green, numbered on both sides. Each hunk is decided on its own: kept (staged, so it leaves the
// working-tree list) or put back the way it was. A staged hunk can be taken out of the index again.
// mode is the list the file was opened from; what is drawn follows the state git reports at each read.
export function GitDiffView({ projectId, filePath, mode, onClose, onOpenFile, onError, onChanged }: {
  projectId: string; filePath: string; mode: GitDiffMode;
  onClose: () => void; onOpenFile: () => void; onError: (message: string) => void; onChanged: () => void;
}) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true), slow = useSlow(loading);
  // The step on its way, marked on its button from the click until the read after it is in (or it was refused or failed): it never looks done before it is.
  const [pending, setPending] = useState(''), focus = useStepFocus(pending);
  const [revision, setRevision] = useState(0);
  const [limit, setLimit] = useState(LINE_PAGE);
  useEffect(() => { setLimit(LINE_PAGE); }, [projectId, filePath, mode]);
  useEffect(() => {
    let active = true; setLoading(true);
    readChanges(projectId, filePath, mode, !revision).then(result => {
      if (!active) return;
      if (result.ok) { setShown(result.value); setError(''); } else { setShown(null); setError(result.error); }
    }).catch(err => { if (active) { setShown(null); setError(String(err)); } }).finally(() => { if (active) { setLoading(false); setPending(''); } });
    return () => { active = false; };
  }, [projectId, filePath, mode, revision]);
  const diff = shown?.diff, current = shown?.mode || mode;
  const staged = current === 'staged', untracked = current === 'untracked';
  // Until the next read is in, the hunks drawn are those of the state before it.
  const waiting = !!pending || loading;
  // The file goes on changing under an open view (a role at work, a step taken elsewhere): it is read again while the window is in front, more slowly while
  // nothing changes or where reading is slow, as the explorer reads the Git status. A step, its question included, keeps the hunks it was taken on.
  const held = useRef({ shown, waiting }); held.current = { shown, waiting };
  useEffect(() => {
    let quiet = 0;
    return checkInFront(async () => {
      const base = held.current;
      if (base.waiting || !base.shown) return FOLLOW_MS;
      const started = Date.now(), result = await readChanges(projectId, filePath, mode, true), next = result.ok ? result.value : null;
      const changed = !!next && (next.mode !== base.shown.mode || next.diff.patch !== base.shown.diff.patch || !!next.missing !== !!base.shown.missing
        || !!next.conflict !== !!base.shown.conflict || !!next.conflict?.missing !== !!base.shown.conflict?.missing);
      quiet = changed ? 0 : quiet + 1;
      if (changed && !held.current.waiting && held.current.shown === base.shown) setShown(next);
      return Math.max(nextPoll(quiet), Math.min(60_000, 10 * (Date.now() - started)));
    });
  }, [projectId, filePath, mode]);

  // Applies one hunk's patch (or the whole file's) and shows what is left. outdated: the file had moved on, so nothing was applied and it is shown as it is now.
  const settle = useCallback((result: Result<{ applied: boolean; outdated?: boolean }>) => {
    if (!result.ok) { onError(result.error); return false; }
    const { applied, outdated } = result.value;
    if (outdated) onError(t('文件刚才变了，已重新读取。'));
    if (!applied && !outdated) return false;
    onChanged(); setRevision(value => value + 1);
    return true;
  }, [onChanged, onError]);
  const binary = !!diff?.binary;
  const apply = async (patch: string, step: { reverse?: boolean; cached?: boolean }) => {
    const options = { path: filePath, ...(binary && { binary }), ...step };
    return settle(await window.agentrix.gitApply(projectId, patch, options));
  };
  // step: which button this is. It resolves to whether the file is read again; that read clears the mark then.
  const run = async (step: string, act: () => Promise<boolean>) => {
    focus.hold(step); setPending(step);
    let applied = false;
    try { applied = await act(); } catch (err) { onError(String(err)); }
    if (!applied) setPending(now => now === step ? '' : now);
  };
  const keep = (step: string, patch: string) => run(step, () => apply(patch, staged ? { reverse: true, cached: true } : { cached: true }));
  // A file new to Git, also one it was told of: a line of content never starts without its mark, so this is the patch's own head.
  const created = untracked || /^new file mode /m.test(diff?.patch || '') && !(binary && /^deleted file mode /m.test(diff?.patch || ''));
  const revert = (step: string, patch: string, count: number) => run(step, async () => {
    const confirmed = await window.agentrix.confirmGitRevert(projectId, filePath, binary ? 0 : count, created);
    if (!confirmed.ok) onError(confirmed.error);
    return confirmed.ok && confirmed.value && apply(patch, { reverse: true });
  });
  const resolve = (step: ConflictStep) => run('resolve', async () => settle(await resolveConflicted(projectId, filePath, step)));
  const keepLabel = staged ? t('取消暂存') : t('保留');
  const keepTitle = staged ? t('把这处修改移出暂存区，回到工作区更改') : untracked ? t('采用这个新文件：加入暂存区') : t('采用这处修改：加入暂存区，准备提交');
  const revertTitle = created ? t('不要这个新文件：从磁盘删除')
    : binary ? t('不要这处修改：把这个文件恢复成修改前的样子') : t('不要这处修改：把这些行恢复成修改前的样子');
  const name = filePath.split('/').filter(Boolean).at(-1), nested = isNestedRepository(filePath), renamed = diff?.originalPath;
  const inFolders = (path: string) => path.split('/').filter(Boolean).join('  /  ');
  const hunks = diff ? decidedHunks(diff) : [], conflict = shown?.conflict, submodule = diff?.submodule;
  // Git moves nothing inside a submodule, so there is no 还原; 保留 records the commit it stands on, where that is another one.
  // A server takes no step for a binary file.
  const fixed = binary && !!diff?.remote, keeps = !fixed && (staged || !submodule || submodule.moved), reverts = !fixed && !staged && !submodule;
  // The lines before each hunk: a hunk is drawn when it starts within the limit, cut at it.
  const before: number[] = [];
  let total = 0;
  for (const hunk of hunks) { before.push(total); total += hunk.lines.length; }

  // A renamed file is decided as a whole, so its two names stay together; the last hunk of a cut comparison lacks its end.
  const partial = (index: number) => !!renamed || !!diff?.truncated && index === hunks.length - 1;

  let body;
  if (loading && !diff && (slow || !error)) body = <div className="file-preview-message">{slow && <><SpinnerGap size={20} className="loading-spinner" />{t('正在读取更改…')}</>}</div>;
  else if (nested) body = <div className="file-preview-message" role="status"><GitDiffIcon size={28} /><p>{t('这是一个单独的 Git 仓库，它的更改要在它自己的文件夹里查看。')}</p></div>;
  else if (error) body = <div className="file-preview-message" role="status"><GitDiffIcon size={28} /><p>{error}</p><button className="button secondary small" onClick={() => setRevision(value => value + 1)}>{t('重试')}</button></div>;
  else if (conflict) body = <ConflictNote conflict={conflict} remote={shown?.remote} waiting={waiting} pending={pending === 'resolve'}
    onOpenFile={onOpenFile} onResolve={step => void resolve(step)} />;
  else if (!hunks.length) body = <div className="file-preview-message" role="status"><Check size={28} /><p>{staged ? t('这个文件没有已暂存的更改了。') : t('这个文件没有待处理的更改了。')}</p><button className="button secondary small" onClick={onClose}>{t('返回对话')}</button></div>;
  else body = <div className="git-diff-body" role="list" aria-label={t('文件更改')}>
    {!diff?.text && <p className="git-diff-note" role="status">{t('这个文件不是 UTF-8 文本，只能查看，不能逐块保留或还原。')}</p>}
    {fixed && <p className="git-diff-note" role="status">{t('服务器项目不能在这里处理二进制文件，请在服务器的终端里用 git 处理。')}</p>}
    {diff?.truncated && <p className="git-diff-note" role="status">{t('更改太长，只显示了前面一部分；最后一处不完整，不能在这里处理。')}</p>}
    {submodule && !staged && <p className="git-diff-note" role="status">{!submodule.moved
      ? t('这是子模块（单独的 Git 仓库），改动在它里面还没有提交，只能到它自己的文件夹里保留或还原。')
      : submodule.dirty ? t('这是子模块（单独的 Git 仓库），“保留”只记下它现在的提交；里面没提交的改动和还原，都要到它自己的文件夹里处理。')
        : t('这是子模块（单独的 Git 仓库），“保留”会记下它现在的提交；还原要到它自己的文件夹里做。')}</p>}
    {hunks.map((hunk, index) => (before[index] < limit || total <= limit) && <HunkView key={`${hunk.header}:${index}`} hunk={hunk} index={index} shown={limit - before[index]} binary={binary}
      disabled={waiting || !diff?.text} pending={pending.endsWith(`:${index}`) ? pending.split(':')[0] : ''} keepLabel={keepLabel} keepTitle={keepTitle} revertTitle={revertTitle}
      onKeep={!keeps || partial(index) ? undefined : () => void keep(`keep:${index}`, hunk.patch)}
      onRevert={!reverts || partial(index) ? undefined : () => void revert(`revert:${index}`, hunk.patch, 1)} />)}
    {total > limit && <button type="button" className="tree-load-more" onClick={() => setLimit(value => value + LINE_PAGE)}>{t('加载更多（{shown} / {total}）', { shown: limit, total })}</button>}
  </div>;

  return <section ref={focus.view} onKeyDown={focus.onKeyDown} className="file-preview git-diff-view" aria-label={t('文件更改')}>
    <div className="file-tabs"><button className="terminal-tab" onClick={onClose}><ChatsCircle size={16} />{t('返回对话')}</button>
      <div className="selected-file-tab"><GitDiffIcon size={16} /><span>{name}</span><button className="icon-button" title={t('关闭更改视图')} aria-label={t('关闭更改视图')} onClick={onClose}><X size={16} /></button></div>
      <span className="preview-readonly" role="status">{conflict ? t('存在冲突') : submodule ? t('子模块') : binary ? t('文件更改') : t('更改 · 逐块保留或还原')}</span></div>
    <div className="file-preview-toolbar"><span ref={focus.head} tabIndex={-1}
      title={renamed ? `${renamed} → ${filePath}` : filePath}>{renamed ? `${inFolders(renamed)}  →  ` : ''}{inFolders(filePath)}</span><div>
      <span className="git-diff-summary">{nested ? t('单独的 Git 仓库') : conflict ? t('合并冲突') : staged ? t('已暂存') : untracked ? t('新文件') : t('工作区更改')}
        {renamed ? ` · ${t('已重命名')}` : ''}{diff && !nested && !conflict && !binary ? ` · +${diff.added} −${diff.removed}` : ''}</span>
      {(hunks.length > 1 || !!renamed && !!hunks.length) && diff?.text && !diff.truncated && <>
        {keeps && <button data-step="keep:all" className="preview-option editor-action" disabled={waiting} aria-busy={pending === 'keep:all'} title={keepTitle}
          onClick={() => void keep('keep:all', diff.patch)}><StepIcon busy={pending === 'keep:all'} icon={Check} />{staged ? t('全部取消暂存') : t('全部保留')}</button>}
        {reverts && <button data-step="revert:all" className="preview-option editor-action git-revert" disabled={waiting} aria-busy={pending === 'revert:all'} title={revertTitle}
          onClick={() => void revert('revert:all', diff.patch, hunks.length)}><StepIcon busy={pending === 'revert:all'} icon={ArrowCounterClockwise} />{t('全部还原')}</button>}
      </>}
      {!nested && !submodule && !conflict && !shown?.missing && <button className="preview-option editor-action" onClick={onOpenFile}><PencilSimple size={16} />{t('打开文件')}</button>}
      <button className="icon-button" disabled={!!pending} title={t('刷新更改')} aria-label={t('刷新更改')} onClick={() => setRevision(value => value + 1)}>
        <ArrowClockwise size={16} className={loading ? 'loading-spinner' : undefined} /></button>
    </div></div>
    {body}
    <div className="file-preview-footer"><span>{hunks.length ? t('{count} 处更改', { count: hunks.length }) : ''}</span>
      <span>{nested || conflict || fixed || submodule && !staged ? '' : staged ? t('取消暂存后，更改回到工作区列表') : t('保留会把修改加入暂存区；还原会丢弃修改')}</span></div>
  </section>;
}

// A file a merge left in conflict that has no changes to draw: why, and the way out that is open for it. The merge itself stays the owner's.
function ConflictNote({ conflict, remote, waiting, pending, onOpenFile, onResolve }: {
  conflict: ConflictChange; remote?: boolean; waiting: boolean; pending: boolean; onOpenFile: () => void; onResolve: (step: ConflictStep) => void;
}) {
  const { missing, submodule } = conflict, step = missing ? 'remove' : 'add';
  return <div className="file-preview-message git-conflict-note" role="status"><GitMerge size={28} />
    <p>{missing ? conflict.index + conflict.worktree === 'DD' ? t('合并的两边都删除或改名了这个文件，所以磁盘上已经没有它；确认删除后，这处冲突就解决了。')
      : t('这个文件有合并冲突，但已经不在磁盘上；不要它就确认删除，还要它就先把文件放回来。')
      : submodule ? t('两边把这个子模块指向了不同的提交；先在它自己的文件夹里切到要用的提交，再标为已解决。')
        : t('这个文件有合并冲突；打开它选好内容并保存，再标为已解决。')}</p>
    {remote ? <p>{t('服务器项目不能在这里处理合并冲突，请在服务器的终端里用 git add 或 git rm 标记。')}</p>
      : <button type="button" data-step="resolve" className="button secondary small" disabled={waiting} aria-busy={pending}
        title={t('之后仍由你自己提交或继续')} onClick={() => onResolve(step)}>
        <StepIcon busy={pending} icon={Check} />{missing ? t('确认删除') : t('标为已解决')}</button>}
    {!missing && !submodule && <button type="button" className="button secondary small" onClick={onOpenFile}>{t('打开文件')}</button>}
  </div>;
}

// A step's own icon, or a turning mark in its place and size while the step is on its way.
function StepIcon({ busy, icon: Icon }: { busy: boolean; icon: Icon }) {
  return busy ? <SpinnerGap size={16} className="loading-spinner" /> : <Icon size={16} />;
}

// A line's text with the words that changed in it on a deeper fill.
function markedText(text: string, marks: Span[] = []) {
  let at = 0;
  const parts = marks.flatMap(([from, to]) => { const before = text.slice(at, from); at = to; return [before, <span key={from} className="git-word">{text.slice(from, to)}</span>]; });
  return marks.length ? [...parts, text.slice(at)] : text;
}

// The lines stand in blocks of this many, which the browser skips away from the view (git.css).
const BLOCK_LINES = 20;
function lineBlocks(rows: ReactNode[]) {
  return Array.from({ length: Math.ceil(rows.length / BLOCK_LINES) }, (_, at) => rows.slice(at * BLOCK_LINES, (at + 1) * BLOCK_LINES))
    .map((block, at) => <div key={at} className="git-block" style={{ '--rows': block.length } as CSSProperties}>{block}</div>);
}

// The widest line, by columns: a tab is two at most, a Chinese character or another wide one a little under two.
const columns = (text: string) => text.length + (text.match(/\t/g)?.length ?? 0) + .75 * (text.match(/[\u2e80-\ud7ff\uf900-\uffdc]/g)?.length ?? 0);
function widestText(hunk: GitHunk, shown: number) {
  let widest = '', most = 0;
  for (const line of hunk.lines.slice(0, shown)) {
    const text = shownText(line.text), size = columns(text);
    if (size > most) { widest = text; most = size; }
  }
  return widest;
}

function hunkRows(hunk: GitHunk, shown: number, noNewline: string) {
  const marks = wordMarks(hunk.lines, shown);
  let oldLine = hunk.oldStart, newLine = hunk.newStart;
  return hunk.lines.slice(0, shown).map((line, at) => {
    if (line.type === '\\') return <div key={at} className="git-line git-line-note"><span /><span /><span /><pre>{noNewline}</pre></div>;
    const numbers = [line.type === '+' ? '' : String(oldLine++), line.type === '-' ? '' : String(newLine++)];
    return <div key={at} className={`git-line ${line.type === '+' ? 'git-line-added' : line.type === '-' ? 'git-line-removed' : ''}`}>
      <span>{numbers[0]}</span><span>{numbers[1]}</span><span aria-hidden="true">{line.type.trim()}</span><pre>{markedText(shownText(line.text), marks.get(at))}</pre>
    </div>;
  });
}

// shown: how many of its lines are drawn (a huge diff is drawn in parts). binary: a binary file's whole change, without lines. pending: its own step on its way ('keep', 'revert' or none).
function HunkView({ hunk, index, shown, binary, disabled, pending, keepLabel, keepTitle, revertTitle, onKeep, onRevert }: {
  hunk: GitHunk; index: number; shown: number; binary: boolean; disabled: boolean; pending: string; keepLabel: string; keepTitle: string; revertTitle: string;
  onKeep?: () => void; onRevert?: () => void;
}) {
  // A staged hunk has no 还原: reversing its patch would rewrite the working tree, not the index (as 全部还原 above).
  let removed = 0, added = 0;
  for (const line of hunk.lines) {
    if (line.type === '-') removed++;
    else if (line.type === '+') added++;
  }
  const title = t('第 {n} 处', { n: index + 1 }), noNewline = t('（文件末尾没有换行）');
  // The rows keep their elements while a step is on its way, so a press redraws the bar and none of up to 2000 lines.
  const rows = useMemo(() => lineBlocks(hunkRows(hunk, shown, noNewline)), [hunk, shown, noNewline]);
  const widest = useMemo(() => widestText(hunk, shown), [hunk, shown]);
  // A hunk without lines is the whole file's change, headed by git's "new file mode", "deleted file mode", "similarity index" (a rename) or "old mode",
  // or by our "type changed".
  const whole = hunk.header.startsWith('new') ? 'A' : hunk.header.startsWith('deleted') ? 'D' : hunk.header.startsWith('similarity') ? 'R'
    : hunk.header.startsWith('type') ? 'T' : 'M';
  const place = hunk.lines.length ? t('原第 {line} 行起', { line: hunk.oldStart }) : t(gitMark(whole).title);
  return <div className="git-hunk" role="listitem" aria-label={t('第 {n} 处更改', { n: index + 1 })}>
    <div className="git-hunk-bar" tabIndex={-1}>
      <span title={hunk.header}>{title} · {place}{!binary && <> · <b className="git-added">+{added}</b> <b className="git-deleted">−{removed}</b></>}</span>
      {onKeep && <button type="button" data-step={`keep:${index}`} className="git-hunk-action git-keep" disabled={disabled} aria-busy={pending === 'keep'} title={keepTitle}
        aria-label={`${keepLabel} ${title}`} onClick={onKeep}><StepIcon busy={pending === 'keep'} icon={Check} />{keepLabel}</button>}
      {onRevert && <button type="button" data-step={`revert:${index}`} className="git-hunk-action git-revert" disabled={disabled} aria-busy={pending === 'revert'} title={revertTitle}
        aria-label={`${t('还原')} ${title}`} onClick={onRevert}><StepIcon busy={pending === 'revert'} icon={ArrowCounterClockwise} />{t('还原')}</button>}
    </div>
    {binary ? <p className="git-diff-note">{t('二进制文件，无法按行显示更改。')}</p> : hunk.lines.length || whole !== 'R' ? <div className="git-hunk-lines" data-widest={widest}>{rows}</div>
      : <p className="git-diff-note">{t('只改了文件名或位置，内容没有变化。')}</p>}
  </div>;
}
