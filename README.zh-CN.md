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

Agentrix 是一个替你运行 AI 编程助手的桌面应用。把项目文件夹加进来，用大白话告诉每个项目要做什么，等它的卡片亮起再回来看。可以让一个助手独自完成，也可以把项目变成一支团队：一位负责规划的总指挥，加上前端、后端、审查、测试等角色，每个角色用你挑的模型。

<table>
  <tr>
    <td width="33%" valign="top"><h3>🧩 多项目网格总览</h3>顶栏「总览 / 工作台」随时切换。「正在处理」标记表示工作中，呼吸光表示这一轮做完等你看；本地和 SSH 远程项目并排管理。</td>
    <td width="33%" valign="top"><h3>💬 同一个群里的 AI 团队</h3>总指挥和所有角色在同一个群聊里发言。消息里任意位置输入 <code>@</code>，人数不限，连同截图一起直达这些角色。</td>
    <td width="33%" valign="top"><h3>🌳 团队和模型由你挑</h3>从角色库加角色，或者自己写一个，再给每个角色配上 Claude Code、Codex 或 Antigravity 的模型。</td>
  </tr>
  <tr>
    <td valign="top"><h3>📖 一个干净的对话界面</h3>回答像文档一样排版，图片、网页、视频直接显示。长对话先打开最后两屏，秒开。</td>
    <td valign="top"><h3>✅ Git 逐块取舍</h3>按 Git 的方式看改动，每个代码块一键保留或还原。</td>
    <td valign="top"><h3>📊 看清模型表现</h3>数据看板长期记录每个模型的表现；虚拟实验室用你自己过去的改动比较团队和单个模型。</td>
  </tr>
</table>

## 🚀 亮点

### 🧩 一屏掌管所有项目

在顶栏的**总览**（所有项目一格一张卡片）和**工作台**（展开一个项目）之间切换。每张卡片显示一个项目正在进行的对话和状态：

- ● **「正在处理」标记和圆点**：助手或团队还在干活
- ⚪ **向内呼吸的光、系统通知**：这一轮做完了，等你查看
- ✓ **不发光**：已经看过，可以下达下一条指令
- 🔴 **红色边缘**：出错了

卡片会等整个团队（包括后台角色和排队消息）都做完才提醒，每条指令只提醒一次。按住标题栏拖动卡片排序。在小卡片里输入、选择和复制文字都不会放大它，要点标题栏或展开按钮。

任何文件夹都能用，不必是 Git 仓库。**SSH 远程项目**沿用 VS Code Remote-SSH 的主机配置，对话、文件、Git 和预览都走 SSH；左栏的文件夹按钮会打开远程文件窗口，可以逐层浏览并下载到本机。

### 💬 同一个群里的 AI 团队

展开项目，你面对的是**总指挥**，也就是带领这个项目的模型。默认由它自己干活。在**团队与模型**里打开**指挥家模式**后，它只负责规划：把你的目标拆成任务，派给团队里的角色，每个角色只能改它那份任务允许的文件。

- **一个群聊。** 你、总指挥和所有角色在同一条对话里发言。派活、角色的提问、交回的结果、角色之间的问答都出现在这里，标出发言者的名字和模型。
- **@ 谁都行，人数不限。** 在消息任意位置输入 `@`，选一位或多位角色直接对他们说话；角色正在干活、总指挥正在回复时也能发。粘贴的截图一起带过去。
- **成员目录。** 左栏列出总指挥和每位成员，一眼看清谁在干活、谁在等你。
- **直白汇报。** 角色用大白话交回：做了什么、检查了什么、过没过，做不到的说明原因。角色生成的图片直接显示在群聊里。
- **不再干等。** 总指挥派完活就去做下一件事，角色做完或卡住时由 Agentrix 叫醒它。

任务、结果和发现都记在每个项目自己的记录里，后来接手的角色知道哪些已经做过、查过。

### 🌳 团队和模型由你挑

项目 Agent 页签里的**团队与模型**把团队画成一棵树：总指挥、它的角色、每个角色背后的模型。每个角色都可以单独选模型、思考深度和快速模式。

