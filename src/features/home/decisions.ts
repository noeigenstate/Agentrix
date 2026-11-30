import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Project } from '../../shared/types';
import type { AgentProvider } from '../../shared/agent-events';
import type { ScreenChoice } from '../agents/agent-screen-types';
import { choiceIdentity, parseAgentScreen } from '../agents/agent-screen';
import { screenAgent, signInScreen } from '../cli-screens/index.ts';
import { hasCliInput } from '../reading/cli-panel';
import { bindApproval, subscribeScreen } from '../terminal/terminal-screen';
import { autoTrusted } from '../terminal/folder-trust.ts';
import { reviewHistory } from './review-history';

// Something one of the agents waits on you for, across every project: a permission to grant, a question to answer, a
// choice to make (a model, a folder to trust), a sign-in, or a notice its CLI raised that only its terminal can take.
// Permission screen instances and epochs track observations, never native request identity. Their cards only
// open the source terminal; no screen-derived permission answer can authorize a PTY write.
export type DecisionKind = 'approval' | 'question' | 'choice' | 'signin' | 'attention' | 'review';
export type Decision = {
  id: string; kind: DecisionKind; projectId: string; projectName: string; terminalId: string; sessionId: string | null; terminalTitle: string; multipleTerminals: boolean;
  agent: AgentProvider; title: string; context: string[]; choice: ScreenChoice | null; identity: string | null; message: string; since: number;
};

// When each decision was first seen, so it can say how long it has waited and keep its place in the queue.
const firstSeen = new Map<string, number>();
// What blocks work comes first; a finished round to review waits after it.
const ORDER: Record<DecisionKind, number> = { approval: 0, question: 1, choice: 2, signin: 3, attention: 4, review: 5 };

// Decisions put off until a moment: kept in this window's storage, by decision.
type Snoozes = Record<string, number>;
const SNOOZE_KEY = 'agentrix.decisions.snoozed';
let snoozes: Snoozes = (() => { try { return JSON.parse(localStorage.getItem(SNOOZE_KEY) || '{}') as Snoozes; } catch { return {}; } })();
const snoozeListeners = new Set<() => void>();
export function snooze(id: string, until: number) {
  snoozes = { ...Object.fromEntries(Object.entries(snoozes).filter(([, at]) => at > Date.now())), [id]: until };
  try { localStorage.setItem(SNOOZE_KEY, JSON.stringify(snoozes)); } catch { /* kept for this session only */ }
  snoozeListeners.forEach(listener => listener());
}
const useSnoozes = () => useSyncExternalStore(listener => { snoozeListeners.add(listener); return () => { snoozeListeners.delete(listener); }; }, () => snoozes);

type DecisionScreen = { sessionId: string | null; signature: string; choice: ScreenChoice | null; signIn: string[] | null };
type ScreenTarget = { id: string; sessionId: string | null; agent: Decision['agent'] };

// Only a changed decision reaches App. Spinners, typing and cursor movement within one decision stay here.
function useDecisionScreens(targets: ScreenTarget[]) {
  const [screens, setScreens] = useState<Record<string, DecisionScreen>>({});
  const key = JSON.stringify(targets);
  useEffect(() => {
    const retained = new Map(targets.map(target => [target.id, target.sessionId]));
    setScreens(current => Object.fromEntries(Object.entries(current).filter(([id, screen]) => retained.get(id) === screen.sessionId)));
    const offs = targets.map(({ id, sessionId, agent }) => subscribeScreen(id, frame => {
      if (frame.sessionId !== sessionId) return;
      const rows = frame.rows, parsed = parseAgentScreen(agent, rows, frame.agentVersion);
      const choice = bindApproval(parsed.choice, agent, frame);
      const signIn = choice || hasCliInput(agent, rows, parsed) ? null : signInScreen(agent, rows, frame.agentVersion, frame.columns)?.lines ?? null;
      const signature = choice ? JSON.stringify([choice.approval?.instance, choiceIdentity(choice)]) : signIn ? JSON.stringify(signIn) : '';
      setScreens(current => {
        if (current[id]?.signature === signature || !current[id] && !signature) return current;
        return { ...current, [id]: { sessionId, signature, choice, signIn } };
      });
    }));
    return () => offs.forEach(off => off());
  }, [key]);
  return screens;
}

