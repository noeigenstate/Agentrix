// What the agent waits for you to decide: allow a command, a file change or a permission once, start its plan, answer its questions or visit a page. Nothing is allowed by
// itself — a card stays until you answer or the main process resolves it (stop and session end deny it there). The answer goes to the main
// process by the request's id; a secret answer lives only in this card's work until sent.
import { lazy, Suspense, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { ArrowLeft, Check } from '@phosphor-icons/react';
import { Lexer, walkTokens } from 'marked';
import { t } from '../../shared/i18n';
import { isSeen } from '../../shared/seen.ts';
import { cardShown, followWork, keepWork, workOf } from '../owner-questions/kept-words.ts';
import { askRequest, plainWords, requestKey } from '../owner-questions/question-list.ts';
import { columnWith, followQuestionInColumn } from '../owner-questions/shown-question.ts';
import { type NativeAnswer, nativeBridge, openProjectLink } from './native-bridge.ts';
import { webAddress, type NativeRequest, type Payload } from './native-model.ts';
import './native-request.css';

// The conversation's own reader, asked for by a plan alone; until it is there the plan is its plain words.
const Markdown = lazy(() => import('../reading/feed-parts').then(module => ({ default: module.Markdown })));

// Markdown draws nothing for a line that defines a link ("[name]: address "title""), so in a plan that has one the line's bracket is written as a plain
// character and the line is read with the rest; any other plan is drawn as it came. Code and HTML are shown as written already: each bracket is lexed
// with a mark in its place, a character main writes out and no plan holds, and those that land in code get their bracket back.
const DEFINITION = /^([ \t>*+\-\d.)]*)\[(?=(?:\\[^]|[^[\]\\])+\]:)/gm, MARKED = /\ufff0(\d+)\ufff0/g;
const lexed = (text: string) => new Lexer({ gfm: true }).lex(text);
function wholePlan(plan: string) {
  if (!Object.keys(lexed(plan).links).length) return plan;
  const code = new Set<string>();
  let count = 0;
  const marked = plan.replace(DEFINITION, (_, before: string) => `${before}\ufff0${count++}\ufff0`);
  walkTokens(lexed(marked), token => {
    if (token.type === 'code' || token.type === 'codespan' || token.type === 'html') for (const [, place] of (token.text as string).matchAll(MARKED)) code.add(place);
  });
  return marked.replace(MARKED, (_, place: string) => (code.has(place) ? '[' : '&#91;'));
}

// What drawing a plan would still leave out opens it in Source: a link definition beside a formula, whose rules only the reader has (a fence or a comment
// mark inside one shifts what follows), the words after a fence's language, and a table row's cells past its header. Read from the plain lines, so code
// that looks like one of these opens in Source too, where nothing is lost.
const FORMULA = /\$[^$\n]*\$|\\[([]/, FENCE_WORDS = /^[ \t>*+\-\d.)]*(?:`{3,}(?=[^`\n]*$)|~{3,})[^\S\n]*\S+[^\S\n]+\S/m, TABLE_RULE = /^(?=.*-)(?=.*[|:])[ \t>|:-]+$/;
const cells = (line: string) => line.replace(/\\[^]/g, '').replace(/^[ \t>]*\|?|\|?[ \t]*$/g, '').split('|').length;
function leavesOut(plan: string) {
  if (FORMULA.test(plan) && plan.includes(']:') || FENCE_WORDS.test(plan)) return true;
  let columns = Infinity;
  return plan.split(/\r\n?|\n/).some(line => {
    if (TABLE_RULE.test(line)) columns = cells(line);
    else if (/^[ \t>]*$/.test(line)) columns = Infinity;
    return cells(line) > columns;
  });
}

