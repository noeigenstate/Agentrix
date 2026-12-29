import { actionFor, editingKeyInField, type ShortcutAction } from './features/shortcuts/shortcuts';
import type { MenuCommand, TitlebarView } from './shared/types';

// A window over the whole page owns the keys, the browser's own modal dialog or one of ours, and so does the tour. A panel over one terminal is an open
// <dialog> that is not modal: the rest of the page stays in use, and so do the shortcuts.
const dialogOpen = (document: Document) => !!document.querySelector('dialog:modal, [aria-modal="true"]:not(dialog), .tour-layer');

export function handleAppShortcut(document: Document, event: KeyboardEvent, runAction: (action: ShortcutAction) => void) {
  const action = actionFor(event);
  if (!action || editingKeyInField(event) || dialogOpen(document)) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) runAction(action);
}

export function handleMenuCommand(document: Document, command: MenuCommand, runAction: (action: ShortcutAction) => void, installUpdate: () => void) {
  if (command === 'installUpdate') return installUpdate();
  if (!dialogOpen(document)) runAction(command);
}

export function handleTitlebarNavigate(document: Document, target: TitlebarView, setView: (target: TitlebarView) => void) {
  if (!dialogOpen(document)) setView(target);
}
