import { useEffect, useSyncExternalStore, type RefObject } from 'react';
import { MicrophoneCapture, type VoicePhrase } from './voice-audio';
import { voiceContext } from './voice-context';
import type { Result, VoiceCorrectedEvent, VoiceState, VoiceTranscribeOptions, VoiceTranscript } from '../../shared/types';
import { t } from '../../shared/i18n';
import { shortcut } from '../shortcuts/shortcuts';
import { isMac, isLinux } from '../../shared/platform';

// One shared dictation controller: a single microphone, one recording at a time,
// and every terminal's microphone button reflecting the same device and model state.
// label names the terminal being dictated to. Dictation only ever puts the words in: nothing is sent or submitted for the owner.
// opening: the recording has been asked for and the microphone is still starting, so nothing is heard yet.
// draft: what the phrases already recognized while the owner talks say, shown until the words go in.
// corrected: the box whose last dictation was corrected and may go back to the raw words (seq tells one correction from the next).
export type VoiceSnapshot = { microphone: boolean | null; model: VoiceState | null; recording: string | null; opening: boolean; busy: string | null; label: string | null; draft: string;
  corrected: { id: string; seq: number } | null };
let snapshot: VoiceSnapshot = { microphone: null, model: null, recording: null, opening: false, busy: null, label: null, draft: '', corrected: null };
// Audio messages update the meter without notifying React's voice-state subscribers.
let measuredLevel = 0;
export function getVoiceLevel() { return measuredLevel; }
const levelListeners = new Set<() => void>();
// Tells a meter at rest that the level moved.
export function onVoiceLevel(listener: () => void) { levelListeners.add(listener); return () => { levelListeners.delete(listener); }; }
const listeners = new Set<() => void>();
const set = (patch: Partial<VoiceSnapshot>) => { snapshot = { ...snapshot, ...patch }; listeners.forEach(listener => listener()); };

const capture = new MicrophoneCapture();
// from: what had the focus as the dictation was asked for, or as its button ended it.
// left: the box it began in, once that box has left and handed the words on (goesTo).
type Target = { id: string; from: Element | null; sessionId: string; composer: Composer | null; left: Composer | null; onError: (message: string) => void;
  options: VoiceTranscribeOptions; cancelled?: boolean; drop?: () => void };
let target: Target | null = null;
// The recording that was ended and whose words are not in yet, from its last samples to the end of its recognition: it can still be cancelled.
let stopping: Target | null = null;
// One recording recognized in phrases: each phrase cut at a pause goes to the recognizer at once, the rest on Enter.
type Phrases = { id: string; options: VoiceTranscribeOptions; sent: Promise<void>[]; drafts: string[] };
let phrases: Phrases | null = null;
let started = false;
// Microphone opens run one after another, so a cancelled open that finishes late never closes a newer recording.
let opening: Promise<unknown> = Promise.resolve();
// The terminal, or conversation not yet started, the user last clicked or typed in, for Ctrl+T when keyboard focus is elsewhere.
let lastTerminal: string | null = null;
// A reading view showing a terminal's conversation takes the words dictated to that terminal into its message
// box instead. A text box of its own, such as the decision page's
// (data-voice-target="<id>" on it, for the shortcut), takes dictation under its id with no terminal at all.
// A box that can swap words back (write) says where its insert went (at) and its whole text after (value); such a box shows the draft at
// once and takes the correction in its place later. A box that cannot gets only the finished words.
// write's focus is false for a correction that arrives by itself, so it never takes the focus from wherever the owner went; read gives the
// box's text as it is now, before its change has been reported, so words typed a moment ago are never overwritten.
// A box that keeps several drafts says which one the words went into (draft). The correction and 恢复原稿 are then for that draft alone, wherever it is
// by then and whatever the box holds: read and write get it back, read gives null once it is sent or gone, and shows says whether it is in the box.
// A box another one takes over (a conversation not yet started) says under which id its words go on (goesTo): a dictation under way as it leaves goes on
// there, into the box that stands there by then, or through its own insert while none can take the words. insert and available are told that id.
type Inserted = { at: number; value: string; draft?: string };
type Write = (value: string, caret: number, focus?: boolean, draft?: string) => void;
type BoxOptions = { sessionId?: string; write?: Write; read?: (draft?: string) => string | null; shows?: (draft: string) => boolean;
  goesTo?: () => string };
