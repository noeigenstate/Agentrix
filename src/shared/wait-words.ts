// The three words for what waits for the owner, the same everywhere one is told, and which of them fits what main sent. Pure but for the context: made without
// JSX, so that views and tests load it as it is.
import { createContext, useContext } from 'react';
import type { OwnerDecision, Project, ProjectTerminal } from './types';

/** question: an agent asks; permission: something is to be allowed (a command, files, more rights, a plan); task: a question that belongs to a task. */
export type WaitKind = 'question' | 'permission' | 'task';
/** In Chinese for t(). */
export const WAIT_WORDS: Readonly<Record<WaitKind, string>> = { question: '待回答', permission: '待批准', task: '待决定' };

// A request as the window keeps it (NativeModel.requests); its kinds are RequestPayload's.
type Request = { kind: string; questions?: readonly unknown[]; link?: unknown };
const ASKS: ReadonlySet<string> = new Set(['question', 'elicitation']);
/** What a session's open requests wait for, by the newest; null without one. One with questions or a link to fill in is a question whatever its kind. */
export function requestWait(requests: readonly Request[] | undefined): WaitKind | null {
  const newest = requests?.at(-1);
  return newest ? ASKS.has(newest.kind) || newest.questions?.length || newest.link !== undefined ? 'question' : 'permission' : null;
}
/** The terminals whose session waits with a question, as one text: an id a line. Main's state says only that a session waits (needsInput), its requests say for what. */
export const askingPanes = (terminals: readonly Pick<ProjectTerminal, 'id'>[], sessions: ReadonlyMap<string, { model?: { requests?: readonly Request[] } }>) =>
  terminals.filter(({ id }) => requestWait(sessions.get(id)?.model?.requests) === 'question').map(({ id }) => id).join('\n');
export const isAsking = (asking: string, { id }: Pick<ProjectTerminal, 'id'>) => asking.split('\n').includes(id);

/** The messages with a question that belongs to a task, as one text that stays the same while they do. A question's id is its message's and its place there. */
export const taskMessages = (work: Project['work']) => (work?.tasks ?? []).flatMap(({ asks }) => asks ? [asks.replace(/#\d+$/, '')] : []).join('\n');
// A change of the team that waits for the owner is allowed or not (electron/features/routing/team-edit.cjs).
const TEAM_CHANGE = 'terminal:team-change:';
/** messages: taskMessages of its project. */
export const decisionWait = ({ id }: Pick<OwnerDecision, 'id'>, messages: string): WaitKind =>
  id.startsWith(TEAM_CHANGE) ? 'permission' : messages.split('\n').includes(id) ? 'task' : 'question';

/** Whether an open question or permission request of its session holds the pane's round. */
export const holdsRound = (pane: Pick<ProjectTerminal, 'cliActive' | 'needsInput'>) => pane.cliActive && pane.needsInput != null;
/** What a pane itself waits with, null for nothing: a request holds its round, so it comes before a message that asks. asks: whether that request is a question. */
export function paneWait(pane: Pick<ProjectTerminal, 'cliActive' | 'needsInput' | 'awaitingDecision'>, messages: string, asks: boolean): WaitKind | null {
  if (holdsRound(pane)) return asks ? 'question' : 'permission';
  return pane.awaitingDecision ? decisionWait(pane.awaitingDecision, messages) : null;
}

/** taskMessages of the project a conversation is drawn in. */
export const TaskMessages = createContext('');
/** The word of a message that waits for the owner, in its conversation. */
export function DecisionWord({ decision, t }: { decision: Pick<OwnerDecision, 'id'>; t: (key: string) => string }) {
  return t(WAIT_WORDS[decisionWait(decision, useContext(TaskMessages))]);
}
