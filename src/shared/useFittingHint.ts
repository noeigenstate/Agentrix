// A textarea's placeholder is clipped without an ellipsis (Chromium ignores text-overflow there), so a hint that does not fit gives way to a
// shorter one instead of being cut mid-word. hints run from the longest to the shortest; the first that fits on the box's one line is shown,
// and none when even the shortest does not (an empty placeholder, never a cut-off one). The first hint is the full one: whenever the shown
// hint is not it, the box carries the full hint as its tooltip and accessible description, so no shortcut is lost to a narrow box.
import { type CSSProperties, type RefObject, useLayoutEffect, useState } from 'react';

// -1 when no hint fits.
export const fittingIndex = (hints: string[], room: number, width: (text: string) => number) => hints.findIndex(hint => width(hint) <= room);

// The visually hidden element a shortened box points to with aria-describedby.
export const HIDDEN_NOTE: CSSProperties = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' };

// What a box needs besides its placeholder: the full hint as title and description when the shown one is a shortened form (or none).
export const fullHintProps = (hints: string[], shown: string, noteId: string) =>
  shown === hints[0] ? {} : { title: hints[0], 'aria-describedby': noteId };

// The room the box has on its line, worked out from its row rather than from its own width: a textarea that sizes to its content (field-sizing) is as wide as the hint it shows, so
// when no hint fits and the placeholder is empty its own width is 0 and would never grow back. The row's inner width less the other items in flow (buttons) and the gaps is the box's share.
export const rowRoom = (inner: number, gap: number, siblings: number[]) => Math.max(0, inner - siblings.reduce((sum, width) => sum + width, 0) - gap * siblings.length);

function roomOf(node: HTMLTextAreaElement, own: number) {
  const row = node.parentElement; if (!row) return own;
  const rowStyle = getComputedStyle(row), gap = parseFloat(rowStyle.columnGap) || 0;
  const inner = row.clientWidth - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight);
  const siblings = [...row.children].filter(child => child !== node && getComputedStyle(child).position !== 'absolute' && getComputedStyle(child).display !== 'none').map(child => (child as HTMLElement).offsetWidth);
  return Math.max(own, rowRoom(inner, gap, siblings));
}

// The room is read only when the browser reports the box's or its row's size, right after it lays them out (observing them counts as a first
// report): never in the middle of a render, where reading styles would make the page lay itself out again. An unchanged answer changes nothing.
// A box that grows line by line with its words has the room it had: only another width, or another height of the empty box (another text size), is measured.
export function useFittingHint(box: RefObject<HTMLTextAreaElement | null>, hints: string[]) {
  const [index, setIndex] = useState(0), key = hints.join('\n');
  useLayoutEffect(() => {
    const node = box.current, canvas = document.createElement('canvas').getContext('2d');
    if (!node || !canvas) return;
    let measured = '', empty = 0, told = -1;
    const fit = () => {
      if (!node.value) empty = node.clientHeight;
      const size = [node.clientWidth, node.parentElement?.clientWidth, empty].join(' ');
      if (size === measured) return;
      measured = size;
      const style = getComputedStyle(node);
      canvas.font = style.font;
      const fits = fittingIndex(hints, roomOf(node, node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)), text => canvas.measureText(text).width);
      if (fits !== told) setIndex(told = fits);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    if (node.parentElement) observer.observe(node.parentElement);
    return () => observer.disconnect();
  }, [box, key]);
  return hints[index] ?? '';
}