type Insert = (text: string, id: string) => Inserted | void;
type Composer = BoxOptions & { insert: Insert; available: (id: string) => boolean };
const composers = new Map<string, Composer>();
export function dictateInto(id: string, insert: Insert, { available = () => true, ...options }: BoxOptions & { available?: Composer['available'] } = {}) {
  const composer: Composer = { ...options, insert, available };
  composers.set(id, composer);
  return () => {
    if (composers.get(id) === composer) composers.delete(id);
    const going = target ?? stopping;
    if (going && (going.left ? going.id === id : going.composer === composer)) leaveBox(going, composer);
    if (placed?.composer === composer || waiting?.placed.composer === composer && !waiting.placed.draft) forgetCorrection(id);
  };
}

// The box of a dictation under way goes: the words go on where it says, else the dictation ends with it. One handed on already stays with its terminal.
function leaveBox(going: Target, composer: Composer) {
  const to = composer.goesTo?.() ?? (going.left ? going.id : null), left = going.left ?? composer;
  if (to === null || !left.available(to)) { void cancelDictation(); return; }
  going.left = left;
  if (to === going.id) return;
  going.id = to; set(snapshot.recording ? { recording: to } : { busy: to });
}
// The box the words of a dictation go into now; null once there is none.
function takerOf({ id, composer, left }: Target): Composer | null {
  const now = composers.get(id);
  if (left) return now?.available(id) ? now : left.available(id) ? left : null;
  return composer && now === composer && now.available(id) ? now : null;
}

