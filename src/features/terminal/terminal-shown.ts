import type { IDisposable, Terminal } from '@xterm/xterm';

// xterm 6.0's render service watches whether its terminal is on screen, and pauses drawing while it is not.
type Entry = { isIntersecting?: boolean; intersectionRatio?: number };
type RenderService = { _isPaused?: unknown; _handleIntersectionChange?: (entry: Entry) => void };
type Listener = (shown: boolean) => void;
const watched = new WeakMap<RenderService, Set<Listener>>();

// Tells when an open terminal comes on screen or leaves it, from xterm's own observer; the first word comes within a frame of open(). A terminal
// about to show is told of before xterm draws it, so what a listener sets is in that one draw. Null when xterm does not say: a changed xterm.
export function onShownChange(terminal: Terminal, changed: Listener): IDisposable | null {
  const service = (terminal as unknown as { _core?: { _renderService?: RenderService } })._core?._renderService, handle = service?._handleIntersectionChange;
  if (!service || typeof handle !== 'function' || typeof service._isPaused !== 'boolean') return null;
  const listeners = watched.get(service) ?? new Set<Listener>();
  if (!watched.has(service)) {
    let shown: boolean | undefined;
    watched.set(service, listeners);
    service._handleIntersectionChange = function (this: RenderService, entry) {
      const next = entry.isIntersecting ?? entry.intersectionRatio !== 0, tell = next !== shown;
      shown = next;
      if (tell && next) for (const listener of [...listeners]) listener(true);
      handle.call(this, entry);
      if (tell && !next) for (const listener of [...listeners]) listener(false);
    };
  }
  listeners.add(changed);
  return { dispose: () => { listeners.delete(changed); } };
}

// Whether a pane has room (a hidden one has none; one covered or scrolled away has), told by the pane each time it is about to be fitted.
const rooms = new WeakMap<Terminal, Listener>();
export function onRoom(terminal: Terminal, told: Listener): IDisposable {
  rooms.set(terminal, told);
  return { dispose: () => { rooms.delete(terminal); } };
}
export function tellRoom(terminal: Terminal, room: boolean) { rooms.get(terminal)?.(room); }