- **角色库。** 没有设置过团队时默认只有总指挥；需要时从角色库按需添加产品、架构师、设计师、开发、前端、后端、审查、测试、运维、安全、性能、一支游戏开发团队，以及边聊边出概念图的「概念画师」。
- **自建角色。** 复制现有角色，或照模板写：使命、红线、执行步骤、汇报方式、工具权限、什么时候停下。可以把模板交给 AI 写好再粘贴回来。
- **CLI 随意混用。** 任何角色都可以跑在 Claude Code、Codex 或 Antigravity 上。把总指挥换成另一款 CLI 的模型，这一轮结束后对话就搬过去，在跑的角色、任务板和你最近的原话一并交接。

新项目不会自动创建编排文件，默认沿用「我的默认模板」；为项目保存团队后会写入 `.agentrix/routing.json` 并立即生效。重新打开老项目时，沿用你上次确认过的团队。

### 📖 一个干净的对话界面

打开项目直接进入对话，不需要在「终端 / 阅读」之间选择。回答按 Markdown 排版，标题、表格和代码块都能直接复制。助手做出的图片、网页、视频和 Markdown 文件直接显示在回答里，点一下就在当前界面弹窗预览。

- **历史秒开。** 长对话先打开最后两屏，往上翻时再加载更早的消息；重新打开项目时画面不会自己滚动。继续项目时，接上这个文件夹最近的一次对话。
- **输入框里放图片。** 用 <kbd>Ctrl</kbd>+<kbd>V</kbd> 粘贴截图，发送前点 × 就能移除。
- **需要时用回 CLI。** 发送斜杠命令或 `!` Shell 命令时，会弹出真实的 CLI 终端。权限请求和助手的提问变成卡片，点选即可。
- **工作情况一目了然。** Agent 页签显示正在工作的模型、上下文、它调用的角色和子代理，以及额度用量。

### ✅ Git 逐块取舍

<img src="docs/images/git-review.jpg" alt="Git 审查中红色是去掉的行，绿色是新加的行，每一块都能单独保留或还原" width="100%" />

在 Git 栏点开改动的文件，按 `git diff` 的方式查看。每一块单独决定：保留（加入暂存区）或还原；已暂存的可以取消，删掉的文件也能找回。

### 📊 数据看板和虚拟实验室

两者都在左上角的 **Agentrix** 菜单里，各自在单独的窗口打开。

- **数据看板**：按项目和最近 7 天或 30 天，看每个模型派出去的任务有多少测试通过、通过率怎么变化，以及每个模型在各类任务上的表现。记录只留在本机。
- **虚拟实验室**（Windows 和 macOS）：拿项目过去带测试的改动重新跑一遍，比较团队协作和单个模型的通过率、评审问题、用时与花费，用图表显示。

### 🎙️ 语音和项目技能

<img src="docs/images/voice.jpg" alt="带话筒和音量显示的语音输入浮层" width="100%" />

按 <kbd>Ctrl</kbd>+<kbd>T</kbd> 说话，回车把文字放进输入框，看过再发送。识别在本机离线完成，**录音不上传**，也不需要 API 密钥；可选「高精度 · 中英混合」模型。

把能反复用的做法放在项目的 `skills/` 文件夹里，每个技能一个文件夹、一份 `SKILL.md`。助手像读写普通项目文件一样读写它们。

### 还有这些

- **重开即续上**：启动时恢复上次的对话和终端；同一个文件夹里，Claude Code 和 Codex 互相知道对方做过什么。
- **安装和登录都在窗口里**：缺少 Claude Code 或 Codex 时一键安装，登录在弹窗里完成。Antigravity（`agy`）需要自己安装和登录。
- **CLI 更新由你决定**：启动时检查每个 CLI 有没有新版本，只在你点击时才更新；Antigravity 会给出官方更新命令供你复制。
- **后台盯 CI**：等 GitHub 上的 CI 跑完在后台安静进行，结束后总指挥只汇报一次。
- **文件就在手边**：目录树、自动保存的编辑器，以及图片、网页、视频和 Markdown 预览。
- **终端分屏**：在对话旁边开普通终端，运行你自己的命令或其他 CLI。
- **外观**：深色或浅色主题，字体可调，界面缩放 80%–150%；[项目缩略图](docs/project-images.md)自动选取。
- **中英双语**、快捷键可改、可选稳定版或测试版更新通道。

