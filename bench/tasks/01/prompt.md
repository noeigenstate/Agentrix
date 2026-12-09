请帮我改一下这个工单项目里更新与维护工单状态的逻辑：

目前工单可以在 `open`、`in_progress`、`closed` 三个状态之间任意切换，不记录关闭时间，也没有状态变更历史；项目里除了服务层（`src/tickets.js`）和 HTTP 接口，还有命令行工具（`src/cli.js`）。现在需要做下面四点调整：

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
   - 命令行（`src/cli.js`）里的 `status <id> <status>` 子命令修改状态时，必须走与服务层完全相同的流转校验、`closedAt` 维护、`statusHistory` 记录与旧数据兼容规则；
   - 命令行遇到非法状态、非法流转或工单不存在时，返回非零退出码并在 `stderr` 输出错误信息，且不改动数据文件。

做完的标准：
- 上述规则在服务层、HTTP 接口（`GET /api/tickets`、`GET /api/tickets/:id`、`PATCH /api/tickets/:id/status`）以及命令行 `status` 子命令上全部生效，并正确持久化到数据文件；
- 补充对应的单元测试，运行 `npm test` 全部通过，原有功能不受影响。