// The words dictation last put into one box: where they start, the words now there, the raw recognition, and the box's whole text
// right after — its version: any other text means the owner edited it (or sent it), and the record is gone.
type Placed = Inserted & { id: string; composer: Composer; text: string; rawText: string };
const UNDO_MS = 5000, LATE_MS = 1500;
let placed: Placed | null = null, waiting: { correctionId: string; placed: Placed } | null = null, correctionSeq = 0;
function forgetCorrection(id: string) {
  if (waiting?.placed.id === id) waiting = null;
  if (placed?.id === id) { placed = null; set({ corrected: null }); }
}
// The box reports every change of its text; one that is not the text dictation left ends the offer to restore and drops a late correction, unless the words
// went into a draft that is out of the box with them.
export function voiceBoxChanged(id: string, value: string) {
  const late = waiting?.placed.id === id ? waiting.placed : null, aside = late?.draft && !late.composer.shows?.(late.draft) ? late.draft : null;
  if (placed?.id === id && placed.value !== value || late && (aside ? late.composer.read?.(aside) : value) !== late.value) forgetCorrection(id);
}
export const dismissVoiceCorrection = forgetCorrection;
const live = (record: Placed) => composers.get(record.id) === record.composer && record.composer.available(record.id);
// A box whose text is no longer what dictation left keeps it: the swap is dropped.
function swap(record: Placed, text: string, focus: boolean): Placed | null {
  if (record.composer.read && record.composer.read(record.draft) !== record.value) return null;
  const value = record.value.slice(0, record.at) + text + record.value.slice(record.at + record.text.length);
  record.composer.write!(value, record.at + text.length, focus, record.draft);
  return { ...record, text, value };
}
// For five seconds 恢复原稿 puts the raw words back where the corrected ones are; the line stands over the box, so only for words that are in it.
function offerUndo(record: Placed) {
  if (record.draft && !record.composer.shows?.(record.draft)) return;
  placed = record; const seq = ++correctionSeq;
  set({ corrected: { id: record.id, seq } });
  setTimeout(() => { if (placed === record) forgetCorrection(record.id); }, UNDO_MS);
}
export function restoreVoiceDraft(id: string) {
  const record = placed;
  if (record?.id !== id) return;
  forgetCorrection(id);
  if (live(record)) swap(record, record.rawText, true);
}
// A correction that arrives within 1.5 s replaces the draft in place, unless the box changed or went meanwhile; a later one is dropped.
function corrected(event: VoiceCorrectedEvent) {
  const held = waiting;
  if (!held || held.correctionId !== event.id) return;
  waiting = null;
  const text = event.text.trim();
  if (!event.corrected || !text || text === held.placed.text || !held.placed.draft && !live(held.placed)) return;
  const swapped = swap(held.placed, text, false);
  if (swapped) offerUndo(swapped);
}
function put(id: string, composer: Composer, said: VoiceTranscript) {
  forgetCorrection(id);
  const text = said.text.trim(), rawText = said.rawText?.trim() || text, spot = composer.insert(text, id);
  if (!spot || !composer.write) return;
  const record: Placed = { ...spot, id, composer, text, rawText };
  if (said.pendingCorrectionId) {
    const held = waiting = { correctionId: said.pendingCorrectionId, placed: record };
    setTimeout(() => { if (waiting === held) waiting = null; }, LATE_MS);
  } else if (said.corrected && rawText !== text) offerUndo(record);
}
// Such a text box (the decision page's new work, a review's comments): the words go in at its caret, or at the end
// when it has no focus; sending stays the box's own button.
export function useDictatedBox(id: string, box: RefObject<HTMLTextAreaElement | null>, setText: (text: string) => void) {
  useEffect(() => dictateInto(id, words => {
    const node = box.current;
    if (!node) return;
    const here = document.activeElement === node, at = here ? node.selectionStart : node.value.length, end = here ? node.selectionEnd : node.value.length;
    setText(node.value.slice(0, at) + words + node.value.slice(end));
    node.focus();
    requestAnimationFrame(() => node.setSelectionRange(at + words.length, at + words.length));
  }), [id]);
}
async function refreshMicrophone() {
  try { set({ microphone: (await navigator.mediaDevices.enumerateDevices()).some(device => device.kind === 'audioinput') }); }
  catch { set({ microphone: false }); }
}
// Listing the devices starts the shell's audio and video helper processes, which then stay until the app quits.
// So nothing touches the media devices at startup: the first dictation looks for a microphone and watches it from then on.
let watching: Promise<void> | null = null;
function watchMicrophone() {
  if (!watching) {
    navigator.mediaDevices?.addEventListener('devicechange', () => void refreshMicrophone());
    watching = refreshMicrophone();
  }
  return watching;
}

function start() {
  if (started) return; started = true;
  // The first answer, when it comes after news of the state, is older than what the news said.
  let heard = false;
  window.agentrix.onVoiceState(model => { heard = true; set({ model }); });
  window.agentrix.onVoiceCorrected?.(corrected);
  void window.agentrix.getVoiceState().then(result => { if (result.ok && !heard) set({ model: result.value }); });
  // A request still looking for a microphone is dropped as a recording is cancelled.
  const cancel = () => {
    if (looking) looking.dropped = true;
    if (snapshot.recording || stopping) void cancelDictation();
  };
  document.addEventListener('focusin', event => {
    const element = targetAt(event.target as Element | null);
    if (element) lastTerminal = idOf(element);
  });
  // While recording, Enter and Escape belong to dictation and never reach the terminal. Enter ends the recording
  // and puts the words in, as a second click does; sending is always the owner's own. Escape also drops one still being recognized.
  document.addEventListener('keydown', event => {
    const taken = event.key === 'Escape' ? snapshot.recording || stopping || looking && !looking.dropped : event.key === 'Enter' && snapshot.recording;
    if (!taken || event.isComposing) return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === 'Escape') cancel(); else void finish();
  }, true);
}

function subscribe(listener: () => void) { start(); listeners.add(listener); return () => { listeners.delete(listener); }; }
// The whole voice state, or only the part select reads: a view that reads one value renders only when that value changes, not on every
// draft, level or model news.
export function useVoice(): VoiceSnapshot;
export function useVoice<T>(select: (voice: VoiceSnapshot) => T): T;
export function useVoice<T>(select?: (voice: VoiceSnapshot) => T) { return useSyncExternalStore(subscribe, () => (select ? select(snapshot) : snapshot)); }

