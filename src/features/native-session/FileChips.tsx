import { useRef, useState, useSyncExternalStore, type ChangeEvent, type ClipboardEvent, type DragEvent, type RefObject } from 'react';
import { CircleNotch, Image as ImageIcon, Paperclip, X } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { fileSize } from '../../shared/file-size.ts';
import { fileIcon, folderIcon } from '../files/file-icons';
import { localFilePath, pastedPicture, UserImages } from '../reading/feed-parts';
import { usePictureFiles } from '../reading/AttachedFiles';
import { MAX_FILES, takeFiles, type AttachedFile } from './attached-files';
import { draftOf, draftsOf, holdBox, holderOf, reviseDraft, writeBox, type Draft } from './draft-handoff.ts';
import { beginRead, countRead, offeredFile, offerFile, readsNow, readsOf, stopRead, videoRead, watchReads, type DraftRead } from './draft-reads.ts';
import { isPicture, MAX_PICTURES, readPictures } from './native-pictures.ts';
import { isVideo, readVideo } from './video-frames.ts';
import { VideoChip } from './VideoChip';
import './file-chips.css';

// Files on their way to where the agent can open them: which, how far, and a way to stop.
function AddingChip({ read, onStop }: { read: DraftRead; onStop: () => void }) {
  const share = () => Math.round(read.share * 100), percent = useSyncExternalStore(watchReads, share, share), { name } = read, stop = t('停止添加 {name}', { name });
  return <li className="file-chip is-adding">
    <span className="file-chip-icon"><CircleNotch size={16} className="loading-spinner" aria-hidden="true" /></span>
    <b title={name}>{t('正在添加 {name}', { name })}</b><small>{percent}%</small>
    <button type="button" className="icon-button" title={stop} aria-label={stop} onClick={onStop}><X size={14} /></button>
    <progress max={100} value={percent} aria-label={t('正在添加 {name}', { name })} />
  </li>;
}

// The files and folders that go with the next message, above the box (its picture files are in the row of its pictures): each with its icon, name, size
// and a way to take it off, then those still being added.
export function FileChips({ files, adding, onStop, onRemove }: { files: readonly AttachedFile[]; adding: readonly DraftRead[]; onStop: (read: DraftRead) => void;
  onRemove: (file: AttachedFile) => void }) {
  if (!files.length && !adding.length) return null;
  return <ul className="file-chips" aria-label={t('附加的文件')}>
    {files.map(file => {
      const { name, size, path, folder } = file, remove = t('移除 {name}', { name });
      return <li key={path} className="file-chip"><span className="file-chip-icon">{folder ? folderIcon(false) : fileIcon(name)}</span>
        <b title={path}>{name}</b><small>{folder ? t('文件夹') : size !== null && fileSize(size)}</small>
        <button type="button" className="icon-button" title={remove} aria-label={remove} onClick={() => onRemove(file)}><X size={14} /></button></li>;
    })}
    {adding.map((read, index) => <AddingChip key={`adding ${index}`} read={read} onStop={() => onStop(read)} />)}
  </ul>;
}

