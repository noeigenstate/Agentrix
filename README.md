<h1 align="center">Kapelo</h1>

<p align="center">
  <a href="https://github.com/noeigenstate/Agentrix/releases/latest"><img src="docs/images/hero.svg" alt="Kapelo: AI agents working in parallel on one grid" width="100%" /></a>
</p>

<p align="center"><strong>Kapelo, formerly Agentrix: a group-chat workbench for AI teams across many projects.</strong></p>
<p align="center">Run <strong>Claude Code</strong>, <strong>Codex</strong> and <strong>Antigravity</strong> on many projects from one grid. Open a project and you are in one shared room with the orchestrator and your own AI team, from goal to delivery.</p>

<p align="center">
  <a href="https://github.com/noeigenstate/Agentrix/releases/latest"><img src="https://img.shields.io/github/v/release/noeigenstate/Agentrix?style=for-the-badge&color=ff3d8b&label=release" alt="Latest release" /></a>
  <a href="https://github.com/noeigenstate/Agentrix/releases"><img src="https://img.shields.io/github/downloads/noeigenstate/Agentrix/total?style=for-the-badge&color=2ef2ff&label=downloads" alt="Downloads" /></a>
  <img src="https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-8a5bff?style=for-the-badge" alt="Windows, macOS, Linux" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-39ffa0?style=for-the-badge" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="https://github.com/noeigenstate/Agentrix/releases/latest"><strong>⬇️ Download</strong></a> ·
  <a href="#-at-a-glance">At a glance</a> ·
  <a href="#-benchmarks-solo-vs-conductor-team">Benchmarks</a> ·
  <a href="#-highlights">Highlights</a> ·
  <a href="#-get-started">Get started</a> ·
  <a href="#-faq">FAQ</a> ·
  <a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <img src="docs/images/demo.webp" alt="Screen recording of the real Kapelo app: projects on the grid, one project opened into its group chat with the orchestrator and its roles" width="960" />
</p>
<p align="center"><sub>Recorded in the real app · <a href="docs/images/demo.mp4">HD video</a></sub></p>

## ✨ At a glance

Kapelo is a desktop app that runs AI coding agents for you. Add your project folders, tell each one what you want in plain words, and come back when its card lights up. One agent can do the work alone, or you can turn a project into a team: an orchestrator that plans and a set of roles (frontend, backend, review, testing and more) that each run on the model you pick.

