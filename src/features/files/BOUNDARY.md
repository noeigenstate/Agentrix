# Boundary: Files on the page

The expanded project's sidebar with its file tree, the editor and previews of its files, the popup over the conversation, and where the owner left each project while the app runs.

## Owns
- `src/features/files/**`

## Interface
- `ProjectExplorer` (`src/features/files/ProjectExplorer.tsx`) — the sidebar of one project: the way to the Researcher's conversation, the three tabs, under them the questions that wait for the owner (a node, told by `TabBehind` whether Files or Git is open), then the first tab's content given as a node, the file tree and the Git panel, and under all three the foot, a node too. Each tab keeps its folds and its scroll place behind the others
- `keepSidebars` (`src/features/files/kept-place.ts`) — the sidebars of the projects shown so far, which the app draws hidden behind the one shown; one left with a dialog or menu open (`LAYERS`) starts anew. `fileAt` gives the open file or diff of the project gone to: what leads to a conversation closes the file over it
- `FilePreview` (`src/features/files/FilePreview.tsx`) — a file in the editor or as a preview, with the guard that asks about unsaved text
- `FilePopup` (`src/features/files/FilePopup.tsx`) — a file or folder over what is on screen
- `showPopup` (`src/features/files/file-popup.ts`) — asks for that popup, with `closePopup`, `usePopup` and `openLinkInPopup`
- `revealInTree` (`src/features/files/tree-reveal.ts`) — shows a path in the tree of the project on screen
- `showChange` (`src/features/files/column-ways.ts`) — opens a changed file of the project on screen, as its diff while it has uncommitted changes, with `showGit` for its Git tab
- `fileIcon` (`src/features/files/file-icons.tsx`) — the icon of a file, with `folderIcon`
- `nextPoll` (`src/features/files/explorer-poll.ts`) — the pace at which an open view reads again
- `followFile` (`src/features/files/file-follow.ts`) — follows an open file on disk, with `checkInFront` and `FOLLOW_MS`

## May import
- `src/shared/**`
- `src/features/workspace/backdrop-close.ts` (a click beside a dialog)
- `src/features/git/**` (the Git tab, the marks in the tree and the changed lines in the editor)

## Invariants
- The open file or diff, the tab, the folds and the scroll places of a project outlast another tab, another project and the overview — the owner goes on where they left — test: `tests/kept-place.test.cjs` › "a file or diff left open is open again on the way back to its project, and one the owner closed is not"
- A hidden sidebar holds no open dialog — a modal one would keep the whole window from the owner — test: `tests/kept-place.test.cjs` › "each visited sidebar stays behind the shown one, not drawn again; a removed project’s goes, and one left under a dialog"
- The questions stand under the tabs, over the content of every tab — what waits for the owner is seen whichever tab is open — test: `tests/column-head.test.cjs` › "the questions stand under the tabs, over the content of every tab, and are told when Files or Git is the one open"
- What is kept of a project goes with the project, after its editor has asked about unsaved text — memory does not grow and no text is lost — test: `tests/kept-place.test.cjs` › "a removed project keeps its unsaved editor until the owner lets it go, and nothing of it after"
- After a delete or a rename the focus stays in the file list, on the nearest row left or the renamed one (`list-focus.ts`), also when the open file's view goes with it — the conversation under it takes the focus as it shows, and the next Enter would send the owner's draft — test: `tests/file-delete-focus.test.cjs` › "deleting a file keeps the focus in the list, on the next row, whatever the conversation under the closed view does"
- While a project's sidebar is shown, its tasks are offered to the letters in the conversation whichever tab is open (`offerTasks`, `src/shared/message-jump.ts`), and one asked for shows the first tab, whose column lights it — the way back does not depend on the tab left open — test: `tests/letter-way-back.test.cjs` › "with Files or Git open a letter’s line still leads to its task: the first tab is shown and its column asked"

## Not ours
- What the first tab and the foot show — src/features/agents and src/features/manager-work
- The questions themselves — src/features/owner-questions; the project's name and the way to the others — src/features/titlebar
- Reading, writing and capturing files — electron/features/files
