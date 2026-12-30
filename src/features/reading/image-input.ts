// Where a file the owner handed over lies on this computer, for an agent that runs here too: none for a project on another computer, where the path would name
// nothing, for a project nobody can name, and for a file without one (a picture of the clipboard).
export async function localFilePath(projectId: string, file: File): Promise<string | null> {
  const path = window.agentrix.getFilePath(file);
  const known = path ? await window.agentrix.getState().catch(() => null) : null;
  return known?.ok && known.value.projects.find(({ id }) => id === projectId)?.kind === 'local' ? path : null;
}
// The picture a paste carries when it carries no text (a copied screenshot or image file), else null: pasting words stays the text box's own.
export function pastedPicture(data: DataTransfer): DataTransferItem | null {
  if (data.getData('text/plain')) return null;
  return [...data.items].find(item => item.kind === 'file' && item.type.startsWith('image/')) ?? null;
}
