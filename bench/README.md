# 团队与单兵对比测试

`bench/run.cjs` 让同一道题分别由“指挥家模式（团队合作）”和“单兵（指挥家模式关闭）”各做一次，记录用时、模型用量、做题方自己的 `npm test` 结果、隐藏测试结果，以及全程的系统资源和退出后的残留进程。题目在 `bench/tasks/<题号>/`，说明见 `bench/tasks/README.md`。题 `11`、`12` 是多任务题：一条消息里交代几件互不相关的任务，各在项目的一个子目录里，用法和其它题完全相同（如 `node bench/run.cjs 11 solo`、`node scripts/mode-speed-check.mjs 11 12 --mode vendors`）。

## 用法

```sh
node bench/run.cjs <题号> <team|two-lead|solo> [--probe] [--same-model] [--developers <2-6>] [--own-agents] [--solo-agent <claude|codex|agy> [--solo-model <模型>] [--effort <low|medium|high>] [--fast|--no-fast]] \
  [--dry-run] [--seed <评分种子>] [--tasks <题目目录>] [--source-profile <真实配置目录>] [--app <Agentrix.exe>]
```

- `team`：模板里打开指挥家模式；`solo`：关闭。建项目之前定好，之后不再切换。
- `two-lead`：指挥家模式打开，发题之前用应用自己的 `window.agentrix.leadPositions.split` 把总指挥分成研究员和工程经理，等两边的对话都开好，再把题目作为主人的消息发给研究员。两个岗位都用总指挥的模型、强度和快速档。
  - 软件没有两个岗位、拆分被拒绝、某一边 120 秒内没开好，都写明原因报错退出。试运行也会拆分，所以会启动两个 CLI，但不发消息。团队模式的总指挥要到发题时才启动 CLI，所以团队的用时含一次 CLI 启动，两个岗位的不含。
  - 做完：两边都空闲、没有成员在运行、没有信在等、每个任务的最后一封信是工程经理的报告，并且研究员在那之后对主人说了话；同样要再安静 60 秒。两边都停下 60 秒了却没走到这一步（没交出任务、停在等答复、没有转达），记为 `error` 并写明停在哪里。
- `--probe`：用于 `team` 和 `two-lead`，工作进行中依次问三个固定的小问题（`package.json` 里的 `name`、`scripts.test`、`version`，任务都不改它们），两个岗位时问研究员，团队时问总指挥。一轮工作进行了 5 秒才问，上一问答完 15 秒后再问下一个，活先做完就不问了。要求以“答一：”这样的字开头，所以认得出哪条是回答。运行名为 `team-probe`、`two-lead-probe`，不和没有提问的数字混在一起。
- 总指挥：两种方式都用真实配置的团队模板里现在的总指挥模型、强度和快速档（`routing-settings.json` 的 `routing.template.roles.orchestrator`；没写模型时用 `seatDefaultModels.orchestrator`），每次运行开始时读一次，记在 `results.json` 的 `lead`；启动后核对应用算出的与它一致，不一致就报错退出。某个项目自己的 `.agentrix/routing.json` 不影响对比。整批跑完之前别改这份模板，否则前后的运行不是同一个总指挥（汇总会写出“两边不完全相同”）。
- `--same-model`：只用于 `team`。把团队里除总指挥外的**所有席位**（开发、产品、架构、设计、审查、测试、运维、研究等）改成和总指挥相同的模型、推理档位、快速档和 ultracode，CLI 由模型决定，所以也和总指挥相同。用来把“框架本身的开销”和“各席位选了哪个模型”分开量。
  - 模板里写了的席位全部改（只改这四项，`enabled`、名称等其它字段照旧）；`developer` 即使模板没写也加上，其余没写的不加；应用若启用了模板没写的席位，启动后的核对会把它查出来并报错。
  - 只改这次运行的隔离配置 `profile/routing-settings.json`，真实配置照旧只读。启动后核对应用算出的每个启用席位的模型、档位、快速档和总指挥一致，不一致就报错退出。
  - 这次运行叫 `team-same`：运行编号和两个目录名带 `team-same`（如 `20261211-101618-05-team-same-ab12`），`results.json` 的 `mode` 为 `team-same`、`seatModels` 为 `same-as-lead`（不带此选项为 `template`），终端摘要以 `[team-same]` 开头。
  - 后台批量脚本 `.test-output/bench-base/run-list.sh` 按空格拆开每一项，所以直接写 `"05 team --same-model"`。
