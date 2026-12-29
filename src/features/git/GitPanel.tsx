import { useEffect, useMemo, useState } from 'react';
import { ArrowClockwise, CaretDown, CaretRight, GitBranch, SpinnerGap } from '@phosphor-icons/react';
import type { GitChange, GitCommit, GitCommitFiles, GitHistory, GitStatus, Result } from '../../shared/types';
import { commitGraph, gitMark, isNestedRepository, totalText, type ReadTotal } from './git-status';
import './git.css';
import { currentLanguage, t } from '../../shared/i18n';

export function GitBadge({ code }: { code: string }) {
  const mark = gitMark(code);
  return <span className={`git-badge git-${mark.tone}`} title={t(mark.title)} aria-hidden="true">{mark.label}</span>;
}
// The file's name first, its folder after it: the folder is what is cut where both do not fit. A folder's own path ends with a slash.
function FilePath({ path }: { path: string }) {
  const cut = path.lastIndexOf('/', path.length - 2) + 1;
  return <span className="git-file-path"><span className="git-file-name">{path.slice(cut)}</span>{cut > 0 && <span className="git-file-dir">{path.slice(0, cut - 1)}</span>}</span>;
}
// In the interface's language, whatever the system's is.
const commitTime = (date: string) => new Date(date).toLocaleString(currentLanguage() === 'en' ? 'en-US' : 'zh-CN');
export type GitOpenMode = 'worktree' | 'staged' | 'untracked' | 'file';
// A changed file opens as its changes (hunks to keep or revert); a conflicted file opens in the editor.
function ChangeGroup({ title, files, staged, onOpen }: { title: string; files: GitChange[]; staged?: boolean; onOpen: (path: string, mode: GitOpenMode) => void }) {
  const [limit, setLimit] = useState(100);
  if (!files.length) return null;
  return <details className="git-change-group" open><summary>{title}<span>{files.length}</span></summary>
    {files.slice(0, limit).map(file => {
      const code = file.conflict ? 'U' : file.untracked ? '?' : staged ? file.index : file.worktree;
      const word = t(file.untracked && isNestedRepository(file.path) ? '单独的 Git 仓库' : gitMark(code).title), deleted = code === 'D' || !file.conflict && file.worktree === 'D' || file.index + file.worktree === 'DD';
      return <button type="button" className={`git-file ${deleted ? 'git-file-deleted' : ''}`} key={`${file.path}:${file.index}:${file.worktree}`}
        title={`${file.path} · ${word}${file.originalPath ? `\n${file.originalPath} → ${file.path}` : ''}`}
        aria-label={`${word} ${file.path}`} onClick={() => onOpen(file.path, file.conflict ? 'file' : staged ? 'staged' : file.untracked ? 'untracked' : 'worktree')}>
        <FilePath path={file.path} /><GitBadge code={code} />
      </button>;
    })}
    {files.length > limit && <button className="tree-load-more" onClick={() => setLimit(value => value + 100)}>{t('加载更多更改（{shown} / {total}）', { shown: limit, total: files.length })}</button>}
  </details>;
}
function CommitDetails({ projectId, commit }: { projectId: string; commit: GitCommit }) {
  const [data, setData] = useState<(GitCommitFiles & ReadTotal) | null>(null), [error, setError] = useState('');
  const [limit, setLimit] = useState(100);
  useEffect(() => {
    let active = true;
    window.agentrix.gitFiles(projectId, commit.hash).then(result => {
      if (!active) return;
      if (result.ok) setData(result.value); else setError(result.error);
    }).catch(error => { if (active) setError(String(error)); });
    return () => { active = false; };
  }, [projectId, commit.hash]);
  return <div className="git-commit-detail" aria-label={t('提交 {hash} 的文件', { hash: commit.hash.slice(0, 8) })}>
    <div className="git-commit-hash" title={commit.hash}>{commit.hash}</div>
    {commit.parents.length > 1 && <p>{t('合并提交 · 相对第一父提交')}</p>}
    {error ? <p className="git-error" role="status">{error}</p> : !data ? <p>{t('正在读取文件…')}</p> : <>
      <p>{t('{count} 个已提交文件', { count: totalText(data) })}{data.truncated ? t(' · 仅显示前 {count} 项', { count: data.files.length }) : ''}</p>
      {data.files.slice(0, limit).map((file, index) => <div className="git-file" key={`${file.path}:${index}`} role="group" aria-label={`${t(gitMark(file.status).title)} ${file.path}`}
        title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}><FilePath path={file.path} /><GitBadge code={file.status} /></div>)}
      {data.files.length > limit && <button className="tree-load-more" onClick={() => setLimit(value => value + 100)}>{t('加载更多文件')}</button>}
    </>}
  </div>;
}
type Pages = Map<number, Promise<Result<GitHistory>>>;
// A page of the history, asked for once: by the turn to it or ahead of it. One that could not be read is asked for again the next time.
function readPage(projectId: string, pages: Pages, offset: number) {
  const kept = pages.get(offset);
  if (kept) return kept;
  const page = window.agentrix.gitHistory(projectId, offset).catch((error: unknown): Result<GitHistory> => ({ ok: false, error: String(error) }));
  pages.set(offset, page);
  void page.then(result => { if (!result.ok) pages.delete(offset); });
  return page;
}
function History({ projectId, hidden, status, revision }: { projectId: string; hidden?: boolean; status: GitStatus; revision: number }) {
  const [offset, setOffset] = useState(0), [data, setData] = useState<GitHistory | null>(null), [error, setError] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  // The pages read since the last commit, branch switch or refresh.
  const pages = useMemo<Pages>(() => new Map(), [projectId, status.head, status.branch, revision]);
  const [read, setRead] = useState<{ pages: Pages; offset: number } | null>(null), loading = read?.pages !== pages || read.offset !== offset;
  useEffect(() => {
    // The page before stays on screen until this one is in, and a commit left open stays open while its page is read again.
    let active = true; setError('');
    void readPage(projectId, pages, offset).then(result => {
      if (!active) return;
      if (result.ok) setData(result.value); else { setData(null); setError(result.error); }
      setRead({ pages, offset });
    });
    return () => { active = false; };
  }, [pages, offset]);
  // The next page is read ahead, so turning to it shows it at once.
  const next = hidden || loading ? null : data?.nextOffset;
  useEffect(() => { if (next != null) void readPage(projectId, pages, next); }, [pages, next]);
  const graph = useMemo(() => commitGraph(data?.commits || []), [data]);
  return <section className="git-history" aria-label={t('已提交历史')}>
    <h3>{t('已提交历史')}{loading && <SpinnerGap size={12} className="loading-spinner" />}</h3>
    {error ? <p className="git-error" role="status">{error}</p> : !data ? <p className="git-empty">{t('正在读取提交…')}</p> : !data.commits.length ? <p className="git-empty">{offset ? t('没有更多提交') : t('还没有提交记录')}</p> :
      data.commits.map((commit, index) => {
        // The dot stands on the subject's middle: branch names under it make three lines of the two, so the subject moves up.
        const dot = commit.refs ? 13 : 20, row = graph.rows[index], open = selected === commit.hash;
        return <div className="git-commit" key={commit.hash}>
          <button className="git-commit-row" aria-expanded={open} aria-label={t('查看提交 {hash} {subject}', { hash: commit.hash.slice(0, 8), subject: commit.subject })} onClick={() => setSelected(open ? null : commit.hash)}>
            <svg className="git-graph" style={{ width: Math.min(graph.width, 84) }} viewBox={`0 0 ${graph.width} 58`} preserveAspectRatio="none" aria-hidden="true">
              {row.edges.map((edge, at) => <path key={at} d={edge.node ? `M ${edge.from * 12 + 10} ${dot} C ${edge.from * 12 + 10} 42 ${edge.to * 12 + 10} 42 ${edge.to * 12 + 10} 58`
                : `M ${edge.from * 12 + 10} 0 C ${edge.from * 12 + 10} 29 ${edge.to * 12 + 10} 29 ${edge.to * 12 + 10} 58`}
                className={`git-lane-${edge.color}`} />)}
              {row.incoming && <path d={`M ${row.lane * 12 + 10} 0 V ${dot}`} className={`git-lane-${row.color}`} />}
              <circle cx={row.lane * 12 + 10} cy={dot} r="4" className={`git-lane-${row.color}`} />
            </svg>
            <span className="git-commit-copy"><strong title={commit.subject}>{commit.subject || t('(无提交说明)')}</strong>
              {commit.refs && <span className="git-refs" title={commit.refs}>{commit.refs}</span>}
              <small title={`${commit.author} · ${commitTime(commit.date)}`}>{commit.hash.slice(0, 8)} · {commit.author}</small></span>
            {open ? <CaretDown size={12} /> : <CaretRight size={12} />}
          </button>
          {open && <div className="git-commit-expanded" style={{ gridTemplateColumns: `${Math.min(graph.width, 84)}px minmax(0, 1fr)` }}><div className="git-continuation"><svg viewBox={`0 0 ${graph.width} 1`} preserveAspectRatio="none" aria-hidden="true">{row.colors.map((color, index) => <path key={index} d={`M ${index * 12 + 10} 0 V 1`} className={`git-lane-${color}`} vectorEffect="non-scaling-stroke" />)}</svg></div><CommitDetails projectId={projectId} commit={commit} /></div>}
        </div>;
      })}
    {(offset > 0 || data?.nextOffset != null) && <div className="git-history-pages"><button disabled={!offset || loading} onClick={() => setOffset(Math.max(0, offset - 40))}>{t('上一页')}</button><span>{Math.floor(offset / 40) + 1}</span><button disabled={data?.nextOffset == null || loading} onClick={() => setOffset(data?.nextOffset || 0)}>{t('下一页')}</button></div>}
  </section>;
}
// hidden: another tab shows. The panel stays as it is, its history, its open commit and its place with it.
export function GitPanel({ projectId, hidden, status, error, loading, revision, onRefresh, onOpen }: {
  projectId: string; hidden?: boolean; status: (GitStatus & ReadTotal) | null; error: string; loading: boolean;
  revision: number; onRefresh: () => void; onOpen: (path: string, mode: GitOpenMode) => void;
}) {
  return <div className="git-panel" hidden={hidden} aria-label={t('Git 历史与更改')}>
    <div className="git-toolbar"><span>{t('源代码管理')}</span>
      <button className="icon-button" aria-label={t('刷新 Git 状态和历史')} onClick={onRefresh}><ArrowClockwise size={16} className={loading ? 'loading-spinner' : undefined} /></button></div>
    {error && <p className="git-error" role="status">{error}</p>}
    {!status ? !error && <p className="git-empty">{t('正在读取 Git 状态…')}</p> : !status.repository ? <p className="git-empty">{t('此项目不是 Git 工作区')}</p> : <>
      <div className="git-branch" title={status.upstream ? t('上游：{branch}', { branch: status.upstream }) : t('未设置上游分支')}>
        <GitBranch size={16} /><strong>{status.detached ? `HEAD ${status.head.slice(0, 8)}` : status.branch}</strong>
        {status.ahead !== null && <span>↑{status.ahead} ↓{status.behind}</span>}</div>
      <section className="git-working" aria-label={t('未提交更改')}><h3>{t('未提交更改')}<span>{totalText(status)}</span></h3>
        {!status.total && <p className="git-empty">{t('工作区干净，没有未提交更改')}</p>}
        {status.truncated && <p className="git-empty">{t('变更较多，仅显示前 {count} 项。', { count: status.files.length })}</p>}
        <ChangeGroup title={t('合并冲突')} files={status.files.filter(file => file.conflict)} onOpen={onOpen} />
        <ChangeGroup title={t('已暂存')} files={status.files.filter(file => !file.conflict && !file.untracked && file.index !== '.')} staged onOpen={onOpen} />
        <ChangeGroup title={t('工作区更改')} files={status.files.filter(file => !file.conflict && (file.untracked || file.worktree !== '.'))} onOpen={onOpen} />
      </section>
      <History key={`${status.branch}:${status.unborn}`} projectId={projectId} hidden={hidden} status={status} revision={revision} />
    </>}
  </div>;
}
