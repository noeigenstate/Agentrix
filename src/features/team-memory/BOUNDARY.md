# Boundary: Team memory panel

The owner's view of a project's team memory, drawn as the 团队记忆 tab of the routing dialog: the drafts that wait for the owner by task, the owner's rules, what the team follows, and the invalidated and replaced entries folded away.
It reads and changes memory only through `window.agentrix.teamMemory` (types in `src/shared/team-memory-types.ts`, channels in `electron/preload.cjs`) and shows what main sent back, with the owner's own change laid over it while main writes it: nothing here decides a state.
It is drawn with the dialog's own buttons, tags, banners and notice (`seats-btn`, `seats-tag`, `seats-banner`, `seats-notice` in `src/features/agents/seats-dialog.css`) and in its sizes.
All state is in `useTeamMemory`, which keeps each project's lists as last read; every component under the tab is a function of its props.
A card is drawn again only when its entry or rule, its fold, form, failure, times or locked buttons changed, or something in the scope of `useCards`; anything new a card shows or acts on joins its facts or that scope.

## Owns
- `src/features/team-memory/**`

## Interface
- `TeamMemoryTab` (`src/features/team-memory/TeamMemoryTab.tsx`) — the tab's panel, given the project, whether the tab shows, the dialog's conductor mode and seat names, and where to report how much it holds; the routing dialog mounts it for a project and keeps it mounted while another tab shows.

## May import
- `src/shared/**`

## Invariants
- Drafts come first, by task with the ones of no task leading, then the owner's rules, then what the team follows with flagged and locked entries ahead, and history is folded; each group shows its count — the owner must meet what needs a decision before anything else — test: `tests/team-memory-ui.test.cjs` › "drafts wait first by task with the ones of no task leading, then the owner’s rules, then what the team follows with flagged and locked entries ahead; history stays folded"
- An entry reads as labelled rows by its kind, with its author's seat and model and its state with how it got there — a JSON dump or a bare state hides what the owner confirms — test: `tests/team-memory-ui.test.cjs` › "each kind lays its fields out as labelled rows: a contract its terms as a list and its two sides as paths, a dead end what was tried, why not and so; never a JSON dump"; test: `tests/team-memory-ui.test.cjs` › "an entry says who wrote it, by seat and model, and its state with how it got there"
- Evidence is two rows that never mix, 程序已核实 and 仅为声称, told apart by mark, outline and words and each shown when empty — the split is what the gate rests on, and colour alone would lose it — test: `tests/team-memory-ui.test.cjs` › "evidence reads in two rows that never mix: what the program verified under a filled seal, what was only claimed under a question mark, each with a count and a sentence when empty"
- A flag is a warning in words on the card, a flagged entry is listed first and open, and an unknown flag is still shown — test: `tests/team-memory-ui.test.cjs` › "a flagged entry comes first, opens by itself and says what its flag means"
- An action calls its one bridge method with the contract's input and shows its result at once, its state named as under way until main answers; then the list is read again from main, a refusal puts the list and the form back with main's message or its reason in words on the card, and replacing an entry the owner pinned is asked by itself — the owner need not wait to see what a click did, and what the team does not read yet must not look settled — test: `tests/team-memory-ui.test.cjs` › "each entry action calls its bridge method with the contract’s input and shows its result at once, named as under way, then the list main sent back"; test: `tests/team-memory-ui.test.cjs` › "invalidating asks for the reason and the confirmation in one step; a refusal shows main’s message on the card and the entry stays as it was"; test: `tests/team-memory-ui.test.cjs` › "a draft that would replace an entry the owner pinned asks for that decision by itself; a write main refuses for the record’s state says why in words"
- A rule is written, edited as the next version of the one it started from and revoked with a reason, and Esc in a form never reaches the dialog — test: `tests/team-memory-ui.test.cjs` › "the owner writes a rule, edits it as a new version with the old one kept under it, and revokes it with a reason"
- An SSH project shows one sentence, a failed read shows main's message in place of that list, and an empty group says what would appear there; with conductor mode off the panel still reads; a project shown before opens with its own lists as last read, never another project's — test: `tests/team-memory-ui.test.cjs` › "an SSH project shows one sentence and no lists; a failed read shows main’s message and leaves the other list readable"; test: `tests/team-memory-ui.test.cjs` › "each empty group says in one sentence what would appear there, and with conductor mode off the panel says roles only use the memory in conductor mode"; test: `tests/team-memory-ui.test.cjs` › "a project shown before opens with its own lists as last read, in the first render already, while they are read again"
- Every phrase has English, 200 entries stay grouped and folded, and the preload sends each call on its own channel and rejects with main's message — test: `tests/team-memory-ui.test.cjs` › "every phrase of the panel has an English entry and the panel reads in English with no Chinese left"; test: `tests/team-memory-ui.test.cjs` › "200 entries stay in their groups, fold past the drafts, narrow by kind and say when main held more back; a hidden tab draws nothing and reads again when shown"; test: `tests/team-memory-ui.test.cjs` › "the preload sends each team memory call on its channel with the project and the input, and rejects with main’s message"

## Not ours
- Storing entries and rules, deciding a state and proving that an action was the owner's — Project memory (`electron/features/memory`).
- What a role reads of team memory — Project memory (`team-projection.cjs`).
- The dialog, its tabs and the styles of its controls — Model-routing dialog.