- `--developers <2-6>`：只用于不带 `--same-model` 的 `team`。团队里一共有这么多个开发席位：在隔离配置的模板里补上和界面“派遣同角色”一样的副本（`x-developer-<n>`，名称“开发 2”起，模型跟开发席位），每个席位仍然同一时间只做一个任务。这次运行叫 `team-wide`，`results.json` 的 `mode` 为 `team-wide`，汇总里写“团队（4 个开发席位）”，不和普通团队的数字混在一起；`scripts/mode-speed-check.mjs --mode team-wide` 固定用 4 个。
- `--solo-agent <claude|codex|agy>`：只用于 `solo`，选单兵总指挥用哪个 CLI，分别跑 Claude 单兵、Codex（GPT）单兵和 Antigravity（Gemini）单兵；流程、隔离配置和隐藏评分与默认单兵完全相同。
  - `--solo-model`：总指挥的模型，必须归这个 CLI 运行；不写时，和真实模板总指挥同一个 CLI 就用它的模型；否则 `claude` 为 `claude-opus-5-6`、`codex` 为 `gpt-6.2-sol`、`agy` 为 `gemini-4-neon`。
  - `--effort <low|medium|high>`、`--fast` / `--no-fast`：总指挥的推理档位和快速档；不写时用模板里总指挥的。换到 Claude 以外的 CLI 时去掉模板总指挥的 ultracode（只有 Claude 总指挥支持）。
  - 启动后核对应用算出的总指挥的模型、CLI，以及写了的档位和快速档与要求一致，不一致就报错退出。
  - 运行名：总指挥就是真实模板里的那个、没写档位和快速档时仍叫 `solo`（不写 `--solo-agent` 也一样）；否则叫 `solo-<CLI>`（如 `solo-codex`），不和默认单兵的数字混在一起。
  - 单兵运行的 `results.json` 记 `soloLead`（`agent`、`model`、`effort`、`fast`，先记要求的，启动后改为应用算出的），终端摘要写 `单兵 <CLI> <模型> <档位> <快速/非快速>`。
- `--own-agents`：只用于 `solo`，可与 `--solo-agent`、`--solo-model`、`--effort` 同用。指挥家模式照旧关闭，总指挥是该 CLI 的原生会话，用它自带的子代理（多代理）做题，用来和团队、单兵对比。
  - Claude 总指挥的席位把 `ultracode` 设为 `true`；Codex 和 Antigravity 不改配置（指挥家模式关闭时应用不禁用原生总指挥的自带子代理）。
  - 三家都在题目原文后面空一行追加同一句话：`请使用你自带的多代理（子代理）能力并行完成这项任务。`，`results.json` 的 `ownAgents.ask` 记这句原文。
  - 运行名 `multi-<CLI>`（`multi-claude`、`multi-codex`、`multi-agy`）：目录名、`results.json` 的 `mode` 和终端摘要都用它，不和 `solo`、`solo-<CLI>` 的数字混在一起。终端摘要写 `自带多代理 <CLI> <模型> <档位> <快速/非快速> [ultracode]`，正式运行再加 `自带子代理 N 次`。
  - 启动后核对：指挥家模式关闭、总指挥的 CLI 和模型（以及写了的档位、快速档）符合要求、Claude 的 ultracode 已开、应用没有禁用这个会话的自带子代理；任何一项不符就报错退出。最后一项用应用自己的规则（`electron/features/agent-projection/own-agents.cjs` 的 `ownAgentsOff`）读应用为会话写的模式文件（隔离配置 `runtime-*/<窗格>*.json.mode.env`）；会话还没启动（试运行）时按项目的模式判断，正式运行发出题目后等会话写出模式文件（最多 60 秒）再核对一次。每次核对记在 `ownAgents.checks`。
  - 用量记在 `ownAgents.usage`：Claude 取隔离配置 `dashboard/runs.jsonl` 里 `source` 为 `subagent` 的记录，记次数（`runs`）和三项 token；Codex 和 Antigravity 的自带子代理应用不写这种记录（只有 Claude 适配器观察子代理），`recorded` 为 `false`，次数和 token 都写 `未取到`，不估算。
