import { actionFor, editingKeyInField, type ShortcutAction } from './features/shortcuts/shortcuts';
import type { MenuCommand, TitlebarView } from './shared/types';

// A modal dialog or the tour owns the keys; a non-modal one does not.
const dialogOpen = (document: Document) => !!document.querySelector('dialog:modal, .tour-layer');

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
