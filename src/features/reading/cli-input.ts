import { useEffect, useLayoutEffect, useRef } from 'react';
import type { AgentProvider } from '../../shared/agent-events';
import { parseAgentScreen } from '../agents/agent-screen';
import { readScreen, subscribeParsed, type Screen } from '../terminal/terminal-screen';
import { cliDialogShown, cliInputAvailable, cliInputDraft } from './cli-panel';
import { normalizePrompt } from './pending-prompts';

type Options = { owner: string; terminalId: string; sessionId: string | null; agent: AgentProvider; onParsed: () => void; blocked: (frame?: Screen) => boolean };
export type CliInput = { rows: string[]; text: string; epoch?: number; parse?: number; version?: string; observedVersion?: string };

// The CLI's input line as the reading view sends through it: read from parsed frames of this conversation's PTY only.
export function useCliInput({ owner, terminalId, sessionId, agent, onParsed, blocked }: Options) {
  const lifetime = useRef({ owner, alive: true });
  if (lifetime.current.owner !== owner) lifetime.current = { owner, alive: true };
  const context = lifetime.current, valid = () => lifetime.current === context && context.alive;
  const parsed = useRef(onParsed); parsed.current = onParsed;
  useEffect(() => subscribeParsed(terminalId, () => parsed.current()), [terminalId, context]);
  useLayoutEffect(() => { context.alive = true; return () => { context.alive = false; }; }, [context]);
  const readInput = (admit = false): CliInput | null => {
    const current = readScreen(terminalId);
    if (!valid() || !current || current.sessionId != null && current.sessionId !== sessionId || current.pending && (!admit || !current.parsed) || blocked(current)) return null;
    const screen = { ...parseAgentScreen(agent, current.rows, current.agentVersion), inputHint: current.inputHint };
    if (!cliInputAvailable(agent, current.rows, current.agentVersion) || cliDialogShown(agent, current.rows, screen)) return null;
    return { rows: current.rows, text: cliInputDraft(agent, current.rows, screen), epoch: current.epoch, parse: current.parse,
      version: current.agentVersion, observedVersion: current.observedAgentVersion };
  };
  // A cached parse may admit a message; every mutation requires all queued output to have parsed first.
  const parsing = () => !!readScreen(terminalId)?.pending;
  // A parsed frame showing a dialog, a menu or a picker.
  const dialogShown = () => {
    const shown = readScreen(terminalId);
    return !!shown && (!shown.pending || shown.parsed) && cliDialogShown(agent, shown.rows, parseAgentScreen(agent, shown.rows, shown.agentVersion));
  };
  // The input on the first parsed frame that draws it: a busy agent's redraw can leave it out for a moment. Nothing once
  // a dialog takes its place, the caller lets go, or it stays away past the limit.
  const awaitInput = (owns: () => boolean, limit = 2000, admit = false) => new Promise<CliInput | null>(resolve => {
    let off = () => {}, timer: ReturnType<typeof setTimeout> | undefined, done = false;
    const finish = (input: CliInput | null) => {
      if (done) return;
      done = true; off(); clearTimeout(timer); resolve(input);
    };
    const look = () => {
      if (!valid() || !owns()) { finish(null); return; }
      const current = readInput(admit);
      if (current || dialogShown() || blocked()) finish(current);
    };
    off = subscribeParsed(terminalId, look);
    if (done) off();
    else { timer = setTimeout(() => finish(null), limit); look(); }
  });
  const settle = (owns: () => boolean, limit = 500) => awaitInput(owns, limit);
  // True once the input is empty; false when it went away (a dialog took its place), would not clear, or the caller let go.
  // wrote: the caller pasted into the input itself, and a CLI may take those keys without drawing them, so an input that
  // looks empty still gets one Ctrl+U: otherwise the keys stay in it and in main's record of the line, ahead of the next
  // message.
  const clearInput = async (owns: () => boolean, epoch = readScreen(terminalId)?.epoch, expected = readInput()?.text, wrote = false) => {
    let previous = normalizePrompt(expected ?? '');
    for (let tries = 0; owns(); tries++) {
      if (parsing()) await settle(owns);
      const current = owns() ? readInput() : null;
      if (!current || current.epoch !== epoch) return false;
      const text = normalizePrompt(current.text);
      if (!text && !(wrote && tries === 0)) return true;
      // Ctrl+U may erase one line at a time. Continue only after a strict reduction of the text we last checked.
      const expectedChange = tries === 0 ? text === previous : text.length < previous.length && previous.startsWith(text);
      if (tries === 30 || !expectedChange) return false;
      previous = text;
      window.agentrix.writeTerminal(terminalId, '\x15'); await new Promise(resolve => setTimeout(resolve, 80));
    }
    return false;
  };
  return { readInput, parsing, settle, dialogShown, awaitInput, clearInput };
}
