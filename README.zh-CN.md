<h1 align="center">Agentrix</h1>

<p align="center">
  <a href="https://github.com/noeigenstate/Agentrix/releases/latest"><img src="docs/images/hero.svg" alt="Agentrix：一张网格上并行工作的 AI 助手" width="100%" /></a>
</p>

<p align="center"><strong>多项目 AI 团队群聊工作台。</strong></p>
<p align="center">一张网格同时掌管多个项目，支持 <strong>Claude Code</strong>、<strong>Codex</strong> 和 <strong>Antigravity</strong>。展开项目就进入同一个共享房间，和总指挥及你自定义的 AI 团队一起，从目标做到交付。</p>

<p align="center">
  <a href="https://github.com/noeigenstate/Agentrix/releases/latest"><img src="https://img.shields.io/github/v/release/noeigenstate/Agentrix?style=for-the-badge&color=ff3d8b&label=release" alt="Latest release" /></a>
  <a href="https://github.com/noeigenstate/Agentrix/releases"><img src="https://img.shields.io/github/downloads/noeigenstate/Agentrix/total?style=for-the-badge&color=2ef2ff&label=downloads" alt="Downloads" /></a>
  <img src="https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-8a5bff?style=for-the-badge" alt="Windows, macOS, Linux" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-39ffa0?style=for-the-badge" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="https://github.com/noeigenstate/Agentrix/releases/latest"><strong>⬇️ 下载</strong></a> ·
  <a href="#-一眼看懂">一眼看懂</a> ·
  <a href="#-亮点">亮点</a> ·
  <a href="#-开始使用">开始使用</a> ·
  <a href="#-常见问题">常见问题</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <img src="docs/images/promo.webp" alt="Agentrix 宣传片，四幕流畅衔接：一个目标出现，多个 AI 角色随即并行协作、多个项目同时运转，成果在共享群聊里交回并逐一浮现，最后汇聚成 Agentrix 标志" width="960" />
</p>
<p align="center"><sub>30 秒宣传片 · <a href="docs/images/promo.mp4">高清版</a></sub></p>

## ✨ 一眼看懂

<table>
  <tr>
    <td width="33%" valign="top"><h3>🧩 多项目网格总览</h3>顶栏「总览 / 工作台」随时切换。「正在处理」标记表示工作中，呼吸光表示做完等你看；本地和 SSH 远程项目并排管理。</td>
    <td width="33%" valign="top"><h3>💬 同一个群里的 AI 团队</h3>左侧是群成员目录，总指挥直接派活；消息里任意位置 <code>@角色</code>，连同截图一起直达那个角色。</td>
    <td width="33%" valign="top"><h3>🌳 自由的模型路由</h3>三层树状图：从角色库自由增删角色，把 Claude、Codex 或 Antigravity 模型拖到角色上即可分配。</td>
  </tr>
  <tr>
    <td valign="top"><h3>📖 干净阅读，产物直显</h3>Markdown 排版，图片、网页、视频直接在对话里预览。长对话先打开最后两屏，往上翻再加载历史。</td>
    <td valign="top"><h3>✅ Git 逐块取舍</h3>按 Git 的方式看改动，每个代码块一键保留或还原。</td>
    <td valign="top"><h3>🎙️ 语音、技能、CI</h3><kbd>Ctrl</kbd>+<kbd>T</kbd> 离线语音输入，<code>skills/</code> 放项目技能，CI 在后台静默盯着。</td>
  </tr>
</table>

## 🚀 亮点

### 🧩 一屏掌管所有项目

<img src="docs/images/overview.jpg" alt="工作台中正在处理、等待查看和已完成的 Claude Code 与 Codex 项目，待查看卡片显示白色向内光晕" width="100%" />

在顶栏的**总览**和**工作台**之间切换。每张卡片对应一个项目：

- ● **「正在处理」标记和圆点**：团队还在干活
- ⚪ **向内呼吸的光、系统通知**：这一轮做完了，等你查看
- ✓ **不发光**：已经看过，可以下达下一条指令
- 🔴 **红色边缘**：出错了

卡片会等整个团队（包括后台角色和排队消息）都做完才提醒，每条指令只提醒一次。按住标题栏拖动卡片排序。在小卡片里输入、选择和复制文字都不会放大它，要点标题栏或展开按钮。

