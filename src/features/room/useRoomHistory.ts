import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoomLoader, EMPTY_ROOM, type RoomState } from './room-loader';
import { roomKey } from './room-live';
import { keepRead, readBefore } from './room-shown';
import { usePaneEntries } from './useRoomLive';

// Records per page: a small card that reaches the top reads only the most recent part, and scrolling further asks for more.
export const ROOM_PAGE = 20;

// What the start screen read of the pane, for the view in its place. Beside a live view its current conversation's records are only the older ones (withLive).
function beginning(projectId: string, terminalId: string, standalone: boolean): RoomState {
  const groups = readBefore(projectId, terminalId);
  return !groups.length ? EMPTY_ROOM : { ...EMPTY_ROOM, groups: standalone ? groups
    : groups.map(({ standalone: alone, ...group }) => alone ? { ...group, active: true as const } : group) };
}

// A pane's room history: nothing is asked until more() (the view calls it when the top of the conversation comes near), and a new session or pane
// starts again from the newest page, shown meanwhile what the start screen had read of the pane. standalone: no live view is mounted beside it.
export function useRoomHistory(projectId: string, terminalId: string, session: string | null, paused = false, standalone = false) {
  const begin = useMemo(() => beginning(projectId, terminalId, standalone), [projectId, terminalId, session, standalone]);
  const [state, setState] = useState<RoomState>(begin);
  const loader = useRef<ReturnType<typeof createRoomLoader> | null>(null);
  // What the live room draws now: the current conversation's records a page holds of it are left to it.
  const live = usePaneEntries(projectId, terminalId, paused), held = useRef(live);
  held.current = live;
  useEffect(() => {
    const room = window.agentrix?.room;
    setState(begin);
    if (!room) return;
    const show = (next: RoomState) => {
      setState(next);
      if (standalone || next.pages) keepRead(projectId, terminalId, standalone ? next.groups : []);
    };
    const current = createRoomLoader((cursor, limit) => room.history(projectId, terminalId, cursor, limit), ROOM_PAGE, show, undefined,
      () => standalone ? null : new Set([...held.current.values()].map(entry => roomKey(entry.id))), begin);
    loader.current = current;
    return () => { current.stop(); if (loader.current === current) loader.current = null; };
  }, [projectId, terminalId, session, standalone]);
  const more = useCallback(() => { void loader.current?.more(); }, []);
  return { ...state, more };
}
