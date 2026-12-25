// The words of the message box, drawn by the box alone: a key in a long conversation redraws neither the conversation nor what stands around the box.
import { cloneElement, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactElement, type RefObject, type TextareaHTMLAttributes } from 'react';
import { draftsOf, watchDrafts, type TerminalDrafts } from './draft-handoff.ts';

// Words that are nobody's but the box's: there are some (the send button), they open no "/" list and no "!" note, and hold no "@".
const ordinary = (text: string) => !!text.trim() && !/^[/!]/.test(text) && !text.includes('@');
const sameBut = <T extends object>(but: keyof T, before: T, now: T) =>
  ([...new Set([...Object.keys(before), ...Object.keys(now)])] as (keyof T)[]).every(key => key === but || before[key] === now[key]);
// Whether two states of a terminal's drafts differ in nothing the session's view has to draw: only in the box's words, ordinary before and after.
export const onlyWords = (before: TerminalDrafts, now: TerminalDrafts) =>
  ordinary(before.box.text) && ordinary(now.box.text) && sameBut('box', before, now) && sameBut('text', before.box, now.box);

type Box = ReactElement<TextareaHTMLAttributes<HTMLTextAreaElement>>;
type Input = RefObject<HTMLTextAreaElement | null>;
// The box with these words. They are put into it here and not by React, which also writes a controlled box's words into its text node: that changes the page's
// tree at every key, and each :has() rule above the box then restyles the whole app.
function usePlacedWords(input: Input, text: string, box: Box) {
  // Before the view's own layout effects, which put the caret into these words.
  useLayoutEffect(() => { const node = input.current; if (node && node.value !== text) node.value = text; });
  return cloneElement(box, { value: undefined, defaultValue: '' });
}
// The same for a box drawn with its words at every key: its one child's value is put into it.
export const PlacedWords = ({ input, children }: { input: Input; children: Box }) => usePlacedWords(input, String(children.props.value ?? ''), children);

// The box (its one child, drawn by the view with the words of that moment) with the words as they are now: those of a sent message ↑ brought (walked), else
// the draft's. onTyped hears each change of the words that the view, which tells of those it draws itself, has not drawn: also back to the ones it drew last.
export function BoxWords({ terminalId, walked, input, onTyped, children }: {
  terminalId: string; walked: string | null; input: Input; onTyped: (text: string) => void; children: Box;
}) {
  const read = () => draftsOf(terminalId).box.text, own = useSyncExternalStore(watchDrafts, read, read), text = walked ?? own, drawn = children.props.value;
  const heard = useRef(drawn);
  useEffect(() => { heard.current = drawn; }, [drawn]);
  useEffect(() => { if (text !== heard.current) { heard.current = text; onTyped(text); } }, [text]);
  return usePlacedWords(input, text, children);
}
