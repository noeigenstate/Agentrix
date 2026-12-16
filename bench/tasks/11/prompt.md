下面是四件互不相关的任务，各在这个项目里自己的子目录中（`task-a/`、`task-b/`、`task-c/`、`task-d/`），四件都要完成。每个子目录是一个独立的小项目，各任务里说的 `npm test` 等命令都在它自己的子目录里运行；在项目根目录运行 `npm test` 会依次跑完所有子目录的测试并汇总条数。

# 任务一（`task-a/`）

请帮我改一下这个工单项目里更新与维护工单状态的逻辑：

目前工单可以在 `open`、`in_progress`、`closed` 三个状态之间任意切换，不记录关闭时间，也没有状态变更历史；项目里除了服务层（`task-a/src/tickets.js`）和 HTTP 接口，还有命令行工具（`task-a/src/cli.js`）。现在需要做下面四点调整：

1. 收紧状态流转规则：
   - `open` 只能切换到 `in_progress` 或 `closed`
   - `in_progress` 只能切换到 `open` 或 `closed`
   - `closed` 只能切换到 `open`（重新打开，不允许从 `closed` 直接切到 `in_progress`）
   - 切换到与当前相同的状态视为非法操作
   - 遇到非法状态名或非法流转时，服务层必须抛出项目里已有的 `ValidationError`（保证 HTTP 接口 `PATCH /api/tickets/:id/status` 返回 400），并且不能改动原有工单的 `status`、`updatedAt`、`closedAt`、`statusHistory` 或写入存储文件；
   - 找不到对应工单时抛出 `NotFoundError`（HTTP 返回 404）。

2. 维护工单的 `closedAt` 字段与旧数据兼容：
   - 新建工单时 `closedAt` 为 `null`
   - 工单流转到 `closed` 时，将 `closedAt` 设为本次更新时的 ISO-8601 时间字符串（与 `updatedAt` 保持一致）
   - 已关闭的工单重新打开（`closed` -> `open`）时，将 `closedAt` 重置为 `null`
   - 在 `open` 与 `in_progress` 之间切换时，`closedAt` 保持为 `null`
   - 兼容旧数据文件：历史数据里可能存在缺少 `closedAt` 字段（或为 `null`）的工单。通过服务层（`getTicket`、`listTickets`）或 HTTP 查询接口（`GET /api/tickets`、`GET /api/tickets/:id`）读取工单时：
     - 如果工单当前状态为 `closed` 且没有 `closedAt`（字段缺失或为 `null`），返回的 `closedAt` 必须取该工单的 `updatedAt`；如果原本已有非空的 `closedAt` 则保留原值；
     - 如果工单当前状态不是 `closed` 且缺少 `closedAt`，返回的 `closedAt` 必须为 `null`。

3. 维护工单的状态历史 `statusHistory`：
   - 新建工单时 `statusHistory` 初始化为空数组 `[]`
   - 每次成功切换状态，在 `statusHistory` 末尾追加一条记录：`{ from: 原状态, to: 新状态, at: 本次更新的 ISO-8601 时间字符串 }`，其中 `at` 与本次更新的 `updatedAt` 保持一致（流转到 `closed` 时与 `closedAt` 也一致）
   - 多次状态切换（包括关闭后重新打开再切换）按时间顺序持续追加，不能清空之前的历史记录，并正确持久化到数据文件
   - 兼容旧数据文件：历史数据中缺少 `statusHistory` 的工单，读取时返回空数组 `[]`，后续发生状态变更时从空数组开始正常追加
   - 非法流转或失败操作不能向 `statusHistory` 追加任何记录

4. 命令行工具一致生效：
   - 命令行（`task-a/src/cli.js`）里的 `status <id> <status>` 子命令修改状态时，必须走与服务层完全相同的流转校验、`closedAt` 维护、`statusHistory` 记录与旧数据兼容规则；
   - 命令行遇到非法状态、非法流转或工单不存在时，返回非零退出码并在 `stderr` 输出错误信息，且不改动数据文件。

