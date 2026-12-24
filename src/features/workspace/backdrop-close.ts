import type { MouseEvent } from 'react';

// A modal dialog closes on its backdrop only when the press and the release are both on it. The browser sends the click of a drag to what holds both ends,
// so a press inside the dialog let go outside it (selecting a field's text) also reached the dialog as a click on itself. `press` is a ref of the dialog's.
type Press = { current: boolean };
const onBackdrop = (event: MouseEvent) => event.target === event.currentTarget;

export function backdropDown(press: Press, event: MouseEvent) { press.current = onBackdrop(event); }

export function backdropUp(press: Press, event: MouseEvent) { press.current &&= onBackdrop(event); }

// Whether this click was pressed and let go on the backdrop; it ends the press.
export function backdropClicked(press: Press, event: MouseEvent) {
  const whole = press.current && onBackdrop(event);
  press.current = false;
  return whole;
}
