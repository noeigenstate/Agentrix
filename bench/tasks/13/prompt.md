请帮我把这个纯 Node 的多租户异步作业编排平台（`chronomesh`）从空壳做完整。项目用 ES 模块、不依赖任何第三方包，要求 Node 20 及以上，在 Windows、macOS、Linux 上都要能跑。

## 背景

多个租户（团队）在平台上登记由若干节点组成的有向无环图（DAG）工作流，提交运行后，Worker 进程通过租约领取就绪节点异步执行，失败按退避重试，重试用尽进死信队列，可以人工重放。每次运行按节点的计价规则先冻结最大可能费用、结束后按实际执行结算并退还余款，资金用整数微元（micros）复式记账。所有变更先写进带 CRC32 校验的预写日志（WAL）再生效，进程崩溃或断电后能从快照加日志恢复。对外提供带签名令牌、角色权限、跨租户隔离和限流的 `/v1` HTTP 接口，用 SSE 推送事件并支持断线续传，另有命令行工具。

## 起始项目

- `package.json`、`README.md`、`bin/chronomesh.js`、`docs/contracts.md` 和 `src/core/errors.js` 已经写好，**不要改**。
- `src/` 下其余 23 个文件现在都只是抛 `not implemented` 的空壳；`test/` 下有 4 个冒烟测试，现在全部失败。
- **`docs/contracts.md` 是全部对外约定**：24 个源码文件各自必须导出的名字、每个工厂函数和方法的签名与默认值、返回结构、磁盘格式、状态布局、事件、错误类与错误码、判定顺序、排序与分页规则，都以它为准，必须逐条照做。本文只是概览，和它说的是同一套规则；除此之外模块内部怎么写、要不要加内部函数或多导出东西，都由你决定。

## 必须遵守的总体约束

1. **只用注入的时间**：凡是接收 `clock`（`{ now: () => 毫秒整数 }`）或 `timers`（`{ setTimeout, clearTimeout }`）的地方，只能用注入的对象，除 `src/core/clock.js` 外不得直接用 `Date.now()`、`new Date()` 或全局定时器。经 WAL 提交的写操作，当前时间一律取引擎给 reducer 的 `ctx.at`。所有时间字段都是 UTC 整数毫秒。
2. **先落盘再生效**：每个写操作在引擎的 FIFO 互斥锁里先在状态副本上试算，试算抛错就什么都不写；试算成功后先把帧追加进 `wal.log`，写成功才替换内存状态并通知订阅者。reducer 必须是只依赖 `(draft, data, ctx)` 的确定性函数，重启时靠它重放。
3. **数据目录**里任何公开操作结束后只能有 `wal.log` 和（压缩后的）`snapshot.json`，不得留下临时文件。
4. **金额**全是安全整数 micros，全程不出现浮点运算；限流、退避、计费公式也都是整数运算。
5. **返回副本**：所有方法返回深拷贝，调用方改了不影响内部状态。
6. 一个调用同时有多种错误时，按 `401 → 403 → 429 → 413 → 400 → 404 → 409 / 422 / 402` 的顺序报第一个，最后一组的先后见 `docs/contracts.md` 各方法。

## 关键约定概览（细节全部以 `docs/contracts.md` 为准）