- `--dry-run`：只做到项目建好、总指挥的对话框出现、指挥家模式状态核对无误，然后退出；不发题目消息、不启动模型。随后在结果目录里把 `solution/` 叠加到 starter 的副本 `solution-check/` 上，按正式运行的顺序跑一遍 `npm test` 和隐藏测试，确认这两步能用参考答案跑通；跑完删掉这个副本。试运行的 `project/` 同样移进结果目录。
- `--seed <0-2147483647>`：这次运行的评分种子，不写就抽一个，记在 `results.json` 的 `seed`。只在跑隐藏测试和严格测试时作为环境变量 `BENCH_SEED` 交给评分命令，不给应用、做题方，也不给做题方自己的 `npm test`。批量运行时由批次算好传入。
- `--tasks`：题目根目录，默认 `bench/tasks`。
- `--source-profile`：复制团队与模型设置的真实配置目录，默认是已安装的 Kapelo 的配置目录（Windows 为 `%APPDATA%\Agentrix`，macOS 为 `~/Library/Application Support/Agentrix`，Linux 为 `~/.config/Agentrix`）。
- `--app <Agentrix.exe>`：测一个打包好的 Kapelo（旁边要有 `resources/app.asar`），不构建也不加载本仓库的界面和主进程，所以跑的过程中改源代码不影响结果。不写时照旧测本仓库的源代码。隔离配置、资源记录、残留检查都一样；程序所在文件夹只读，不往里写。每次运行的 `results.json` 在 `app` 里记版本、程序路径和是不是安装包，启动后核对应用报的版本、数据目录和加载位置，不一致就报错退出。

成功时退出码为 0（正式运行为 `done`，试运行为 `dry-run-ok`），否则为 1。终端最后打印一行摘要和 `results.json` 的位置。

### 批量运行、汇总和对比

```sh
node scripts/mode-speed-check.mjs [<题号> ...] [--mode solo|team|solo-codex|two-lead|team-same|team-wide|multi-claude|multi-codex|multi-agy|both|full|leads|vendors] [--probe] [--repeat N] [--label <名字>] [--tasks <题目目录>] \
  [--source-profile <真实配置目录>] [--out <汇总目录> [--resume]] [--app <Agentrix.exe>] [--dry-run]
node scripts/mode-speed-check.mjs --iteration --compare-app <上次接受的 Agentrix.exe> [--app <这次的 Agentrix.exe>] [<题号> ...] [--out <汇总目录> [--resume]]
node scripts/mode-speed-check.mjs --report <批次目录> [--against <两版对比的批次目录>] [--out <目录>]
node scripts/mode-speed-check.mjs --summarize <结果目录> [<结果目录> ...] [--label <名字>] [--out <汇总目录>]
node scripts/mode-speed-check.mjs --compare <结果目录A> <结果目录B>
```

- 批量运行按题号逐题执行，每次就是一次 `node bench/run.cjs <题号> <模式> --tasks <题目目录>`（隔离配置、复制的设置和单次 `results.json` 与单独运行完全相同）。不写题号时跑题目目录里所有带 `prompt.md` 的题；同一题的两种模式背靠背，奇数轮单兵先、偶数轮团队先。`--mode team-same` 每次运行 `node bench/run.cjs <题号> team --same-model`；`both` 仍是单兵和普通团队。`--mode multi-claude|multi-codex|multi-agy` 每次运行 `node bench/run.cjs <题号> solo --own-agents [--solo-agent codex|agy]`；`vendors` 一次跑这三家，同一题三家背靠背（奇数轮 Claude、Codex、Antigravity，偶数轮倒过来）。
- `--mode leads` 让同一题的 `team` 和 `two-lead` 背靠背；加 `--probe` 时跑的是 `team-probe` 和 `two-lead-probe`。`summary.md` 里有这两种运行时，多一节“两个岗位和主人的等待”。
- 汇总和对比把 `multi-claude`、`multi-codex`、`multi-agy` 各当成一种并列的独立模式，各算中位数。
- 汇总和对比把 `team-same` 当成和单兵、团队并列的第三种模式（表里写“团队（开发席位同总指挥模型）”，排在团队之后），单独算中位数，不和普通团队的数字混在一起。
- 汇总目录默认 `.test-output/mode-speed/<时间>/`：`batch.json` 列出各次运行的结果目录，`summary.md` 每次运行后重写，含团队（总指挥和各席位的模型与强度）、每次运行一行和重复运行的中位数。
- `--mode full` 是完整对比：`solo`、`team`、`solo-codex`（单个 GPT 会话，第三列，只看不下结论），默认 `--repeat 3`。
- 规则先写下：同时有 `solo` 和 `team` 的批次，以及带 `--compare-app` 只跑一种方式的批次，在第一次运行之前把判定规则写进 `batch.json` 的 `rule`（两边、题号、次数、种子）。续跑时题号、方式、次数要和规则一样，否则拒绝；没有规则的旧批次照常续跑，只是不下正式结论。
- 种子和题目先定下：第一次运行之前，`batch.json` 写好这批的 `seed`（抽一个）和 `taskHashes`（每题一个哈希，含 `prompt.md`、`grade.json`、`starter/`、`hidden/`、`solution/`、`strict/`）。
  - 每次运行的评分种子由批次种子、题号和第几次算出，和方式、软件无关：同一轮各方式、各版本用同样的随机题，换一轮就换一套。
  - 续跑沿用原来的种子。续跑时和每次运行开始前都核对哈希，题目文件变了就写明题号并拒绝；改回原文件可以接着跑。续跑新加的题，在它第一次运行前记下哈希。
  - `report.md` 最后一行写明各题的文件在第一次运行之前已经定下。没有这两项的旧批次照常读取和续跑，最后一行写没有记下。
