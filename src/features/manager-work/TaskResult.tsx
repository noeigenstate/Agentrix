// The opened result of an ended task, under its title in the column: the report's words, the files changed on it and its members.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowUpRight, CaretDown, GitDiff, Users } from '@phosphor-icons/react';
import { showChange, showGit } from '../files/column-ways.ts';
import { fileIcon } from '../files/file-icons';
import { t } from '../../shared/i18n';
import { plainWords, type ShownTask } from './work-list.ts';

const MOST_FILES = 6;

/** Whether words held to a few lines are cut, as the browser has laid them out. whole: they stand unfolded now, and the last answer holds. */
export function useCut(words: RefObject<HTMLElement | null>, whole: boolean, text: string) {
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const box = words.current;
    if (!box || whole) return;
    const sized = new ResizeObserver(() => setCut(box.scrollHeight > box.clientHeight + 1));
    sized.observe(box);
    return () => sized.disconnect();
  }, [whole, text]); // eslint-disable-line react-hooks/exhaustive-deps -- the ref is the same one
  return cut;
}

function Report({ text }: { text: string }) {
  const [whole, setWhole] = useState(false), words = useRef<HTMLParagraphElement>(null), cut = useCut(words, whole, text);
  return <>
    <p ref={words} className={`result-words${whole ? ' is-whole' : ''}`}>{text}</p>
    {cut && <button type="button" className="text-button" aria-expanded={whole} onClick={() => setWhole(!whole)}>{t(whole ? '收起' : '展开全文')}</button>}
  </>;
}

function Files({ projectId, files }: { projectId: string; files: readonly string[] }) {
  const [all, setAll] = useState(false), more = files.length - MOST_FILES;
  return <section className="result-part" aria-label={t('改动')}>
    <div className="result-line"><GitDiff size={18} aria-hidden="true" /><b>{t('改动')}</b>
      <button type="button" className="text-button" onClick={() => showGit(projectId)}>{t('在 Git 中打开')}<ArrowUpRight size={14} aria-hidden="true" /></button></div>
    <ul>{(all ? files : files.slice(0, MOST_FILES)).map(path => {
      const cut = path.lastIndexOf('/');
      return <li key={path}><button type="button" className="result-file" title={path} onClick={() => showChange(projectId, path)}>
        {fileIcon(path.slice(cut + 1))}<span>{path.slice(cut + 1)}</span>{cut > 0 && <small>{path.slice(0, cut)}</small>}</button></li>;
    })}</ul>
    {more > 0 && <button type="button" className="text-button" aria-expanded={all} onClick={() => setAll(!all)}>{all ? t('收起') : t('还有 {count} 个文件', { count: more })}</button>}
  </section>;
}

/** members: the task's parts as rows, drawn once they are unfolded. */
export function TaskResult({ id, projectId, task, members }: { id: string; projectId: string; task: ShownTask; members: ReactNode }) {
  const [shown, setShown] = useState(false), { last, files, fileCount, filesPartial, parts } = task;
  return <div id={id} className="work-result">
    {last && <Report text={plainWords(last.text)} />}
    {files.length > 0 && <Files projectId={projectId} files={files} />}
    {(parts.length > 0 || fileCount > 0 || filesPartial) && <div className="result-part">
      <div className="result-line">{parts.length > 0 && <button type="button" className="text-button" aria-expanded={shown} onClick={() => setShown(!shown)}>
        <Users size={18} aria-hidden="true" />{t('成员')} {parts.length}<CaretDown className="work-turn" size={14} aria-hidden="true" /></button>}
        {(fileCount > 0 || filesPartial) && <small>{t('{count} 个文件有更改', { count: fileCount })}{filesPartial && ` · ${t('这份清单可能不全')}`}</small>}</div>
      {shown && members}</div>}
  </div>;
}
