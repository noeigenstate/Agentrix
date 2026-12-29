import { useEffect, useRef, useState } from 'react';
import { t } from '../../shared/i18n';
import { conversationIn } from '../../shared/room-types.ts';
import { openSeats, readRoutingCommand } from '../../shared/routing-command.ts';
import type { Result } from '../../shared/types';
import { showingOf } from '../../shared/workspace-gone.ts';
import { leaveConversation } from './draft-handoff.ts';
import { nativeBridge, type MembersWorking } from './native-bridge.ts';
import { optionPatch, optionTold, optionUsage, permissionChoices, type Choice, type ComposerAction } from './native-composer.ts';
import { nativeItem, refreshNativeSession } from './native-store.ts';
import { readPanel } from './panel-read.ts';
import type { PanelAgent, PanelCommand, PanelState } from './native-panel.ts';
import { errorWords } from './native-words';

// An unavailable or failed main-process call reads as a refusal with its reason. Whatever it says for a terminal closed meanwhile is nobody's, taken or
// refused and also when the same id shows again: null.
async function ask<T>(terminalId: string, call: Promise<Result<T>> | undefined): Promise<Result<T> | null> {
  const showing = showingOf(terminalId);
  const result = await (call ?? Promise.resolve({ ok: false as const, error: t('当前版本还不支持这个命令') }))
    .catch(error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
  return showingOf(terminalId) === showing ? result : null;
}

// The native controls of both providers: the main-process calls, shared choice menus,
// and the line that says what was set. `clear` empties the box when the words are taken, `restore` puts them back if main refuses them (here: still in the
// conversation they were typed in, and why; into the box only then, and unless something new was typed meanwhile), `onError` shows a refusal. A new conversation
// shuts the box until the card shows the new session: the view of this one goes with it.
export function useComposerActions({ projectId, terminalId, sessionId, agent, clear, restore, onError }: {
  projectId: string; terminalId: string; sessionId: string; agent: PanelAgent; clear: () => void;
  restore: (words: string, here: boolean, reason: string) => void; onError: (message: string | null) => void;
}) {
  const [menu, setMenu] = useState<Choice[] | null>(null), [told, setTold] = useState<{ text: string } | null>(null), [renewing, setRenewing] = useState(false);
  const [panel, setPanel] = useState<PanelState | null>(null), asked = useRef(0);
  // How many members a new conversation would stop, while the owner is asked about it (NewConversationAsk).
  const [membersAsk, setMembersAsk] = useState<number | null>(null);
  // The newest request whose answer opens something over the box (the seats dialog, the /permissions menu): a change of the box (forget), another
  // session or this view gone voids those asked before it, so a late answer never opens over words typed since.
  const opening = useRef(0);
  useEffect(() => () => { opening.current++; }, [projectId, terminalId, sessionId]);
  // What was set is told for two seconds.
  useEffect(() => {
    if (!told) return;
    const timer = setTimeout(() => setTold(null), 2000);
    return () => clearTimeout(timer);
  }, [told]);
  // What a refusal of these words does, made as they go out: a command is for the conversation it was typed in, so in another one it never waits in the box.
  // A pick from the menu has no words: its refusal is only told, and leaves the box and what was asked since alone.
  const refusalOf = (words: string) => {
    const conversation = conversationIn(terminalId);
    return (error: string) => { const message = errorWords(error); if (words) restore(words, conversationIn(terminalId) === conversation, message); onError(message); };
  };

  const apply = async (value: string, words: string) => {
    const patch = optionPatch('permissions', value);
    if (!patch) return onError(optionUsage());
    const refuse = refusalOf(words), result = await ask(terminalId, nativeBridge()?.runOptions?.(terminalId, sessionId, patch));
    if (result?.ok) setTold({ text: optionTold('permissions', result.value, value) }); else if (result) refuse(result.error);
  };
  const choices = async (words: string) => {
    const request = opening.current, refuse = refusalOf(words), now = await ask(terminalId, nativeBridge()?.runOptions?.(terminalId, sessionId, {}));
    if (!now || request !== opening.current) return;
    if (!now.ok) return refuse(now.error);
    setMenu(permissionChoices(now.value.permissions));
  };
  // A new conversation starts on a clean screen: the room (src/features/room, loaded apart) drops the old one's live items on the window event
  // agentrix:new-conversation before the card shows the new session. Main says no more of the messages the old one still kept for somebody. Its answer can come
  // once the window knows of the new conversation already (leaveConversation): what the room and the owner said since is the new one's and stays, and the
  // owner's bubbles of the old one go by where each was sent. While members work main does nothing at first and the owner is asked: the box is open
  // again meanwhile, and the command does not come back into it.
  const renew = async (words: string, take: () => void, stopMembers = false) => {
    const answered = leaveConversation(terminalId, sessionId), refuse = refusalOf(words);
    setMembersAsk(null); setRenewing(true); take();
    const result = await ask(terminalId, nativeBridge()?.newConversation?.(terminalId, sessionId, ...(stopMembers ? [{ stopMembers }] as const : [])));
    if (!result) return;
    if (result.ok) {
      if (answered(true)) window.dispatchEvent(new CustomEvent('agentrix:new-conversation', { detail: { projectId, terminalId } }));
      refreshNativeSession(terminalId); return;
    }
    answered(false); setRenewing(false);
    const { code, count } = result as Partial<MembersWorking>;
    if (code === 'members-working' && count) return setMembersAsk(count);
    refuse(result.error);
  };
  const answerMembers = (stop: boolean) => {
    if (membersAsk === null) return;
    setMembersAsk(null);
    if (stop) { onError(null); void renew('', () => {}, true); }
  };

  // /status, /usage, /context and /cost: the window opens at once on its loading state and fills with what main read. The query is no message of the
  // conversation — it leaves no bubble and takes no turn — so the box is emptied for good, and the window shows a failure itself. Closing the window drops
  // an answer still on its way; the refresh button asks the same again.
  const query = async (command: PanelCommand, fromBox = true) => {
    const mine = ++asked.current;
    if (fromBox) clear();
    setMenu(null); setPanel({ agent, command, state: 'loading' });
    const result = await ask(terminalId, nativeBridge()?.send(terminalId, sessionId, crypto.randomUUID(), `/${command}`));
    if (!result || mine !== asked.current) return;
    const answer = result.ok ? readPanel(agent, result.value) : null;
    setPanel(answer ? { agent, command, state: 'ready', panel: answer } : { agent, command, state: 'failed', error: result.ok ? t('这个会话没有返回状态') : errorWords(result.error) });
  };
  const closePanel = () => { asked.current++; setPanel(null); };
  const refresh = () => { if (panel) void query(panel.command, false); };

  // `action` is what `composerAction` found in `words`. Words that were never in the box (the owner's first message, sent before the session ran: fromBox
  // false) leave the box alone when taken, and a refusal brings them into it; the box's own words are only told why, since they are still there.
  const run = async (action: ComposerAction, words: string, fromBox = true) => {
    opening.current++;
    setTold(null); onError(null);
    const take = () => { if (fromBox) clear(); }, refuse = refusalOf(words), decline = (message: string) => (fromBox ? onError(message) : refuse(message));
    if (action.kind === 'unsupported') return decline(t(action.reason));
    if (action.kind === 'routing') {
      setMenu(null); closePanel();
      const request = opening.current;
      const target = { projectId, terminalId };
      const { info, notice } = await readRoutingCommand(target);
      if (request !== opening.current) return;
      // Settings that could not be read open nothing and take nothing: the words stay for another try.
      if (!info) return decline(t(notice));
      take(); setTold({ text: t(notice) }); openSeats({ ...target, info });
      return;
    }
    if (action.kind === 'new') return renew(words, take);
    if (action.kind === 'panel') return query(action.command, fromBox);
    if (action.kind === 'shell') {
      if (!action.command) return;
      take();
      const id = crypto.randomUUID(), result = await ask(terminalId, nativeBridge()?.shell?.(terminalId, sessionId, id, action.command));
      // A refusal before the command ran gives the words back; one after it ran (its card has an exit code or output) must not, or Enter would run it again.
      if (!result || result.ok) return;
      const card = nativeItem(terminalId, `shell:${id}`)?.content;
      if (card && (card.exitCode != null || card.output || card.modelDelivery === 'unknown')) onError(errorWords(result.error)); else refuse(result.error);
      return;
    }
    const { value } = action;
    if (value && !optionPatch('permissions', value)) return decline(optionUsage());
    take();
    return value ? apply(value, words) : choices(words);
  };
  const choose = (value: string) => {
    if (!menu) return;
    setMenu(null);
    void apply(value, '');
  };
  const forget = () => { opening.current++; setMenu(null); setTold(null); };

  return { menu, told: told?.text ?? null, renewing, membersAsk, answerMembers, panel, closePanel, refresh, run, choose, close: () => setMenu(null), forget };
}