On work that splits into parallel modules, a team on the **same model** finished **2.8×–4.3× faster** than one agent alone, wrote **fewer output tokens**, and passed every hidden test ([benchmarks](#-benchmarks-solo-vs-conductor-team)).

<table>
  <tr>
    <td width="33%" valign="top"><h3>🧩 Every project on one grid</h3><b>All projects</b> in the title bar shows them together; questions from any of them are answered in the left column. A Working label shows activity; a breathing glow marks a round waiting for you. Local and SSH projects side by side.</td>
    <td width="33%" valign="top"><h3>💬 Your AI team in one chat</h3>The orchestrator and every role talk in one group chat. Type <code>@</code> anywhere in a message to reach any number of roles, screenshots included.</td>
    <td width="33%" valign="top"><h3>🌳 You pick the team and models</h3>Add roles from the role library, write your own or ask for them in the chat, and give each one a Claude Code, Codex or Antigravity model.</td>
  </tr>
  <tr>
    <td valign="top"><h3>📖 One clean conversation view</h3>Replies laid out like a document, with pictures, web pages and videos in place. Long conversations open on their last two screens.</td>
    <td valign="top"><h3>✅ Keep it hunk by hunk</h3>Review changes the way Git shows them, keep or revert each hunk, and settle merge conflicts.</td>
    <td valign="top"><h3>📊 See how models do</h3>A dashboard of each model's results over time, by project and by kind of task.</td>
  </tr>
</table>

## 📈 Benchmarks: Solo vs. Conductor Team

<p align="center">
  <img src="docs/images/bench-comparison.svg" alt="Chart comparing the time one agent alone and a conductor team took on the same benchmark tasks, every run passing all hidden tests" width="100%" />
</p>

The same task is given once to a single agent (conductor mode off) and once to a team (conductor mode on). **Every run below passed 100% of the task's hidden acceptance tests.** Times are wall-clock; output is the model's output tokens.

### Same model, solo vs. team

Every enabled seat is locked to the same model and effort (`claude-opus-5-5`, medium, fast mode off), so the only difference is the team.

| Task | Shape of the work | Hidden tests | Solo | Team | Faster | Output tokens, solo → team |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | Small change; the orchestrator does it itself | 12/12 | 65.1 s | 57.5 s | ~1.1× | 7.6k–7.9k → 6.6k–7.2k |
| 05 | 5 independent modules | 20/20 | 169.4 s | **54.5 s** | **3.11×** (best 3.48×) | 20.5k → 19.1k (−7%) |
| 06 | 5 layers built against interface docs | 22/22 | 180.0 s | **63.6 s** | **2.83×** | 22.7k → 21.0k (−7%) |
| 07 | 5 heavy independent modules | 35/35 | 433.5 s | **100.4 s** | **4.32×** | 56.1k → 46.6k (−17%) |

Task 05 shows the median of three runs each (solo 154.0 / 169.4 / 169.4 s, team 48.7 / 54.5 / 55.2 s); tasks 01 and 06 average two runs where two were made. On task 04 (3 independent modules, 17/17), the default mixed team finished in 69.6 s vs 96.6 s solo (1.39× faster, −23% output tokens). On larger work the same-model team also passed everything: task 09 (8 independent modules, 48/48) in 104.1 s with 62.4k output tokens, and task 10 (a warehouse system of 15 modules in 4 phases, 72/72) in 194.6 s with 133.4k.

### Three vendors: each solo vs. a team

Each cell is time · output tokens; every run passed all hidden tests.

| Who did the work | Task 05 (20/20) | Task 07 (35/35) |
| --- | --- | --- |
| Claude solo · `claude-opus-5-5` medium | 169.4 s · 20.6k | 433.5 s · 56.1k |
| Gemini solo · `gemini-4-neon` medium | 217.8 s · 29.4k | 430.1 s · 60.7k |
| GPT solo · `gpt-6.2-sol` medium | 242.1 s · 10.9k | — |
| GPT solo · `gpt-6.2-sol` medium, fast | 154.3 s · 9.9k | 421.7 s · 26.9k |
| **Mixed team** · Claude orchestrator + GPT roles | **68.4 s** · 13.4k | **106.6 s** · 28.0k |
| **Same-model team** · all Claude Opus 5.5 | **54.5 s** · 19.1k | **100.4 s** · 46.6k |

- **Task 05:** the mixed team was 2.26×–3.54× faster than any single agent, the same-model team 2.83×–4.44×.
- **Task 07:** the mixed team was 3.96×–4.07× faster than any single agent, with about as many output tokens as GPT alone and half of Claude or Gemini alone; the same-model team was 4.20×–4.32× faster and wrote 17% less than Claude alone.

### Why it is faster and writes less

1. **Batch dispatch, sliced briefs.** The orchestrator hands out all parallel tasks at once, and each role gets only the part of the brief its task needs.
2. **Shared prompt cache, 1.2 s stagger.** Roles start from the same system prefix and launch 1.2 s apart, so later roles read the cache the first one wrote.
3. **Small files inlined, project facts up front.** Small files a role may change come inside its task, with a short project summary (folders, test command, test style), so roles skip a round of exploring.
4. **Lead-only control, tests on hand-back.** Roles never talk among themselves and take orders only from the orchestrator; when coding roles hand back, the project tests run once on their own.

### Where it helps, and what it costs

- Large speed-ups come only on work that splits into independent modules or into layers built against interfaces (tasks 05–07: 2.8×–4.3×). Small changes and single-thread debugging the orchestrator does itself, so they carry no hand-off overhead (task 01).
- Several roles at once read more input and cache tokens in total than one agent alone (task 05: team 59k–158k input + 170k–441k cache reads, solo 30k + 176k–329k), even with the shared cache and stagger. Output tokens, the most expensive kind, still came out lower than solo on tasks 04–07.
- All 10 tasks, their hidden tests and the isolated grading scripts are in `bench/`; see [bench/README.md](bench/README.md) (Chinese) to rerun them.

## 🚀 Highlights

### 🧩 Every project on one grid

<img src="docs/images/overview.jpg" alt="Overview grid with several projects side by side, each card showing its live conversation and state" width="100%" />

**All projects** in the title bar shows every project as a card, with its live conversation and its state:

- ● **Working** label and dot: the agent or the team is still at it
- ⚪ **Inward breathing glow**: the round is done and waits for you
- ✓ **No glow**: seen and ready for the next instruction
- 🔴 **Red edge**: something went wrong

The card waits for the whole team, including background roles and queued messages, before it alerts, and each instruction alerts once. Typing, selecting and copying inside a small card never opens it.

With a project open, the title bar reads **All projects › project name**, on Windows, macOS and Linux alike. Click the name for a list of all projects and their states, and pick one to switch.

<img src="docs/images/questions.jpg" alt="A question from another project being answered at the top of the left column while the storefront project stays open" width="100%" />

**Questions and approvals** of every project are at the top of the left column, one card each, the open project's first. Open a card and answer it there, without leaving the project you are in; the conversation keeps one line that leads to it. A button that has just appeared or moved ignores clicks for 0.7 seconds, so a double click never approves a command you have not read.

**SSH projects** reuse your VS Code Remote-SSH hosts; the conversation, files, Git and previews run over SSH, all three CLIs and conductor mode work there, and a dropped connection reconnects on its own.

### 💬 Your AI team in one group chat

<img src="docs/images/reading-view.jpg" alt="Group chat with the orchestrator and roles, and a role's hand-back card showing its key conclusions" width="100%" />

Open a project and you are talking to the **orchestrator**, the model that leads the project. By default it does the work itself. The first role you add switches on **Conductor mode**: it splits your goal into tasks for the roles, each limited to the files its task allows.

- **One group chat.** You, the orchestrator and every role talk in the same feed, each with name and model. Roles do not confer: each hands back a card with its conclusions to the orchestrator, which decides what happens next.
- **`@` anyone, any number.** With a single orchestrator, type `@` anywhere in a message to pick one or more roles and talk to them directly, in local and SSH projects, even while they work. Pasted screenshots go along, and for a simple request the role answers you directly.
- **No idle waiting.** The orchestrator sends out several roles at once and does small tasks itself. Kapelo wakes it when a role finishes or gets stuck, or a GitHub CI run ends; in local projects the project tests run once after the last hand-back.
- **Who works on what.** The right column shows who is working, on what and for how long, then who waits for you or is stuck, and who is standing by. Your usage is always at its foot.
- **Two positions** (local projects). A switch in **Team & models** splits the orchestrator: you talk with the **Researcher**, who answers and looks things up, while the **Engineering Manager** runs the team in its own conversation. Talking never interrupts the work. The manager's Stop button ends it, and each paused task waits for your **Continue**.
- **A work list on the left.** With two positions, the left column sorts the tasks: what needs you, under way, next, new results, earlier. Click a finished task for its report and changed files.
- **Discussions** (local projects). Ask for several researchers, and 2 to 12 read-only roles answer the same question, each on its own. A roundtable opens by itself and shows who has answered and the newest answer; at the end you get one summary of where they agree and differ.
- **Jobs at set times** (local projects). Ask for something every day, every week or once at a time you name. Kapelo keeps the job over restarts and updates, and tells the lead about one it missed.

<img src="docs/images/positions.jpg" alt="Two positions: the Researcher's conversation, with the work list on the left and a finished task opened to its report and changed files" width="100%" />

### 🌳 You pick the team and models

<img src="docs/images/team-models.jpg" alt="Team and models with conductor mode on: the orchestrator above a table of its roles, each with its model and duty" width="100%" />

**Team & models** lists the orchestrator and its roles, each with its duty and model. For every role you choose the model, its thinking effort and fast mode. Open it from the Agent tab, or press **Settings** in the right column to change models and members beside the conversation; **All settings** there opens the full window.

- **Role library.** New setups start with only the orchestrator; add ready-made roles such as architect, designer, frontend, backend, reviewer, QA, security, a game-development team or a concept artist that draws in the chat.
- **Your own roles.** Say in your own words what the role does, then set what it may change and its model.
- **Changed by talking** (local projects). Say which role you want and the orchestrator adds, changes or removes it; it also fits the team to a task by itself. Changes show in the chat and can be undone, and it asks before giving a role full access.
- **Mix CLIs freely.** Any role can run on Claude Code, Codex or Antigravity. Give the orchestrator a model from another CLI and the conversation moves over once the current round ends, running roles included.

New projects follow your default template until you save a team for them to `.agentrix/routing.json`; changes apply right away.

### 📖 One clean conversation view

Every project opens straight into its conversation. Replies are laid out as Markdown, with tables and code blocks you can copy. Pictures, web pages, videos and Markdown files an agent makes appear right in the reply; click one to preview it over the view.

- **Fast history.** Long conversations open on their last two screens, an unread long answer at its first line, and older messages load as you scroll up. A project picks up its folder's latest conversation; the card's menu lists earlier ones.
- **Pictures, files and video.** Paste, drop or pick them. The agent gets a video as timed frames plus its transcribed speech (with a speech model installed), and any other file by its path.
- **Cards instead of typing.** Permission prompts and the agent's questions become cards you click. Commands after `!` run from the message box.
- **Activity at a glance.** The Agent tab shows the model at work and the roles and sub-agents it called.

### ✅ Keep it hunk by hunk

<img src="docs/images/git-review.jpg" alt="Git review with removed lines in red, added lines in green, each hunk kept or reverted on its own" width="100%" />

Open a changed file from the Git tab and see it the way `git diff` does. Keep (stage) or revert each hunk on its own, unstage what you staged, and bring back a deleted file. Settle merge conflicts there too: keep either side or both in the editor, then mark the file as resolved (in an SSH project, in its terminal).

### 📊 Dashboard

It opens from the **Kapelo** menu at the top left. It shows, by project and over the last 7 or 30 days, how many of each model's handed-out tasks came back with passing tests, how that rate changes, and how each model does on each kind of task. Its records stay on your machine.

### 🎙️ Voice and project skills

<img src="docs/images/voice.jpg" alt="Voice input overlay with a microphone and sound-level display" width="100%" />

Press <kbd>Ctrl</kbd>+<kbd>T</kbd>, talk, and press Enter: the words land in the message box for you to check and send. Recognition runs offline on your machine, **audio never leaves it**, and no API key is needed. A high-accuracy model for mixed Chinese and English is available.

Keep reusable instructions in the project's `skills/` folder, one folder with a `SKILL.md` per skill.

### And also

- **Pick up where you left off**: conversations and terminals come back on start, and Claude Code and Codex share what was done in each folder. After a normal quit, unfinished work waits for **Go on**. After a crash, every conversation that was at work goes on; on Windows the app also opens again by itself.
- **Automatic updates** (Windows, off by default): once no work runs and nothing is unsaved, a new version installs after a countdown you can cancel or postpone, and the conversations that were at work go on.
- **Projects kept apart**: each project keeps its own sign-in and environment settings, and terminal commands run exactly as typed.
- **Install in one click**: a missing Claude Code or Codex installs from the window; sign in to each CLI once in a terminal. Install Antigravity (`agy`) yourself.
- **CLI updates on your terms**: Kapelo checks each CLI at startup and updates only when you click; for Antigravity it shows the command to copy.
- **Files and terminals at hand**: a folder tree, an auto-saving editor, previews, and plain terminals beside the conversation for your own commands or other CLIs.
- **Appearance**: a single dark look, adjustable fonts, and interface zoom from 80% to 150%; [project thumbnails](docs/project-images.md) are picked automatically.
- **English and Chinese**, remappable shortcuts, and a stable or beta update channel.

## 📦 Get started

**You need:** Windows 10 / 11 x64, an Apple silicon Mac (macOS 12 or later), or a 64-bit Linux desktop (x64 / arm64), plus at least one of [Claude Code](https://docs.anthropic.com/claude-code), [Codex CLI](https://github.com/openai/codex) or the Antigravity CLI (`agy`). Kapelo can install Claude Code or Codex for you when Node.js and npm are present.

1. **Install** the build for your system from [Releases](https://github.com/noeigenstate/Agentrix/releases/latest).
2. **Add projects** with <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd>: one or more folders, or an SSH project.
3. **Open a project and say what you want.** The orchestrator gets to work; come back when the card glows.
4. **Want a team?** Open **Team & models** in the Agent tab and add roles with their models; to talk with a Researcher instead (local projects), switch on **Two positions** there.

New installs start in English; switch to 中文 under **Settings → Appearance → Language**.

The installer file, the program file and the `agentrix` command still carry the former name.

| System | Download | Updates |
| --- | --- | --- |
| **Windows x64** | `Agentrix-Setup-<version>-x64.exe` | Built in; choose the channel and automatic install in Settings › Updates and about |
| **macOS arm64** | `Agentrix-<version>-mac-arm64.dmg` / `.zip`, or the command below | Rerun the command |
| **Linux x64** | `Agentrix-<version>-x86_64.AppImage` / `Agentrix-<version>-linux-x64.tar.xz` | AppImageUpdate, or replace the archive |
| **Linux arm64** | `Agentrix-<version>-arm64.AppImage` / `Agentrix-<version>-linux-arm64.tar.xz` | Same as Linux x64 |

```bash
curl -fsSL https://raw.githubusercontent.com/noeigenstate/Agentrix/main/scripts/install-macos.sh | bash
```

The macOS command installs the latest release after checking its SHA-256 checksum; add `AGENTRIX_VERSION=1.7.7` before `bash` to pick a version. The app is signed ad hoc, not notarized, so a DMG from the browser may need **Open Anyway** in **System Settings → Privacy & Security** the first time. More install details are in the [usage guide](docs/usage.md#安装细节) (Chinese).

<details>
<summary><strong>⌨️ Shortcuts</strong> (all remappable in Settings; macOS also uses Control)</summary>

| Shortcut | Action |
| --- | --- |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd> | Add projects |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> | Search projects |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>G</kbd> | Back to all projects |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Enter</kbd> | Expand or restore the current project |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>←</kbd> <kbd>→</kbd> <kbd>↑</kbd> <kbd>↓</kbd> | Move to the neighbouring project in the grid |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> | New terminal split in the current project |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>W</kbd> | Remove the current project (its files stay) |
| <kbd>Ctrl</kbd>+<kbd>T</kbd> | Voice input; Enter puts the words in the message box, Esc cancels |
| <kbd>F11</kbd> | Full screen |
| <kbd>Ctrl</kbd>+<kbd>,</kbd> | Settings |

</details>

## ❓ FAQ

<details>
<summary><strong>Is my code or data uploaded?</strong></summary>

Kapelo itself **collects nothing and sends no analytics**. It contacts GitHub for update checks, Hugging Face (or its mirror) for the offline speech models, npm for CLI versions and installs, and Anthropic for your Claude usage limits. Claude Code, Codex and Antigravity talk to their own services exactly as they do in a terminal.

</details>

<details>
<summary><strong>Does it change my CLI configuration?</strong></summary>

No. What Kapelo needs is passed in at launch and never written to your configuration. Your own hooks, settings and instructions keep working.

</details>

<details>
<summary><strong>Does my project have to be a Git repository?</strong></summary>

No. Any folder works, including handing tasks to roles. Only the Git review needs a repository.

</details>

<details>
<summary><strong>Can I use other command-line agents?</strong></summary>

Claude Code, Codex and Antigravity get the full conversation view and can fill any role. OpenCode, Gemini CLI and other agents run in a terminal split.

</details>

## 🗺️ Roadmap

- [ ] A read-only spec panel: each requirement and bug with its status and fix attempts
- [ ] The conversation view for more CLIs (OpenCode, Gemini CLI and others)
- [ ] WSL workspaces

Ideas are welcome as [issues](https://github.com/noeigenstate/Agentrix/issues).

## 🛠️ Development

```bash
git clone https://github.com/noeigenstate/Agentrix.git
cd Agentrix
npm ci
npm start              # run in development
npm test               # unit tests
npm run test:desktop   # real desktop interaction tests
npm run dist           # Windows installer (dist:mac on macOS, dist:linux on Linux)
```

Electron · React · TypeScript · xterm.js · node-pty. Screenshots and the demo recording come from `scripts/readme-shots.mjs --video`.

## 📄 License

[MIT](LICENSE).

---

<p align="center">
  <a href="https://github.com/noeigenstate/Agentrix/releases/latest">Download</a> ·
  <a href="https://github.com/noeigenstate/Agentrix/issues">Feedback</a>
</p>