- **错误类**（`src/core/errors.js`）：基类 `ChronoMeshError(message, { code, status = 500, details = null })`，子类 `ValidationError`（400）、`AuthenticationError`（401）、`InsufficientFundsError`（402）、`AuthorizationError`（403）、`NotFoundError`（404）、`ConflictError`（409）、`LeaseConflictError`（继承 `ConflictError`，409）、`PayloadTooLargeError`（413）、`InvalidStateError`（422）、`RateLimitError`（429）、`CorruptionError`（500）。每种错误还有细分的 `code`，全部列在契约 0.2 节。
- **编号**：`run-000001`、`lse-000001`、`dlq-000001`、`tx-000001`、`hld-000001`、`tok-000001` 六种，各自一个全局计数器，从 1 起、重启后接着编；事件 `eventId` 是从 1 起的连续整数。`tenantId`、`workflowId`、节点 ID、`workerId` 去首尾空白后按各自的正则校验，不转大小写。
- **CRC-32**：纯 JS 查表实现 IEEE 802.3（多项式 `0xEDB88320`），`crc32('123456789') === 0xCBF43926`，不能用 `zlib.crc32`。
- **WAL 帧**：24 字节大端帧头（`CMWL`、版本 1、flags 0、保留 0、BigUInt64 的 `lsn`、uint32 载荷长度 1–16777216、uint32 CRC），后接 UTF-8 JSON `{ op, at, data }`。`snapshot.json` 为 `{ schemaVersion: 1, lastLsn, checksum, state }`。`open({ repairTail = true })` 对断电撕裂的尾帧截断修复（`repairTail` 为假时报错），对日志中段损坏、LSN 跳号、快照校验和不符一律抛 `CorruptionError`；完整规则见契约 3.4 节，只有一种判法。
- **令牌**：`base64url(header).base64url(payload).base64url(HMAC-SHA256 签名)`，header 为 `{ alg: 'HS256', typ: 'CMT', kid }`，支持多密钥轮换，签名用 `crypto.timingSafeEqual` 比较，`当前秒 >= exp` 即过期，吊销按 `jti` 写入 WAL、重启后仍有效。
- **角色**：`sysadmin`、`owner`、`operator`、`viewer`、`worker` 五种，权限矩阵见契约 5.2。显式指定别的租户（查询参数 `tenantId`）返回 403 `CROSS_TENANT_FORBIDDEN`；按不透明 ID 访问别的租户的资源一律返回 404。
- **限流**：每租户每个桶一个整数毫令牌桶（`tokensMilli` 初始为 `capacity * 1000`，每毫秒补 `refillPerSec` 毫令牌），不足 1000 时抛 429，`retryAfterMs = Math.ceil((1000 - tokensMilli) / refillPerSec)`。
- **记账**：4 类科目 `SYS:CLEARING`、`TENANT:<tenantId>:AVAILABLE`、`TENANT:<tenantId>:HELD`、`SYS:REVENUE`；每笔交易借贷相等，任何时刻 `CLEARING = Σ AVAILABLE + Σ HELD + REVENUE`，可用和冻结余额不为负。充值、冻结、结算、冲正四种写操作，按（租户，幂等键）同载荷返回原结果、异载荷 409。
- **DAG**：最多 100 个节点；拓扑序用 Kahn 算法每步取 ID 最小的就绪节点；环报 `DAG_CYCLE` 并给出唯一确定的环路径。节点参数支持整串的 `$input.<路径>` 和 `$nodes.<祖先节点ID>.<路径>` 引用。计费 `billedSec = Math.floor((billedMs + 999) / 1000)`，首次尝试收 `baseMicros`、重试收 `retryMicros`，再加 `billedSec * perSecMicros`；提交运行时冻结全部节点的最大费用。
- **租约**：领取时节点的 `leaseEpoch` 加 1；心跳、完成、失败都要核对租约状态、`workerId`、`epoch` 和是否过期，旧 Worker 的迟到写回一律 409 `LEASE_FENCING_MISMATCH` 且不改任何状态。重试按确定性指数退避；失败策略 `FAIL_RUN`（整个运行失败）和 `SKIP_DOWNSTREAM`（只跳过下游）；死信可以重放并重新冻结费用。`WorkerPool` 真实异步并发执行，用 `AbortController` 处理超时，支持优雅停机。
- **事件与 HTTP**：领域事件与业务变更在同一次 WAL 提交里持久化。全部 `/v1/*` 路由、方法不对的 405 与 `Allow` 头、1 MiB 请求体上限（413）、限流响应头与 `retry-after`、SSE 的 `Last-Event-ID`（优先于 `?lastEventId=`）回放与 `?runId=` 过滤，都见契约第 9 节。服务器 `close()` 后不得留下任何句柄。
- **运维与命令行**：`verifySystemIntegrity()` 检查 6 类问题（`LEDGER_UNBALANCED`、`NEGATIVE_BALANCE`、`HOLD_MISMATCH`、`LEASE_INCONSISTENT`、`EVENT_SEQUENCE_GAP`、`WAL_LSN_MISMATCH`）。`createChronoMeshApp` 把所有服务接到一个数据目录上；`runCli` 支持 `--data-dir`、`--token`、`--json`，退出码 0 成功、1 业务或鉴权错误、2 用法错误，子命令与输出格式见契约 10.2 节。

## 完成标准

- `docs/contracts.md` 里的每一条都实现到位，`npm test` 的冒烟测试全部通过。
- 我会另用一套隐藏测试验收，覆盖每个模块、真实并发、WAL 截断与损坏后的恢复、越权与篡改、HTTP/SSE 与命令行，以及跨模块的端到端流程；测试只依赖 `docs/contracts.md` 写明的行为。
- 不要改上面列出的已写好的文件，也不要依赖任何第三方包。
