# 团队与单兵对比测试

`bench/run.cjs` 让同一道题分别由“指挥家模式（团队合作）”和“单兵（指挥家模式关闭）”各做一次，记录用时、模型用量、做题方自己的 `npm test` 结果和隐藏测试结果。题目在 `bench/tasks/<题号>/`，说明见 `bench/tasks/README.md`。题 `11`、`12` 是多任务题：一条消息里交代几件互不相关的任务，各在项目的一个子目录里，用法和其它题完全相同（如 `node bench/run.cjs 11 solo`、`node scripts/mode-speed-check.mjs 11 12 --mode vendors`）。

## 用法

```sh
node bench/run.cjs <题号> <team|solo> [--same-model] [--developers <2-6>] [--own-agents] [--solo-agent <claude|codex|agy> [--solo-model <模型>] [--effort <low|medium|high>] [--fast|--no-fast]] \
  [--dry-run] [--tasks <题目目录>] [--source-profile <真实配置目录>]
```

- `team`：模板里打开指挥家模式；`solo`：关闭。建项目之前定好，之后不再切换。
- `--same-model`：只用于 `team`。把团队里除总指挥外的**所有席位**（开发、产品、架构、设计、审查、测试、运维、研究等）改成和总指挥相同的模型、推理档位、快速档和 ultracode（现在是 `claude-opus-5-5`、中等推理、不开快速），CLI 由模型决定，所以也和总指挥相同。用来把“框架本身的开销”和“各席位选了哪个模型”分开量。
  - 模板里写了的席位全部改（只改这四项，`enabled`、名称等其它字段照旧）；`developer` 即使模板没写也加上，其余没写的不加；应用若启用了模板没写的席位，启动后的核对会把它查出来并报错。
  - 只改这次运行的隔离配置 `profile/routing-settings.json`，真实配置照旧只读。启动后核对应用算出的每个启用席位的模型、档位、快速档和总指挥一致，不一致就报错退出。
  - 这次运行叫 `team-same`：运行编号和两个目录名带 `team-same`（如 `20261211-101618-05-team-same-ab12`），`results.json` 的 `mode` 为 `team-same`、`seatModels` 为 `same-as-lead`（不带此选项为 `template`），终端摘要以 `[team-same]` 开头。
  - 后台批量脚本 `.test-output/bench-base/run-list.sh` 按空格拆开每一项，所以直接写 `"05 team --same-model"`。
- `--developers <2-6>`：只用于不带 `--same-model` 的 `team`。团队里一共有这么多个开发席位：在隔离配置的模板里补上和界面“派遣同角色”一样的副本（`x-developer-<n>`，名称“开发 2”起，模型跟开发席位），每个席位仍然同一时间只做一个任务。这次运行叫 `team-wide`，`results.json` 的 `mode` 为 `team-wide`，汇总里写“团队（4 个开发席位）”，不和普通团队的数字混在一起；`scripts/mode-speed-check.mjs --mode team-wide` 固定用 4 个。
- `--solo-agent <claude|codex|agy>`：只用于 `solo`，选单兵总指挥用哪个 CLI，分别跑 Claude 单兵、Codex（GPT）单兵和 Antigravity（Gemini）单兵；流程、隔离配置和隐藏评分与默认单兵完全相同。
  - `--solo-model`：总指挥的模型，必须归这个 CLI 运行；不写时 `claude` 为 `claude-opus-5-5`、`codex` 为 `gpt-6.2-sol`、`agy` 为 `gemini-4-neon`。
  - `--effort <low|medium|high>`、`--fast` / `--no-fast`：总指挥的推理档位和快速档；不写时用模板里总指挥的。换到 Claude 以外的 CLI 时去掉模板总指挥的 ultracode（只有 Claude 总指挥支持）。
  - 启动后核对应用算出的总指挥的模型、CLI，以及写了的档位和快速档与要求一致，不一致就报错退出。
  - 运行名：总指挥就是默认的 Claude Opus 5.5、没写档位和快速档时仍叫 `solo`（不写 `--solo-agent` 也一样，与以前完全相同）；否则叫 `solo-<CLI>`（如 `solo-codex`），不和默认单兵的数字混在一起。
  - 单兵运行的 `results.json` 记 `soloLead`（`agent`、`model`、`effort`、`fast`，先记要求的，启动后改为应用算出的），终端摘要写 `单兵 <CLI> <模型> <档位> <快速/非快速>`。