export function useDecisions(projects: readonly Project[]) {
  const live = projects.flatMap(project => project.terminals.filter(terminal => terminal.cliActive && terminal.sessionId).map(terminal => ({ project, terminal })));
  const screens = useDecisionScreens(live.map(({ terminal }) => ({ id: terminal.id, sessionId: terminal.sessionId, agent: screenAgent(terminal.agent) })));
  const snoozed = useSnoozes();
  const [now, setNow] = useState(Date.now());
  // A snooze that ends brings its decision back without anything else changing.
  useEffect(() => {
    const next = Math.min(...Object.values(snoozed).filter(at => at > Date.now()));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - Date.now() + 50, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [snoozed, now]);
  const all = useMemo(() => {
    const found: Decision[] = [];
    for (const { project, terminal } of live) {
      const agent = screenAgent(terminal.agent), observed = screens[terminal.id];
      const screen = observed?.sessionId === terminal.sessionId ? observed : null;
      const base = { projectId: project.id, projectName: project.name, terminalId: terminal.id, sessionId: terminal.sessionId, terminalTitle: terminal.title, multipleTerminals: project.terminals.length > 1, agent } as const;
      const add = (decision: Omit<Decision, 'since' | keyof typeof base>) => {
        const id = `${terminal.id}:${terminal.sessionId}:${decision.id}`;
        if (!firstSeen.has(id)) { firstSeen.set(id, Date.now()); if (firstSeen.size > 500) firstSeen.delete(firstSeen.keys().next().value!); }
        found.push({ ...base, ...decision, id, since: firstSeen.get(id)! });
      };
      // The CLI asking to trust the project folder is answered by the terminal itself (folder-trust.ts): nothing to decide. In a terminal the owner
      // opened nothing is answered for them, so there the question waits on the owner like any other.
      if (!terminal.ownerShell && screen?.choice && autoTrusted(agent, screen.choice, project.path)) continue;
      if (screen?.choice) {
        const choice = screen.choice, identity = choiceIdentity(choice);
        const kind: DecisionKind = choice.kind === 'permission' ? 'approval' : choice.kind === 'question' ? 'question' : 'choice';
        add({ id: `${choice.approval?.instance ?? ''}:${identity}`, kind, title: choice.title, context: choice.context, choice, identity, message: '' });
        continue;
      }
      if (screen?.signIn) { add({ id: 'signin', kind: 'signin', title: '', context: screen.signIn, choice: null, identity: null, message: '' }); continue; }
      // Claude said it needs you (its Notification hook) but nothing on its screen can be answered from here.
      if (terminal.needsInput !== null) add({ id: `attention:${terminal.needsInput}`, kind: 'attention', title: '', context: [], choice: null, identity: null, message: terminal.needsInput });
    }
    // A round that finished and has not been looked at: its work is handed in for review. The terminal that finished
    // last speaks for the project; looking at the project (or accepting here) is what clears it.
    for (const project of projects) {
      if (!project.unread) continue;
      const terminal = [...project.terminals].sort((a, b) => (b.lastCompletedAt ?? 0) - (a.lastCompletedAt ?? 0))[0];
      if (!terminal) continue;
      const id = `${terminal.id}:review:${project.lastCompletedAt ?? terminal.lastCompletedAt ?? 0}`;
      if (!firstSeen.has(id)) firstSeen.set(id, project.lastCompletedAt ?? Date.now());
      found.push({ id, kind: 'review', projectId: project.id, projectName: project.name, terminalId: terminal.id, sessionId: terminal.sessionId, terminalTitle: terminal.title, multipleTerminals: project.terminals.length > 1,
        agent: screenAgent(terminal.agent), title: reviewHistory(project.id).task || terminal.task, context: [], choice: null, identity: null, message: '', since: firstSeen.get(id)! });
    }
    return found.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || a.since - b.since);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, screens]);
  const open = all.filter(decision => !(snoozed[decision.id] > Date.now()));
  return { decisions: open, snoozed: all.length - open.length, all };
}
