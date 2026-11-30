import { useEffect } from 'react';
import type { ProjectTerminal } from '../../shared/types';
import { parseAgentScreen, screenOf, type ScreenAgent, type ScreenChoice } from '../cli-screens/index.ts';
import { subscribeParsed } from './terminal-screen.ts';

const DOWN = '\x1b[B', ENTER = '\r';

// A path as the project folder's system compares it: under a Windows folder (a drive or a UNC share) in any letter case and
// with either slash, never a trailing one. null for a path with a "." or ".." part: where it leads is not read from the text.
function comparable(path: string, windows: boolean) {
  const slashed = (windows ? path.replace(/\\/g, '/') : path).replace(/\/+$/, '');
  if (slashed.split('/').some(part => part === '.' || part === '..')) return null;
  return windows ? slashed.toLowerCase() : slashed;
}
// The project folder the owner added, or a folder inside it (where a session of the project works).
export function insideProject(folder: string, root: string) {
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(root);
  const inner = comparable(folder.trim(), windows), outer = comparable(root, windows);
  return !!outer && inner !== null && (inner === outer || inner.startsWith(outer + '/'));
}

// The key that answers the CLI's question whether to trust the owner's project folder: Enter on the option that trusts
// it, Down from the option just above it. null for every other screen, folder or cursor place — those stay the owner's.
export function folderTrustKey(agent: ScreenAgent, choice: ScreenChoice | null, root: string | null | undefined) {
  const trust = choice && root ? screenOf(agent)?.folderTrust?.(choice) : null;
  if (!choice || !trust || !insideProject(trust.folder, root!)) return null;
  const selected = choice.options.find(option => option.selected)?.number;
  return selected === trust.accept ? ENTER : selected === trust.accept - 1 ? DOWN : null;
}
// The folder question Agentrix answers by itself: the reading view and the decision page do not show it.
export const autoTrusted = (agent: ScreenAgent, choice: ScreenChoice | null, root: string | null | undefined) =>
  folderTrustKey(agent, choice, root) !== null;

// Mounted once per terminal split; it draws nothing. On a parsed, settled frame of the CLI's own run it answers the
// folder question with at most one Down and one Enter for that run; a frame that is anything else gets no key. A terminal
// the owner opened gets no key at all: what runs there is the owner's.
export function FolderTrust({ root, terminal }: { root: string; terminal: ProjectTerminal }) {
  const agent = terminal.cliActive && !terminal.ownerShell ? terminal.agent : null, session = terminal.sessionId, id = terminal.id;
  useEffect(() => {
    const api = typeof window === 'undefined' ? undefined : window.agentrix;
    if (!agent || !session || !screenOf(agent)?.folderTrust || !api?.answerTerminal) return;
    const sent = new Set<string>();
    return subscribeParsed(id, frame => {
      if (frame.sessionId !== session || frame.pending || sent.has(ENTER)) return;
      const key = folderTrustKey(agent, parseAgentScreen(agent, frame.rows, frame.agentVersion).choice, root);
      if (!key || sent.has(key)) return;
      sent.add(key);
      api.answerTerminal(id, key);
    });
  }, [id, session, agent, root]);
  return null;
}
