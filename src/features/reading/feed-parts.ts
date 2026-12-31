// The parts around a conversation feed that a view without a terminal draws the way the reading view does: the speakers' timeline steps, the
// messages not yet in the conversation, the agent at work, the latest round's result, the quoted message, the scroll that follows the newest step and
// the window of the latest blocks that grows a page as the owner reaches its top,
// and the message box's own helpers: the memory of what was sent (↑ ↓), the command list (/) and the @ list (team members and files), with the
// marks of the members a message goes to and its bubble; and the cards of the pictures, pages and videos a text names, what a click on a path in it
// does (plain, or with the modifier) and its words without the closing 【交付】 block.
export { AgentMark, TimelineStep } from './Timeline';
export { InsertEnter, useInsertEnter } from './insert-enter.ts';
// The steps' arrival motion goes with them wherever a view draws them (Timeline.tsx is loaded bare by tests, so it imports no style).
import './reading-motion.css';
export { FileCards } from './FileCards';
export { replyFiles } from './reply-files';
export { openReplyLink } from './reply-links.ts';
export { useReadingPaths } from './useReadingPaths';
export { openLinkInPopup } from '../files/file-popup.ts';
export { withoutDelivery } from '../home/delivery.ts';
export { Markdown } from './Markdown';
export { MessageOptions } from './MessageOptions';
export { asksLast } from './message-questions.ts';
export { DeliveryNotes, missedWords, PendingPromptEntries, RoomTo, UserImages, UserMessage, withRoomSent, type DeliveryNote, type MessageEntry,
  type SentActions } from './PendingPromptEntries';
export { localFilePath, pastedPicture } from './image-input';
export { CheckTags, OwnerDecisionLine, ResultActions, ResultChecks, ResultStatus, WorkingLine } from './ResultCard';
export { ReplyQuote, ResultLead } from './ReplyQuote';
export { latestResult, opensRound, turnOpen, type ResultFacts } from './result-round';
export { useStickToBottom } from './useStickToBottom';
export { blocks, useVisibleTail } from './useVisibleTail';
export type { PendingPrompt } from './pending-prompts';
export { QuoteChip } from './ReadingQuote';
export { attachedName } from './attached-words.ts';
export { ownWords, quoteExcerpt, splitQuote, withQuote, type MessageQuote } from './message-quote';
export { useComposerHistory } from './useComposerHistory';
export { isCommandDraft, useCommandPalette } from './useCommandPalette';
export { commandList, composerAria } from './CommandList';
export { useMentions } from './useMentions';
export { MentionPalette, MentionTargets } from './MentionPalette';
export { canWithdraw, deliveryNote, leadingMark, leadMarked, markedWords, memberLabel, roomSent, sendToRoom, watchRoomSent, withdrawFromRoom, withReceipts, type MentionTarget, type RoomSent } from './room-mentions.ts';