- `--own-agents`：只用于 `solo`，可与 `--solo-agent`、`--solo-model`、`--effort` 同用。指挥家模式照旧关闭，总指挥是该 CLI 的原生会话，用它自带的子代理（多代理）做题，用来和团队、单兵对比。
  - Claude 总指挥的席位把 `ultracode` 设为 `true`；Codex 和 Antigravity 不改配置（指挥家模式关闭时应用不禁用原生总指挥的自带子代理）。
  - 三家都在题目原文后面空一行追加同一句话：`请使用你自带的多代理（子代理）能力并行完成这项任务。`，`results.json` 的 `ownAgents.ask` 记这句原文。
  - 运行名 `multi-<CLI>`（`multi-claude`、`multi-codex`、`multi-agy`）：目录名、`results.json` 的 `mode` 和终端摘要都用它，不和 `solo`、`solo-<CLI>` 的数字混在一起。终端摘要写 `自带多代理 <CLI> <模型> <档位> <快速/非快速> [ultracode]`，正式运行再加 `自带子代理 N 次`。
  - 启动后核对：指挥家模式关闭、总指挥的 CLI 和模型（以及写了的档位、快速档）符合要求、Claude 的 ultracode 已开、应用没有禁用这个会话的自带子代理；任何一项不符就报错退出。最后一项用应用自己的规则（`electron/features/agent-projection/own-agents.cjs` 的 `ownAgentsOff`）读应用为会话写的模式文件（隔离配置 `runtime-*/<窗格>*.json.mode.env`）；会话还没启动（试运行）时按项目的模式判断，正式运行发出题目后等会话写出模式文件（最多 60 秒）再核对一次。每次核对记在 `ownAgents.checks`。
  - 用量记在 `ownAgents.usage`：Claude 取隔离配置 `dashboard/runs.jsonl` 里 `source` 为 `subagent` 的记录，记次数（`runs`）和三项 token；Codex 和 Antigravity 的自带子代理应用不写这种记录（只有 Claude 适配器观察子代理），`recorded` 为 `false`，次数和 token 都写 `未取到`，不估算。
- `--dry-run`：只做到项目建好、总指挥的对话框出现、指挥家模式状态核对无误，然后退出；不发题目消息、不启动模型。随后在结果目录里把 `solution/` 叠加到 starter 的副本 `solution-check/` 上，按正式运行的顺序跑一遍 `npm test` 和隐藏测试，确认这两步能用参考答案跑通；跑完删掉这个副本。试运行的 `project/` 同样移进结果目录。
- `--tasks`：题目根目录，默认 `bench/tasks`。
- `--source-profile`：复制团队与模型设置的真实配置目录，默认是已安装的 Agentrix 的配置目录（Windows 为 `%APPDATA%\Agentrix`，macOS 为 `~/Library/Application Support/Agentrix`，Linux 为 `~/.config/Agentrix`）。

成功时退出码为 0（正式运行为 `done`，试运行为 `dry-run-ok`），否则为 1。终端最后打印一行摘要和 `results.json` 的位置。

### 批量运行、汇总和对比

```sh
node scripts/mode-speed-check.mjs [<题号> ...] [--mode solo|team|team-same|team-wide|multi-claude|multi-codex|multi-agy|both|vendors] [--repeat N] [--label <名字>] [--tasks <题目目录>] \
  [--source-profile <真实配置目录>] [--out <汇总目录>] [--dry-run]
node scripts/mode-speed-check.mjs --summarize <结果目录> [<结果目录> ...] [--label <名字>] [--out <汇总目录>]
node scripts/mode-speed-check.mjs --compare <结果目录A> <结果目录B>
```

