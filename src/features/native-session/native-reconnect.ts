// Continuing a conversation through main's resume: the session that was cut off, and the lead start's latest one. Main picks the conversation
// (the number it saved, else the newest in the provider's history); a lookup that fails is a refusal with its reason, and nothing new starts then.
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import type { Result } from '../../shared/types';
import { nativeBridge, type NativeAgent } from './native-bridge.ts';
import { refreshNativeSession } from './native-store.ts';

// A CLI with no npm package (Antigravity) lists its own conversations: main takes its conversation number on a resume; the others' main keeps.
export const listsConversations = (agent: NativeAgent) => !adapterOf(agent)!.manifest.install.npm;

const refusal = (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) });

// Resumes `conversation` (when its CLI takes the number) on the terminal, then reads the session main started there; a refusal leaves the view as it is.
export async function reconnectNative(terminalId: string, agent: NativeAgent, conversation: string | null): Promise<Result<{ runtimeSessionId: string }>> {
  const bridge = nativeBridge();
  if (!bridge?.resume) return { ok: false, error: '这个版本不能重新连接对话。' };
  const options = conversation && listsConversations(agent) ? { agent, sessionId: conversation } : { agent };
  const resumed = await bridge.resume(terminalId, options).catch(refusal);
  if (resumed.ok) refreshNativeSession(terminalId);
  return resumed;
}
