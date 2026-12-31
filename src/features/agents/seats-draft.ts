// The unsaved team changes of a project with two positions: one draft for the right column and the team window, kept while neither shows, also once the
// two are joined elsewhere. Any other project with one lead and the template keep theirs in the window (privateDraft). No React here: a view follows its store and draws itself again.
import type { DiscussionSetting, ProjectTerminal, RoutingConfig, Seat, SeatId } from '../../shared/types';
import type { NativeBridge, NativeSnapshot } from '../native-session/native-bridge.ts';
import { RESEARCHER } from './position-seats.ts';
import type { Batch } from './seats-batch.ts';

type Scope = 'template' | 'project';
export type Snapshot = { config: RoutingConfig; digest: string | null };
// reset: the batch is 恢复默认, which took every role's settings, the order, the conductor mode (`conductor`: whether it was on) and how researchers discuss.
export type DraftBatch = Batch & { reset?: boolean; conductor?: boolean; discussion?: DiscussionSetting };
// batch: the last roles added, removed or set together, which 撤回这批 takes back while they are not saved.
export type ScopeDraft = { config: RoutingConfig; base: Snapshot; editing?: boolean; batch?: DraftBatch | null };
export type Drafts = Partial<Record<Scope, ScopeDraft>>;
export type Sending = { scope: Scope; config: RoutingConfig; result: Promise<{ ok: boolean }> } | null;

export type DraftStore = ReturnType<typeof privateDraft>;

const projects = new Map<string, DraftStore>(), listeners = new Set<() => void>();
let windows = 0;
const tell = () => { for (const listener of [...listeners]) listener(); };
/** Told as any project's unsaved count changes and as the team window opens or closes. */
export const followUnsaved = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function privateDraft() {
  const views = new Set<() => void>();
  const store = {
    drafts: {} as Drafts, sending: null as Sending,
    // The models each role held here, for going back to one, and who last set each scope's conductor mode: the owner, the first member that joined, or 两个岗位.
    held: {} as Partial<Record<Scope, Record<SeatId, Seat[]>>>, modeBy: {} as Partial<Record<Scope, 'owner' | 'member' | 'positions'>>,
    // How many changes of the project are not saved, as the last view or save weighed them.
    unsaved: 0,
    follow: (view: () => void) => { views.add(view); return () => { views.delete(view); }; },
    set(change: (previous: Drafts) => Drafts) {
      const next = change(store.drafts);
      if (next === store.drafts) return;
      store.drafts = next;
      store.draw();
    },
    send(sending: Sending) { store.sending = sending; store.draw(); },
    draw() { for (const view of [...views]) view(); },
    count(unsaved: number) { if (store.unsaved !== unsaved) { store.unsaved = unsaved; tell(); } },
    // What is on its way to main cannot be taken back: only what was changed since goes.
    drop() {
      const { sending } = store, sent = sending && store.drafts[sending.scope];
      store.held = {}; store.modeBy = {};
      store.set(() => sent ? { [sending.scope]: { ...sent, config: sending.config, editing: false, batch: null } } : {});
      store.count(0);
    },
  };
  return store;
}

/** The project's one draft, for the column and the window alike. */
export function projectDraft(projectId: string) {
  if (!projects.has(projectId)) projects.set(projectId, privateDraft());
  return projects.get(projectId)!;
}
export const unsavedOf = (projectId: string | undefined) => projects.get(projectId ?? '')?.unsaved ?? 0;
/** The projects whose draft holds unsaved changes. */
export const unsavedProjects = () => [...projects].filter(([, store]) => store.unsaved > 0).map(([id]) => id);
/** The projects still here: a removed one takes its draft along. */
export function keepDrafts(ids: ReadonlySet<string>) {
  for (const id of projects.keys()) if (!ids.has(id)) projects.delete(id);
}

/** The team window is open: it alone merges and saves, and answers for what is not saved. Returns what closes it. */
export function windowOpens() {
  windows++; tell();
  return () => { windows--; tell(); };
}
export const windowOpen = () => windows > 0;

/** 两个岗位 pressed. The two need conductor mode, so it goes on with them; it stays as it is when they go. */
export const withPositions = (config: RoutingConfig, on: boolean): RoutingConfig =>
  ({ ...config, ...(on && { conductor: true }), roles: { ...config.roles, [RESEARCHER]: { ...config.roles[RESEARCHER], enabled: on } } });

/** 指挥家模式 pressed. The two positions go with it, and do not come back by themselves. */
export function withConductor(config: RoutingConfig, on: boolean): RoutingConfig {
  const next = { ...config, conductor: on };
  return !on && config.roles[RESEARCHER]?.enabled ? withPositions(next, false) : next;
}

const SAID = new Set(['turn.started', 'turn.completed', 'context.compacted', 'item.dropped']);
// As main weighs it before it tells a pane of its position (isBlankConversation, electron/features/native-session/host.cjs).
const isBlank = ({ events, hasEarlier }: NativeSnapshot) => !hasEarlier && !events.some(({ type, payload }) => SAID.has(type)
  || type === 'item.upsert' && payload.kind !== 'letter' && (payload.content as { unsent?: boolean } | undefined)?.unsent !== true);

/** Whether something was ever said in a pane. A CLI may number a conversation as it opens, so the open session tells more than the saved number. Unsure counts as said. */
export async function hasSpoken({ id, ownerShell, savedConversation, nativeRuntimeSessionId, cliActive }: ProjectTerminal, bridge: Pick<NativeBridge, 'snapshot'> | null): Promise<boolean> {
  if (ownerShell) return false;
  if (!nativeRuntimeSessionId || !bridge) return !!savedConversation || cliActive;
  const answer = await bridge.snapshot(id).catch(() => null);
  return !answer?.ok || !answer.value || !isBlank(answer.value);
}