- 批量运行按题号逐题执行，每次就是一次 `node bench/run.cjs <题号> <模式> --tasks <题目目录>`（隔离配置、复制的设置和单次 `results.json` 与单独运行完全相同）。不写题号时跑题目目录里所有带 `prompt.md` 的题；同一题的两种模式背靠背，奇数轮单兵先、偶数轮团队先。`--mode team-same` 每次运行 `node bench/run.cjs <题号> team --same-model`；`both` 仍是单兵和普通团队。`--mode multi-claude|multi-codex|multi-agy` 每次运行 `node bench/run.cjs <题号> solo --own-agents [--solo-agent codex|agy]`；`vendors` 一次跑这三家，同一题三家背靠背（奇数轮 Claude、Codex、Antigravity，偶数轮倒过来）。
- 汇总和对比把 `multi-claude`、`multi-codex`、`multi-agy` 各当成一种并列的独立模式，各算中位数。
- 汇总和对比把 `team-same` 当成和单兵、团队并列的第三种模式（表里写“团队（开发席位同总指挥模型）”，排在团队之后），单独算中位数，不和普通团队的数字混在一起。
- 汇总目录默认 `.test-output/mode-speed/<时间>/`：`batch.json` 列出各次运行的结果目录，`summary.md` 每次运行后重写，含团队（总指挥和各席位的模型与强度）、每次运行一行和重复运行的中位数。
- `--summarize` 把以前的结果做成同样的汇总目录。结果目录可以是一次运行的结果目录、一个汇总目录，或装着多次运行的目录（例如 `.test-output/bench`，其中试运行不计；正在跑或驱动被外部结束的运行列为 `running`，不进中位数）。
- `--compare` 按题号和模式并排两组的用时中位数、变化、隐藏测试全过的次数、角色运行和输出 token 的中位数；两组各是上面任一种结果目录。

一次运行的步骤：

1. 建两个同名目录：做题目录 `<系统临时目录>/agentrix-bench/<运行编号>/` 和结果目录 `<本仓库>/.test-output/bench/<运行编号>/`（见下文“目录与答案隔离”）。把 `starter/` 复制到做题目录的 `project/`，`git init` 并提交初始状态（这个提交是之后比较改动的基准）。
2. 在做题目录下建隔离配置 `profile/`，作为 `AGENTRIX_DATA_DIR`；`npx vite build` 后用 Playwright 的 `_electron` 从本仓库启动 Agentrix。
3. 通过“添加项目”把 `project/` 加为本地项目，核对应用里的团队是预期的模式、总指挥是 Claude Opus 5.5。新项目没有自己的 `.agentrix/routing.json`，团队来自配置里的模板；项目里有这个文件时，它必须已被信任，模式也要一致。
4. 在总指挥的对话框里发出 `prompt.md` 的原文（首尾空白按应用的发送规则去掉），之后不再发任何消息。
5. 等到完成：总指挥这一轮结束、没有正在运行的角色、并且之后 60 秒内没有新的一轮开始。总指挥收到角色结束通知后的自动回复是正常流程，会等它结束。从发出消息起超过时限仍未完成记为 `timeout`（时限为题目 `grade.json` 的 `runTimeoutSec`，没写时 60 分钟），这时程序像主人点停止那样停掉还在运行的角色和总指挥，再退出。
6. 退出应用后读取用量；保存相对初始提交的全部改动；在项目根目录跑一次 `npm test`，记下通过和失败条数；再把 `hidden/` 复制为 `project/hidden/`，在项目根目录运行 `grade.json` 的命令，跑完删掉 `project/hidden/`。`npm test` 必须在复制 `hidden/` 之前：题目的 `npm test` 是不带文件参数的 `node --test`，会把项目里所有测试文件都跑进去，包括隐藏测试。多任务题（`11`、`12`）的 `npm test` 和评分命令各是一个小脚本，依次进每个子目录跑该部分自己的测试，再打印一行合计，所以 `npmTest` 和 `grade` 的条数是各部分之和；有一个部分读不到条数时不打印合计，条数记为未知。
7. 把 `project/` 移进结果目录（`<结果目录>/project/`，见下文“目录与答案隔离”），`profile/` 留在做题目录。出错或超时也照样移。
8. 检查 `agentrix-bench/` 下各次运行里是否还有 `project/` 或旧版留下的 `solution-check/`（记入 `workLeftovers` 并在终端警告），写出 `results.json`，打印一行摘要。

图形界面的运行一次只跑一个：程序用仓库的 `scripts/gui-lock.mjs`（锁文件在 `.test-output/gui-probe.lock`），已有一个在跑时会等它结束，并在终端说明在等谁。

驱动进程（`node bench/run.cjs` 本身）可能被外部直接结束、来不及收尾，例如做题的模型执行了 `taskkill /F /IM node.exe`，这会结束本机所有 `node.exe`。为了不让这样一次运行拖住下一次（`bench/lib/driver.cjs`）：