**SSH 远程项目**沿用 VS Code Remote-SSH 的主机配置，终端、文件、Git 和预览都走 SSH，还能浏览远程文件并下载到本机。

### 💬 同一个群里的 AI 团队

展开项目就进入一个共享房间，所有成员都在这里说话：你、**总指挥**（负责规划和分派任务的模型），以及团队里的各个角色。

- **群成员目录**在左侧，列出总指挥和团队里的每个角色。
- **总指挥直接派活**，把任务交给角色，结果回到同一条对话流里。
- **任意位置 `@角色`**，消息直接发给那个角色，粘贴的截图一起带过去。
- **成果直接显示**：每个角色汇报做了什么，图片和网页就在消息里。

### 🌳 自由的模型路由

模型路由是一棵三层树：总指挥、它的角色、每个角色背后的模型。从**角色库**里增删角色，或者自己写一个，再把 **Claude Code**、**Codex** 或 **Antigravity** 的模型拖到角色上。路由保存在项目的 `.agentrix/routing.json` 里，保存后立即生效。

### 📖 干净阅读，产物直显

<img src="docs/images/reading-view.jpg" alt="阅读视图中排版好的回答、图片预览和活动栏" width="100%" />

回答按 Markdown 排版，标题、表格和代码块都能直接复制。助手做出的图片、网页、视频和 Markdown 文件直接显示在回答里，点一下就在当前界面弹窗预览。长对话先打开最后两屏，秒开；往上翻时再加载更早的消息。

发送斜杠命令或 `!` Shell 命令时，会弹出真实的 CLI 终端。权限请求和助手的提问变成卡片。助手工作时发的消息会排队，等当前这一步做完它就会读到。活动栏显示正在工作的模型、上下文和额度用量。

### ✅ Git 逐块取舍

<img src="docs/images/git-review.jpg" alt="Git 审查中红色是去掉的行，绿色是新加的行，每一块都能单独保留或还原" width="100%" />

在 Git 栏点开改动的文件，按 `git diff` 的方式查看。每一块单独决定：保留（加入暂存区）或还原；已暂存的可以取消，删掉的文件也能找回。

### 🎙️ 语音和项目技能

<img src="docs/images/voice.jpg" alt="带话筒和音量显示的语音输入浮层" width="100%" />

按 <kbd>Ctrl</kbd>+<kbd>T</kbd> 说话，回车发送。识别在本机离线完成，**录音不上传**，也不需要 API 密钥；可选「高精度 · 中英混合」模型。

把能反复用的做法放在项目的 `skills/` 文件夹里，每个技能一个文件夹、一份 `SKILL.md`。助手像读写普通项目文件一样读写它们。

### 还有这些

- **重开即续上**：启动时恢复上次的会话和终端。
- **安装和登录都在窗口里**：缺少 Claude Code 或 Codex 时一键安装，登录在弹窗里完成。
- **CLI 更新由你决定**：启动时检查每个 CLI 有没有新版本，只在你点击时才更新。
- **文件就在手边**：目录树、自动保存的编辑器，以及图片、网页、视频和 Markdown 预览。
- **终端分屏**：一个项目可以并排开多个终端，拖动调整顺序。
- **外观**：深色或浅色主题，字体可调，界面缩放 80%–150%；[项目缩略图](docs/project-images.md)自动选取。
- **中英双语**、快捷键可改、稳定版和测试版两个更新通道。

## 📦 开始使用

