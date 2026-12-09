<h1 align="center">Agentrix</h1>

<p align="center">
  <a href="https://github.com/noeigenstate/Agentrix/releases/latest"><img src="docs/images/hero.svg" alt="Agentrix: AI agents working in parallel on one grid" width="100%" /></a>
</p>

<p align="center"><strong>A group-chat workbench for AI teams across many projects.</strong></p>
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
  <a href="#-highlights">Highlights</a> ·
  <a href="#-get-started">Get started</a> ·
  <a href="#-faq">FAQ</a> ·
  <a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <img src="docs/images/promo.webp" alt="Agentrix film in four smooth acts: one goal appears, AI roles fan out to work on it in parallel while several projects run side by side, their results are handed back in a shared group chat and come together, and everything resolves into the Agentrix mark" width="960" />
</p>
<p align="center"><sub>30-second film · <a href="docs/images/promo.mp4">full quality</a></sub></p>

## ✨ At a glance

Agentrix is a desktop app that runs AI coding agents for you. Add your project folders, tell each one what you want in plain words, and come back when its card lights up. One agent can do the work alone, or you can turn a project into a team: an orchestrator that plans and a set of roles (frontend, backend, review, testing and more) that each run on the model you pick.

<table>
  <tr>
    <td width="33%" valign="top"><h3>🧩 Every project on one grid</h3><b>Overview · Workbench</b> in the title bar. A Working label shows activity; a breathing glow marks a round waiting for you. Local and SSH projects side by side.</td>
    <td width="33%" valign="top"><h3>💬 Your AI team in one chat</h3>The orchestrator and every role talk in one group chat. Type <code>@</code> anywhere in a message to reach any number of roles, screenshots included.</td>
    <td width="33%" valign="top"><h3>🌳 You pick the team and models</h3>Add roles from the role library or write your own, and give each one a Claude Code, Codex or Antigravity model.</td>
  </tr>
  <tr>
    <td valign="top"><h3>📖 One clean conversation view</h3>Replies laid out like a document, with pictures, web pages and videos in place. Long conversations open on their last two screens.</td>
    <td valign="top"><h3>✅ Keep it hunk by hunk</h3>Review changes the way Git shows them and keep or revert each hunk in one click.</td>
    <td valign="top"><h3>📊 See how models do</h3>A dashboard of each model's results over time, and a lab that compares a team with single models on your own past changes.</td>
  </tr>
</table>

## 🚀 Highlights

### 🧩 Every project on one grid

Switch between **Overview** (every project as a card) and **Workbench** (one project opened up) in the title bar. Each card shows one project's live conversation and its state:

- ● **Working** label and dot: the agent or the team is still at it
- ⚪ **Inward breathing glow** and a notification: the round is done and waits for you
- ✓ **No glow**: seen and ready for the next instruction
- 🔴 **Red edge**: something went wrong

The card waits for the whole team, including background roles and queued messages, before it alerts, and each instruction alerts once. Drag cards by their header to reorder them. Typing, selecting and copying inside a small card never opens it; the header or the expand button does.

Any folder works: it does not need to be a Git repository. **SSH projects** reuse your VS Code Remote-SSH hosts; the conversation, files, Git and previews all run over SSH, and a folder button opens a window to browse remote files and download them.

### 💬 Your AI team in one group chat

Open a project and you are talking to the **orchestrator**, the model that leads the project. By default it does the work itself. Turn on **Conductor mode** under **Team & models** and it becomes a planner: it splits your goal into tasks and hands them to the roles on your team, each limited to the files its task allows.

- **One group chat.** You, the orchestrator and every role talk in the same feed. Hand-offs, a role's questions, its results and roles answering each other all show up there, each with the speaker's name and model.
- **`@` anyone, any number.** Type `@` anywhere in a message to pick one or more roles and talk to them directly, even while they work or while the orchestrator is replying. Pasted screenshots go with the message.
- **Member directory.** The left column lists the orchestrator and every member, so you can see who is working and who is waiting for you.
- **Plain reports.** Roles report back in plain words: what they did, what they checked, whether it passed, and anything they could not do and why. Pictures they make appear right in the chat.
- **No idle waiting.** The orchestrator hands out work and moves on; Agentrix wakes it when a role finishes or gets stuck.