// What the owner attaches to the draft of a message box, the same for the box of a conversation and that of a pane without one (terminal/LeadStart): from a drop, a
// paste or the picker, with the chips above the box. A picture joins the ones that go with the next message; one the runtime would not take as a picture, or past the
// fourth, goes as a file. Everything is read by the window (draft-reads.ts) into its draft, wherever that is by then, so it goes on whatever becomes of the view.
// box: the draft the box shows, null while it shows none; hold: the id of the one to attach to or change, which makes a message shown over the draft the draft;
// onAttach: called before anything is read; onError: hears what is told of a file of such a message.
// pastes: how often the owner attached something. area: what the view that takes a drop listens to.
export function useAttaching({ terminalId, projectId, box, writable, input, hold = holdBox, onAttach, onError }: {
  terminalId: string; projectId: string; box: Draft | null; writable: boolean; input: RefObject<HTMLTextAreaElement | null>; hold?: (terminalId: string) => string; onAttach?: () => void;
  onError?: (message: string) => void;
}) {
  const [dropping, setDropping] = useState(false), picker = useRef<HTMLInputElement>(null), pastes = useRef(0);
  // What is being read, begun or ended: its progress is the chips' own to draw.
  useSyncExternalStore(watchReads, readsNow, readsNow);
  const found = (id: string) => draftOf(holderOf(terminalId, id), id), revise = (id: string, change: Parameters<typeof reviseDraft>[2]) => reviseDraft(holderOf(terminalId, id), id, change);
  const alsoUnread = (id: string, words: string) => revise(id, ({ unread }) => ({ unread: unread ? `${unread}\n${words}` : words }));
  // A message takes one video, whose read goes on by itself: the pictures do not wait for it, and stay when it fails. It can go as a plain file then.
  const attachVideo = (id: string, [file, ...others]: File[]) => {
    const { name } = file;
    if (found(id)?.clip || videoRead(id)) { alsoUnread(id, t('一条消息只能附一个视频，请先移除已附的视频。')); return; }
    beginRead(id, { kind: 'video', name, lost: t('视频“{name}”没有读完，请重新附加。', { name }) },
      async (signal, onProgress) => readVideo(file, { signal, onProgress, path: await localFilePath(projectId, file) }),
      (read, reason) => {
        revise(id, () => read ? { clip: read } : {});
        if (reason && found(id)) { alsoUnread(id, t('没有附加：{which}。{reason}', { which: name, reason })); offerFile(id, file); }
      });
    // The copy a reload leaves has it from now on.
    revise(id, () => ({}));
    if (others.length) alsoUnread(id, t('一条消息只能附一个视频，这次只附加了“{name}”。', { name }));
  };
  // Pictures, or files and folders, which go to where the agent can open them. Those of a kind attached before go first, so each batch counts what is there by then; what
  // could be added stays when the rest could not. Files wait for those of the pane's other messages too: over SSH they share one link, where two at once can run out of
  // time. take: adds what it can to the draft, and says what is wrong with the rest.
  const readInto = (id: string, kind: 'pictures' | 'files', given: File[], take: (signal: AbortSignal, onProgress: (share: number) => void) => Promise<string | null>) => {
    const count = given.length, name = count === 1 ? given[0].name : kind === 'files' ? t('{count} 个文件', { count }) : t('{count} 张图片', { count });
    const { box: inBox, unsent: aside } = draftsOf(terminalId), ahead = kind === 'files' ? [inBox, ...aside].map(draft => draft.id) : [id];
    const before = ahead.flatMap(readsOf).filter(read => read.kind === kind).map(({ done }) => done);
    beginRead(id, { kind, count, name, lost: t('“{name}”没有添加完，请重新附加。', { name }) }, async (signal, onProgress) => {
      await Promise.all(before);
      if (signal.aborted) return;
      const problem = await take(signal, onProgress);
      if (problem) throw new Error(problem);
    }, (_, reason) => { revise(id, () => ({})); if (reason) alsoUnread(id, reason); });
    revise(id, () => ({}));
  };
  const attachFiles = (id: string, given: File[]) => readInto(id, 'files', given, async (signal, onProgress) => {
    const { files: taken, error: problem } = await takeFiles(holderOf(terminalId, id), given, MAX_FILES - (found(id)?.files.length ?? 0), { signal, onProgress });
    if (!signal.aborted) revise(id, ({ files: had }) => ({ files: [...had, ...taken.filter(({ path }) => !had.some(file => file.path === path))] }));
    return problem;
  });
  const attachPictures = (id: string, given: File[], each: boolean) => readInto(id, 'pictures', given, async () => {
    const { pictures, error: problem } = await readPictures(given, MAX_PICTURES - (found(id)?.images.length ?? 0), each, t);
    revise(id, ({ images }) => ({ images: [...images, ...pictures.filter(picture => !images.includes(picture))].slice(0, MAX_PICTURES) }));
    return problem;
  });
  // each: several came at once, and each one left out is told.
  const attach = (given: File[], each = false) => {
    onAttach?.();
    const id = hold(terminalId), coming = countRead(readsOf(id).filter(({ kind }) => kind === 'pictures')), room = MAX_PICTURES - (found(id)?.images.length ?? 0) - coming;
    const videos = given.filter(isVideo), pictured = given.filter(file => !videos.includes(file) && isPicture(file)).slice(0, Math.max(0, room));
    const plain = given.filter(file => !videos.includes(file) && !pictured.includes(file));
    pastes.current++; offerFile(id, null);
    revise(id, () => ({ unread: undefined, notRead: undefined }));
    if (videos.length) attachVideo(id, videos);
    if (plain.length) attachFiles(id, plain);
    if (pictured.length) attachPictures(id, pictured, each);
  };
  // Copied files may come with their names as words, and are attached. Copied words may come with a picture of them, and the words are what is pasted.
  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const { clipboardData } = event, first = pastedPicture(clipboardData);
    const given = [...clipboardData.items ?? []].flatMap(item => (item === first || item.kind === 'file') && item.getAsFile() || []);
    if (!given.length || !first && given.every(({ type }) => type.startsWith('image/'))) return;
    event.preventDefault(); attach(given, true);
  };
  const refocus = () => input.current?.focus();
  const picked = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...event.target.files ?? []];
    // The same file can be picked again.
    event.target.value = '';
    if (files.length && writable) attach(files, true);
    refocus();
  };
  const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');
  const area = {
    onDragOver(event: DragEvent) { if (carriesFiles(event)) { event.preventDefault(); event.dataTransfer.dropEffect = writable ? 'copy' : 'none'; setDropping(writable); } },
    onDragLeave(event: DragEvent) { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); },
    onDrop(event: DragEvent) {
      if (!carriesFiles(event)) return;
      event.preventDefault(); setDropping(false);
      if (writable) attach([...event.dataTransfer.files]);
    },
  };
  const write = (patch: Parameters<typeof writeBox>[1]) => { hold(terminalId); writeBox(terminalId, patch); };
  const removeFile = (file: AttachedFile) => { if (box) write({ files: box.files.filter(each => each !== file) }); refocus(); };
  const pictured = usePictureFiles(box?.files ?? [], { projectId, onError: message => { if (box && found(box.id)) alsoUnread(box.id, message); else onError?.(message); } }, removeFile);
  // The owner's answer to the offer of a video that could not be read; what was said of it goes with it.
  const answerOffer = (id: string, attached: boolean) => {
    const file = offeredFile(id);
    offerFile(id, null); write({ unread: undefined });
    if (file && attached) { pastes.current++; attachFiles(id, [file]); }
    refocus();
  };
  const chipsOf = ({ id, images, clip }: Draft) => {
    const filming = videoRead(id), count = images.length + pictured.count;
    return <div className="attached-chips">
      {count > 0 && <div className="reading-attachments" role="status"><ImageIcon size={14} />{t('已附加 {count} 张图片，随下一条消息发送', { count })}
        <UserImages images={images} onRemove={index => write({ images: images.filter((_, at) => at !== index) })}>{pictured.thumbs}</UserImages></div>}
      <VideoChip clip={clip} reading={filming} offer={offeredFile(id)?.name} onStop={() => { if (filming) stopRead(id, filming); refocus(); }}
        onRemove={() => { write({ clip: null }); refocus(); }} onAttach={() => answerOffer(id, true)} onDismiss={() => answerOffer(id, false)} />
      <FileChips files={pictured.others} adding={readsOf(id).filter(({ kind }) => kind === 'files')} onStop={read => { stopRead(id, read); refocus(); }} onRemove={removeFile} />
    </div>;
  };
  const label = t('附加图片、视频或文件'), button = <>
    <input ref={picker} type="file" hidden multiple onChange={picked} />
    <button type="button" className="icon-button" disabled={!writable} title={label} aria-label={label} onClick={() => picker.current?.click()}><Paperclip size={16} /></button>
  </>;
  return { pastes, paste, dropping, area, chips: box && chipsOf(box), button };
}