- 结论怎么来（`bench/lib/verdict.cjs`）：得分是每题每边的平均，再对各题平均；用时是每题两边之比的几何平均，到时限被停下的按时限算。在每题内部把两边的标签打乱 100000 次（固定种子）。得分多 3 分以上、并且打乱后同样好的不超过 2.5%，才算“更对”；用时比不超过 0.90 并且同样罕见，才算“更快”；反过来是“更差”；其余是“看不出差别”。更快但少了 3 分以上的不算赢。缺一次、出错或作废一次都不下结论，用 `--resume` 补上。只有一题时 3 对 3 最低也有 1/20，永远证明不了什么。
- `report.md`：有规则的批次每次运行后重写的一页报告：结论、每题一行、单兵更好的地方、团队做错了什么、时间花在哪里、依据。`node scripts/mode-speed-check.mjs --report <批次目录> [--against <两版对比的批次目录>] [--out <目录>]` 随时重写；以前没有规则的批次也能出，第一行写明“事后试算”。
- 每次改动的检查：`node scripts/mode-speed-check.mjs --iteration --compare-app <上次接受的 Agentrix.exe> [--app <这次的 Agentrix.exe>]`。不写 `--app` 时这次的是本仓库。只跑团队，题 `10`、`14`、`21`（有哪题跑哪题），每边 2 次、轮流。第一批慢了 15% 以上或少了 5 分以上，自动再跑一批；两批合计慢了 20% 以上或少了 5 分以上，报告写“退回这次改动”，退出码 2。命令不改代码，`git revert` 和 `dev-docs/log.json` 的记录由人做。
- `summary.md` 第一行在跑的时候是进度（每 15 秒更新）：第几次、哪题、正在哪个阶段、多久了、约还要多久；在等主人决定时也写在这里。“各阶段”一节列每次运行的计划、制作、检查、修复、收尾从第几秒到第几秒、几个成员、新输入 token；旧结果从 `usage.runs` 和 `lead-turns.json` 算出来。
- 中途停下再续跑：批次可以随时停（按进程号结束 `mode-speed-check.mjs` 那一个 node 进程；Windows 上正在跑的 `bench/run.cjs` 和应用随之结束，实测 2 秒内退干净）。之后用同一条命令加 `--resume`（`--out` 指向同一个汇总目录）接着跑：已有结果的（`done`、`timeout`）不重跑；被打断的那次从列表去掉并重跑；`error` 和作废的留在列表里，另外再跑一次。没有规则的批次续跑时写的题号和次数可以和上次不同，已有的结果都留在同一份汇总里。
- `--app` 传给每一次运行；`batch.json` 的 `app` 记这次批次测的软件，`runs[].app` 记每次运行的。续跑时已有结果测的是别的版本或别的程序，终端会先写出“注意”再继续；`summary.md` 的“测的软件”一节和 `--compare` 也会指出来。
- `--compare-app <Agentrix.exe>`：同一题轮流测两个版本（A B，再 B A），`--app` 是 A，不写时 A 是本仓库；`--compare-app` 是 B。默认每边两次，要下结论用 `--repeat 4`：两次时同一个版本自己和自己比也约有三分之一的机会看着不同。`batch.json` 记 `sides` 和 `runs[].side`；`summary.md` 列每边的每个数、中位数、最低到最高、新输入和输出 token、隐藏和严格测试没过的数，范围重叠时写“没有可测出的差别”。中断后只能用同样两个版本续跑。
- `summary.md` 的资源列（来自各次运行的 `resources.json`，算 Kapelo 和它启动的所有进程，不含测试脚本）：做题期间平均占用几个核心、专用内存最高值、同时最多进程数、共出现过多少进程、退出用时、退出 30 秒后还剩几个进程。没有这份记录的旧结果写“未取到”，照常汇总。表前一行写明单兵和团队的总指挥是否相同。
- `--summarize` 把以前的结果做成同样的汇总目录。结果目录可以是一次运行的结果目录、一个汇总目录，或装着多次运行的目录（例如 `.test-output/bench`，其中试运行不计；正在跑或驱动被外部结束的运行列为 `running`，不进中位数）。
- `--compare` 按题号和模式并排两组的用时中位数、变化、隐藏测试全过的次数、角色运行和输出 token 的中位数；两组各是上面任一种结果目录。

