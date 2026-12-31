// Team memory as the owner's panel reads and changes it over IPC (electron/features/memory/ipc.cjs). An entry is what
// team-projection.cjs `entryOf` returns; main may add fields, and the panel reads past the ones it does not know.
export type MemoryKind = 'decision' | 'contract' | 'constraint' | 'pitfall' | 'dead_end';
export type MemoryState = 'draft' | 'verified' | 'locked' | 'invalidated' | 'superseded';
// proven: the program found the commit, the observed check, the file or the run itself. Otherwise the proposer only said so.
// origin 'program': an anchor the program added itself (a commit recorded for the task, a check it observed).
export type MemoryAnchor = { type: 'commit' | 'check' | 'file' | 'run'; ref: string; detail?: string | null; proven: boolean; origin?: string };
// note: the owner's reason on the event that invalidated the entry.
export type MemoryEvent = {
  from_state: string | null; to_state: string; actor_kind: string; evidence_kind: string; evidence_ref?: string | null; occurred_at: number;
  note?: string | null;
};
export type MemoryAuthor = { kind: string; seat?: string | null; agent?: string | null; model?: string | null; run_id?: string | null };
// The fields of every kind (electron/features/memory/entry-shape.cjs); an entry holds only those of its own kind.
export type MemoryFields = {
  statement?: string; reason?: string; alternatives?: { option: string; rejected_because: string }[];
  subject?: string; terms?: string[]; provider_paths?: string[]; consumer_paths?: string[];
  rule?: string; check?: { command: string };
  symptom?: string; cause?: string; avoid?: string;
  tried?: string; failed_because?: string; constraint?: string;
};
export type MemoryEntry = {
  id: string; key: string; version: number; kind: MemoryKind; layer?: 'task' | 'team'; state: MemoryState; state_evidence?: string | null;
  task_id?: string | null; task?: { id: string; title?: string | null } | string | null;
  title: string; fields: MemoryFields; paths: string[]; author: MemoryAuthor; created_at?: number | null;
  anchors: MemoryAnchor[]; events?: MemoryEvent[];
  // 'anchor_reverted': every commit this entry rests on was rolled back. 'contract_outdated': the running roles listed in
  // outdated_runs still hold an older version of this contract.
  flags?: string[]; outdated_runs?: { run_id: string; seat?: string | null; version?: number }[];
};
// reason: why the owner revoked it, on the revoked version, when main can read it back.
export type OwnerRule = {
  id: string; key: string; version: number; status: 'proposed' | 'active' | 'superseded' | 'revoked';
  scope?: string; scopePaths: string[]; title: string; body: string; createdAt?: number | null; confirmedAt?: number | null; reason?: string | null;
};
// An SSH project answers `ssh_memory_on_desktop`: its team memory is kept on the desktop and is not served yet. A write the
// record refuses as it stands answers its reason the same way: `entry_not_verified`, `entry_not_locked`, `entry_locked`,
// `entry_invalidated`, `stale_rule`, `unknown_record`.
export type MemoryUnavailable = { available: false; reason?: string };
// The entry the owner locked that a confirmed draft would replace: the confirmation is asked again with replaceLocked.
export type LockedEntry = { entry_id: string; key: string; version: number; title: string };
export type MemoryEntries = { available: true; entries: MemoryEntry[]; has_more?: boolean; drafts?: number } | MemoryUnavailable;
export type MemoryRules = { available: true; rules: OwnerRule[] } | MemoryUnavailable;
// A write that was done answers the entry's new state, or the id of the rule version it made. The panel reads the lists again.
export type MemoryReceipt = { available: true; entry_id?: string; state?: MemoryState; ruleId?: string; version?: number }
  | MemoryUnavailable & { locked?: LockedEntry };
export type RuleInput = { ruleId?: string; title: string; body: string; scopePaths: string[] };

// Every call rejects with main's message when main refused it, so a failure is always shown.
export type TeamMemoryApi = {
  entries(projectId: string): Promise<MemoryEntries>;
  confirm(projectId: string, input: { entryId: string; replaceLocked?: boolean }): Promise<MemoryReceipt>;
  lock(projectId: string, input: { entryId: string }): Promise<MemoryReceipt>;
  unlock(projectId: string, input: { entryId: string }): Promise<MemoryReceipt>;
  invalidate(projectId: string, input: { entryId: string; reason: string }): Promise<MemoryReceipt>;
  rules(projectId: string): Promise<MemoryRules>;
  saveRule(projectId: string, input: RuleInput): Promise<MemoryReceipt>;
  revokeRule(projectId: string, input: { ruleId: string; reason: string }): Promise<MemoryReceipt>;
};
