// What main hears of a card's message box: whether it holds a draft and whether the owner is in it. Main keeps the process of such a session. Each card
// says so as it opens (a window loaded again included) and when it changes, and that neither holds as it closes.
import { nativeBridge } from './native-bridge.ts';

const cards = new Map<string, () => void>();
let entered: string | null = null;

export function boxFocused(terminalId: string, focused: boolean) {
  if (focused === (entered === terminalId)) return;
  const left = entered;
  entered = focused ? terminalId : null;
  if (left && focused) cards.get(left)?.();
  cards.get(terminalId)?.();
}

export function tellBox(terminalId: string, hasDraft: () => boolean, watch: (listener: () => void) => () => void) {
  let told = '';
  const tell = (draft: boolean, focused: boolean) => {
    if (told === `${draft}/${focused}`) return;
    told = `${draft}/${focused}`;
    void nativeBridge()?.composer?.(terminalId, { draft, focused });
  };
  const changed = () => tell(hasDraft(), entered === terminalId), stop = watch(changed);
  cards.set(terminalId, changed); changed();
  return () => {
    stop(); cards.delete(terminalId);
    if (entered === terminalId) entered = null;
    tell(false, false);
  };
}
