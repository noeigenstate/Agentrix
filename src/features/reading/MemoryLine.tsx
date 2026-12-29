import { useEffect, useState } from 'react';
import { CaretDown, CaretUp } from '@phosphor-icons/react';
import type { ConversationEntry } from '../../shared/types';
import { t } from '../../shared/i18n';
import { memoryFront, memoryLine, memoryOf, type MemoryNote } from '../../shared/memory-steps.ts';
import { showPopup } from '../files/file-popup';
import { Markdown } from './Markdown';
import { StepState } from './ResultCard';
import { unconfirmed } from './result-round';

// The memory a group of steps kept or took back, each as one line in the tool step's pill (src/shared/memory-steps.ts): a memory call by the note it
// named, a file written into a CLI's own memory folder by its front matter. A click shows the whole note and the owner's words it keeps; a file opens
// in the document popup. No document card is drawn for either.
export function MemoryLines({ notes, files, projectId, onError }: {
  notes: readonly ConversationEntry[]; files: readonly string[]; projectId: string; onError: (message: string) => void;
}) {
  return <div className="reading-memory">
    {notes.map(entry => <NoteLine key={entry.id} entry={entry} note={memoryOf(entry.tool!)!} />)}
    {files.map(file => <FileLine key={file} file={file} projectId={projectId} onError={onError} />)}
  </div>;
}

function NoteLine({ entry, note }: { entry: ConversationEntry; note: MemoryNote }) {
  const [open, setOpen] = useState(false), tool = entry.tool!, line = memoryLine(note, t);
  const state = <StepState running={!tool.done} failed={tool.failed} unconfirmed={unconfirmed(tool)} />;
  const kept = note.call === 'remember' && (note.text || note.quote) ? note : null;
  if (!kept) return <div className="reading-tools"><div className="reading-tools-head is-static" title={line}>{state}<span>{line}</span></div></div>;
  return <div className={`reading-tools${open ? ' is-open' : ''}`}>
    <button type="button" className="reading-tools-head" aria-expanded={open} title={line} onClick={() => setOpen(!open)}>
      {state}<span>{line}</span>
      {open ? <CaretUp size={12} weight="bold" className="reading-tools-caret" /> : <CaretDown size={12} weight="bold" className="reading-tools-caret" />}
    </button>
    {open && <div className="reading-memory-note">
      {kept.text && <Markdown text={kept.text} cards={false} />}
      {kept.quote && <blockquote><small>{t('主人原话')}</small>{kept.quote}</blockquote>}
    </div>}
  </div>;
}

// A memory file as the line names it: its front matter's name and description once main read the file (fileCard), where the file opens, and until
// then (or when it cannot be read) its file name alone.
export function useMemoryFile(projectId: string, file: string) {
  const [read, setRead] = useState<{ name?: string; description?: string; path: string; outside: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    setRead(null);
    void window.agentrix.fileCard(projectId, file).then(result => {
      if (live && result.ok && result.value.kind === 'markdown') setRead({ ...memoryFront(result.value.excerpt), path: result.value.path, outside: !!result.value.outside });
    }).catch(() => {});
    return () => { live = false; };
  }, [projectId, file]);
  const stem = (file.split(/[\\/]/).pop() || file).replace(/\.md$/i, '');
  const line = memoryLine({ call: 'remember', key: read?.name ?? stem, ...(read?.description && { summary: read.description }), updated: false }, t);
  return { line, read };
}

function FileLine({ file, projectId, onError }: { file: string; projectId: string; onError: (message: string) => void }) {
  const { line, read } = useMemoryFile(projectId, file);
  const open = () => {
    if (!read) { onError(t('无法预览此文件。')); return; }
    showPopup(read.outside ? { kind: 'document', projectId, path: read.path } : { kind: 'file', projectId, path: read.path });
  };
  return <div className="reading-tools">
    <button type="button" className="reading-tools-head" data-reading-path={file} title={`${line}\n${file}`} onClick={open}>
      <StepState running={false} failed={false} /><span>{line}</span>
    </button>
  </div>;
}
