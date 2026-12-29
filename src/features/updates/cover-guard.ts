// What the cover keeps from the page beneath it, and the focus it gives back. It listens from the start of the page: of two listeners of the window the one
// added first hears a key first, and some windows of the app listen there too.
const HELD = ['keydown', 'keypress', 'keyup', 'paste', 'copy', 'cut', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu',
  'dragstart', 'dragenter', 'dragover', 'drop'];
const PRESS: Record<string, string | undefined> = { keyup: 'keydown', pointerup: 'pointerdown', mouseup: 'mousedown' };
// The window's own buttons on the cover take the pointer.
const onButtons = ({ type, target }: Event) => /^(pointer|mouse|click)/.test(type) && !!(target as Element).closest?.('.window-actions') && cover!.contains(target as Node);
let cover: HTMLElement | null = null, opener: HTMLElement | null = null;
// The keys and buttons pressed while it stands.
const pressed = new Set<string>();

function hold(event: Event) {
  if (!cover || onButtons(event)) return;
  const { code, button, repeat } = event as Partial<KeyboardEvent & PointerEvent>, press = PRESS[event.type], which = `${press ?? event.type} ${code ?? button}`;
  // One pressed before the cover came is let go of beneath, where a drag would go on for good otherwise.
  if (press && !pressed.delete(which)) return;
  if (!press && !repeat) pressed.add(which);
  event.preventDefault(); event.stopImmediatePropagation();
  if (event.type === 'dragover') (event as DragEvent).dataTransfer!.dropEffect = 'none';
}

// Words dictated into a box and a window that opens late ask for the focus. It stays on the cover; the first to ask gets it afterwards where nothing had it before.
function holdFocus({ target }: Event) {
  if (!cover || target === cover) return;
  if (!opener?.isConnected || opener === document.body) opener = target as HTMLElement;
  cover.focus({ preventScroll: true });
}

for (const type of HELD) window.addEventListener(type, hold, true);
window.addEventListener('focusin', holdFocus, true);

// The wheel is listened to only while the cover stands: a listener that may stop it slows every scroll.
const WHEEL = { capture: true, passive: false };
export function guardPage(node: HTMLElement) {
  cover = node; opener = document.activeElement as HTMLElement | null; pressed.clear();
  window.addEventListener('wheel', hold, WHEEL);
  node.focus({ preventScroll: true });
  return () => {
    cover = null;
    window.removeEventListener('wheel', hold, WHEEL);
    if (document.activeElement === node) opener?.focus({ preventScroll: true });
  };
}
