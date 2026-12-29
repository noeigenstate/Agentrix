// How a step that did not finish ended. One cut off before it ended (its turn was stopped, or the app closed under it) counts as failed wherever only
// what passed matters, but nothing went wrong in it: it is never told as a failure. Only a native session's steps carry the flag.
import type { ConversationEntry } from '../../shared/types';

type Tool = ConversationEntry['tool'];
export const cutOff = (tool?: Tool) => !!tool && (tool as { interrupted?: boolean }).interrupted === true;
export const wentWrong = (tool?: Tool) => !!tool?.failed && !cutOff(tool);
