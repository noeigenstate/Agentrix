import { motionReduced } from './motion.ts';

// Told to the view a message is in, before the app goes to it: a view that follows its end lets go for it as for the reader's own scrolling
// (useStickToBottom.ts), where it would go back to the end as soon as the glide stops.
export const MESSAGE_JUMP = 'agentrix-jump';
/** Goes to a message at the reader's word (需要你决定, a quote): to the middle of its view, at once when motion is reduced. */
export function jumpToMessage(message: HTMLElement) {
  message.dispatchEvent(new Event(MESSAGE_JUMP, { bubbles: true }));
  message.scrollIntoView({ block: 'center', behavior: motionReduced() ? 'instant' : 'smooth' });
}