function microphoneMessage(error: unknown) {
  const name = (error as DOMException)?.name;
  if (name === 'NotAllowedError') return isMac ? t('麦克风访问被拒绝，请在“系统设置 › 隐私与安全性 › 麦克风”中允许 Kapelo。') : isLinux ? t('麦克风访问被拒绝，请在系统的隐私或声音设置中允许 Kapelo 使用麦克风。') : t('麦克风访问被拒绝，请在 Windows 设置中允许桌面应用使用麦克风。');
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return t('未检测到麦克风，请连接后重试。');
  if (name === 'NotReadableError') return t('麦克风无法使用，可能正被其他程序占用。');
  // Messages thrown in Chinese by the capture code (voice-audio.ts) are looked up here.
  return t(String((error as Error)?.message || error));
}

// The owner may have gone on to another field meanwhile, which then keeps the focus.
function focusTerminal({ id, from }: Target) {
  const at = document.activeElement;
  if (at && at !== document.body && at !== from) return;
  document.querySelector<HTMLTextAreaElement>(`[data-terminal-id="${CSS.escape(id)}"] .xterm-helper-textarea`)?.focus();
}

// A bridge from before phrase recognition (or a test's) recognizes the whole recording at the end instead.
const phrased = () => typeof window.agentrix.transcribeVoiceSegment === 'function' && typeof window.agentrix.finishVoiceSession === 'function'
  && typeof window.agentrix.cancelVoiceSession === 'function';
// A space only between two Latin words; Chinese phrases join directly.
const joinPhrases = (parts: string[]) => parts.filter(Boolean).reduce((text, part) => text + (/[A-Za-z0-9]$/.test(text) && /^[A-Za-z0-9]/.test(part) ? ' ' : '') + part, '');

function sendPhrases(current: Phrases) {
  let seq = 0;
  return (phrase: VoicePhrase) => {
    const at = seq++;
    current.sent.push(phrase.then(wav => wav && phrases === current ? window.agentrix.transcribeVoiceSegment!(current.id, at, wav, current.options) : null).then(result => {
      if (phrases !== current || !result?.ok || !result.value.text.trim()) return;
      current.drafts[at] = result.value.text.trim(); set({ draft: joinPhrases(current.drafts) });
    }).catch(() => {}));
  };
}
// Late phrase results of a dropped recording are ignored, and the recognizer forgets its phrases.
function dropPhrases() {
  const current = phrases; phrases = null;
  if (current) void window.agentrix.cancelVoiceSession?.(current.id);
}

async function cancelDictation() {
  // One being ended is still finish()'s, which stops waiting for the words and clears the window's state once the microphone is released.
  if (stopping) { stopping.cancelled = true; stopping.drop?.(); stopping = null; dropPhrases(); return capture.close(); }
  target = null; measuredLevel = 0; dropPhrases(); await capture.close(); set({ recording: null, opening: false, label: null, draft: '' });
}

// progressive: a box that can swap words takes the draft at once and its correction later; a terminal gets one paste of the finished
// words and never a key to take any back. null: cancelled before its phrases were all recognized.
async function recognize(wav: ArrayBuffer | null, current: Phrases | null, options: VoiceTranscribeOptions,
  progressive: boolean): Promise<Result<VoiceTranscript> | null> {
  if (!current) {
    if (!wav) throw new Error('未检测到声音，请检查麦克风后重试。');
    const result = await window.agentrix.transcribe(wav, options);
    return result.ok ? { ok: true, value: typeof result.value === 'string' ? { text: result.value } : result.value } : result;
  }
  await Promise.all(current.sent);
  if (phrases !== current) return null;
  if (!wav && !current.sent.length) throw new Error('未检测到声音，请检查麦克风后重试。');
  const result = await window.agentrix.finishVoiceSession!(current.id, wav, { ...current.options, progressive });
  if (phrases === current) phrases = null;
  return result;
}

