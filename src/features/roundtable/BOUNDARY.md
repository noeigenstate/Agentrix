# Boundary: Roundtable

While the researchers of a project discuss, their roundtable stands in place of the conversation's words and of the right column: the question in the middle with the newest answer's first lines, a seat for each researcher with its state, the answer asked for beside the table, and at the foot how many have answered and the lead's summary.
It is fed by the discussion the room already has (`DiscussionItem`), and the room lends it what it says of a researcher (`RoundtableParts`), so the table and the discussion's own line in the conversation say the same. `roundtable-store.ts` has no hook and no component: App and the card read it in their own first load, the table's code comes with the first one that opens.
App tells the store what the window shows (`placeScreen`) and counts the right column as closed while the table stands. The table lies in the pane's `.reading-scroll-area`, over the conversation's words, which keep their size and their reading place under it; the message box below is the same element throughout.
A discussion that began before its project came on screen, or before the page was loaded, opens nothing by itself: its line has the button.

## Owns
- `src/features/roundtable/**`

## Interface
- `RoundtableHost` (`src/features/roundtable/RoundtableHost.tsx`) — told of a pane's live items, opens and draws the pane's table; the room's live source mounts it once; the file also has the types of what the room lends (`RoundtableParts`, `Seat`)
- `placeScreen` (`src/features/roundtable/roundtable-store.ts`) — what the window shows now; the file also has `atTable`, `openTable`, `foldTable`, `stepBack`, `followTables`, `onScreen` and `mayOpen` (whether nothing the owner is at stands in the way)

## May import
- `src/shared/**`
- `src/features/room/room-live.ts` (the discussion and its runs)
- `src/features/native-session/native-store.ts` (the lead's round and reply, for the end of the table)

## Invariants
- A discussion opens its table by itself once at most, only in the project on screen; folded, only the owner opens it again — test: `tests/roundtable.test.cjs` › "a discussion that begins in the project on screen opens its table once; folded, only the owner opens it again"
- It opens over no dialog, no file with unsaved edits and no words being typed elsewhere, and never takes the focus from the message box — test: `tests/roundtable.test.cjs` › "it opens over no dialog, no unsaved file and no text being written, and never takes the focus from the message box"
- While it stands the right column counts as closed and the conversation under it is not seen, so its round stays news — test: `tests/roundtable.test.cjs` › "while the table stands the right column counts as closed and a round that ends under it is not seen"
- Seats are buttons in the order the researchers were sent, each with its state in the room's words; only one at work has the hammer and a clock, the window's shared one; one that waits for the owner is amber and a stuck one reads 卡住了 in the danger colour — test: `tests/roundtable-view.test.cjs` › "every seat says its name, model and state in the room’s words, with the hammer and time only while at work"
- The table folds by itself only for the lead's whole reply after the last answer, and waits with a button while an answer is read — test: `tests/roundtable-view.test.cjs` › "while an answer is read the reply waits behind a button; a table opened after the reply stays"
- Places come from the sheet alone, and nothing of the table moves by itself but the hammer — test: `tests/roundtable-view.test.cjs` › "positions come from the sheet alone, a narrow room has a plain list, and the words under the table are out of reach"

## Not ours
- The discussion's record, its lines in the conversation and the words of an answer — Room history (`src/features/room/`)
- The member window a seat at work opens — Agent tab (`src/features/agents/`)
- The message box, the conversation and its scroll — Native session view
- Starting a discussion and waking the lead with its answers — main (`electron/features/team/discuss-tool.cjs`)