// Main writes out the hidden characters of a plan, but an entity (&#x202E;) becomes a real one only as it is drawn, so the drawn words are read once more.
// A formula and a diagram hold invisible characters of their own making: there only those that turn the direction are written out.
const HIDDEN = /(?![\t\n\ufe0e\ufe0f])[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029\ufff9-\ufffb]/gu, TURNS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const written = (mark: string) => { const code = mark.codePointAt(0)!.toString(16); return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`; };
export function writeOut(root: Node) {
  const words = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = words.nextNode() as Text | null; node; node = words.nextNode() as Text | null) {
    const shown = node.data.replace(node.parentElement?.closest('svg, .katex') ? TURNS : HIDDEN, written);
    if (shown !== node.data) node.data = shown;
  }
}

// The plan as a document, or its exact source.
function Plan({ plan, source }: { plan: string; source: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  // The reader comes later, and lays a long plan out later still: each time before the page is painted.
  useLayoutEffect(() => {
    const drawn = box.current;
    if (!drawn) return;
    const watch = new MutationObserver(() => writeOut(drawn));
    watch.observe(drawn, { childList: true, subtree: true, characterData: true });
    writeOut(drawn);
    return () => watch.disconnect();
  }, [source]);
  return source ? <pre className="reading-choice-context native-preview">{plan.replace(HIDDEN, written)}</pre>
    : <div ref={box} className="native-plan"><Suspense fallback={plan}><Markdown text={wholePlan(plan)} cards={false} /></Suspense></div>;
}

// What Agentrix itself states about the request, an item each, and under it what the agent wrote, in a box of its own: they scroll together above the buttons.
// Many statements scroll by themselves (native-request.css), so that the start of the agent's text is in sight under them. In a low card a line pinned to the
// foot of the box (placed there by the sheet) says that more follows.
type ToldProps = { facts: string[]; preview: string; plan: boolean; source: boolean; label: string };
function Told({ facts, preview, plan, source, label }: ToldProps) {
  const by = useId();
  return <div className="native-told" role="region" tabIndex={0} aria-label={label}>
    <p className="native-more" aria-hidden={true}>{t('下面还有 ↓')}</p>
    {facts.length > 0 && <>
      <p id={by} className="native-by">{t('Kapelo 的说明')}</p>
      <div className="native-stated"><ul className="native-facts" aria-labelledby={by}>{facts.map((fact, index) => <li key={index}>{fact}</li>)}</ul></div>
      {preview && <p className="native-by">{t('它写的内容')}</p>}
    </>}
    {preview && (plan ? <Plan plan={preview} source={source} /> : <pre className="reading-choice-context native-preview">{preview}</pre>)}
  </div>;
}

const KIND_WORDS: Record<string, string> = {
  command: '它要运行命令', 'file-change': '它要修改文件', permissions: '它要更多权限', tool: '它要使用工具', question: '它有问题要问你', elicitation: '它需要你填写信息',
  plan: '它写好了计划，等你确认',
};

type Draft = { picked: string[]; typed: string };
type Drafts = Record<string, Draft>;
const NONE: Draft = { picked: [], typed: '' };
// The ids and kinds are the agent's own words, so only what the record holds itself is read (a question named "constructor" has no draft yet).
const own = <Value,>(record: Readonly<Record<string, Value>>, key: string) => (Object.hasOwn(record, key) ? record[key] : undefined);

const word = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
type Choice = { label: string; value: string; description: string | null };
// A choice's value is what is sent: the option's own words, or true and false for a yes or no.
function options(question: Payload): Choice[] {
  if (question.type === 'boolean') return [{ label: t('是'), value: 'true', description: null }, { label: t('否'), value: 'false', description: null }];
  if (!Array.isArray(question.options)) return [];
  return question.options.map(option => {
    const label = typeof option === 'string' ? option : word((option as Payload)?.label) ?? '';
    return { label, value: label, description: word((option as Payload)?.description) };
  }).filter(option => option.label);
}
const keyOf = (question: Payload, index: number) => word(question.id) ?? word(question.question) ?? String(index);
// Two questions may read the same: a draft is kept by the question's place too.
const draftKey = (question: Payload, index: number) => `${index}/${keyOf(question, index)}`;
const isMultiple = (question: Payload) => question.multiSelect === true || question.multiple === true;
export const isSecret = (question: Payload) => question.isSecret === true || question.secret === true;
const isOptional = (question: Payload) => question.required === false;
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i, INTEGER = /^[+-]?\d+$/;
// What is wrong with the number typed so far; an empty field is no mistake.
function faultOf(question: Payload, draft: Draft) {
  const typed = draft.typed.trim();
  if (typed && question.type === 'integer' && !(INTEGER.test(typed) && Number.isSafeInteger(Number(typed)))) return t('请填写整数。');
  if (typed && question.type === 'number' && !(NUMBER.test(typed) && Number.isFinite(Number(typed)))) return t('请填写数字。');
  return null;
}

// One question's answer: your own words or your pick (a multiple one, both); empty when you gave none.
const answerOf = (question: Payload, draft: Draft): string | string[] | null => {
  const typed = draft.typed.trim();
  if (isMultiple(question)) return [...new Set([...draft.picked, ...(typed ? [typed] : [])])];
  return typed || draft.picked[0] || null;
};
// How far an arrow moves the pick among a single question's options.
const STEPS: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };

// One question: its options (a pick, or several for a multiple one) and a field of your own words; a secret one is a password field. A single question has
// one answer at a time, so what is checked is what goes: a pick empties your words and your words un-pick the option. Its options are a radio group: Tab
// reaches the one picked (else the first) and an arrow picks the next one and moves the focus to it. closed: it takes no words of your own.
function Question({ question, draft, onChange, disabled, closed }: { question: Payload; draft: Draft; onChange(draft: Draft): void; disabled: boolean; closed: boolean }) {
  const choices = options(question), multiple = isMultiple(question), secret = isSecret(question);
  const title = word(question.question) ?? word(question.header) ?? '', toggle = (value: string) => onChange(multiple
    ? { ...draft, picked: draft.picked.includes(value) ? draft.picked.filter(entry => entry !== value) : [...draft.picked, value] }
    : { picked: draft.picked[0] === value ? [] : [value], typed: '' });
  const yesNo = question.type === 'boolean', fault = faultOf(question, draft), faultId = useId();
  const type = (typed: string) => onChange({ typed, picked: multiple || !typed.trim() ? draft.picked : [] });
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = own(STEPS, event.key);
    if (multiple || !step) return;
    event.preventDefault();
    const next = (index + step + choices.length) % choices.length;
    onChange({ picked: [choices[next].value], typed: '' });
    (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  };
  const reached = Math.max(0, choices.findIndex(choice => draft.picked.includes(choice.value)));
  return <fieldset className="native-ask" disabled={disabled}>
    <legend className="reading-question-title">{title}{isOptional(question) && <> <span className="reading-choice-who">{t('（可选）')}</span></>}</legend>
    {choices.length > 0 && <div className={`reading-choice-options${multiple ? ' is-multi' : ''}`} role={multiple ? 'group' : 'radiogroup'} aria-label={title}>
      {choices.map((choice, index) => {
        const on = draft.picked.includes(choice.value);
        return <button type="button" key={`${index}/${choice.label}`} role={multiple ? 'checkbox' : 'radio'} aria-checked={on} tabIndex={multiple ? undefined : index === reached ? 0 : -1}
          className={`reading-choice-option reading-question-option${on ? ' is-checked' : ''}`} onClick={() => toggle(choice.value)} onKeyDown={event => move(event, index)}>
          <span className="reading-question-mark">{on ? <Check size={12} weight="bold" /> : index + 1}</span>
          <span className="reading-choice-label"><b>{choice.label}</b>{choice.description && <small>{choice.description}</small>}</span>
        </button>;
      })}
    </div>}
    {!yesNo && !closed && <label className="reading-question-input">
      <input type={secret ? 'password' : 'text'} autoComplete="off" spellCheck={false} aria-label={choices.length ? t('其他回答：{question}', { question: title }) : title} placeholder={choices.length ? t('或写下你自己的回答') : t('你的回答')}
        aria-invalid={fault ? true : undefined} aria-describedby={fault ? faultId : undefined} value={draft.typed} onChange={event => type(event.target.value)} />
    </label>}
    {fault && <p id={faultId} className="form-error native-fault" role="alert">{fault}</p>}
  </fieldset>;
}

type FormProps = { request: NativeRequest; drafts: Drafts; onDraft(key: string, draft: Draft): void; busy: boolean; onAnswer(answer: NativeAnswer): void };
function QuestionForm({ request, drafts, onDraft, busy, onAnswer }: FormProps) {
  const given = request.questions.map((question, index) => {
    const draft = own(drafts, draftKey(question, index)) ?? NONE;
    return { id: keyOf(question, index), answer: answerOf(question, draft), optional: isOptional(question), fault: faultOf(question, draft) };
  });
  const complete = given.every(({ answer, optional, fault }) => !fault && (optional || !!answer?.length));
  // An optional question left empty is left out.
  const send = () => onAnswer({ answers: Object.fromEntries(given.flatMap(({ id, answer }) => (answer?.length ? [[id, answer] as const] : []))) });
  return <>
    {request.questions.map((question, index) => {
      const key = draftKey(question, index);
      return <Question key={key} question={question} draft={own(drafts, key) ?? NONE} disabled={busy} onChange={draft => onDraft(key, draft)}
        closed={question.allowFreeText === false} />;
    })}
    <div className="reading-question-actions">
      <button type="button" className="button primary press-settled" disabled={busy || !complete} onClick={send}>{t('提交回答')}</button>
      <button type="button" className="button press-settled" disabled={busy} onClick={() => onAnswer({ decision: 'deny' })}>{t('不回答')}</button>
    </div>
  </>;
}

// A page the owner is asked to visit: its whole address, a button that opens it and, once it was opened, the confirmation apart from it. An address that is no
// web page is plain text and can only be refused. The project whose link it is comes from the card's place in the page, or by name where the card stands in none.
type LinkProps = { url: string; projectId?: string; opened: boolean; busy: boolean; onOpen(projectId: string, address: string): void; onAnswer(answer: NativeAnswer): void };
function LinkForm({ url, projectId, opened, busy, onOpen, onAnswer }: LinkProps) {
  const address = webAddress(url);
  return <>
    <p className="reading-choice-context native-link">{address ?? url}</p>
    {!address && <p className="reading-choice-hint">{t('这不是可以打开的网页地址，只显示原文。')}</p>}
    <div className="reading-question-actions">
      {address && <>
        <button type="button" className={`button press-settled${opened ? '' : ' primary'}`} disabled={busy}
          onClick={event => onOpen(projectId ?? event.currentTarget.closest<HTMLElement>('[data-project-id]')?.dataset.projectId ?? '', address)}>{t('打开网页')}</button>
        <button type="button" className={`button press-settled${opened ? ' primary' : ''}`} disabled={busy || !opened} onClick={() => onAnswer({ decision: 'allow' })}>{t('我已完成')}</button>
      </>}
      <button type="button" className="button press-settled" disabled={busy} onClick={() => onAnswer({ decision: 'deny' })}>{t('拒绝')}</button>
    </div>
  </>;
}

const refused = (failure: unknown) => ({ ok: false as const, error: failure instanceof Error ? failure.message : String(failure) });

// A press on a button that answers, allows, denies or dismisses (.press-settled) counts only where that button has stood still for this long, from before the
// press began: the second click of a double click, or one aimed just before the cards moved, would answer what the owner has not read yet.
const SETTLED_MS = 700, SETTLED_CLASS = 'press-settled', SETTLED = `.${SETTLED_CLASS}`;
type Stand = { top: number; left: number; since: number };
// Where the button is laid out on the page, whatever motion it is drawn with.
function standOf(button: HTMLElement) {
  let top = 0, left = 0;
  for (let node: HTMLElement | null = button; node; node = node.offsetParent as HTMLElement | null) { top += node.offsetTop; left += node.offsetLeft; }
  return { top, left };
}
const holds = (node: Node) => node instanceof Element && (node.matches(SETTLED) || !!node.querySelector(SETTLED));
/** Holds the rule for the buttons in a scroll box (the left column's cards, a conversation) until the returned function is called. Their places are read only as
 * buttons come or go, something in the box changes its size or the owner types in it: a move by their own typing is none. The time counts only while the window is
 * seen. A refused press changes nothing on screen; a key (a click without a count) is not held back. */
export function settleClicks(box: HTMLElement) {
  // own: how far the box was scrolled by anything but the owner, whose scrolling is told by its event alone and moves no button under this rule.
  // buttons: the browser keeps this list up by itself.
  const buttons = box.getElementsByClassName(SETTLED_CLASS) as HTMLCollectionOf<HTMLElement>;
  let stands = new Map<Element, Stand>(), scrolled = box.scrollTop, own = 0, pressedAt: number | null = null, seen = isSeen(), seenAt = -Infinity;
  const look = (typed = false) => {
    // An answer that grows in a conversation where nothing is asked measures nothing.
    if (!buttons.length) { stands.clear(); return; }
    const now = performance.now(), before = stands;
    own += box.scrollTop - scrolled; scrolled = box.scrollTop;
    stands = new Map(Array.from(buttons, (button): [Element, Stand] => {
      const at = standOf(button), top = at.top - own, last = before.get(button);
      if (last && Math.abs(last.top - top) <= 1 && Math.abs(last.left - at.left) <= 1) return [button, last];
      return [button, { top, left: at.left, since: typed && last ? last.since : now }];
    }));
  };
  const unsettled = (event: Event, began: number) => {
    const button = (event.target as Element).closest(SETTLED);
    if (!button) return false;
    if (!stands.has(button)) look();
    return began - Math.max(stands.get(button)?.since ?? began, seenAt) < SETTLED_MS;
  };
  const onSeen = () => {
    if (!seen && isSeen()) seenAt = performance.now();
    seen = isSeen();
  };
  // Before the key what else has moved is taken in, and after it, once React has drawn it (its listeners are below the document), what the key moved.
  const onType = ({ type, target }: Event) => { if (box.contains(target as Node)) look(type === 'input'); };
  const onScroll = () => { scrolled = box.scrollTop; }, onDown = (event: Event) => { pressedAt = event.timeStamp; };
  // Nor does such a press take the focus, where a later Enter would answer.
  const onMouse = (event: Event) => { if (unsettled(event, pressedAt ?? event.timeStamp)) event.preventDefault(); };
  const onClick = (event: MouseEvent) => {
    const began = pressedAt ?? event.timeStamp;
    pressedAt = null;
    if (event.detail && unsettled(event, began)) { event.preventDefault(); event.stopPropagation(); }
  };
  const sizes = new ResizeObserver(() => look()), watch = () => { for (const part of [box, ...box.children]) sizes.observe(part); };
  const parts = new MutationObserver(changes => {
    const cards = changes.some(({ target }) => target === box);
    if (cards) watch();
    if (cards || changes.some(({ addedNodes, removedNodes }) => [...addedNodes, ...removedNodes].some(holds))) look();
  });
  look(); watch(); parts.observe(box, { childList: true, subtree: true });
  document.addEventListener('visibilitychange', onSeen); document.addEventListener('beforeinput', onType); document.addEventListener('input', onType);
  box.addEventListener('scroll', onScroll, { passive: true });
  box.addEventListener('pointerdown', onDown, true); box.addEventListener('mousedown', onMouse, true); box.addEventListener('click', onClick, true);
  return () => {
    sizes.disconnect(); parts.disconnect();
    document.removeEventListener('visibilitychange', onSeen); document.removeEventListener('beforeinput', onType); document.removeEventListener('input', onType);
    box.removeEventListener('scroll', onScroll);
    box.removeEventListener('pointerdown', onDown, true); box.removeEventListener('mousedown', onMouse, true); box.removeEventListener('click', onClick, true);
  };
}

// What a request wants, as the one line that stands for it: a command as written, of a change its first line, the file. whole: the line has all there is to read, so its text is not drawn again under it.
const LINE_CHARS = 80, LINE_MOST = 300;
function lineOf({ link, kind, questions, preview }: NativeRequest) {
  const text = link ?? (questions.length ? plainWords(word(questions[0].question) ?? word(questions[0].header) ?? '') : kind === 'plan' ? plainWords(preview) : (kind === 'command' ? preview : preview.trim().split(/[\r\n]/, 1)[0]).replace(/\s+/g, ' ').trim());
  return { words: text.slice(0, LINE_MOST), whole: link === undefined && !questions.length && kind !== 'plan' && preview.trim().length <= LINE_CHARS && !/[\r\n]/.test(preview.trim()) };
}
// The buttons and the line that leads to the column's change places: a focus in them stays in the conversation. As the whole card goes it has no box any more.
type Box = RefObject<HTMLElement | null>;
function useFocusKept(card: Box) {
  useLayoutEffect(() => () => {
    const active = document.activeElement;
    if (card.current?.contains(active) && !active!.closest('.native-told')) card.current.closest<HTMLElement>('.reading-scroll')?.focus({ preventScroll: true });
  }, []);
}
function Led({ card, name, title, words, command }: { card: Box; name: string; title: string; words: string; command: boolean }) {
  useFocusKept(card);
  return <button type="button" className="reading-ask-line" title={words || undefined} onClick={() => { const column = columnWith(name); if (column !== null) askRequest(column, name); }}>
    <b>{title}</b><span className={command ? 'is-command' : undefined}>{words}</span>
    <span className="reading-ask-there"><ArrowLeft size={12} aria-hidden="true" />{t('在左栏处理')}</span></button>;
}
// Stands before the buttons, so that it goes before them, with the focus still in them.
function ButtonsFocus({ card }: { card: Box }) {
  useFocusKept(card);
  return null;
}

// who and mark: the speaker that asks, as the conversation names it (the lead's role and the model's mark). projectId: whose request it is, for a card outside
// its project's place in the page (the left column), which also keeps the card's work, as it draws the card only while it is open. A card without onWork stands in
// the conversation: while the column shows the request with its buttons it is a line that leads there, over what that line cannot hold.
export type RequestWork = { busy: boolean; error: string | null; drafts: Drafts; opened: boolean };
const FRESH: RequestWork = { busy: false, error: null, drafts: {}, opened: false };
type CardProps = { request: NativeRequest; terminalId: string; sessionId: string; projectId?: string; who?: string; mark?: ReactNode;
  work?: RequestWork; onWork?(change: (now: RequestWork | undefined) => RequestWork): void };
export function NativeRequestCard({ request, terminalId, sessionId, projectId, who, mark, work, onWork }: CardProps) {
  const [local, setLocal] = useState<RequestWork>(), secret = request.questions.some(isSecret);
  const key = requestKey({ sessionId, request }), ours = () => workOf(key), column = () => columnWith(key), shared = useSyncExternalStore(followWork, ours, ours);
  const led = useSyncExternalStore(followQuestionInColumn, column, column) !== null && !onWork, { busy, error, drafts, opened } = (onWork ? work : shared ?? local) ?? FRESH;
  useLayoutEffect(() => onWork ? undefined : cardShown(key), [key, !onWork]);
  // What was begun here goes on in the column, and from then on both have the same work.
  useLayoutEffect(() => { if (led && local && !workOf(key)) keepWork(key, secret, () => local); }, [led]);
  const change = onWork ?? ((next: (now: RequestWork | undefined) => RequestWork) => { if (workOf(key)) keepWork(key, secret, next); else setLocal(next); });
  const put = (patch: Partial<RequestWork>) => change((now = FRESH) => ({ ...now, ...patch }));
  const keepDraft = (key: string, draft: Draft) => change((now = FRESH) => ({ ...now, drafts: { ...now.drafts, [key]: draft } }));
  const [source, setSource] = useState(() => request.kind === 'plan' && leavesOut(request.preview));
  // A sent answer keeps the card shut until the main process resolves the request; a refused one opens it again with the reason.
  const answer = async (value: NativeAnswer) => {
    const bridge = nativeBridge();
    if (busy || !bridge) return;
    put({ busy: true, error: null });
    const result = await bridge.answer(terminalId, sessionId, request.id, value).catch(refused);
    if (!result.ok) put({ error: result.error, busy: false });
  };
  const open = async (projectId: string, address: string) => {
    put({ error: null });
    const result = await openProjectLink(projectId, address).catch(refused);
    put(result.ok ? { opened: true } : { error: result.error });
  };
  // A question has its own words and its options; the tool's name and its raw input are no part of it. A form's preview is its sender's message.
  const linked = request.link !== undefined, asking = !linked && request.questions.length > 0, form = request.kind === 'elicitation', plan = request.kind === 'plan';
  const facts = request.facts ?? [], preview = asking && !form ? '' : request.preview;
  const title = linked ? t('它请你打开一个网页') : asking ? t(form ? KIND_WORDS.elicitation : KIND_WORDS.question)
    : t(request.title || own(KIND_WORDS, request.kind) || '它在等你的回答');
  const line = led ? lineOf(request) : null, told = line?.whole ? '' : preview, card = useRef<HTMLElement>(null);
  const look = asking ? ' is-question' : linked ? '' : request.kind === 'command' ? ' is-approval is-command' : ' is-approval';
  return <section ref={card} className={line ? 'native-request is-led' : `reading-choice native-request${look}`} role="group" aria-label={title} aria-busy={busy}>
    {line ? <Led card={card} name={key} title={title} words={line.words} command={request.kind === 'command'} /> : <div className="reading-choice-head">{mark}{who && <span className="reading-choice-who">{who}</span>}<strong>{title}</strong>
      {plan && preview && <button type="button" className="text-button" aria-pressed={source} onClick={() => setSource(!source)}>{t('源码')}</button>}</div>}
    {request.asker && <p className="reading-choice-hint native-asker">{t('由助手 {name} 提出', { name: request.asker })}</p>}
    {(facts.length > 0 || told) && <Told facts={facts} preview={told} plan={plan} source={source} label={plan ? t('计划') : title} />}
    {!line && <ButtonsFocus card={card} />}
    {line ? null : linked ? <LinkForm url={request.link!} projectId={projectId} opened={opened} busy={busy} onOpen={(from, address) => void open(from, address)} onAnswer={value => void answer(value)} />
      : asking ? <QuestionForm request={request} drafts={drafts} onDraft={keepDraft} busy={busy} onAnswer={value => void answer(value)} />
      : <div className="reading-question-actions">
        <button type="button" className="button primary press-settled" disabled={busy} onClick={() => void answer({ decision: 'allow' })}>{plan ? t('开始执行') : t('允许本次')}</button>
        <button type="button" className="button press-settled" disabled={busy} onClick={() => void answer({ decision: 'deny' })}>{plan ? t('继续规划') : t('拒绝')}</button>
      </div>}
    {error && !line && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
