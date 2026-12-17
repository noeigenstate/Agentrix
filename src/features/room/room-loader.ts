// Pages of a pane's room history, newest first, each older page put before what is shown. Nothing here is ever an error the owner sees:
// while main's record cannot be read (timelineAvailable false) or a request fails, the same page is asked again a few times, quietly, with
// what could be read of it shown meanwhile; a
// cursor main no longer knows (the room changed) starts again from the newest page. Plain functions and timers, so it runs without React.
import type { Result } from '../../shared/types';
import type { RoomHistoryPage } from '../../shared/room-types';
import { prependPage, type RoomGroup } from './room-entries';

export type RoomState = { groups: RoomGroup[]; loading: boolean; done: boolean; pages: number };
type History = (cursor: string | null, limit: number) => Promise<Result<RoomHistoryPage>>;
// A retry's run returns the page request it starts, so a caller can wait for that request itself.
type Timers = { set: (run: () => Promise<void>, ms: number) => unknown; clear: (timer: unknown) => void };

export const EMPTY_ROOM: RoomState = { groups: [], loading: false, done: false, pages: 0 };
export const RETRY_MS = [1000, 2000, 4000, 8000, 16000];
const systemTimers: Timers = { set: (run, ms) => setTimeout(() => void run(), ms), clear: timer => clearTimeout(timer as ReturnType<typeof setTimeout>) };

export function createRoomLoader(history: History, limit: number, onChange: (state: RoomState) => void, timers: Timers = systemTimers) {
  // whole: the pages read whole, which what is shown of one that was not is put before.
  let whole: RoomState['groups'] = [], state = EMPTY_ROOM, cursor: string | null = null, attempt = 0, timer: unknown = null, stopped = false;
  const set = (next: Partial<RoomState>) => { state = { ...state, ...next }; onChange(state); };
  // A page that could not be read whole is asked again later; once the retries are spent, what came is shown and no more is asked.
  const again = (restart: boolean) => {
    if (attempt >= RETRY_MS.length) { set({ loading: false, done: true }); return; }
    // Not told: what is shown stays on screen until the newest page replaces it.
    if (restart) { cursor = null; whole = []; state = { ...state, groups: [], pages: 0 }; }
    timer = timers.set(() => { timer = null; return fetchPage(); }, RETRY_MS[attempt++]);
  };
  const fetchPage = async () => {
    const result = await history(cursor, limit).catch((error: unknown) => ({ ok: false as const, error: String(error) }));
    if (stopped) return;
    if (!result.ok) { again(cursor !== null); return; }
    const page = result.value;
    const groups = prependPage(page.segments, whole);
    if (!page.timelineAvailable && attempt < RETRY_MS.length) {
      if (page.segments.some(segment => segment.entries.length)) set({ groups });
      again(false); return;
    }
    attempt = 0; cursor = page.nextCursor; whole = groups;
    set({ groups, loading: false, done: !cursor, pages: state.pages + 1 });
  };
  return {
    get state() { return state; },
    // The next older page, when none is on its way and there is one; the request it starts (resolved at once when it starts none).
    more(): Promise<void> {
      if (stopped || state.loading || state.done) return Promise.resolve();
      set({ loading: true });
      return fetchPage();
    },
    stop() { stopped = true; if (timer !== null) timers.clear(timer); },
  };
}