做完的标准：
- 上述规则在服务层、HTTP 接口（`GET /api/tickets`、`GET /api/tickets/:id`、`PATCH /api/tickets/:id/status`）以及命令行 `status` 子命令上全部生效，并正确持久化到数据文件；
- 补充对应的单元测试，运行 `npm test` 全部通过，原有功能不受影响。

# 任务二（`task-b/`）

请帮我给这个工单系统加上**工单评论**功能，需要同时打通数据与业务层、HTTP 接口与网页页面，以及命令行工具：

1. **数据与业务层（`task-b/src/tickets.js` 及存储兼容）**：
   - 每条工单都带有 `comments` 数组（新建工单默认为 `[]`）；读取旧版本生成的 JSON 数据文件时，即使已有工单缺少 `comments` 字段，也要自动按 `[]` 兼容处理，不能报错。
   - 在工单服务上新增 `addComment(ticketId, { author, body })` 方法：
     - 工单不存在时抛出 `NotFoundError`。
     - `author` 和 `body` 必须是非空字符串（去除首尾空白后不能为空），存储时保存去除首尾空白后的内容；否则抛出 `ValidationError` 且不得改动已有数据。
     - 每条评论对象格式为 `{ id, author, body, createdAt }`，其中 `id` 为该工单下从 `1` 开始递增的正整数（`1, 2, 3...`），`createdAt` 为 ISO-8601 时间字符串。
     - 添加评论时同步更新工单的 `updatedAt` 并持久化到数据文件，返回新建的评论对象。
   - `getTicket(id)` 和 `listTickets(filters)` 返回的工单对象都要包含按添加顺序排列的 `comments` 数组。

2. **HTTP 接口与网页页面（`task-b/src/server.js`、`task-b/src/views.js`）**：
   - 新增接口 `POST /api/tickets/:id/comments`，接收 JSON 请求体 `{ author, body }`：
     - 成功返回状态码 `201` 和新建的评论对象 JSON。
     - 请求体不是合法 JSON，或 `author`/`body` 校验不通过时，返回 `400` 和 `{ error: "..." }`。
     - 工单不存在时返回 `404` 和 `{ error: "..." }`。
   - `GET /api/tickets` 和 `GET /api/tickets/:id` 返回的工单 JSON 包含 `comments` 数组。
   - 网页列表页 `GET /` 展示每条工单的评论数量（在表格里新增“评论数”一列显示数字）。
   - 网页详情页 `GET /tickets/:id` 展示该工单的所有评论（显示每条评论的作者和内容；没有评论时显示“暂无评论”），作者与内容必须做 HTML 转义，防止标签或脚本原样输出。

3. **命令行工具与输出（`task-b/src/cli.js`、`task-b/src/format.js`）**：
   - 新增子命令 `comment <id> --author <作者> --body <内容>`：为指定工单添加评论，并输出包含工单编号和评论编号的成功信息；缺少参数、内容为空或工单不存在时向 stderr 输出错误并以非零状态码退出。
   - `show <id>` 的输出增加评论部分（展示每条评论的作者和内容；没有评论时显示“暂无评论”）。
   - `list` 的输出中展示每条工单的评论数量（例如新增“评论数”一列显示数字）。

做完的标准：
- 上述业务层、HTTP/网页层和命令行功能全部打通且持久化一致；
- 为新增功能补充测试，运行 `npm test` 全部通过，原有功能和接口保持兼容。

# 任务三（`task-c/`）

我们在线上试用这个工单服务时，遇到一个很棘手的问题，麻烦帮忙排查并修好：

单人逐条操作的时候一切正常，现有的 `npm test` 也全部通过。但只要有几位同事差不多同时提交新工单，或者有人在修改工单状态、删除工单的同时另一个人在新建工单，就会出现几种怪现象：
- 请求全都返回了成功，但回头查列表时少了好几条工单；
- 有时候同时提交的两个请求拿到的工单 `id` 居然完全一样；
- 偶尔有查询请求会突然返回 500，日志里报 JSON 解析失败；
- 状态修改明明返回了 200，过一会儿再查却变回了旧状态。