**需要：** Windows 10 / 11 x64、Apple 芯片的 Mac（macOS 12 或更高）或 64 位 Linux 桌面（x64 / arm64），并至少安装 [Claude Code](https://docs.anthropic.com/claude-code)、[Codex CLI](https://github.com/openai/codex) 或 Antigravity CLI 中的一个。装有 Node.js 和 npm 时，Agentrix 可以帮你安装 Claude Code 或 Codex。

1. **安装**：从 [Releases](https://github.com/noeigenstate/Agentrix/releases/latest) 下载对应系统的版本。
2. **添加项目**：按 <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd> 选择一个或多个文件夹，或添加 SSH 远程项目。
3. **展开项目，说出目标。** 总指挥会规划并把任务派给团队。卡片亮起呼吸光时回来看结果。

新安装默认使用英语，在 **Settings → Appearance → Language（设置 → 外观 → 语言）** 中选择「中文」即可切换。

| 平台 | 下载 | 更新 |
| --- | --- | --- |
| **Windows x64** | `Agentrix-Setup-<version>-x64.exe` | 内置更新；在「设置 › 关于」选择稳定版或测试版 |
| **macOS arm64** | `Agentrix-<version>-mac-arm64.dmg` / `.zip`，或下面的安装命令 | 再次运行命令 |
| **Linux x64** | `Agentrix-<version>-x86_64.AppImage` / `Agentrix-<version>-linux-x64.tar.xz` | 用 AppImageUpdate，或替换压缩包 |
| **Linux arm64** | `Agentrix-<version>-arm64.AppImage` / `Agentrix-<version>-linux-arm64.tar.xz` | 与 Linux x64 相同 |

```bash
curl -fsSL https://raw.githubusercontent.com/noeigenstate/Agentrix/main/scripts/install-macos.sh | bash
```

macOS 安装命令会校验 SHA-256 后安装最新版本。应用是临时签名、未经 Apple 公证，从浏览器下载 DMG 后首次打开可能需要在「系统设置 → 隐私与安全性」中选择「仍要打开」。更多安装细节见 [使用文档](docs/usage.md#安装细节)。

<details>
<summary><strong>⌨️ 快捷键</strong>（都可以在设置里改；macOS 同样使用 Control）</summary>

| 快捷键 | 功能 |
| --- | --- |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd> | 添加项目 |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> | 搜索项目 |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>G</kbd> | 返回总览 |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Enter</kbd> | 放大或还原当前项目 |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>←</kbd> <kbd>→</kbd> <kbd>↑</kbd> <kbd>↓</kbd> | 切换到网格中相邻的项目 |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> | 当前项目新建终端并分屏 |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>W</kbd> | 移除当前项目（文件保留） |
| <kbd>Ctrl</kbd>+<kbd>T</kbd> | 语音输入；Enter 发送，Esc 取消 |
| <kbd>F11</kbd> | 全屏 |
| <kbd>Ctrl</kbd>+<kbd>,</kbd> | 设置 |

</details>

## ❓ 常见问题

<details>
<summary><strong>我的代码和数据会被上传吗？</strong></summary>

Agentrix 本身**不收集任何数据，没有统计上报**。它只通过 GitHub 检查更新，通过 Hugging Face 或其国内镜像下载离线语音模型，安装 CLI 时使用 npm。Claude Code、Codex 和 Antigravity 与各自服务的通信，和你在终端里使用时一样。

</details>

<details>
<summary><strong>会改动我的 CLI 配置吗？</strong></summary>

不会。Agentrix 需要的内容都在启动时临时传入，不写入你的配置文件；你自己的 hook、设置和指令照常生效。

</details>

<details>
<summary><strong>能用其他命令行助手吗？</strong></summary>

Claude Code、Codex 和 Antigravity 享有完整的房间和阅读视图；OpenCode、Gemini CLI 等其他助手可以在终端分屏里运行。

</details>

## 🗺️ 路线图

- [ ] 模型看板：长期统计每个模型的速度、花费和完成率
- [ ] 只读的需求面板：按需求和 Bug 列出状态与修复次数
- [ ] 更多 CLI 的阅读视图（OpenCode、Gemini CLI 等）
- [ ] WSL 工作区

有想法？欢迎提 [Issue](https://github.com/noeigenstate/Agentrix/issues)。觉得有用的话，点个 ⭐ Star。

## 🛠️ 参与开发

```bash
git clone https://github.com/noeigenstate/Agentrix.git
cd Agentrix
npm ci
npm start              # 开发运行
npm test               # 单元测试
npm run test:desktop   # 真实桌面交互测试
npm run dist           # 构建 Windows 安装版（macOS：dist:mac，Linux：dist:linux）
```

Electron · React · TypeScript · xterm.js · node-pty。截图由 `scripts/readme-shots.mjs` 生成，宣传片由 `scripts/promo/` 渲染。

## 📄 许可证

[MIT](LICENSE)。

---

<p align="center">
  <strong>让 AI 团队去干活，把注意力留给只有你能拍板的事。</strong><br />
  <a href="https://github.com/noeigenstate/Agentrix/releases/latest">下载体验</a> ·
  <a href="https://github.com/noeigenstate/Agentrix/issues">反馈与建议</a>
</p>
