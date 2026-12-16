import type { FileProgress, TransferConflictItem } from '../../shared/types';

// The remote files dialog's pure rules: row selection, shortcuts, dropped or pasted files, conflicts and progress.

// anchor is the active row; pivot is the row a Shift+arrow run started from, kept while the run grows or shrinks.
export type Selection = { selected: string[]; anchor: string; pivot?: string };
export type Modifiers = { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean };
// A transfer that met names already taken; the answer repeats it with the chosen mode.
export type PendingConflict = { conflicts: TransferConflictItem[]; totalFiles?: number }
  & ({ kind: 'upload'; directory: string; paths: string[] } | { kind: 'paste'; directory: string } | { kind: 'download'; paths: string[]; token: string; targetName: string });
export type Shortcut = 'all' | 'copy' | 'paste' | null;

export const parentOf = (path: string) => path.split('/').slice(0, -1).join('/');

// A plain click selects one row, Ctrl or Cmd toggles one, Shift selects the run from the anchor to the row.
export function selectRow(state: Selection, order: string[], path: string, modifiers: Modifiers = {}): Selection {
  if (modifiers.shiftKey) {
    const from = order.indexOf(state.anchor), to = order.indexOf(path);
    if (from < 0 || to < 0) return { selected: [path], anchor: path };
    return { selected: order.slice(Math.min(from, to), Math.max(from, to) + 1), anchor: state.anchor };
  }
  if (modifiers.ctrlKey || modifiers.metaKey) {
    const selected = state.selected.includes(path) ? state.selected.filter(item => item !== path) : [...state.selected, path];
    return { selected, anchor: path };
  }
  return { selected: [path], anchor: path };
}

// Arrow keys move the anchor one row; with Shift they extend the run from its pivot, the row where it started.
export function moveSelection(state: Selection, order: string[], step: number, extend = false): Selection {
  if (!order.length) return state;
  const at = order.indexOf(state.anchor);
  const next = order[at < 0 ? (step > 0 ? 0 : order.length - 1) : Math.max(0, Math.min(order.length - 1, at + step))];
  if (!extend) return { selected: [next], anchor: next };
  const pivot = state.pivot && order.includes(state.pivot) ? state.pivot : at < 0 ? next : state.anchor;
  const start = order.indexOf(pivot), end = order.indexOf(next);
  return { selected: order.slice(Math.min(start, end), Math.max(start, end) + 1), anchor: next, pivot };
}

export function shortcutOf(event: { key: string } & Modifiers): Shortcut {
  const control = event.ctrlKey || event.metaKey, key = event.key.toLowerCase();
  if (control && !event.shiftKey && key === 'a') return 'all';
  if (control && !event.shiftKey && (key === 'c' || key === 'insert')) return 'copy';
  if ((control && !event.shiftKey && key === 'v') || (event.shiftKey && !control && key === 'insert')) return 'paste';
  return null;
}

// Typing in a text box keeps its own shortcuts: the dialog takes them back only outside one.
export function isTextField(target: unknown) {
  const element = target as { tagName?: string; isContentEditable?: boolean } | null;
  return Boolean(element && (element.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(String(element.tagName).toUpperCase())));
}

export const carriesFiles = (types?: ArrayLike<string> | null) => Array.from(types || []).includes('Files');

export function localPaths(files: ArrayLike<File> | null | undefined, pathOf?: (file: File) => string) {
  if (!pathOf) return [];
  return Array.from(files || []).map(file => { try { return pathOf(file); } catch { return ''; } }).filter(Boolean);
}

// The first few clashing names; the count tells how many more there are.
export function conflictNames(conflicts: TransferConflictItem[], shown = 3) {
  const names = conflicts.slice(0, shown).map(item => item.name).join(', ');
  return conflicts.length > shown ? `${names}…` : names;
}

// Bytes measure a transfer best; files count it when the size is unknown. null leaves the bar indeterminate.
export function progressPercent(progress: FileProgress) {
  if (!progress) return null;
  const [done, total] = progress.totalBytes ? [progress.transferredBytes || 0, progress.totalBytes] : [progress.doneFiles || 0, progress.totalFiles || 0];
  return total > 0 ? Math.max(0, Math.min(100, Math.round(done / total * 100))) : null;
}

// Ctrl+V handled by the key press also raises a paste event in some paths (macOS menu); the second within the window is dropped.
export function pasteGuard(now: () => number = Date.now, window = 500) {
  let last = -Infinity;
  return { mark() { last = now(); }, handled() { return now() - last < window; } };
}