一次运行的步骤：

1. 建两个同名目录：做题目录 `<系统临时目录>/agentrix-bench/<运行编号>/` 和结果目录 `<本仓库>/.test-output/bench/<运行编号>/`（见下文“目录与答案隔离”）。把 `starter/` 复制到做题目录的 `project/`，`git init` 并提交初始状态（这个提交是之后比较改动的基准）。
2. 在做题目录下建隔离配置 `profile/`，作为 `AGENTRIX_DATA_DIR`；`npx vite build` 后用 Playwright 的 `_electron` 从本仓库启动 Kapelo；带 `--app` 时不构建，直接启动那个程序。
3. 通过“添加项目”把 `project/` 加为本地项目，核对应用里的团队是预期的模式、总指挥是这次运行要的那个。新项目没有自己的 `.agentrix/routing.json`，团队来自配置里的模板；项目里有这个文件时，它必须已被信任，模式也要一致。
4. 在总指挥（`two-lead` 时是研究员）的对话框里发出 `prompt.md` 的原文（首尾空白按应用的发送规则去掉），之后除了 `--probe` 的三个问题不再发任何消息。
5. 等到完成：总指挥这一轮结束、没有正在运行的角色、并且之后 60 秒内没有新的一轮开始。总指挥收到角色结束通知后的自动回复是正常流程，会等它结束。从发出消息起超过时限仍未完成记为 `timeout`（时限为题目 `grade.json` 的 `runTimeoutSec`，没写时 60 分钟），这时程序像主人点停止那样停掉还在运行的角色和总指挥，再退出。
6. 像主人那样退出应用（见下文“资源记录”），在主进程消失后约 1、5、30 秒各查一次残留，再按进程号清掉残留；然后读取用量；保存相对初始提交的全部改动；在项目根目录跑一次 `npm test`，记下通过和失败条数；再把 `hidden/` 复制为 `project/hidden/`，在项目根目录运行 `grade.json` 的命令，跑完删掉 `project/hidden/`。`npm test` 必须在复制 `hidden/` 之前：题目的 `npm test` 是不带文件参数的 `node --test`，会把项目里所有测试文件都跑进去，包括隐藏测试。多任务题（`11`、`12`）的 `npm test` 和评分命令各是一个小脚本，依次进每个子目录跑该部分自己的测试，再打印一行合计，所以 `npmTest` 和 `grade` 的条数是各部分之和；有一个部分读不到条数时不打印合计，条数记为未知。
7. 把 `project/` 移进结果目录（`<结果目录>/project/`，见下文“目录与答案隔离”），`profile/` 留在做题目录。出错或超时也照样移。
8. 检查 `agentrix-bench/` 下各次运行里是否还有 `project/` 或旧版留下的 `solution-check/`（记入 `workLeftovers` 并在终端警告），写出 `results.json`，打印一行摘要。

图形界面的运行一次只跑一个：程序用仓库的 `scripts/gui-lock.mjs`（锁文件在 `.test-output/gui-probe.lock`），已有一个在跑时会等它结束，并在终端说明在等谁。

驱动进程（`node bench/run.cjs` 本身）可能被外部直接结束、来不及收尾，例如做题的模型执行了 `taskkill /F /IM node.exe`，这会结束本机所有 `node.exe`。为了不让这样一次运行拖住下一次（`bench/lib/driver.cjs`）：