- 锁里写明运行编号和驱动的进程号（`bench <运行编号> pid <进程号> <时间>`）。等锁时每 5 秒看一次，持锁的对比驱动已不在就立刻清掉锁并在终端说明；其它持锁者、旧版不带进程号的锁、进程号被系统复用的情况仍按 `gui-lock.mjs` 的规则（20 分钟没刷新才算遗留）。
- 应用每 5 秒检查一次驱动进程，驱动不在了就在结果目录写 `driver-lost.json`（进程号、发现时间、原因）并像正常收尾那样退出（连同总指挥和角色），30 秒没退完就强制退出。
- `results.json` 从一开始就写出，`stage` 记着进行到哪一步（准备项目、等 GUI 锁、启动窗口、等待完成、评分、结束）。进程没打印摘要就退出时，终端打印退出码和停在哪一步；被强制结束时来不及打印，看结果目录里的 `results.json` 和 `driver-lost.json`。

## 隔离与真实配置

- 应用只用这次运行自己的 `profile/`，启动后核对应用的数据目录确实是它，否则立即退出。不会关闭、重启或输入到正在使用的 Agentrix。
- 从真实配置只**读取**、从不写回，复制的只有：
  - `routing-settings.json` 里的团队模板 `routing.template` 和 `seatDefaultModels`（总指挥的模型改为 `claude-opus-5-5`，强度和快速档保持原样；`conductor` 按方式设置）。项目信任记录等其他内容不复制。
  - `seat-models.json`（各 CLI 的模型目录），让两种方式用同样的模型清单。
  - `workspace.json` 里决定模型如何无人值守运行的四项：`claudePermissions`、`codexPermissions`、`agyPermissions`、`claudeBackgroundTasks`。其余设置用固定的安静值（不弹引导、不发通知）。
- 不读取、不复制任何登录凭据文件（例如 `native-session/credentials.json`）。Claude Code、Codex 和 Antigravity 各自使用本机已有的登录。
- 启动入口是 `bench/lib/electron-entry.cjs`，不是仓库文件夹。原因：Playwright 会把自己的参数放在前面，应用检查启动参数时会把仓库文件夹当成“要打开的项目”，于是把本仓库加成项目并在里面启动总指挥。用一个文件当入口就不会被当成项目；这个文件做的事和 Electron 默认加载一个应用文件夹时一样（从 `package.json` 取名称、版本和应用目录）。仓库其他 `scripts/*` 冒烟测试传的是文件夹，也会把仓库加成项目，这一点它们没有处理。

## 目录与答案隔离

做题方的项目是 `<系统临时目录>/agentrix-bench/<运行编号>/project/`。它往上三层是：

| 层级 | 里面有什么 |
| --- | --- |
| `<运行编号>/` | 做题时是 `project/` 和 `profile/`（隔离配置）；结束后只剩 `profile/` |
| `agentrix-bench/` | 各次运行的做题目录；正在做题的那次有 `project/`，其余只有 `profile/` |
| `<系统临时目录>/` | 本机其他程序的临时文件 |

隐藏测试只在评分那一刻出现在这里：复制进 `project/hidden/`，评分结束（含出错）即删。参考答案从不进入做题目录：试运行的 `solution-check/` 建在结果目录里，评分后删除。结果、改动记录和测试输出都写在本仓库被 Git 忽略的 `.test-output/bench/<运行编号>/`，不在做题目录的任何上级里。

评分结束后 `project/` 整个移进结果目录，所以之后的做题方翻上级目录看不到之前任何一次的项目代码。移动的做法：

1. 直接改名移动。Windows 上有进程还占着里面的文件时会报错，这时等一会儿再试，共试 5 次（间隔 0.5、1、1.5、2 秒）。
2. 仍然失败，或结果目录在另一个磁盘上，就先复制到结果目录再删除原目录。
3. 还删不掉，`results.json` 的 `project.left` 写明残留路径、`project.error` 写明原因，终端也打印出来；运行本身不因此失败。这时请在占用的进程退出后手动删掉那个路径。

注意：
- 本仓库的 `bench/tasks/` 里本来就有 `hidden/` 和 `solution/`；做题方只拿到临时目录里的项目，不会被告知仓库在哪。
- 旧版本程序跑过的运行会把 `project/`、`solution-check/`、`results.json` 和测试输出留在 `agentrix-bench/<运行编号>/` 里；本程序每次结束时列出其中的 `project/` 和 `solution-check/`，请手动删掉。
- `profile/` 留在做题目录。试运行不开始对话，里面没有题目内容；正式运行后它可能存有总指挥对话的记录。

## 结果目录里的文件

