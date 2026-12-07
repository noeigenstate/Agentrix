// A message the owner sent that its conversation has not yet shown as received: sending, queued, or never delivered.
export type PendingPrompt = { id: string; role: 'user'; text: string; at: number; sending: boolean; images?: string[]; imageCount?: number; undelivered?: boolean };
// A slash command (/model, /prompts:fix) or shell mode (!ls); a message that starts with a path (/tmp/shot.png) is a message, not a command.
export const isTypedCommand = (text: string) => (/^\/[^\s/]+(?:\s|$)/.test(text) || text.startsWith('!')) && !/[\r\n]/.test(text);
