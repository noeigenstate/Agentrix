// The messages that wait above a message box, each with its reason and its 取回: the box of a conversation (NativeSessionView) and that of a pane without one
// (terminal/LeadStart) show the same list. It is a .ts file written with the JSX runtime's calls and called as a function, and each view passes its own words, so
// either may use it without the other's parts.
import type { ComponentType } from 'react';
import { jsx, jsxs } from 'react/jsx-runtime';
import type { MentionTarget } from '../reading/feed-parts';
import type { Draft } from './draft-handoff.ts';
import { readsOf, videoRead } from './draft-reads.ts';
import { savedWords } from '../../shared/source-sentence.ts';

type Translate = (text: string, values?: Record<string, string | number>) => string;
// What a draft says of itself in the list and in the box alike, until main or the owner settles it: who it was for is not in the team any more, that nobody can
// tell whom it was for, how many of its pictures are gone, and how much of what was attached was not read whole when the app or the page ended, where no words name it.
export function whomLost({ nobody, gone }: Draft, t: Translate) {
  if (!gone) return nobody && t('无法确认原来的收件人，请重新选择');
  const names = gone.join(t('、'));
  return nobody ? t('{names} 已不在团队里，请重新选择收件人', { names }) : t('{names} 已不在团队里，不会收到这条消息', { names });
}
export const picturesLost = ({ missing }: Draft, t: Translate) => missing && t('原来的 {count} 张图片没有保留，请重新附图', { count: missing });
export const readsLost = ({ notRead, unread }: Draft, t: Translate) => !unread && notRead && t('有 {count} 个附件没有读完，请重新附加', { count: notRead });
// What one that goes by itself waits for, and what is still being read for any other. starting: said of the first message of a pane whose conversation is not open yet.
export function waitsFor({ id, waits, first }: Draft, t: Translate, starting: string | false = false) {
  const film = videoRead(id), file = readsOf(id).some(({ kind }) => kind === 'files');
  if (!waits) return film ? t('正在读取视频…') : file && t('正在添加文件…');
  return film ? t('正在读取视频，读完后自动发送。') : file ? t('正在添加文件，完成后自动发送。') : readsOf(id).length ? t('正在读取图片，读完后自动发送。')
    : first ? starting : t('等前一条消息发出后自动发送。');
}
// Why a message that was to go by itself did not (Draft.stands).
const whyStands = ({ stands }: Draft, t: Translate) => stands === 'before' ? t('前一条消息没有发出，这条也没有发送。请取回后再发。')
  : stands === 'left' ? t('对话已经换了新的，这条消息没有发送。请取回后再发。') : stands === 'restart' && t('上次中断时这条消息还没有发出。请取回后再发。');

// lead: the lead as the conversation calls it; wayOf: a member's way (draft-handoff.ts); reasonOf: main's kept reason in words, null where the view says it already;
// missed: who did not get it and why; unsure: what to say of one that somebody may have; alerts: the view says what could not be read (unread) as an alert of its own.
export type UnsentWords = { t: Translate; lead: string; alerts?: true; wayOf: (target: MentionTarget) => string; labelOf: (target: MentionTarget) => string; unsure: (draft: Draft) => string | false;
  reasonOf: (kept: string, to: { name: string; lead: boolean; unknown: boolean }) => string | null; missed: (name: string, seat: string | undefined, unknown: boolean, reason: string) => string };
