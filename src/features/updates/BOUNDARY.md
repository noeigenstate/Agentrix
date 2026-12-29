# Boundary: Update pop-up and cover

What the main window shows while an update installs itself: the pop-up of the last ten seconds, with 取消 and 推迟, and then the cover over the whole
window until the app restarts. Both follow the update state main pushes (`AppUpdateState`: `auto.installAt`, then `restarting`) and decide nothing.

## Owns
- `src/features/updates/**`

## Interface
- `UpdateCountdown` (`src/features/updates/UpdateCountdown.tsx`) — the pop-up and the cover; `src/main.tsx` mounts it once beside the app
- `POSTPONE_HOURS` (`src/features/updates/postpone.ts`) — the delays offered, the same in the pop-up and on the page 更新与关于

## May import
- `src/shared/**`
- `src/features/voice/voice-input.ts` (ending a dictation under way before the app restarts)

## Invariants
- The pop-up takes neither the focus nor a key — the owner types on through the countdown — test: `tests/update-countdown-view.test.cjs` › "a screen reader hears the words once, also when the box is drawn anew in another window, and a press keeps the focus where it is"
- The cover replaces the pop-up in the same drawing — the page must not flash between them — test: `tests/update-countdown-view.test.cjs` › "the cover takes the place of the pop-up in one drawing, one for each restart, and goes when main takes the restart back"
- Nothing pressed, pasted, dropped or scrolled on the cover reaches the page or a terminal — a word typed after main's last look would be lost — test: `tests/update-install-cover.test.cjs` › "while it stands no key, shortcut, paste, drop, click or wheel gets past it, also to a listener of the window; afterwards all do"
- The focus goes back to where it was when main takes the restart back — the owner types on where they stopped — test: `tests/update-install-cover.test.cjs` › "the focus leaves the box, stays on the cover whatever asks for it, and goes back with the words untouched"
- The cover never reads as an open dialog — main waits for open dialogs, so it would hold up its own install — test: `tests/update-install-cover.test.cjs` › "it stands as a popover with the focus, and nothing of it reads as an open dialog"
- Main is told once for each restart, after dictation has ended — what the owner said before belongs to main's last look — test: `tests/update-install-cover.test.cjs` › "a dictation under way is ended, and main hears only once its words are in"
- The words typed last are with main before that — a draft waits for a pause in typing (`PAUSE` in `src/features/native-session/draft-keep.ts`), so the cover waits as long — test: `tests/update-install-cover.test.cjs` › "the words typed last are with main before it hears of the cover"

## Not ours
- When an update installs, what holds it and the restart itself — main (`electron/features/updates`)
- The page 更新与关于 and the switch for automatic installs — Settings (`src/features/settings/AboutSettings.tsx`)
- Keeping the drafts — Native session view (`src/features/native-session/draft-keep.ts`)
- The dictation — `src/features/voice`