// The words go into the box (a terminal's own input line where there is no box); nothing presses Enter.
async function finish() {
  const current = target; if (!current) return;
  // Ended before the microphone was ready: nothing was heard, so nothing is recognized.
  if (snapshot.opening) return cancelDictation();
  const spoken = phrases, dropped = new Promise<null>(resolve => { current.drop = () => resolve(null); });
  target = null; stopping = current; measuredLevel = 0; set({ recording: null, busy: current.id });
  // Cancelled, or its box gone, it is dropped without a word.
  const currentComposer = () => !current.cancelled && (!current.composer || !!takerOf(current));
  try {
    const wav = await capture.stopRecording(); await capture.close();
    if (!currentComposer()) return;
    const heard = await Promise.race([recognize(wav, spoken, current.options, !!current.composer?.write), dropped]);
    if (!heard) return;
    if (!heard.ok) throw new Error(heard.error);
    if (!heard.value.text.trim()) throw new Error(t('没有识别出文字，请再说一遍。'));
    const { left } = current, composer = left ? takerOf(current) : composers.get(current.id);
    if (!currentComposer() || composer && !left && (!composer.available(current.id) || composer.sessionId && composer.sessionId !== current.sessionId)) return;
    // The words go in now: there is nothing left to cancel.
    stopping = null;
    if (composer) { put(current.id, composer, heard.value); return; }
    const pasted = await window.agentrix.pasteTerminal(current.id, heard.value.text, current.sessionId);
    if (!pasted.ok) throw new Error(pasted.error);
    focusTerminal(current);
  } catch (error) { if (currentComposer()) current.onError(microphoneMessage(error)); }
  finally { stopping = null; if (phrases === spoken) dropPhrases(); await capture.close(); set({ busy: null, label: null, draft: '' }); }
}

// While the first use looks for a microphone, another click or press is the same request, not one to end it. Escape
// drops it, as it cancels a recording; a window covered or minimized meanwhile goes on.
let looking: { dropped: boolean } | null = null;

// Click once to start talking. Click again, press Enter or press Ctrl+T to insert the recognised text into this
// terminal's input for review; the owner sends it.
export async function toggleDictation(id: string, sessionId: string | null, onError: (message: string) => void, label = '',
  from = document.activeElement): Promise<void> {
  if (looking) return;
  if (snapshot.busy) return onError(t('正在识别上一段语音，请稍候。'));
  if (snapshot.recording) {
    if (snapshot.recording !== id) return onError(t('另一个终端正在录音，请先结束那一段。'));
    if (target) target.from = from;
    return finish();
  }
  const composer = composers.get(id) ?? null;
  if (composer && !composer.available(id)) return;
  if (!sessionId && !composers.has(id)) return onError(t('请先启动终端，再使用语音输入。'));
  // The first use looks for a microphone, then takes the request again with what it found.
  if (snapshot.microphone === null) {
    const request = looking = { dropped: false };
    try { await watchMicrophone(); } finally { looking = null; }
    // It was cancelled, or the box it was for went, meanwhile; one that another box took over is asked for there.
    const now = composers.get(id) ?? null;
    return !request.dropped && (now === composer || now && composer?.goesTo) ? toggleDictation(id, sessionId, onError, label, from) : undefined;
  }
  if (snapshot.microphone === false) { void refreshMicrophone(); return onError(t('未检测到麦克风，请连接后重试。')); }
  if (!snapshot.model?.ready) {
    if (snapshot.model?.phase === 'downloading') return onError(t('语音模型正在下载（{percent}%），完成后即可使用。', { percent: snapshot.model.percent }));
    void window.agentrix.prepareVoice();
    return onError(t('语音模型开始下载，完成后即可使用。'));
  }
  // Recording counts from the keypress or click, so an Escape while the microphone is still opening cancels it.
  const element = document.querySelector(`[data-terminal-id="${CSS.escape(id)}"], [data-voice-target="${CSS.escape(id)}"]`);
  const pending: Target = { id, from, sessionId: composer?.sessionId ?? sessionId ?? '', composer, left: null, onError, options: voiceContext(element) };
  target = pending; measuredLevel = 0; set({ recording: id, opening: true, label: label || null, draft: '' });
  // The recognizer is released after a few idle minutes; load it again while the user is speaking.
  void window.agentrix.warmVoice();
  const opened = opening.then(() => target === pending ? capture.open('', level => {
    if (target !== pending) return;
    measuredLevel = Math.min(1, level * 5); levelListeners.forEach(listener => listener());
  }) : undefined);
  opening = opened.catch(() => {});
  try {
    await opened;
    // Cancelled or finished while opening: release the microphone unless a newer dictation already owns it.
    if (target !== pending) { if (!target) await capture.close(); return; }
    // Only now is the microphone heard: the first words are not lost to a cold start, and the window says so from here.
    capture.onLimit = () => void finish();
    phrases = phrased() ? { id: crypto.randomUUID(), options: pending.options, sent: [], drafts: [] } : null;
    capture.startRecording(phrases && sendPhrases(phrases));
    set({ microphone: true, opening: false });
  } catch (error) {
    // Cancelled while opening, the microphone was closed under it: that is no failure to tell.
    const failed = target === pending;
    if (failed) { target = null; measuredLevel = 0; set({ recording: null, opening: false, label: null }); }
    if (!target) await capture.close();
    if (failed && (!composer || takerOf(pending))) onError(microphoneMessage(error));
    void refreshMicrophone();
  }
}

