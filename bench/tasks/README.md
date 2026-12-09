# 对比测试题库（`bench/tasks`）

本目录存放用于对比“指挥家模式（团队合作）”与“单兵（指挥家模式关闭）”的 3 道固定编程题。所有题目均基于只依赖 Node 20+ 内置模块的小型工单服务 `desklog`（无需 `npm install`），支持在 Windows、macOS、Linux 上运行。

## 目录约定

每道题位于 `bench/tasks/<题号>/`，包含以下固定结构：

- `starter/`：交给做题方的完整起始项目，含少量可见测试，`npm test` 执行 `node --test`。
- `prompt.md`：发给做题方的那一条原始中文消息，说明需求与完成标准，不泄露隐藏测试细节。
- `hidden/`：隐藏验收测试。评分时将整个 `hidden/` 目录按相对路径复制到做题后的项目根目录下的 `hidden/`（例如 `hidden/acceptance.test.js`），再运行 `grade.json` 中的命令。
- `grade.json`：评分命令配置，格式为 `{ "command": "node --test hidden/acceptance.test.js", "timeoutSec": 120 }`，在项目根目录执行（直接指定测试文件以兼容 Node 20 与 Node 24 及 Windows/macOS/Linux）。
- `solution/`：参考答案，按相对路径覆盖到 `starter/` 之上即为完整正确解；仅用于自检与验证评分流程，绝不交给做题方。

## 题目一览

| 题号 | 类型 | 考察内容 | 隐藏测试条数 |
| --- | --- | --- | --- |
| `01` | 小改动 | 收紧工单状态流转规则、维护 `closedAt` 与 `statusHistory`、兼容旧数据文件（无 `closedAt` / 无 `statusHistory`），并打通服务层、HTTP 接口与命令行 `status` 子命令。 | 12 |
| `02` | 中等（跨层） | 为工单系统完整补齐“评论”功能：打通数据/服务层（含旧数据文件兼容）、HTTP 接口与 HTML 网页展示（含转义防 XSS）、命令行子命令与列表/详情格式化输出。 | 10 |
| `03` | 排错 | 仅给出线上并发与崩溃症状（丢工单、编号重复、修改被覆盖、偶发 JSON 解析 500、同进程多实例共用文件互盖、写入中途崩溃文件损坏），定位并修复按文件路径串行化与原子替换落盘，同时保证并发异常不阻塞后续请求。 | 10 |

## 验收说明

- 题 `03` 隐藏测试中的“重启后 `nextId` 递增”（`restarted service keeps nextId monotonic after concurrent writes and deletes`）在起始代码上本身就会通过，仅用于防回归校验，不用于区分做题方是否修复并发缺陷。