- 锁里写明运行编号和驱动的进程号（`bench <运行编号> pid <进程号> <时间>`）。等锁时每 5 秒看一次，持锁的对比驱动已不在就立刻清掉锁并在终端说明；其它持锁者、旧版不带进程号的锁、进程号被系统复用的情况仍按 `gui-lock.mjs` 的规则（5 分钟没刷新才算遗留）。
- 应用每 5 秒检查一次驱动进程，驱动不在了就在结果目录写 `driver-lost.json`（进程号、发现时间、原因）并像正常收尾那样退出（连同总指挥和角色），30 秒没退完就强制退出。带 `--app` 时这个检查在程序启动后立刻装进去（`bench/lib/driver.cjs`）；驱动恰好在启动的那一两秒里被结束时，窗口不会自己退出。
- `results.json` 从一开始就写出，`stage` 记着进行到哪一步（准备项目、等 GUI 锁、启动窗口、等待完成、评分、结束）。进程没打印摘要就退出时，终端打印退出码和停在哪一步；被强制结束时来不及打印，看结果目录里的 `results.json` 和 `driver-lost.json`。

## 隔离与真实配置

- 应用只用这次运行自己的 `profile/`，启动后核对应用的数据目录确实是它，否则立即退出。不会关闭、重启或输入到正在使用的 Kapelo。
- 从真实配置只**读取**、从不写回，复制的只有：
  - `routing-settings.json` 里的团队模板 `routing.template` 和 `seatDefaultModels`（总指挥的模型、强度和快速档保持原样，除非 `--solo-agent` 指定了别的；`conductor` 按方式设置）。项目信任记录等其他内容不复制。
  - `seat-models.json`（各 CLI 的模型目录），让两种方式用同样的模型清单。
  - `workspace.json` 里决定模型如何无人值守运行的四项：`claudePermissions`、`codexPermissions`、`agyPermissions`、`claudeBackgroundTasks`。其余设置用固定的安静值（不弹引导、不发通知）。
