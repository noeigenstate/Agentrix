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

<table>
  <tr>
    <td width="33%" valign="top"><h3>🧩 Every project on one grid</h3><b>Overview · Workbench</b> in the title bar. A Working label shows activity; a breathing glow marks work waiting for review. Local and SSH projects side by side.</td>
    <td width="33%" valign="top"><h3>💬 Your AI team in one room</h3>A member directory on the left, the orchestrator dispatching work, and <code>@role</code> anywhere in a message, screenshots included, to talk to one role directly.</td>
    <td width="33%" valign="top"><h3>🌳 Route models freely</h3>A three-level routing tree. Add or remove roles from the role library and drag Claude, Codex or Antigravity models onto them.</td>
  </tr>
  <tr>
    <td valign="top"><h3>📖 Clean reading, results inline</h3>Markdown layout with pictures, web pages and videos shown in place. Long conversations open on their last two screens; scroll up for history.</td>
    <td valign="top"><h3>✅ Keep it hunk by hunk</h3>Review changes the way Git shows them and keep or revert each hunk in one click.</td>
    <td valign="top"><h3>🎙️ Voice, skills, CI</h3><kbd>Ctrl</kbd>+<kbd>T</kbd> for offline voice input, project skills in <code>skills/</code>, and CI runs watched quietly in the background.</td>
  </tr>
</table>

## 🚀 Highlights

### 🧩 Every project on one grid

<img src="docs/images/overview.jpg" alt="Workbench grid with Claude Code and Codex projects working, awaiting review with a white inward glow, and done" width="100%" />

Switch between **Overview** and **Workbench** in the title bar. Each card shows one project:

- ● **Working** label and dot: the team is still at it
- ⚪ **Inward breathing glow** and a notification: the round is done and waits for you
- ✓ **No glow**: seen and ready for the next instruction
- 🔴 **Red edge**: something went wrong

The card waits for the whole team, including background roles and queued messages, before it alerts, and each instruction alerts once. Drag cards by their header to reorder them. Typing, selecting and copying inside a small card never expands it; the header or the expand button does.

**SSH projects** reuse your VS Code Remote-SSH hosts. Terminals, files, Git and previews all run over SSH, and you can browse remote files and download them to your machine.

### 💬 Your AI team in one room

Open a project and you enter one shared room. Every agent talks there: you, the **orchestrator** (the model that plans and hands out work) and the roles on your team.

- **Member directory** on the left lists the orchestrator and every role on the team.
- **The orchestrator dispatches** tasks to roles and collects their results in the same feed.
- **`@role` anywhere** in a message talks to that role directly; pasted screenshots go with it.
- **Results come back inline**: each role reports what it did, with pictures and pages in place.

### 🌳 Route models freely

Model routing is a three-level tree: the orchestrator, its roles, and the model behind each role. Add or remove roles from the **role library** or write your own, then drag a **Claude Code**, **Codex** or **Antigravity** model onto each one. The routing lives in the project's `.agentrix/routing.json`, and saved changes apply right away.

### 📖 Clean reading, results inline

<img src="docs/images/reading-view.jpg" alt="Reading view with a laid-out reply, an image preview and the activity pane" width="100%" />

Replies are laid out as Markdown, with headings, tables and code blocks you can copy. Pictures, web pages, videos and Markdown files an agent makes appear right in the reply; click one to preview it over the view. Long conversations open fast on their last two screens, and older messages load as you scroll up.

Slash commands and `!` shell commands open the real CLI in a pop-up. Permission prompts and questions from the agent become cards. A message sent while the agent works is queued and read once the current step ends. The activity pane shows the model at work, its context and your usage limits.

### ✅ Keep it hunk by hunk

<img src="docs/images/git-review.jpg" alt="Git review with removed lines in red, added lines in green, each hunk kept or reverted on its own" width="100%" />

Open a changed file from the Git tab and see it the way `git diff` does. Keep (stage) or revert each hunk on its own, unstage what you staged, and bring back a deleted file.

### 🎙️ Voice and project skills

<img src="docs/images/voice.jpg" alt="Voice input overlay with a microphone and sound-level display" width="100%" />