## 📦 开始使用

**需要：** Windows 10 / 11 x64、Apple 芯片的 Mac（macOS 12 或更高）或 64 位 Linux 桌面（x64 / arm64），并至少安装 [Claude Code](https://docs.anthropic.com/claude-code)、[Codex CLI](https://github.com/openai/codex) 或 Antigravity CLI（`agy`）中的一个。装有 Node.js 和 npm 时，Agentrix 可以帮你安装 Claude Code 或 Codex。

1. **安装**：从 [Releases](https://github.com/noeigenstate/Agentrix/releases/latest) 下载对应系统的版本。
2. **添加项目**：按 <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd> 选择一个或多个文件夹，或添加 SSH 远程项目。
3. **展开项目，说出目标。** 总指挥开始干活；卡片亮起呼吸光时回来看结果。
4. **想要一支团队？** 在 Agent 页签打开**团队与模型**，挑好角色和模型，再打开**指挥家模式**。

新安装默认使用英语，在 **Settings → Appearance → Language（设置 → 外观 → 语言）** 中选择「中文」即可切换。

| 平台 | 下载 | 更新 |
| --- | --- | --- |
| **Windows x64** | `Agentrix-Setup-<version>-x64.exe` | 内置更新；在「设置 › 更新与关于」选择稳定版或测试版 |
| **macOS arm64** | `Agentrix-<version>-mac-arm64.dmg` / `.zip`，或下面的安装命令 | 再次运行命令 |
| **Linux x64** | `Agentrix-<version>-x86_64.AppImage` / `Agentrix-<version>-linux-x64.tar.xz` | 用 AppImageUpdate，或替换压缩包 |
| **Linux arm64** | `Agentrix-<version>-arm64.AppImage` / `Agentrix-<version>-linux-arm64.tar.xz` | 与 Linux x64 相同 |

```bash
curl -fsSL https://raw.githubusercontent.com/noeigenstate/Agentrix/main/scripts/install-macos.sh | bash
```

macOS 安装命令会校验 SHA-256 后安装最新版本；在 `bash` 前加上 `AGENTRIX_VERSION=1.6.10` 可以指定版本。应用是临时签名、未经 Apple 公证，从浏览器下载 DMG 后首次打开可能需要在「系统设置 → 隐私与安全性」中选择「仍要打开」。更多安装细节见 [使用文档](docs/usage.md#安装细节)。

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
| <kbd>Ctrl</kbd>+<kbd>T</kbd> | 语音输入；Enter 放进输入框，Esc 取消 |
| <kbd>F11</kbd> | 全屏 |
| <kbd>Ctrl</kbd>+<kbd>,</kbd> | 设置 |

</details>

## ❓ 常见问题

<details>
<summary><strong>我的代码和数据会被上传吗？</strong></summary>

Agentrix 本身**不收集任何数据，没有统计上报**。它只通过 GitHub 检查更新，通过 Hugging Face 或其国内镜像下载离线语音模型，安装 CLI 时使用 npm。Claude Code、Codex 和 Antigravity 与各自服务的通信，和你在终端里使用时一样。数据看板的记录只留在本机；虚拟实验室只在你给了 API 密钥时才调用模型服务。

</details>

<details>
<summary><strong>会改动我的 CLI 配置吗？</strong></summary>

不会。Agentrix 需要的内容都在启动时临时传入，不写入你的配置文件；你自己的 hook、设置和指令照常生效。

</details>

<details>
<summary><strong>项目一定要是 Git 仓库吗？</strong></summary>

不用。普通文件夹也能用，包括把任务派给角色。只有 Git 逐块取舍需要仓库。

</details>

<details>
<summary><strong>能用其他命令行助手吗？</strong></summary>

Claude Code、Codex 和 Antigravity 享有完整的对话界面，也都能担任任何角色；OpenCode、Gemini CLI 等其他助手可以在终端分屏里运行。

</details>

## 🗺️ 路线图

- [ ] 只读的需求面板：按需求和 Bug 列出状态与修复次数
- [ ] 更多 CLI 的对话界面（OpenCode、Gemini CLI 等）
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
