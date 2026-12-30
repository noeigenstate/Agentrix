// A click on a file of a sent message shows it as a file named in an answer is shown: inside the project in the popup over the conversation, outside it as what can be
// previewed. Anything else is shown where it lies, in the file manager.
import type { AttachedFile } from '../../shared/types';
import { t } from '../../shared/i18n';
import { showPopup } from '../files/file-popup';
import { previewable, showCard } from './FileCards';

export async function openAttached(projectId: string, { path, folder }: AttachedFile, onError: (message: string) => void) {
  const { openLink, fileCard, revealPath } = window.agentrix;
  try {
    const inside = await openLink(projectId, path);
    if (inside.ok && inside.value.kind !== 'external') { showPopup({ kind: inside.value.kind === 'file' ? 'file' : 'folder', projectId, path: inside.value.path }); return; }
    const card = !folder && previewable(path) ? await fileCard(projectId, path) : null;
    if (card?.ok) { showCard(projectId, card.value); return; }
    const shown = await revealPath(projectId, path);
    if (!shown.ok) onError(t(shown.error));
  } catch (error) { onError(t(error instanceof Error ? error.message : String(error))); }
}
