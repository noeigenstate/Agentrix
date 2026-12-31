import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import type { AgentCommand } from '../../shared/types';

// A draft that is only the start of a command: "/" and its letters, no space yet.
export const isCommandDraft = (draft: string) => /^\/[^\s]*$/.test(draft);

// What a line of the list needs: a command, or a choice of a menu (`current` marks the one in force).
export type PaletteItem = Pick<AgentCommand, 'name' | 'description' | 'source'> & { current?: boolean };

// The commands whose name contains what follows the "/", the one named exactly first (a project's /doc before the built-in /doctor), then those it begins.
export function matchCommands<Item extends PaletteItem>(commands: readonly Item[], draft: string) {
  const query = draft.slice(1).toLowerCase(), name = (command: Item) => command.name.slice(1).toLowerCase();
  const rank = (command: Item) => name(command) === query ? 0 : name(command).startsWith(query) ? 1 : 2;
  // Main leaves out /model, /effort and /fast where model routing owns them.
  return commands.filter(command => name(command).includes(query)).sort((a, b) => rank(a) - rank(b));
}

// The command list over the message box, shared by the reading view and the native session's box. `blocked`: the box takes nothing now;
// `recalled`: the draft was taken from the walk through sent messages (↑), which keeps the list shut so ↑ goes on through them; `showEmpty`: a list
// with no match is still drawn (the reading view does) or leaves the keys to the box. `complete` puts a command into the box, `send` sends the
// draft as it is; `whole`: the draft is a command written in full, listed or not, so Enter sends it unless a line was chosen with the arrows.
// `menu`: a menu of choices drawn in place of the commands (Codex's /permissions); it is open while it has lines, the one marked
// `current` is chosen first, Enter and Tab choose, and Esc calls `close`. `note`: a line the list draws while it is shut.
export function useCommandPalette<Item extends PaletteItem>({ id, commands, draft, blocked, recalled, showEmpty, whole = false, menu = null, note = null, complete, send, close,
  disabledReason }: {
  id: string; commands: readonly Item[]; draft: string; blocked: boolean; recalled: () => boolean; showEmpty: boolean; whole?: boolean; menu?: readonly Item[] | null; note?: PaletteItem | null;
  complete: (command: Item) => void; send: () => void; close?: () => void; disabledReason?: (command: Item) => string | undefined;
}) {
  // chosen: the line the arrows stand on, null until they move.
  const [dismissed, setDismissed] = useState(false), [chosen, setChosen] = useState<number | null>(null);
  const matches = useMemo(() => menu ?? matchCommands(commands, draft), [commands, draft, menu]);
  const selection = chosen ?? Math.max(0, matches.findIndex(item => item.current));
  const open = !blocked && (menu ? menu.length > 0 : !dismissed && !recalled() && isCommandDraft(draft) && (showEmpty || matches.length > 0)), selected = matches[selection];
  const listId = `reading-commands-${id}`, optionId = (index: number) => `${listId}-${index}`;
  useEffect(() => { setChosen(null); }, [draft, commands, menu]);
  useEffect(() => { if (open) document.getElementById(optionId(selection))?.scrollIntoView({ block: 'nearest' }); }, [open, selection]);
  // Esc closes it, ↑↓ walk it round, Tab completes, Enter completes (or sends a command already written in full, see `whole`). True when the key was the list's.
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open) return false;
    if (event.key === 'Escape') { event.preventDefault(); if (menu) close?.(); else setDismissed(true); return true; }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      if (matches.length) setChosen((selection + (event.key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length);
      return true;
    }
    if (selected && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey))) {
      event.preventDefault();
      if (event.key === 'Enter' && !menu && whole && chosen === null) { send(); return true; }
      if (disabledReason?.(selected)) return true;
      if (event.key === 'Enter' && !menu && draft === selected.name) send(); else complete(selected);
      return true;
    }
    return false;
  };
  return { open, matches, note, selected, selection, listId, optionId, complete, disabledReason, keys, dismiss: setDismissed };
}