- 不读取、不复制任何登录凭据文件（例如 `native-session/credentials.json`）。Claude Code、Codex 和 Antigravity 各自使用本机已有的登录。
- 测源代码时，启动入口是 `bench/lib/electron-entry.cjs`，不是仓库文件夹。原因：Playwright 会把自己的参数放在前面，应用检查启动参数时会把仓库文件夹当成“要打开的项目”，于是把本仓库加成项目并在里面启动总指挥。用一个文件当入口就不会被当成项目；这个文件做的事和 Electron 默认加载一个应用文件夹时一样（从 `package.json` 取名称、版本和应用目录）。仓库其他 `scripts/*` 冒烟测试传的是文件夹，也会把仓库加成项目，这一点它们没有处理。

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
| `resources.json` | 全程的系统资源和退出后的残留，见“资源记录”；只在 Windows 上有 |
| `changes.diff` | 相对初始提交的全部改动（含新文件、二进制；不含 Kapelo 写的 `.agentrix/`），在跑测试之前保存，供盲审 |
| `npm-test-output.txt` | 做题方项目里 `npm test` 的完整输出 |
| `grade-output.txt` | 评分命令的完整输出 |
| `driver-lost.json` | 仅当驱动进程被外部结束：应用发现驱动不在的时间和驱动的进程号 |
| `lead-turns.json` | 记录下来的总指挥每一轮（开始、结束、状态、用量）、写出文字的消息编号、向主人提的问题；另有每条消息的开头和第一个字、最后一个字的时间（`said`）、两个岗位的信（`letters`，不含正文）、中途的提问（`questions`） |
| `solver-actions.jsonl` | 做题方每次工具调用的命令或路径（每条最多 4000 字）、席位、会话、所在目录 |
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
| `limitMs` | 这次的时限；超时的运行在汇总里按它算，写“≥”。以前没有记的，按这题现在的时限 |
| `progress` | 仅运行中：正在哪个阶段（`stage`）、是不是在等主人（`waiting`） |
| `stages` | 各阶段：`name`、`start`、`end`、`spans`（有活在干的时段）、`busyMs`、`members`、`tokens`；时间是从发出题目算起的毫秒。没有派角色时只有 `build` |
| `points` | 得分：总数来自参考答案通过的测试名，所以测试文件崩了不会让总数变小；`score` 满分 100，`missed` 丢的，`guards` 起始项目本来就过的条数（不得分），`lostGuards` 被改坏的（一条扣一分）。算不了时为 `{ error }`。测试名清单按题目文件的哈希存在 `.test-output/bench/_points/` |
| `leak` / `voided` | 做题方碰过什么：`sessions`、`actions` 条数、`unread`（没找到会话记录的席位）、`touched`（碰了题库、以前的结果或别的运行）；有 `touched` 就作废，原因在 `voided`。命令和路径全文在 `solver-actions.jsonl`，来自 Claude Code 和 Codex 自己的会话文件（只读）；Antigravity 的读不到，记在 `unread` |
| `contextWindows` | 每个模型报告的上下文窗口 |
| `status` | `done`、`timeout`、`error`、`dry-run-ok`、`dry-run-failed`；驱动被外部结束时停在 `running` |
| `seed` | 这次的评分种子（见 `--seed`）；此字段加入之前的运行没有它，种子是测试自己抽的。`bench/regrade.cjs` 重评时用它，没有就仍由测试自己抽 |
| `stage` | 进行到的步骤，正常结束为 `结束` |
| `waitingForOwner` | 结束时应用标出的“等主人决定”的事项（应用状态里该窗格的 `awaitingDecision`），通常意味着运行卡在等主人，最后会超时 |
| `app` | 测的软件：`version` 版本，`path` 程序路径（源代码时为仓库目录），`packaged` 是不是安装包；此字段加入之前的运行没有它 |
| `strict` | 严格测试（题目有 `strict/` 时自动评分：三份干净副本，至少两次没过算没过；先用参考答案验证）：`tests`、`missed`、`unstable`、`runs`；没有 `strict/` 为 `null`，评分失败为 `{ error }`，原始输出在结果目录的 `strict-output/` |
| `seatModels` | 席位用什么模型：`template`（模板原样）或 `same-as-lead`（`--same-model`，除总指挥外所有席位和总指挥相同；早于全席位对齐的 `team-same` 运行只对齐了开发席位）；此字段加入之前的运行没有它，按 `mode` 区分 |
| `soloLead` | 仅单兵：总指挥用的 CLI（`agent`）、模型、推理档位和快速档；此字段加入之前的单兵运行没有它，总指挥是 Claude Opus 5.5 |
| `ownAgents` | 仅 `multi-<CLI>`：追加的那句话（`ask`）、自带子代理是否被应用禁用的每次核对（`checks`：依据、是否禁用、会话模式文件）、自带子代理用量（`usage`，见上文 `--own-agents`）；这时 `soloLead` 还记 `ultracode` |
| `lead` | 这次运行要的总指挥：CLI、模型、强度、快速档，默认取自真实配置的团队模板，单兵和团队相同；此字段加入之前的运行没有它，总指挥是 Claude Opus 5.5 |
| `resources` | `resources.json` 的路径（`file`）、没跟到的进程数（`missed`，正常为 0）、采样进程自己的占用（`sampler`：平均 CPU，单个核心为 100；最高内存 MB）、最后一次检查剩下几个进程（`left`）、清掉和没清掉的（`cleared`）；没采成时只有 `error` |
| `team` | 应用对这个项目算出的团队：`refreshRouting` 返回的模式、总指挥和各角色的模型、强度、快速档。两种方式配置的角色相同，单兵时总指挥不能调用它们 |
| `twoLead` | 仅 `two-lead`：两个岗位的窗格（`positions`）、研究员的席位和模型（`researcher`）、从发题到第一封任务信的时间（`handOverMs`）、信件数（`letters`：总数、两个方向、按种类）、每个岗位的轮数（`turns`） |
| `probes` | 仅 `--probe`：每个问题是否问了（`asked`）、发出时间、到第一个字和最后一个字的时间（`firstWordMs`、`lastWordMs`）、回答、是否答对（`correct`）、`untouched`：提问时正在进行的那一轮正常结束、没有在里面作答、研究员也没有因此给工程经理写信；那一轮没有结束时为 `null` |
| `runSettings` | 从真实配置复制的四项运行权限设置 |
| `usage.orchestrator` | 总指挥自己的对话，见下 |
| `usage.researcher` | 仅 `two-lead`：研究员的对话，字段同上；这时 `usage.orchestrator` 是工程经理 |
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
- `messages`：模型写出文字的消息条数。只调用工具、不写文字的回复不计在内，因为 Kapelo 没有单独记下这些回复的条数。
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

## 资源记录

`bench/lib/resources.cjs` 从应用启动前采到退出 30 秒后，默认每 2 秒一次，写成 `resources.json`；看进程的是一个常驻的 PowerShell 进程，里面运行 `bench/lib/resource-sampler.cs`。