Press <kbd>Ctrl</kbd>+<kbd>T</kbd>, talk, and press Enter. Recognition runs offline on your machine, **audio never leaves it**, and no API key is needed. A high-accuracy model for mixed Chinese and English is available.

Keep reusable instructions in the project's `skills/` folder, one folder with a `SKILL.md` per skill. Agents read and edit them like any project file.

### And also

- **Pick up where you left off**: sessions and terminals come back on start.
- **Install and sign in inside the window**: a missing Claude Code or Codex installs in one click, and sign-in runs in a pop-up.
- **CLI updates on your terms**: Agentrix checks each CLI for a new version at startup and updates only when you click.
- **Files at hand**: a folder tree, an auto-saving editor, and previews for pictures, web pages, videos and Markdown.
- **Terminal splits**: several terminals per project, side by side, reordered by dragging.
- **Appearance**: dark or light theme, adjustable fonts, and interface zoom from 80% to 150%; [project thumbnails](docs/project-images.md) are picked automatically.
- **English and Chinese**, remappable shortcuts, stable and beta update channels.

## 📦 Get started

**You need:** Windows 10 / 11 x64, an Apple silicon Mac (macOS 12 or later), or a 64-bit Linux desktop (x64 / arm64), plus at least one of [Claude Code](https://docs.anthropic.com/claude-code), [Codex CLI](https://github.com/openai/codex) or the Antigravity CLI. Agentrix can install Claude Code or Codex for you when Node.js and npm are present.

1. **Install** the build for your system from [Releases](https://github.com/noeigenstate/Agentrix/releases/latest).
2. **Add projects** with <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd>: one or more folders, or an SSH project.
3. **Open a project and say what you want.** The orchestrator plans it and hands the work to the team. Come back when the card glows.

New installs start in English; switch to 中文 under **Settings → Appearance → Language**.

| System | Download | Updates |
| --- | --- | --- |
| **Windows x64** | `Agentrix-Setup-<version>-x64.exe` | Built in; choose stable or beta in Settings › About |
| **macOS arm64** | `Agentrix-<version>-mac-arm64.dmg` / `.zip`, or the command below | Rerun the command |
| **Linux x64** | `Agentrix-<version>-x86_64.AppImage` / `Agentrix-<version>-linux-x64.tar.xz` | AppImageUpdate, or replace the archive |
| **Linux arm64** | `Agentrix-<version>-arm64.AppImage` / `Agentrix-<version>-linux-arm64.tar.xz` | Same as Linux x64 |

```bash
curl -fsSL https://raw.githubusercontent.com/noeigenstate/Agentrix/main/scripts/install-macos.sh | bash
```

The macOS command installs the latest release after checking its SHA-256 checksum. The app is signed ad hoc, not notarized, so a DMG from the browser may need **Open Anyway** in **System Settings → Privacy & Security** the first time. More install details are in the [usage guide](docs/usage.md#安装细节) (Chinese).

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
| <kbd>Ctrl</kbd>+<kbd>T</kbd> | Voice input; Enter sends, Esc cancels |
| <kbd>F11</kbd> | Full screen |
| <kbd>Ctrl</kbd>+<kbd>,</kbd> | Settings |

</details>

## ❓ FAQ

<details>
<summary><strong>Is my code or data uploaded?</strong></summary>

Agentrix itself **collects nothing and sends no analytics**. It contacts GitHub for update checks, Hugging Face (or its mirror) for the offline speech models, and npm when you install a CLI. Claude Code, Codex and Antigravity talk to their own services exactly as they do in a terminal.

</details>

<details>
<summary><strong>Does it change my CLI configuration?</strong></summary>

No. What Agentrix needs is passed in at launch and never written to your configuration. Your own hooks, settings and instructions keep working.

</details>

<details>
<summary><strong>Can I use other command-line agents?</strong></summary>

Claude Code, Codex and Antigravity get the full room and reading view. OpenCode, Gemini CLI and other agents run in a terminal split.

</details>

## 🗺️ Roadmap

- [ ] A model dashboard: speed, cost and completion rate for each model over time
- [ ] A read-only spec panel: each requirement and bug with its status and fix attempts
- [ ] The reading view for more CLIs (OpenCode, Gemini CLI and others)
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