// Whom it was for, where a member is meant (the lead alone goes without saying), and what goes with its words.
export function aboutUnsent(draft: Draft, { t, lead, labelOf, unsure }: UnsentWords) {
  const members = !draft.nobody && draft.targets.some(target => !target.lead);
  return [members && t('发给 {names}', { names: draft.targets.map(labelOf).join(t('、')) || lead }),
    draft.images.length > 0 && (draft.images.length === 1 ? t('1 张图片') : t('{count} 张图片', { count: draft.images.length })), draft.quote && t('带引用'), unsure(draft)].filter(Boolean).join(' · ');
}
// Who refused it and why, or why nobody can tell, in the words a bubble says it in, and what it lacks. Of one nobody is known for there is no name, only why.
export function whyUnsent(draft: Draft, { t, lead, alerts, wayOf, reasonOf, missed }: UnsentWords) {
  const { targets: to, nobody, why = {}, doubt = {} } = draft;
  const said = [...Object.entries(why), ...Object.entries(doubt)].map(([way, kept]) => {
    const target = to.find(each => wayOf(each) === way), name = target?.name || (!way && !to.length && !nobody ? lead : ''), unknown = !Object.hasOwn(why, way);
    const reason = name || kept ? reasonOf(kept, { name, lead: !way, unknown }) : null;
    return !reason ? null : name ? missed(name, target?.seat, unknown, reason) : t(unknown ? '送达状态未知：{reason}' : '未送达：{reason}', { reason });
  }).filter(Boolean).join(t('；'));
  return [said, whyStands(draft, t), whomLost(draft, t), picturesLost(draft, t), !alerts && draft.unread && savedWords(draft.unread, t), readsLost(draft, t)].filter(Boolean).join(' · ');
}

// Where each list was left (its scroll), and whether the reader has scrolled it away from there since; taken back shorter, a list is left where it ends.
const lists = new WeakMap<Element, { left: number; scrolled: boolean }>();
const opened = (list: HTMLElement | null) => { if (list && !lists.has(list)) lists.set(list, { left: list.scrollTop, scrolled: false }); };
function moved({ currentTarget: list }: { currentTarget: HTMLElement }) {
  const known = lists.get(list);
  if (!known) return;
  known.left = Math.min(known.left, list.scrollHeight - list.clientHeight);
  known.scrolled = Math.abs(list.scrollTop - known.left) > 1;
}
// An entry that joins a list already shown is brought into view there, by the list's own scroll alone: nothing around it moves, nor the focus. The entries a list
// opens with come before the list itself is known.
const EDGE = 4;
function joined(entry: HTMLElement | null) {
  const list = entry?.parentElement, known = list && lists.get(list);
  if (!known || known.scrolled) return;
  const top = entry!.offsetTop - list.offsetTop - EDGE, bottom = top + entry!.offsetHeight + 2 * EDGE;
  list.scrollTop = Math.min(top, Math.max(list.scrollTop, bottom - list.clientHeight));
  known.left = list.scrollTop;
}

// words: its own, in one line; about, waiting: what else there is to say of it; unread, why: what went wrong; take: 取回, none while it cannot be.
export type UnsentRow = { id: string; words: string | null; about: string; waiting?: string | false; unread?: string; why: string; take?: () => void };
export function unsentList(rows: readonly UnsentRow[], t: Translate, Mark: ComponentType<{ size: number; weight: 'fill' }>) {
  const wrong = (words: string, alert = false) => jsxs('div', { className: 'native-limit', children: [
    jsx(Mark, { size: 16, weight: 'fill', 'aria-hidden': 'true' } as { size: number; weight: 'fill' }),
    jsx('p', { className: 'reading-notice-why', ...(alert && { role: 'alert' }), children: words })] });
  const entry = (row: UnsentRow) => jsxs('li', { ref: joined, children: [
    row.words && jsx('span', { className: 'reading-notice-text', title: row.words, children: row.words }),
    row.about && jsx('span', { children: row.about }),
    row.waiting && jsx('span', { children: row.waiting }),
    row.unread && wrong(row.unread, true),
    row.why && wrong(row.why),
    jsx('div', { className: 'reading-notice-actions', children: jsx('button', { type: 'button', className: 'button small', disabled: !row.take, onClick: row.take,
      children: t('取回') }) })] }, row.id);
  return rows.length > 0 && jsxs('div', { className: 'reading-outbox', role: 'status', children: [jsx('span', { children: t('未发送的消息') }), jsx('ul', { ref: opened, onScroll: moved, children: rows.map(entry) })] });
}
