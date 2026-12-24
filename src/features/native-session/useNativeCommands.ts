import { useEffect, useState } from 'react';
import type { AgentCommand } from '../../shared/types';
import { onWorkspaceGone, terminalGone } from '../../shared/workspace-gone.ts';
import { nativeBridge } from './native-bridge.ts';

// Each terminal's commands as its session last told them, shown at once while they are read again.
const told = new Map<string, { sessionId: string; commands: AgentCommand[] }>();
// The session each terminal is in and its newest read: only that one's answer is kept.
type Current = { sessionId: string; reading?: Promise<AgentCommand[] | null> };
const current = new Map<string, Current>();
onWorkspaceGone(({ terminalIds }) => terminalIds.forEach(id => { told.delete(id); current.delete(id); }));
function enter(terminalId: string, sessionId: string) {
  let now = current.get(terminalId);
  if (now?.sessionId !== sessionId) current.set(terminalId, now = { sessionId });
  return now;
}

// The session's commands, or null: a read that fails, a main without the call or a window without the bridge leave what was known, and so does an answer
// for a session the terminal has left. A read overtaken by a newer one answers with that one's.
function readCommands(terminalId: string, sessionId: string) {
  const now = enter(terminalId, sessionId);
  const reading: Promise<AgentCommand[] | null> = Promise.resolve().then(() => nativeBridge()?.commands?.(terminalId, sessionId)).catch(() => null).then(result => {
    if (current.get(terminalId) !== now) return null;
    if (now.reading !== reading) return now.reading!;
    if (!result?.ok || !Array.isArray(result.value)) return null;
    if (!terminalGone(terminalId)) told.set(terminalId, { sessionId, commands: result.value });
    return result.value;
  });
  now.reading = reading;
  return reading;
}
const NONE: AgentCommand[] = [];

// The commands this session runs without a terminal, for the "/" list. Read ahead in an idle moment once the session is ready, then when the owner starts
// a command (`wanted`) and again when the session's state changes (a command may only be there by then). The owner is never stopped while typing.
export function useNativeCommands(terminalId: string, sessionId: string, wanted: boolean, state: string | undefined): AgentCommand[] {
  const [read, setRead] = useState<{ terminalId: string; sessionId: string; commands: AgentCommand[] } | null>(null);
  const ready = state === 'idle' || state === 'running' || state === 'waiting';
  useEffect(() => { enter(terminalId, sessionId); }, [terminalId, sessionId]);
  useEffect(() => {
    if (!ready || told.get(terminalId)?.sessionId === sessionId || typeof requestIdleCallback !== 'function') return;
    const idle = requestIdleCallback(() => void readCommands(terminalId, sessionId));
    return () => cancelIdleCallback(idle);
  }, [terminalId, sessionId, ready]);
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    void readCommands(terminalId, sessionId).then(commands => { if (active && commands) setRead({ terminalId, sessionId, commands }); });
    return () => { active = false; };
  }, [terminalId, sessionId, wanted, state]);
  const last = told.get(terminalId);
  if (last?.sessionId === sessionId) return last.commands;
  return read?.terminalId === terminalId && read.sessionId === sessionId ? read.commands : NONE;
}