| 文件 | 内容 |
| --- | --- |
| `results.json` | 全部记录项，见下节 |
| `changes.diff` | 相对初始提交的全部改动（含新文件、二进制；不含 Agentrix 写的 `.agentrix/`），在跑测试之前保存，供盲审 |
| `npm-test-output.txt` | 做题方项目里 `npm test` 的完整输出 |
| `grade-output.txt` | 评分命令的完整输出 |
| `driver-lost.json` | 仅当驱动进程被外部结束：应用发现驱动不在的时间和驱动的进程号 |
| `lead-turns.json` | 记录下来的总指挥每一轮（开始、结束、状态、用量）、写出文字的消息编号、向主人提的问题 |
| `end.png` / `dry-run.png` / `error.png` | 结束时、试运行时、出错时的窗口截图 |
| `solution-npm-test.txt`、`solution-grade.txt` | 试运行时参考答案的 `npm test` 和评分输出 |
| `project/` | 评分结束后从做题目录移过来的做题方项目（含 `.git/`，改动可用 `git diff` 查看；试运行时是未改动的 starter） |

## 记录项和来源

读不到的数值一律写成 `"未知"`，不估算。一个合计里只要有一项未知，合计就写未知。

| 记录项 | 来源 |
| --- | --- |
| `sentAt` | 点击发送前一刻的本机时间（毫秒） |
| `finishedAt` | 第一次看到“总指挥空闲、没有角色在运行”的时刻，之后 60 秒内没有新的一轮开始才算数。每 3 秒看一次，所以最多晚 3 秒 |
| `elapsedMs` / `elapsed` | `finishedAt - sentAt`；超时为未知 |
| `status` | `done`、`timeout`、`error`、`dry-run-ok`、`dry-run-failed`；驱动被外部结束时停在 `running` |
| `stage` | 进行到的步骤，正常结束为 `结束` |
| `waitingForOwner` | 结束时应用标出的“等主人决定”的事项（应用状态里该窗格的 `awaitingDecision`），通常意味着运行卡在等主人，最后会超时 |
| `seatModels` | 席位用什么模型：`template`（模板原样）或 `same-as-lead`（`--same-model`，除总指挥外所有席位和总指挥相同；早于全席位对齐的 `team-same` 运行只对齐了开发席位）；此字段加入之前的运行没有它，按 `mode` 区分 |
| `soloLead` | 仅单兵：总指挥用的 CLI（`agent`）、模型、推理档位和快速档；此字段加入之前的单兵运行没有它，总指挥是 Claude Opus 5.5 |
| `ownAgents` | 仅 `multi-<CLI>`：追加的那句话（`ask`）、自带子代理是否被应用禁用的每次核对（`checks`：依据、是否禁用、会话模式文件）、自带子代理用量（`usage`，见上文 `--own-agents`）；这时 `soloLead` 还记 `ultracode` |
| `team` | 应用对这个项目算出的团队：`refreshRouting` 返回的模式、总指挥和各角色的模型、强度、快速档。两种方式配置的角色相同，单兵时总指挥不能调用它们 |
| `runSettings` | 从真实配置复制的四项运行权限设置 |
| `usage.orchestrator` | 总指挥自己的对话，见下 |
| `usage.seats` | 按座位合计（角色，以及总指挥在自己对话里开的子代理 `orchestrator-subagent`） |
| `usage.families` | 按模型家族合计：`Claude`、`Gemini`、`GPT`、`其他`，含总指挥 |
| `usage.runs` | 每一次角色运行和子代理的明细 |
| `runDir` / `resultsDir` / `resultsFile` | 做题目录、结果目录、`results.json` 的路径 |
| `diff` | `changes.diff` 的路径、字节数和 `git diff --shortstat` |
| `npmTest` | 做题方项目里 `npm test` 的命令、退出码、是否超时、耗时、通过和失败条数、输出文件；在复制 `hidden/` 之前运行，只含做题方项目自带的测试 |
| `grade` | 评分命令、退出码、是否超时、耗时、通过和失败条数、输出文件 |
| `solutionNpmTest` / `solutionGrade` | 仅试运行：参考答案的 `npm test` 和评分结果，字段同上；`solutionGrade.ok` 决定 `dry-run-ok` |
| `project` | 项目移到哪里（`to`）、怎么移的（`by`：`rename` 直接移动，`copy` 复制后删除）、没删掉的残留路径（`left`，正常为 `null`）和原因（`error`）；没有建出项目时为 `null` |
| `workLeftovers` | 结束时 `agentrix-bench/` 各次运行里仍存在的 `project/` 和旧版留下的 `solution-check/`，正常应为空。另一次运行正在评分时，它的 `project/` 也会列在这里 |

