// Page and render by the same units: adjacent tool calls form one block. A message still queued is not in the conversation yet (the agent has not taken
// it up), so, as the turn identity reads it, it splits neither the steps nor the agent's turn: it waits after the work in hand, before the next message.
export function conversationBlocks(entries) {
  const blocks = [], waiting = [];
  for (const entry of entries) {
    if (entry.queued) { waiting.push([entry]); continue; }
    if (entry.role === 'user') blocks.push(...waiting.splice(0));
    const last = blocks.at(-1);
    if (entry.role === 'tool' && last?.[0].role === 'tool') last.push(entry);
    else blocks.push([entry]);
  }
  return blocks.concat(waiting);
}