Tasks, results and findings are kept in a per-project record, so a role picking up later work knows what was already done and checked.

### 🌳 You pick the team and models

**Team & models** (in the project's Agent tab) shows the team as a tree: the orchestrator, its roles, and the model behind each role. For every role you choose the model, its thinking effort and fast mode.

- **Role library.** New setups start with only the orchestrator; add ready-made roles from the role library as needed — product, architect, designer, developer, frontend, backend, reviewer, QA, DevOps, security, performance, a game-development team and a concept artist that draws concept images in the chat.
- **Your own roles.** Copy a role or start from the template: mission, what it must not do, its steps, how it reports, its tools and when it stops. You can hand the template to an AI and paste back what it writes.
- **Mix CLIs freely.** Any role can run on Claude Code, Codex or Antigravity. Change the orchestrator to a model from another CLI and the conversation moves over once the current round ends, with running roles, the task board and your recent messages handed across.

New projects do not create a routing file automatically and follow your default template until you save a project team to `.agentrix/routing.json`, where changes apply right away. Reopening an old project keeps the team you last confirmed.

### 📖 One clean conversation view

Every project opens straight into its conversation; there is no terminal or reading switch to choose. Replies are laid out as Markdown, with headings, tables and code blocks you can copy. Pictures, web pages, videos and Markdown files an agent makes appear right in the reply; click one to preview it over the view.

- **Fast history.** Long conversations open on their last two screens, older messages load as you scroll up, and reopening a project does not scroll on its own. Continuing a project picks up that folder's most recent conversation.
- **Pictures in the message box.** Paste a screenshot with <kbd>Ctrl</kbd>+<kbd>V</kbd>; click × to remove it before sending.
- **The CLI when you need it.** Slash commands and `!` shell commands open the real CLI in a pop-up. Permission prompts and the agent's questions become cards you click.
- **Activity at a glance.** The Agent tab shows the model at work, its context, the roles and sub-agents it called, and your usage limits.

### ✅ Keep it hunk by hunk

<img src="docs/images/git-review.jpg" alt="Git review with removed lines in red, added lines in green, each hunk kept or reverted on its own" width="100%" />

Open a changed file from the Git tab and see it the way `git diff` does. Keep (stage) or revert each hunk on its own, unstage what you staged, and bring back a deleted file.

### 📊 Dashboard and Virtual Lab

Both open from the **Agentrix** menu at the top left, each in its own window.

- **Dashboard**: by project and over the last 7 or 30 days, how many of each model's handed-out tasks came back with passing tests, how that rate changes, and how each model does on each kind of task. Its records stay on your machine.
- **Virtual Lab** (Windows and macOS): replays a project's past changes that came with tests and compares a conducted team with single models on pass rate, review issues, time and cost, shown as charts.

### 🎙️ Voice and project skills

<img src="docs/images/voice.jpg" alt="Voice input overlay with a microphone and sound-level display" width="100%" />

Press <kbd>Ctrl</kbd>+<kbd>T</kbd>, talk, and press Enter: the words land in the message box for you to check and send. Recognition runs offline on your machine, **audio never leaves it**, and no API key is needed. A high-accuracy model for mixed Chinese and English is available.

Keep reusable instructions in the project's `skills/` folder, one folder with a `SKILL.md` per skill. Agents read and edit them like any project file.

### And also

- **Pick up where you left off**: conversations and terminals come back on start, and Claude Code and Codex share what was done in each folder.
- **Install and sign in inside the window**: a missing Claude Code or Codex installs in one click, and sign-in runs in a pop-up. Install and sign in to Antigravity (`agy`) yourself.
- **CLI updates on your terms**: Agentrix checks each CLI for a new version at startup and updates only when you click; for Antigravity it shows the official command to copy.
- **CI in the background**: waiting for a GitHub CI run happens quietly, and the orchestrator reports once when it ends.
- **Files at hand**: a folder tree, an auto-saving editor, and previews for pictures, web pages, videos and Markdown.
- **Terminal splits**: open a plain terminal beside the conversation for your own commands or other CLIs.
- **Appearance**: dark or light theme, adjustable fonts, and interface zoom from 80% to 150%; [project thumbnails](docs/project-images.md) are picked automatically.
- **English and Chinese**, remappable shortcuts, and a stable or beta update channel.

## 📦 Get started

**You need:** Windows 10 / 11 x64, an Apple silicon Mac (macOS 12 or later), or a 64-bit Linux desktop (x64 / arm64), plus at least one of [Claude Code](https://docs.anthropic.com/claude-code), [Codex CLI](https://github.com/openai/codex) or the Antigravity CLI (`agy`). Agentrix can install Claude Code or Codex for you when Node.js and npm are present.

1. **Install** the build for your system from [Releases](https://github.com/noeigenstate/Agentrix/releases/latest).
2. **Add projects** with <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd>: one or more folders, or an SSH project.
3. **Open a project and say what you want.** The orchestrator gets to work; come back when the card glows.
4. **Want a team?** Open **Team & models** in the Agent tab, pick the roles and their models, and turn on **Conductor mode**.

New installs start in English; switch to 中文 under **Settings → Appearance → Language**.

| System | Download | Updates |
| --- | --- | --- |
| **Windows x64** | `Agentrix-Setup-<version>-x64.exe` | Built in; choose stable or beta in Settings › Updates and about |
| **macOS arm64** | `Agentrix-<version>-mac-arm64.dmg` / `.zip`, or the command below | Rerun the command |
| **Linux x64** | `Agentrix-<version>-x86_64.AppImage` / `Agentrix-<version>-linux-x64.tar.xz` | AppImageUpdate, or replace the archive |
| **Linux arm64** | `Agentrix-<version>-arm64.AppImage` / `Agentrix-<version>-linux-arm64.tar.xz` | Same as Linux x64 |

```bash
curl -fsSL https://raw.githubusercontent.com/noeigenstate/Agentrix/main/scripts/install-macos.sh | bash
```

The macOS command installs the latest release after checking its SHA-256 checksum; add `AGENTRIX_VERSION=1.6.10` before `bash` to pick a version. The app is signed ad hoc, not notarized, so a DMG from the browser may need **Open Anyway** in **System Settings → Privacy & Security** the first time. More install details are in the [usage guide](docs/usage.md#安装细节) (Chinese).

<details>
<summary><strong>⌨️ Shortcuts</strong> (all remappable in Settings; macOS also uses Control)</summary>

| Shortcut | Action |
| --- | --- |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd> | Add projects |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> | Search projects |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>G</kbd> | Back to the overview |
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

Agentrix itself **collects nothing and sends no analytics**. It contacts GitHub for update checks, Hugging Face (or its mirror) for the offline speech models, and npm when you install a CLI. Claude Code, Codex and Antigravity talk to their own services exactly as they do in a terminal. The dashboard's records stay on your machine; the Virtual Lab calls a model provider only with an API key you give it.

</details>

<details>
<summary><strong>Does it change my CLI configuration?</strong></summary>

No. What Agentrix needs is passed in at launch and never written to your configuration. Your own hooks, settings and instructions keep working.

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

Ideas are welcome as [issues](https://github.com/noeigenstate/Agentrix/issues). If it helps you, a ⭐ helps others find it.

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

Electron · React · TypeScript · xterm.js · node-pty. Screenshots come from `scripts/readme-shots.mjs`; the film is rendered from `scripts/promo/`.

## 📄 License

[MIT](LICENSE).

---

<p align="center">
  <strong>Let the AI team do the work. Keep your attention for the calls that are yours.</strong><br />
  <a href="https://github.com/noeigenstate/Agentrix/releases/latest">Download</a> ·
  <a href="https://github.com/noeigenstate/Agentrix/issues">Feedback</a>
</p>