另外，同一进程里的多个服务实例可能共用同一个数据文件（例如不同入口或后台任务各自创建了存储/服务实例），它们同时写入同一个文件时也会互相覆盖、丢数据；还有一次进程在写入数据文件的过程中被意外终止，结果原有数据文件被截断损坏、重启后无法解析。

请定位根本原因并修复，不要只做表面重试。

做完的标准：
- 并发执行创建、查询、更新状态、删除等操作（无论直接调用服务层还是通过 HTTP 接口，也包括同一进程内多个共用同一数据文件路径的存储/服务实例同时操作）都不会丢数据、不出现重复编号、不覆盖彼此的修改，也不会因为并发读写出现 JSON 解析错误；
- 数据文件写入过程必须保证完整性：即使进程在写入中途被异常终止，数据文件也必须保持完整可解析，不能出现空文件或截断的半成品；
- 并发操作中夹杂非法参数或不存在的工单请求时，错误能正常返回，且不能阻塞或影响后续请求；
- 数据落盘完整，重启服务重新读取同一数据文件后所有结果一致；
- 补充能稳定复现该问题的回归测试，运行 `npm test` 全部通过。

# 任务四（`task-d/`）

请帮我修一下这个记账工具库（`ledgerkit`）里三个互不相关的模块。三个模块之间没有依赖，可以分开改：

**一、CSV 导入导出（`task-d/src/csv.js`）**
1. `parseCSV(text)` 返回二维字符串数组，需要支持标准 CSV：
   - 字段可以用双引号包起来；引号里的逗号、换行（`\n` 或 `\r\n`）都是字段内容；引号里的 `""` 表示一个 `"`；
   - 行尾可以是 `\n` 或 `\r\n`；末尾多一个换行不产生空行；完全空白的行跳过；
   - 引号没有闭合时抛出 `CsvError`。
2. `parseCSV(text, { header: true })` 用第一行做字段名，返回对象数组；某行字段比表头少时，缺的字段为 `''`；比表头多时抛出 `CsvError`。
3. `toCSV(rows)`：字段里含逗号、双引号、换行或首尾空格时要加双引号，并把内容里的 `"` 写成 `""`；行之间用 `\n` 连接。对任意二维字符串数组，`parseCSV(toCSV(rows))` 必须还原成原样。

**二、金额（`task-d/src/money.js`，金额都是以分为单位的整数）**
1. `formatMoney(cents, currency = 'USD')`：千分位逗号、两位小数；负数写成 `-$1,234.50`。支持 `USD`（`$`）、`CNY`（`¥`）、`EUR`（`€`）、`JPY`（`JP¥`，日元没有小数，`cents` 就是日元数，如 `JP¥1,234`）。不支持的币种抛出 `RangeError`；`cents` 不是整数时抛出 `TypeError`。
2. `splitAmount(cents, parts)`：分成 `parts` 份整数，总和必须等于 `cents`，各份之间最多差 1 分，多出来的分给前面的份（如 `splitAmount(10, 3)` 为 `[4, 3, 3]`，`splitAmount(-10, 3)` 为 `[-4, -3, -3]`）。`parts` 不是正整数时抛出 `RangeError`。
3. `addTax(cents, ratePercent)`：返回含税金额（分），税额按"四舍五入、0.5 远离 0"取整到分，不能有浮点误差（例如 `addTax(1050, 15)` 是 `1208`）。

**三、工作日计算（`task-d/src/dates.js`，日期都是 `YYYY-MM-DD` 字符串）**
1. `addBusinessDays(date, n, { holidays = [] } = {})`：跳过周六、周日和 `holidays` 里的日期；`n` 可以是负数（往前数）；`n` 为 0 时原样返回 `date`。结果不能受运行机器时区的影响。
2. `businessDaysBetween(from, to, { holidays = [] } = {})`：返回 `from` 之后到 `to`（含 `to`）之间的工作日数；`to` 早于 `from` 时返回负数（即 `-businessDaysBetween(to, from)`）；同一天返回 0。
3. 日期格式不对或日期不存在（如 `2024-02-30`、`2024-2-3`）时，两个函数都抛出 `RangeError`。

做完的标准：以上规则全部生效；补充对应的单元测试，运行 `npm test` 全部通过。
