import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoomLoader, EMPTY_ROOM, type RoomState } from './room-loader';
import { roomKey } from './room-live';
import { usePaneEntries } from './useRoomLive';

// Records per page: a small card that reaches the top reads only the most recent part, and scrolling further asks for more.
export const ROOM_PAGE = 20;

// A pane's room history: nothing is asked until more() (the view calls it when the top of the conversation comes near), and a new session or pane
// starts again from the newest page.
export function useRoomHistory(projectId: string, terminalId: string, session: string | null, paused = false) {
  const [state, setState] = useState<RoomState>(EMPTY_ROOM);
  const loader = useRef<ReturnType<typeof createRoomLoader> | null>(null);
  // What the live room draws now: the current conversation's records a page holds of it are left to it.
  const live = usePaneEntries(projectId, terminalId, paused), held = useRef(live);
  held.current = live;
  useEffect(() => {
    const room = window.agentrix?.room;
    setState(EMPTY_ROOM);
    if (!room) return;
    const current = createRoomLoader((cursor, limit) => room.history(projectId, terminalId, cursor, limit), ROOM_PAGE, setState, undefined,
      () => new Set([...held.current.values()].map(entry => roomKey(entry.id))));
    loader.current = current;
    return () => { current.stop(); if (loader.current === current) loader.current = null; };
  }, [projectId, terminalId, session]);
  const more = useCallback(() => { void loader.current?.more(); }, []);
  return { ...state, more };
}
