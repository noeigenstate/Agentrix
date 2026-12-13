import type { VoiceTranscribeOptions } from '../../shared/types';

const MAX_WORDS = 12, MAX_WORD = 40, MAX_BEFORE = 80;

// At most 80 characters before the caret of the text box dictated into (the end when it has no focus), for the correction model to
// read the sentence on. Never a terminal's text and never the conversation: only the box's own words.
function beforeCursor(target: Element | null) {
  const box = (target?.matches('textarea') ? target : target?.querySelector('textarea:not(.xterm-helper-textarea)')) as HTMLTextAreaElement | null | undefined;
  if (!box?.value || box.classList.contains('xterm-helper-textarea')) return '';
  const caret = box.ownerDocument.activeElement === box ? box.selectionStart : box.value.length;
  return box.value.slice(Math.max(0, caret - MAX_BEFORE), caret);
}

// Hints for recognizing dictation into one terminal or text box: its project and the names of the files open in that
// project's card. Only short names are taken from the page, never file contents or what was typed (but the box's last 80 characters).
export function voiceContext(target: Element | null): VoiceTranscribeOptions {
  const project = target?.closest<HTMLElement>('[data-project-id]') ?? null;
  const projectId = project?.dataset.projectId;
  const files = [...new Set([...project?.querySelectorAll('.selected-file-tab > span') ?? []]
    .map(tab => (tab.firstChild?.textContent ?? '').split(/[\\/]/).at(-1)!.replace(/\s*•$/, '').trim())
    .filter(name => name && name.length <= MAX_WORD))].slice(0, MAX_WORDS);
  // What is said is the name without its extension: "README", not "README.md".
  const hotwords = [...new Set(files.map(name => name.replace(/(.)\.[^.]+$/, '$1')))];
  const before = beforeCursor(target);
  return { ...(projectId ? { projectId } : {}), ...(files.length ? { activeFiles: files, hotwords } : {}), ...(before ? { beforeCursor: before } : {}) };
}