const shown = (element: HTMLElement | null | undefined) => element?.getClientRects().length ? element : null;

// A terminal's split, or the box of a conversation not yet started, around an element; both name the terminal.
function targetAt(element: Element | null | undefined) {
  return element?.closest?.<HTMLElement>('[data-terminal-id]') ?? element?.closest?.<HTMLElement>('[data-voice-target]') ?? null;
}
const idOf = (element: HTMLElement) => element.dataset.terminalId || element.dataset.voiceTarget!;

// Ctrl+T talks to the terminal or text box of its own with keyboard focus, else a text box of its own on screen outside the cards (a
// page that covers the terminals), else the expanded project's current terminal, else the terminal last used, else the only one on
// screen. With the focus in a card it is never another card's: the words would go where the owner is not looking.
function terminalTarget() {
  const takes = (element: HTMLElement | null) => element && (element.dataset.terminalId || composers.has(element.dataset.voiceTarget!)) ? shown(element) : null;
  const focused = document.activeElement, own = takes(targetAt(focused));
  if (own) return own;
  const all = (name: string) => [...document.querySelectorAll<HTMLElement>(`[${name}]`)].filter(takes);
  const boxes = all('data-voice-target'), page = boxes.find(element => !element.closest('.project-panel'));
  if (page) return page;
  const card = focused?.closest('.project-panel'), here = (element: HTMLElement | null | undefined) => element && (!card || card.contains(element)) ? element : null;
  const byId = (name: string) => lastTerminal ? takes(document.querySelector<HTMLElement>(`[${name}="${CSS.escape(lastTerminal)}"]`)) : null;
  const preferred = here(shown(document.querySelector<HTMLElement>('.project-panel.is-focused .is-active-terminal')))
    || here(byId('data-terminal-id') ?? byId('data-voice-target'));
  if (preferred) return preferred;
  const visible = [...all('data-terminal-id'), ...boxes];
  return new Set(visible.map(idOf)).size === 1 ? here(visible[0]) : null;
}

// Ctrl+T starts talking to the current terminal; pressing it again ends the recording and inserts the text.
export async function quickDictation(onError: (message: string) => void) {
  if (snapshot.recording) return finish();
  if (snapshot.busy) return onError(t('正在识别上一段语音，请稍候。'));
  const terminal = terminalTarget();
  if (!terminal) return onError(t('先点一下要输入的终端，再按 {key} 说话。', { key: shortcut('voice') }));
  return toggleDictation(idOf(terminal), terminal.dataset.sessionId || null, onError, terminal.getAttribute('aria-label') || '');
}