各用量字段（所有地方含义相同）：

- `inputTokens`：不含缓存读取的输入（Claude 为普通输入加写入缓存的输入；Codex 为总输入减缓存读取；Antigravity 为普通输入加写入缓存的输入，没报写入缓存时按 0）。总指挥和角色按同一套规则换算（应用的 `electron/features/cli-adapters/workers.cjs` 里各 CLI 的 `nativeUsage`），所以三种 CLI 的单兵总指挥和团队角色口径相同。
- `cachedTokens`：从缓存读取的输入。
- `outputTokens`：输出。
- `messages`：模型写出文字的消息条数。只调用工具、不写文字的回复不计在内，因为 Agentrix 没有单独记下这些回复的条数。
- `conversations`：合计里包含几段对话（总指挥算一段，每次角色运行、每个子代理各算一段）。

数据从哪里读：

- **总指挥**（`usage.orchestrator`）：发送前在窗口里订阅应用的 `nativeSession.onEvent`，只收这个项目、非重放、不属于角色运行的事件。
  - `turns`：`turn.started` / `turn.completed` 的轮数，包括角色结束后自动开始的轮。
  - 用量：每轮 `turn.completed` 里应用给出的本轮用量 `tokens`，按总指挥的 CLI 换算成上面的三项；`usage.orchestrator.agent` 记这个 CLI。某轮没有给出用量（例如中断时）则合计为未知。不能事后从应用读：它的会话快照里每种事件只留最后一条。
  - `messages`：`item.upsert` 中 `agent-message` 条目按所属的模型消息编号去重后的条数。
- **角色**：项目的记忆数据库 `project/.git/agentrix/memory.db`（旧式独立项目为 `project/.agentrix/memory.db`），以只读方式打开。
  - `runs` 表：`seat`、`agent`、模型（`observed_model`，未报告时用 `requested_model`）、`input_tokens`、`cached_tokens`、`total_output_tokens`（没有时用 `output_tokens`）。这些值在角色结束时写入，运行中或异常结束没有写入的为未知。
  - `messages`：`run_steps` 表里该运行 `say` 和 `report` 步骤的 `count` 之和。步骤超过上限被丢弃（`run_step_heads.omitted > 0`）或没有步骤记录时为未知。
- **总指挥的子代理**（单兵模式下 Claude Code 可能在自己的对话里开子代理）：隔离配置里的 `profile/dashboard/runs.jsonl`（及轮转出的 `runs.1.jsonl`）中 `source` 为 `subagent` 的记录，字段同上；没有记录消息条数，所以为未知。
- **模型家族**：按模型名判断（含 `claude`/`opus`/`sonnet`/`haiku`/`fable` 为 Claude，含 `gemini` 为 Gemini，`gpt`/`codex` 为 GPT），模型名看不出时按 CLI 判断（`claude` 为 Claude，`agy` 即 Antigravity 为 Gemini，`codex` 为 GPT）。
- **“没有角色在运行”**：应用状态里这个项目窗格的角色列表（`agentUsage.calls`）没有启动中、准备中或运行中的项，并且记忆数据库 `runs` 表里没有未结束的运行。
- **通过和失败条数**（`npmTest` 和 `grade` 相同）：测试输出里测试运行器自己的汇总行。支持 `node --test`（`ℹ pass N` / `ℹ fail N`，或 TAP 的 `# pass N` / `# fail N`）、pytest 的最后一行、Jest/Vitest 的 `Tests:` 行；都没有时为未知。

## 已知限制

- 正式运行（发出题目、等待完成、读取总指挥用量）没有在开发时实际跑过，只跑过 `--dry-run`；第一次正式运行请留意 `lead-turns.json` 是否记到了每一轮的用量。
- `messages` 只数写出文字的消息，不是模型请求的总次数。
- 主模型和侧调小模型分不开：Claude 总指挥每轮的 `tokens` 是应用把本轮结果里所有模型（含 Claude Code 自己调用的小模型）加在一起的数，`turn.completed` 没有按模型分开，所以 `usage` 没有单独的 `primary` 口径。要分开需要应用在 `turn.completed` 里带上按模型的用量。
- 超时后程序会停掉角色和总指挥；如果某个角色进程不受应用控制而继续运行，可能在评分前后改动项目。