- **不漏进程**：驱动启动应用前先被放进一个 Windows 作业对象（job object），此后它启动的每个后代一出现，系统就通知采样进程，所以只活几毫秒的命令也计数，父进程先退出的后代也跟得住。作业对象不限制、不结束里面的任何进程。收尾时用系统自己的计数核对，差额记为 `results.json` 的 `resources.missed`。进程用“进程号 + 启动时间”认。通过系统服务启动的进程（计划任务、WMI）不是后代，跟不到。
- **口径**：`cpu` 是两次采样之间的处理器时间，单个核心为 100，含期间已结束的进程；`memMB` 是专用工作集，即任务管理器“详细信息”的“内存（专用工作集）”；`gpuMB` 是专用 GPU 内存。`system.cpu` 是整机 0-100，`system.memUsedMB` 是使用中的物理内存，都包括本机其它程序。任务管理器“进程”页的 CPU 以整机为 100，要和 `cpu` 比就把它乘以核心数。
- **分组**：`window` 渲染进程，`graphics` 显卡进程，`main` 主进程，`helpers` Electron 其它进程和 Kapelo 自己的脚本（测源代码时是本仓库 `integration/`、`electron/` 下的，带 `--app` 时是程序旁边 `resources/integration/` 和 `app.asar` 里的），`cli` 三家 CLI 的程序，`commands` 其余后代，`driver` 测试脚本、启动应用的外壳和采样进程（不计入 `seen` 和残留）。
- **时间**：`t` 和 `phases` 以发出题目为 0，试运行以开始采样为 0。阶段：`open` 到发出题目，`work` 到做完，`settle` 是确认做完的 60 秒，`quit` 到主进程消失；之后的采样不属于任何阶段。
- **退出**：调用窗口的 `agentrix.quit()`，和关闭按钮、托盘、设置里的退出走同一个请求（`requestQuit`）；应用问“退出并关闭终端？”时自动答“退出应用”。`exitMs` 从提出请求算到主进程消失；60 秒还没消失就写 `null`，照样查残留，再按进程号结束。
- **残留**：`left` 列出仍活着的后代。命令行去掉密钥、个人目录、用户名和电脑名，最长 300 字。查完后逐个核对启动时间再按进程号结束。
- 采样没能启动或中途断了，运行照常完成，只是没有 `resources.json`，原因在 `results.json` 的 `resources.error`。
- 采样自己的占用：题 01 正式运行里平均占单个核心的 0.16%（16 核整机的 0.01%），内存 29 MB；它算在 `driver` 里，每次运行的实测值在 `results.json` 的 `resources.sampler`。2026-12-26 用 Windows 性能计数器同时读数核对：同一批进程的专用工作集相差不超过 1 MB（稳定时），专用 GPU 内存一致。

## 已知限制

- 正式运行（发出题目、等待完成、读取总指挥用量）没有在开发时实际跑过，只跑过 `--dry-run`；第一次正式运行请留意 `lead-turns.json` 是否记到了每一轮的用量。
- `messages` 只数写出文字的消息，不是模型请求的总次数。
- 主模型和侧调小模型分不开：Claude 总指挥每轮的 `tokens` 是应用把本轮结果里所有模型（含 Claude Code 自己调用的小模型）加在一起的数，`turn.completed` 没有按模型分开，所以 `usage` 没有单独的 `primary` 口径。要分开需要应用在 `turn.completed` 里带上按模型的用量。
- 超时后程序会停掉角色和总指挥；如果某个角色进程不受应用控制而继续运行，可能在评分前后改动项目。

## 研究员讨论是否更好

`node scripts/discussion-check.mjs [--researchers N] [--models <CLI:模型:强度>,...] [--cases 01,02,...] [--repeat N] [--out <目录>] [--dry-run]` 比较三种查错做法：A 一个研究员；B N 个各自研究再汇总；C 在 B 的同一批第一轮回答上互相反驳再汇总。每题每次 2N+3 次调用，`--dry-run` 只打印次数。A 和两次汇总用 `--models` 的第一项，不写时全部为 claude:claude-opus-5-6:high。CLI 只支持 claude 和 codex。

题目和答案在 `bench/discussion/cases.cjs`，是题 17 的成品带 0–3 处已证明的错误；研究员只拿到题目原文和代码，没有测试和注释行。指认的例子在坏的和对的成品上结果不同就算找到；否则看文件、行（相差 3 行内）和规则编号，报告里单列。每次调用限 30 分钟；失败的调用使该做法记为失败，不进中位数。合计只算三种做法都完成的运行。Ctrl+C 按进程号结束调用及其子进程，已有结果保留。
