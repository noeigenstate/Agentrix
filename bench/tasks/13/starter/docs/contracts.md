# chronomesh 接口契约

本文是 chronomesh 全部 24 个源码文件的对外契约。下文列出的导出名、函数签名、参数默认值、返回字段、磁盘格式、事件、错误类与错误码、排序和分页规则都必须照做；模块内部怎么写、要不要多加内部函数或多导出东西，由实现者决定（多导出不算违约，少导出或改名算违约）。

## 0. 共用约定

### 0.1 运行环境

- 纯 Node 20+、ES 模块、零依赖，Windows / macOS / Linux 行为一致。`package.json`、`README.md`、`bin/chronomesh.js`、`docs/contracts.md`、`src/core/errors.js` 已写好，不得修改。
- 时间一律是 UTC 的**整数毫秒**（`Date.now()` 那种数）。所有记录里的时间字段（`at`、`createdAt`、`expiresAt` 等）都是这种整数，没有值时为 `null`。
- **时钟注入**：凡是参数里有 `clock` 的工厂，`clock` 是 `{ now: () => 整数毫秒 }`，省略时为 `systemClock`。凡是有 `timers` 的，`timers` 是 `{ setTimeout(fn, ms), clearTimeout(handle) }`，省略时为 `systemTimers`。除 `src/core/clock.js` 外，任何模块都不得直接调用 `Date.now()`、`new Date()`、全局 `setTimeout` / `setInterval`。
- **写操作的“现在”**：经 WAL 引擎提交的写操作，其当前时间一律取引擎传给 reducer 的 `ctx.at`（见 3.3），不得在 reducer 里另取时间。
- 字符串比较一律按 JavaScript 的 `<`（码元序）。“升序”都指这个。
- 金额单位是 **micros**（百万分之一元），一律是安全整数（`Number.isSafeInteger`）；全程不出现浮点运算。
- 所有方法返回的记录都是深拷贝，调用方修改返回值不影响内部状态。

### 0.2 错误类（`src/core/errors.js`，已写好）

| 类 | `status` | 默认 `code` | 用途 |
| --- | --- | --- | --- |
| `ChronoMeshError` | 默认 500 | 默认 `INTERNAL_ERROR` | 基类，`new ChronoMeshError(message, { code, status = 500, details = null })` |
| `ValidationError` | 400 | `VALIDATION_ERROR` | 参数不合法 |
| `AuthenticationError` | 401 | `UNAUTHORIZED` | 没有 / 无效 / 过期 / 吊销的令牌 |
| `InsufficientFundsError` | 402 | `INSUFFICIENT_FUNDS` | 余额不足 |
| `AuthorizationError` | 403 | `FORBIDDEN` | 角色无权限、跨租户 |
| `NotFoundError` | 404 | `NOT_FOUND` | 引用的东西不存在（含“属于别的租户”） |
| `ConflictError` | 409 | `CONFLICT` | 与现有数据冲突、幂等键冲突 |
| `LeaseConflictError`（继承 `ConflictError`） | 409 | `LEASE_CONFLICT` | 租约 fencing 校验失败 |
| `PayloadTooLargeError` | 413 | `PAYLOAD_TOO_LARGE` | 请求体超限 |
| `InvalidStateError` | 422 | `INVALID_STATE` | 当前状态不允许该操作 |
| `RateLimitError` | 429 | `RATE_LIMITED` | 限流 |
| `CorruptionError` | 500 | `STORAGE_CORRUPTION` | 磁盘数据损坏 |

- 子类构造：`new XxxError(message, { code = 默认code, details = null } = {})`，`status` 固定为上表的值。每个实例有 `name`（类名）、`message`、`code`、`status`、`details`。
- 下文写“抛 `ValidationError('X')`”指 `code` 为 `X`；只写类名时 `code` 为该类默认值。`message` 文字不属于契约。
- `ValidationError` 的 `details` 至少含 `{ field }`（出错的参数名，下文括号里写的名字）。
- 本文用到的全部错误码：
  - 400：`VALIDATION_ERROR`、`INVALID_JSON`、`DAG_CYCLE`、`DAG_DUPLICATE_NODE`、`DAG_DUPLICATE_DEP`、`DAG_UNKNOWN_DEP`、`LEDGER_UNBALANCED`、`TEMPLATE_INVALID_REF`、`TEMPLATE_UNRESOLVED`、`UNKNOWN_OP`、`WAL_FRAME_TOO_LARGE`、`INVALID_LAST_EVENT_ID`
  - 401：`UNAUTHORIZED`、`TOKEN_MALFORMED`、`TOKEN_UNKNOWN_KEY`、`TOKEN_INVALID_SIGNATURE`、`TOKEN_EXPIRED`、`TOKEN_REVOKED`
  - 402：`INSUFFICIENT_FUNDS`
  - 403：`FORBIDDEN`、`CROSS_TENANT_FORBIDDEN`
  - 404：`NOT_FOUND`、`ROUTE_NOT_FOUND`
  - 405：`METHOD_NOT_ALLOWED`（只出现在 HTTP 响应里，没有错误类）
  - 409：`CONFLICT`、`TENANT_EXISTS`、`WORKFLOW_EXISTS`、`IDEMPOTENCY_KEY_REUSED`、`TX_ALREADY_REVERSED`、`TOKEN_ALREADY_REVOKED`、`LEASE_FENCING_MISMATCH`、`OP_ALREADY_REGISTERED`
  - 413：`PAYLOAD_TOO_LARGE`
  - 422：`INVALID_STATE`、`HOLD_NOT_OPEN`、`TX_NOT_REVERSIBLE`、`RUN_NOT_RUNNING`、`RUN_NOT_FAILED`、`DLQ_NOT_OPEN`、`ENGINE_NOT_OPEN`、`ENGINE_ALREADY_OPEN`
  - 429：`RATE_LIMITED`
  - 500：`STORAGE_CORRUPTION` 不单独使用，`CorruptionError` 一律用下面的细分码：`SNAPSHOT_CORRUPT`、`SNAPSHOT_CHECKSUM_MISMATCH`、`WAL_TORN_TAIL`、`WAL_CORRUPT`、`WAL_LSN_GAP`、`WAL_UNKNOWN_OP`、`WAL_REPLAY_FAILED`

### 0.3 错误优先级

一个调用同时有多种错误时，按这个顺序报第一个：

`401 → 403 → 429 → 413 → 400 → 404 → 409 / 422 / 402`

最后一组之间的先后由下文各方法逐条写明。服务层方法没有 401/403/429/413 这几步，从 400 开始；HTTP 的完整处理顺序见 9.3。

### 0.4 编号与 ID 规则

- 所有 ID 参数先去掉首尾空白再校验，保存去空白后的值，**不转大小写**；不是字符串抛 `ValidationError`。
  - `tenantId`：`/^[a-z0-9][a-z0-9_-]{1,31}$/`
  - `workflowId`：`/^[a-z0-9][a-z0-9_-]{1,63}$/`
  - 节点 ID（工作流规格里的 `id`，运行记录里的 `nodeId`）：`/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/`
  - `workerId`：`/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/`
  - 幂等键 `idempotencyKey`：`null` / `undefined` 表示不用幂等；否则去空白后须匹配 `/^[A-Za-z0-9._:-]{1,64}$/`。
- 系统生成的编号为 `` `${前缀}-${String(序号).padStart(6, '0')}` ``，六种前缀各自一个全局计数器（不分租户），从 1 起递增，重启后接着编、不复用：

| 前缀 | 用于 | 计数器 |
| --- | --- | --- |
| `run` | 运行 `runId`（如 `run-000001`） | `counters.run` |
| `lse` | 租约 `leaseId` | `counters.lse` |
| `dlq` | 死信 `dlqId` | `counters.dlq` |
| `tx` | 记账交易 `txId` | `counters.tx` |
| `hld` | 冻结 `holdId` | `counters.hld` |
| `tok` | 令牌 `jti` | `counters.tok` |

- 事件 `eventId` 是从 1 起的连续整数（见第 4 节）。
- 编号比较顺序（排序、分页游标）按 `-` 后面序号的**数值**升序。

### 0.5 全局状态布局

WAL 引擎维护一个状态对象，全部业务数据都在里面（快照里保存的就是它）。`createInitialState()`（`src/storage/walEngine.js`）返回的初始值必须恰好是：

```js
{
  counters: { run: 0, lse: 0, dlq: 0, tx: 0, hld: 0, tok: 0 },
  events: { lastEventId: 0, items: [] },
  tenants: {},            // tenantId -> Tenant
  tokens: {},             // jti -> TokenRecord
  billing: {
    accounts: {           // accountId -> { debit, credit }（累计发生额）
      'SYS:CLEARING': { debit: 0, credit: 0 },
      'SYS:REVENUE': { debit: 0, credit: 0 },
    },
    txs: [],              // Tx[]，按 txId 升序（即追加顺序）
    holds: {},            // holdId -> Hold
    idempotency: {},      // `${tenantId}/${idempotencyKey}` -> { fingerprint, kind, txId, holdId }
  },
  dag: {
    workflows: {},        // `${tenantId}/${workflowId}` -> Workflow
    runs: {},             // runId -> Run
    leases: {},           // leaseId -> Lease
    dlq: {},              // dlqId -> DlqEntry
    runIdempotency: {},   // `${tenantId}/${idempotencyKey}` -> { fingerprint, runId }
  },
}
```

各记录的字段在对应章节列出（可以另加字段，不能缺少或改名）。

## 1. 文件与导出清单

| 文件 | 必须导出 |
| --- | --- |
| `src/core/errors.js` | 第 0.2 节的 12 个类（已写好） |
| `src/core/clock.js` | `systemClock`、`systemTimers`、`createManualClock` |
| `src/core/crc32.js` | `crc32`、`crc32Hex` |
| `src/core/mutex.js` | `createMutex`、`createSemaphore` |
| `src/core/validators.js` | `ID_PREFIXES`、`validateTenantId`、`validateWorkflowId`、`validateNodeId`、`validateWorkerId`、`validateIdempotencyKey`、`validateMicros`、`validatePositiveMicros`、`validateIntInRange`、`validateNonEmptyString`、`isPlainObject`、`formatSeqId`、`parseSeqId` |
| `src/storage/walCodec.js` | `WAL_MAGIC`、`WAL_VERSION`、`WAL_HEADER_BYTES`、`WAL_MAX_PAYLOAD_BYTES`、`encodeFrame`、`decodeFrame`、`scanFrames` |
| `src/storage/snapshotStore.js` | `SNAPSHOT_FILE`、`WAL_FILE`、`readSnapshot`、`writeSnapshot`、`removeStaleTemps` |
| `src/storage/walEngine.js` | `createInitialState`、`noChange`、`createWalEngine` |
| `src/events/eventBus.js` | `EVENT_TYPES`、`appendEvent`、`createEventBus` |
| `src/security/tokenService.js` | `createTokenService` |
| `src/security/rbac.js` | `ROLES`、`PERMISSIONS`、`ROLE_PERMISSIONS`、`can`、`authorize`、`assertTenantResource` |
| `src/security/rateLimiter.js` | `DEFAULT_RATE_LIMITS`、`createRateLimiter` |
| `src/billing/accounts.js` | `CLEARING_ACCOUNT`、`REVENUE_ACCOUNT`、`availableAccount`、`heldAccount`、`accountType`、`normalBalance`、`assertBalancedLines`、`applyLines`、`trialBalance` |
| `src/billing/ledgerService.js` | `TX_KINDS`、`holdOnDraft`、`settleOnDraft`、`createLedgerService` |
| `src/dag/graph.js` | `validateWorkflowSpec`、`topoSort`、`ancestors`、`descendants`、`resolveParams`、`billedSeconds`、`computeAttemptCost`、`computeNodeMaxCost`、`computeBackoffMs` |
| `src/dag/scheduler.js` | `RUN_STATUSES`、`NODE_STATUSES`、`createScheduler` |
| `src/dag/leaseManager.js` | `LEASE_STATUSES`、`createLeaseManager` |
| `src/dag/workerPool.js` | `createWorkerPool` |
| `src/ops/integrity.js` | `INTEGRITY_CODES`、`verifySystemIntegrity` |
| `src/http/router.js` | `BODY_LIMIT_BYTES`、`createRouter`、`readJsonBody`、`sendJson`、`sendError` |
| `src/http/sse.js` | `parseLastEventId`、`formatSseEvent`、`createSseHub` |
| `src/http/server.js` | `createHttpServer` |
| `src/cli/main.js` | `runCli` |
| `src/app.js` | `createChronoMeshApp` |

依赖方向（只许从上往下依赖）：`core` → `storage` → `events` → `security` / `billing` → `dag` → `ops` → `app` → `http` / `cli`。`security`、`billing`、`dag` 只通过本文写明的引擎接口（3.3）和 `ledgerService` 的两个 draft 函数（6.2）互相协作。

## 2. 核心（`src/core/`）

### 2.1 `clock.js`

- `systemClock`：`{ now: () => Date.now() }`。
- `systemTimers`：`{ setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: (h) => globalThis.clearTimeout(h) }`。
- `createManualClock(startMs = 0)`：`startMs` 须为非负安全整数（否则 `ValidationError`，field `startMs`）。返回**同时可当 `clock` 和 `timers` 用**的对象：
  - `now()`：当前毫秒。
  - `setTimeout(fn, ms = 0)`：登记一个定时器，到期时刻 `dueAt = now() + max(0, Math.floor(ms))`（`ms` 不是有限数时按 0）。返回从 1 起递增的整数句柄。
  - `clearTimeout(handle)`：取消；未知句柄或已触发的句柄静默忽略。
  - `advance(ms)`：`ms` 须为非负安全整数（否则 `ValidationError`，field `ms`）。目标时刻 `target = now() + ms`；反复取出 `dueAt <= target` 中 `(dueAt, 句柄)` 最小的定时器，把 `now()` 设为它的 `dueAt` 后同步调用回调（回调里新登记且 `dueAt <= target` 的定时器也在本次触发）；没有了再把 `now()` 设为 `target`，返回 `target`。回调抛出的异常原样抛给 `advance` 的调用方，未触发的定时器保留。
  - `set(ms)`：`ms` 须为安全整数且 `>= now()`（否则 `ValidationError`，field `ms`），等价于 `advance(ms - now())`，返回 `ms`。
  - `pendingTimers()`：未触发、未取消的定时器个数。

### 2.2 `crc32.js`

- `crc32(input, previous = 0)`：纯 JS 查表实现 IEEE 802.3 CRC-32（反射多项式 `0xEDB88320`，初值与终值异或 `0xFFFFFFFF`），返回 0 到 `0xFFFFFFFF` 的无符号整数（`>>> 0`）。`input` 为字符串（按 UTF-8 编码）或 `Uint8Array`（含 `Buffer`），其它类型抛 `ValidationError`（field `input`）。`previous` 为上一段的结果，满足 `crc32(b, crc32(a)) === crc32(a 与 b 拼接)`。
- 标准向量：`crc32('123456789') === 0xCBF43926`，`crc32('') === 0`。
- `crc32Hex(input)`：`crc32(input)` 的 8 位小写十六进制，左补 0（`crc32Hex('') === '00000000'`）。
- 不得使用 `zlib.crc32`（Node 20 没有）。

### 2.3 `mutex.js`

- `createMutex()` 返回 `{ runExclusive(fn), isLocked(), pendingCount() }`：
  - `runExclusive(fn)`：按调用顺序（FIFO）逐个执行 `fn()`（同步或异步均可），返回 Promise，结果或异常原样传给调用方；某个 `fn` 抛错或 reject 不影响后续排队者。
  - `isLocked()`：有 `fn` 正在执行时为 `true`。`pendingCount()`：排队等待（不含正在执行）的个数。
- `createSemaphore(limit)`：`limit` 为 1–1024 的整数（否则 `ValidationError`，field `limit`）。返回 `{ acquire(), run(fn), available(), pendingCount() }`：
  - `acquire()` 返回 Promise，按 FIFO 拿到许可时 resolve 一个 `release` 函数；`release` 只有第一次调用生效。
  - `run(fn)`：拿许可、执行、无论成败都释放，返回 `fn` 的结果。
  - `available()`：剩余许可数。

### 2.4 `validators.js`

所有校验失败都抛 `ValidationError`，`details.field` 为括号里的名字。

- `ID_PREFIXES`：`['run', 'lse', 'dlq', 'tx', 'hld', 'tok']`。
- `validateTenantId(v)`（`tenantId`）、`validateWorkflowId(v)`（`workflowId`）、`validateNodeId(v)`（`nodeId`）、`validateWorkerId(v)`（`workerId`）：按 0.4 去空白、校验，返回去空白后的值。
- `validateIdempotencyKey(v)`（`idempotencyKey`）：`null` / `undefined` 返回 `null`，否则按 0.4 返回去空白后的值。
- `validateMicros(v, field)`：安全整数且 `>= 0`，返回原值。`validatePositiveMicros(v, field)`：安全整数且 `>= 1`。
- `validateIntInRange(v, field, min, max)`：安全整数且 `min <= v <= max`，返回原值。
- `validateNonEmptyString(v, field, max = 200)`：字符串，去空白后长度 1 到 `max`，返回去空白后的值。
- `isPlainObject(v)`：`v` 不为 `null`、`typeof v === 'object'`、不是数组，且原型为 `Object.prototype` 或 `null` 时返回 `true`。
- `formatSeqId(prefix, n)`：`prefix` 须在 `ID_PREFIXES` 里（field `prefix`），`n` 为正安全整数（field `n`），返回 `` `${prefix}-${String(n).padStart(6, '0')}` ``（序号超过 6 位时不截断）。
- `parseSeqId(id, prefix)`：`id` 须为字符串且匹配 `` `^${prefix}-\d{6,}$` ``、数值为正安全整数（否则 field 为 `id`），返回序号数值。

## 3. 存储（`src/storage/`）

### 3.1 `walCodec.js`：WAL 帧

常量：`WAL_MAGIC = 'CMWL'`、`WAL_VERSION = 1`、`WAL_HEADER_BYTES = 24`、`WAL_MAX_PAYLOAD_BYTES = 16777216`。

帧格式（所有整数**大端**）：

| 偏移 | 长度 | 字段 | 取值 |
| --- | --- | --- | --- |
| 0 | 4 | magic | ASCII `CMWL` |
| 4 | 1 | version | `1` |
| 5 | 1 | flags | `0` |
| 6 | 2 | reserved | `0`（uint16） |
| 8 | 8 | lsn | BigUInt64，1 到 `Number.MAX_SAFE_INTEGER` |
| 16 | 4 | payloadLen | uint32，1 到 16777216 |
| 20 | 4 | crc | uint32，`crc32(payload, crc32(header[0..19]))`，即覆盖帧头前 20 字节加载荷 |
| 24 | payloadLen | payload | UTF-8 的 `JSON.stringify({ op, at, data })` |

- `encodeFrame({ lsn, op, at, data })` → `Buffer`。`lsn` 为 1 到 `MAX_SAFE_INTEGER` 的整数（field `lsn`）；`op` 为 3.3 规定格式的字符串（field `op`）；`at` 为非负安全整数（field `at`）；`data` 为 `undefined` 时按 `null` 写入。载荷超过 16777216 字节抛 `ValidationError('WAL_FRAME_TOO_LARGE')`（field `data`）。
- `decodeFrame(buf, offset = 0)` → 以下三种之一（`bytes` 为整帧长度 `24 + payloadLen`）：
  - `{ status: 'ok', frame: { lsn, op, at, data }, bytes }`
  - `{ status: 'truncated', reason, bytes: null }`
  - `{ status: 'corrupt', reason, bytes }`（`reason` 为 `BAD_CRC`、`BAD_JSON` 时 `bytes` 为整数，其余为 `null`）

  按下面的顺序检查，命中第一条即返回：
  1. 剩余字节 `< 24` → `truncated` / `SHORT_HEADER`
  2. magic 不是 `CMWL` → `corrupt` / `BAD_MAGIC`
  3. version 不是 1 → `corrupt` / `BAD_VERSION`
  4. flags 不是 0 → `corrupt` / `BAD_FLAGS`
  5. reserved 不是 0 → `corrupt` / `BAD_RESERVED`
  6. lsn 为 0 或超过 `MAX_SAFE_INTEGER` → `corrupt` / `BAD_LSN`
  7. payloadLen 为 0 或超过 16777216 → `corrupt` / `BAD_LENGTH`
  8. `offset + 24 + payloadLen > buf.length` → `truncated` / `SHORT_PAYLOAD`
  9. CRC 不符 → `corrupt` / `BAD_CRC`
  10. 载荷不是合法 UTF-8 JSON、不是普通对象、`op` 不是字符串、`at` 不是非负安全整数、或没有 `data` 键 → `corrupt` / `BAD_JSON`
- `scanFrames(buf)` → `{ frames, endOffset, stop }`：从偏移 0 起连续 `decodeFrame`，`frames` 为成功解出的帧 `{ lsn, op, at, data, offset, bytes }[]`，`endOffset` 为最后一个成功帧的结尾（没有为 0），`stop` 为 `null`（恰好解到文件尾）或第一个失败处的 `{ offset, status, reason, bytes }`。`scanFrames` 不检查 LSN 连续性。

### 3.2 `snapshotStore.js`：快照与数据目录

- 常量：`SNAPSHOT_FILE = 'snapshot.json'`、`WAL_FILE = 'wal.log'`。
- **数据目录规则**：每个公开操作结束后（成功或失败），`dataDir` 里只能有 `wal.log` 和（压缩过以后的）`snapshot.json`，不得残留临时文件或其它文件。
- 快照文件内容为 `JSON.stringify({ schemaVersion: 1, lastLsn, checksum, state })`，`checksum = crc32Hex(JSON.stringify(state))`。
- `readSnapshot(dataDir)`：文件不存在返回 `null`；否则返回 `{ lastLsn, state }`。以下情况抛 `CorruptionError('SNAPSHOT_CORRUPT')`：不是合法 JSON、不是对象、`schemaVersion !== 1`、`lastLsn` 不是非负安全整数、`state` 不是普通对象、`checksum` 不是 8 位小写十六进制字符串。`checksum` 与 `crc32Hex(JSON.stringify(state))` 不符抛 `CorruptionError('SNAPSHOT_CHECKSUM_MISMATCH')`。
- `writeSnapshot(dataDir, { lastLsn, state }, { fsync = true } = {})`：原子写：先写同目录的临时文件 `` `snapshot.json.tmp-${process.pid}-${序号}` ``，`fsync` 为真时 `fs.fsyncSync`，再 `fs.renameSync` 覆盖 `snapshot.json`。`renameSync` 遇到 `EPERM`、`EBUSY`、`EACCES` 时最多重试 10 次（每次间隔约 10 毫秒，可用 `Atomics.wait` 同步等待）。任何失败都先删除临时文件再把错误原样抛出。返回 `undefined`。
- `removeStaleTemps(dataDir)`：删除 `dataDir` 里所有名字以 `snapshot.json.tmp-` 开头的文件，返回删除的个数（目录不存在返回 0）。

### 3.3 `walEngine.js`：WAL 引擎

- `createInitialState()`：返回 0.5 的初始状态（每次一个新对象）。
- `noChange(value)`：返回一个标记对象。reducer 返回它时，表示“本次提交不改任何东西”（见 `commit`）。
- `createWalEngine({ dataDir, clock = systemClock, fsync = true, initialState = createInitialState })` 返回引擎对象：
  - `register(op, reducer)`：登记操作。`op` 须匹配 `/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/` 且不超过 64 字符（否则 `ValidationError`，field `op`）；`reducer` 须为函数（field `reducer`）；同名重复登记抛 `ConflictError('OP_ALREADY_REGISTERED')`；引擎已 `open` 后登记抛 `InvalidStateError('ENGINE_ALREADY_OPEN')`。
  - `async open({ repairTail = true } = {})`：再次调用抛 `InvalidStateError('ENGINE_ALREADY_OPEN')`。恢复步骤见 3.4。返回 `{ lastLsn, snapshotLsn, replayedFrames, skippedFrames, truncatedBytes }`。
  - `isOpen()`。
  - `async commit(op, data)`：未 `open` 或已 `close` 抛 `InvalidStateError('ENGINE_NOT_OPEN')`；`op` 未登记抛 `ValidationError('UNKNOWN_OP')`（field `op`）。在引擎的 FIFO 互斥锁里执行：
    1. `data = JSON.parse(JSON.stringify(data ?? null))`（保证在线执行与重放看到的数据一样）；`at = clock.now()`；`lsn = lastLsn + 1`。
    2. `draft = structuredClone(当前状态)`，调用 `reducer(draft, data, ctx)`，`ctx = { lsn, at, op }`。
    3. reducer 抛错：丢弃 `draft`，不写盘、不消耗 LSN，错误原样抛给调用方。
    4. reducer 返回 `noChange(value)`：丢弃 `draft`，不写盘、不消耗 LSN、不通知订阅者，`commit` 返回 `{ lsn: null, at, value }`。
    5. 否则编码帧 `{ lsn, op, at, data }` 追加到 `wal.log`（`fsync` 为真时 `fs.fsyncSync`）；写盘失败时把 `wal.log` 截回提交前的长度、状态不变、错误原样抛出。写盘成功后才把当前状态换成 `draft`、`lastLsn = lsn`，然后按登记顺序同步调用全部 `onCommit` 监听器（监听器抛错被吞掉，不影响提交），最后返回 `{ lsn, at, value }`（`value` 为 reducer 的返回值）。
  - **reducer 约定**：只能依赖 `(draft, data, ctx)` 计算，同样输入必须得到同样结果（重放要用）；当前时间只能用 `ctx.at`；编号用 `draft.counters`；可以抛 `ChronoMeshError` 的子类拒绝提交。
  - `read(fn)`：同步调用 `fn(当前状态)` 并返回其结果；`fn` 不得修改传入的状态。未 `open` 时也可调用（读到初始状态）。
  - `getState()`：当前状态的深拷贝。
  - `getLastLsn()`：最后一个已提交帧的 LSN（全新目录为 0）。
  - `onCommit(listener)`：每次成功写盘的提交后调用 `listener({ lsn, at, op, data })`，返回取消订阅函数。
  - `async compact()`：未 `open` 抛 `InvalidStateError('ENGINE_NOT_OPEN')`。在同一把互斥锁里：用 `writeSnapshot` 写入 `{ lastLsn, state }`，再把 `wal.log` 截为 0 字节（`fsync` 为真时 fsync）。返回 `{ lastLsn }`。
  - `async close()`：等已排队的提交全部结束后关闭文件句柄；之后 `commit` / `compact` 抛 `InvalidStateError('ENGINE_NOT_OPEN')`，`read` / `getState` 仍可用。重复调用无效果。

**已登记的操作名**（各模块在工厂函数里登记，所以必须在 `open()` 之前创建这些服务）：

| 模块 | 操作 |
| --- | --- |
| `tokenService` | `token.issue`、`token.revoke` |
| `ledgerService` | `tenant.create`、`billing.topup`、`billing.hold`、`billing.settle`、`billing.reverse` |
| `scheduler` | `workflow.create`、`run.submit`、`run.cancel`、`dlq.replay` |
| `leaseManager` | `lease.claim`、`lease.heartbeat`、`lease.complete`、`lease.fail`、`lease.reclaim` |

各操作的 `data` 内容由该模块自定，只要求能按 reducer 约定确定性重放。

### 3.4 `open()` 的恢复规则（唯一规则）

1. `dataDir` 不存在就递归创建；调用 `removeStaleTemps(dataDir)`；`wal.log` 不存在就创建空文件。
2. `readSnapshot`：有快照时状态取快照的 `state`，`snapshotLsn = lastLsn`；没有时状态为 `initialState()`，`snapshotLsn = 0`。快照的错误按 3.2 抛出，WAL 不再读取。
3. 读入整个 `wal.log`，从偏移 0 起逐帧处理，每帧先解码再检查 LSN，**遇到的第一个问题决定结果**：
   - 解码为 `truncated`（`SHORT_HEADER` 或 `SHORT_PAYLOAD`），或解码为 `corrupt`/`BAD_CRC` 且该帧恰好结束在文件末尾（`offset + bytes === 文件长度`）：视为**断电撕裂的尾帧**。`repairTail` 为 `true` 时把 `wal.log` 截断到该帧的 `offset`，`truncatedBytes = 文件长度 - offset`，并结束扫描；为 `false` 时抛 `CorruptionError('WAL_TORN_TAIL')`，`details` 为 `{ offset, reason }`，文件不改动。
   - 其它任何 `corrupt`（不在末尾的 `BAD_CRC`、`BAD_MAGIC`、`BAD_VERSION`、`BAD_FLAGS`、`BAD_RESERVED`、`BAD_LSN`、`BAD_LENGTH`、任何位置的 `BAD_JSON`）：不论 `repairTail`，抛 `CorruptionError('WAL_CORRUPT')`，`details` 为 `{ offset, reason }`。
   - LSN 检查：第一帧的 `lsn` 必须 `<= snapshotLsn + 1`，之后每帧必须等于前一帧 `lsn + 1`；否则抛 `CorruptionError('WAL_LSN_GAP')`，`details` 为 `{ offset, expected, actual }`（第一帧不合格时 `expected` 为 `snapshotLsn + 1`）。
4. `lsn <= snapshotLsn` 的帧跳过不应用（计入 `skippedFrames`）；其余帧按顺序用登记的 reducer 应用（计入 `replayedFrames`，`ctx = { lsn, at, op }` 取帧里的值）。`op` 未登记抛 `CorruptionError('WAL_UNKNOWN_OP')`，reducer 抛错或返回 `noChange` 抛 `CorruptionError('WAL_REPLAY_FAILED')`，`details` 都为 `{ offset, lsn, op }`。重放时不通知 `onCommit` 监听器。
5. 若 WAL 里至少有一帧且所有帧都被跳过（快照写好、WAL 还没清空时断电），把 `wal.log` 截为 0 字节（不计入 `truncatedBytes`）。
6. `lastLsn = max(snapshotLsn, 最后一个合法帧的 lsn)`。任何一步抛错时引擎保持未打开状态。

## 4. 事件（`src/events/eventBus.js`）

- 事件记录：`{ eventId, lsn, at, tenantId, type, runId, nodeId, data }`，`runId`、`nodeId` 没有时为 `null`，`data` 为普通对象。事件保存在 `state.events.items`（按 `eventId` 升序），与产生它的业务变更在**同一个 WAL 提交**里持久化，因此重启和压缩后都在，`eventId` 连续无缺口。
- `EVENT_TYPES`（按此顺序的数组）：`tenant.created`、`token.issued`、`token.revoked`、`billing.topup`、`billing.hold`、`billing.settle`、`billing.reversal`、`workflow.created`、`run.created`、`run.succeeded`、`run.failed`、`run.cancelled`、`node.ready`、`node.leased`、`node.succeeded`、`node.retry_scheduled`、`node.dead_lettered`、`node.lease_expired`、`node.skipped`、`node.cancelled`、`dlq.replayed`。
- `appendEvent(draft, ctx, { tenantId, type, runId = null, nodeId = null, data = {} })`：供 reducer 调用。`type` 不在 `EVENT_TYPES` 里抛 `ValidationError`（field `type`）。`draft.events.lastEventId += 1`，把 `{ eventId: 新值, lsn: ctx.lsn, at: ctx.at, tenantId, type, runId, nodeId, data }` 追加到 `draft.events.items`，返回该事件。
- `createEventBus(engine)` 返回：
  - `subscribe({ tenantId = null, runId = null } = {}, listener)`：之后每次提交新增的事件，按 `eventId` 升序逐个同步调用 `listener(event)`（深拷贝）。`tenantId` / `runId` 不为 `null` 时只投递字段相等的事件。返回取消订阅函数。监听器抛错被吞掉。
  - `list({ tenantId = null, runId = null, afterEventId = 0, limit = 1000 } = {})`：已持久化事件中 `eventId > afterEventId` 且符合过滤条件的，按 `eventId` 升序，最多 `limit` 条（`afterEventId` 为非负安全整数，`limit` 为 1–100000 的整数，否则 `ValidationError`）。
  - `lastEventId()`。

各事件的 `tenantId` 与 `data`：

| type | tenantId | runId / nodeId | data |
| --- | --- | --- | --- |
| `tenant.created` | 新租户 | — | `{ name, maxConcurrentLeases }` |
| `token.issued` | 令牌的租户（sysadmin 为 `'*'`） | — | `{ jti, sub, role, exp }` |
| `token.revoked` | 令牌的租户 | — | `{ jti }` |
| `billing.topup` | 租户 | — | `{ txId, amountMicros }` |
| `billing.hold` | 租户 | `runId` 为冻结的 `runId` | `{ txId, holdId, amountMicros }` |
| `billing.settle` | 租户 | `runId` 为冻结的 `runId` | `{ txId, holdId, actualMicros, refundMicros, extraMicros }` |
| `billing.reversal` | 租户 | — | `{ txId, refTxId }` |
| `workflow.created` | 租户 | — | `{ workflowId, nodeCount }` |
| `run.created` | 租户 | `runId` | `{ workflowId, heldMicros }` |
| `run.succeeded` / `run.failed` / `run.cancelled` | 租户 | `runId` | `{ costMicros }` |
| `node.ready` | 租户 | 两者 | `{}` |
| `node.leased` | 租户 | 两者 | `{ leaseId, workerId, epoch, attempt }` |
| `node.succeeded` | 租户 | 两者 | `{ leaseId, attempt, costMicros }`（本次尝试的费用） |
| `node.retry_scheduled` | 租户 | 两者 | `{ attempt, nextAttemptAt, error, costMicros }` |
| `node.dead_lettered` | 租户 | 两者 | `{ dlqId, attempts, error, costMicros }` |
| `node.lease_expired` | 租户 | 两者 | `{ leaseId, epoch }` |
| `node.skipped` / `node.cancelled` | 租户 | 两者 | `{}` |
| `dlq.replayed` | 租户 | 两者 | `{ dlqId, extraRetries, heldMicros }` |

一次提交里多个事件的顺序在 7.4–7.7 各操作里写明。

## 5. 安全（`src/security/`）

### 5.1 `tokenService.js`：HMAC 令牌

令牌格式：`` `${base64url(headerJson)}.${base64url(payloadJson)}.${base64url(signature)}` ``，base64url 不带 `=` 填充（Node 的 `'base64url'` 编码）。

- `headerJson = JSON.stringify({ alg: 'HS256', typ: 'CMT', kid })`（键顺序如此）。
- `payloadJson = JSON.stringify({ sub, tid, role, jti, iat, exp })`（键顺序如此；`iat`、`exp` 为整数秒）。
- `signature = HMAC-SHA256(Buffer.from(keys[kid], 'utf8'), `${第一段}.${第二段}`)` 的 32 字节原始摘要。

`createTokenService({ engine, keys, activeKid, clock = systemClock })`：`keys` 为普通对象 `{ [kid]: secret }`，至少一个键，`kid` 匹配 `/^[A-Za-z0-9_-]{1,32}$/`，`secret` 为长度至少 16 的字符串（否则 `ValidationError`，field `keys`）；`activeKid` 须是 `keys` 的键（field `activeKid`）。登记 `token.issue`、`token.revoke`。返回：

- `sign(payload, { kid = activeKid } = {})`：同步，按上面的格式对任意 `payload` 对象签名（`JSON.stringify(payload)` 原样作为第二段），返回令牌字符串。`kid` 不在 `keys` 里抛 `ValidationError`（field `kid`）。用于签发和测试构造令牌。
- `async issue({ sub, tenantId, role, ttlSec = 3600 })`：按顺序校验：`role` 在 `ROLES` 里（field `role`）；`sub` 为 1–64 字的非空字符串（去空白，field `sub`）；`role` 为 `sysadmin` 时 `tenantId` 必须是 `'*'`，否则必须是合法 `tenantId`（field `tenantId`）；`ttlSec` 为 1–31536000 的整数（field `ttlSec`）。非 sysadmin 的租户不存在抛 `NotFoundError`。`jti = formatSeqId('tok', ++counters.tok)`，`iat = Math.floor(ctx.at / 1000)`，`exp = iat + ttlSec`，用 `activeKid` 签名。保存 `state.tokens[jti] = { jti, sub, tenantId, role, kid, iat, exp, revokedAt: null }`，发 `token.issued`。返回 `{ token, jti, kid, sub, tenantId, role, iat, exp }`。
- `verify(token)`：同步，返回 principal `{ sub, tenantId, role, jti, iat, exp, kid }`（`tenantId` 取载荷的 `tid`）。按顺序检查，第一条不满足即抛 `AuthenticationError` 并带对应 `code`：
  1. 是字符串，按 `.` 恰好分成 3 段，每段非空且只含 `[A-Za-z0-9_-]` → 否则 `TOKEN_MALFORMED`
  2. 第一段解码后是 JSON 对象，`alg === 'HS256'`、`typ === 'CMT'`、`kid` 为字符串 → 否则 `TOKEN_MALFORMED`（`alg: 'none'` 等都在这一步拒绝）
  3. `kid` 在 `keys` 里 → 否则 `TOKEN_UNKNOWN_KEY`
  4. 第三段解码出的字节长度等于 32，且与重新计算的摘要用 `crypto.timingSafeEqual` 比较相等（先比长度，长度不等不调用 `timingSafeEqual`）→ 否则 `TOKEN_INVALID_SIGNATURE`
  5. 第二段解码后是 JSON 对象，`sub`、`tid`、`jti` 为非空字符串，`role` 在 `ROLES` 里，`iat`、`exp` 为安全整数 → 否则 `TOKEN_MALFORMED`
  6. `Math.floor(clock.now() / 1000) >= exp` → `TOKEN_EXPIRED`（恰好等于 `exp` 的那一秒已过期）
  7. `state.tokens[jti]` 存在且 `revokedAt !== null` → `TOKEN_REVOKED`（`state.tokens` 里没有的 `jti`，只要签名有效就照常通过）
- `async revoke({ jti, tenantId = null })`：`jti` 须为字符串（field `jti`）；`state.tokens[jti]` 不存在，或 `tenantId` 不为 `null` 且与令牌的租户不同，抛 `NotFoundError`；已吊销抛 `ConflictError('TOKEN_ALREADY_REVOKED')`。记 `revokedAt = ctx.at`，发 `token.revoked`，返回 `{ jti, revokedAt }`。吊销随 WAL 持久化，重启后仍然有效。
- `get(jti)`：返回令牌记录，不存在返回 `null`。

### 5.2 `rbac.js`：角色与权限

- `ROLES`：`['sysadmin', 'owner', 'operator', 'viewer', 'worker']`。
- `PERMISSIONS`（按此顺序）：`tenant:admin`、`token:revoke`、`billing:read`、`billing:write`、`workflow:read`、`workflow:write`、`run:read`、`run:submit`、`run:control`、`dlq:read`、`dlq:replay`、`events:read`、`lease:work`。
- `ROLE_PERMISSIONS`（冻结对象，值为按 `PERMISSIONS` 顺序排列的冻结数组）：

| 角色 | 权限 |
| --- | --- |
| `sysadmin` | `tenant:admin`、`token:revoke` |
| `owner` | `token:revoke`、`billing:read`、`billing:write`、`workflow:read`、`workflow:write`、`run:read`、`run:submit`、`run:control`、`dlq:read`、`dlq:replay`、`events:read` |
| `operator` | `billing:read`、`workflow:read`、`workflow:write`、`run:read`、`run:submit`、`run:control`、`dlq:read`、`dlq:replay`、`events:read` |
| `viewer` | `billing:read`、`workflow:read`、`run:read`、`dlq:read`、`events:read` |
| `worker` | `lease:work` |

- `can(role, permission)`：未知角色或权限返回 `false`。
- `authorize(principal, permission, { tenantId } = {})`：
  1. `principal` 为空 → `AuthenticationError('UNAUTHORIZED')`
  2. `permission` 不在 `PERMISSIONS` 里 → `ValidationError`（field `permission`）
  3. `!can(principal.role, permission)` → `AuthorizationError('FORBIDDEN')`，`details` 为 `{ role, permission }`
  4. 给了 `tenantId`（显式写出的租户，如查询参数），`principal.role !== 'sysadmin'` 且 `tenantId !== principal.tenantId` → `AuthorizationError('CROSS_TENANT_FORBIDDEN')`，`details` 为 `{ tenantId }`
  5. 返回生效的租户：非 sysadmin 为 `principal.tenantId`；sysadmin 为给出的 `tenantId`，没给为 `null`。
- `assertTenantResource(principal, resourceTenantId)`：非 sysadmin 且资源的租户不是 `principal.tenantId` 时抛 `NotFoundError`（按不透明 ID 访问别的租户的资源一律当作不存在，不泄露存在性）。
- 列表、事件流一律只返回 `principal.tenantId` 的数据。

### 5.3 `rateLimiter.js`：整数毫令牌桶

- `DEFAULT_RATE_LIMITS`：`{ api: { capacity: 60, refillPerSec: 30 }, submit: { capacity: 10, refillPerSec: 2 } }`。
- `createRateLimiter({ clock = systemClock, limits = DEFAULT_RATE_LIMITS } = {})`：每个桶的 `capacity`、`refillPerSec` 为 1–1000000 的整数（否则 `ValidationError`，field `limits`）。状态只在内存里，不持久化。
- 每个 `(key, bucket)` 一个桶，`key` 通常是租户（sysadmin 为 `'*'`）。桶第一次用到时满：`tokensMilli = capacity * 1000`，`lastMs = clock.now()`。
- 补充（每次 `consume` / `peek` 先算）：`elapsed = max(0, now - lastMs)`，`tokensMilli = min(capacity * 1000, tokensMilli + elapsed * refillPerSec)`，`lastMs = now`。全是整数运算。
- `consume(key, bucket = 'api')`：`bucket` 不在 `limits` 里抛 `ValidationError`（field `bucket`）。补充后若 `tokensMilli >= 1000`，减去 1000 并返回 `{ limit: capacity, remaining: Math.floor(tokensMilli / 1000), retryAfterMs: 0 }`；否则抛 `RateLimitError`，`details` 为 `{ bucket, limit: capacity, remaining: 0, retryAfterMs: Math.ceil((1000 - tokensMilli) / refillPerSec) }`。
- `peek(key, bucket = 'api')`：按同样的补充规则计算但**不保存**，返回 `{ limit, remaining: Math.floor(tokensMilli / 1000), tokensMilli }`。
- `reset()`：清空所有桶。

## 6. 计费（`src/billing/`）

### 6.1 `accounts.js`：科目与复式规则

- 4 类科目：`CLEARING_ACCOUNT = 'SYS:CLEARING'`（资产）、`availableAccount(tid)` = `` `TENANT:${tid}:AVAILABLE` ``（负债）、`heldAccount(tid)` = `` `TENANT:${tid}:HELD` ``（负债）、`REVENUE_ACCOUNT = 'SYS:REVENUE'`（收入）。
- `accountType(accountId)` → `'asset'` / `'liability'` / `'revenue'`；不是这 4 类格式（租户部分按 `tenantId` 规则）抛 `ValidationError`（field `accountId`）。
- `normalBalance(accountId, { debit, credit })`：资产为 `debit - credit`，负债和收入为 `credit - debit`。
- 分录行：`{ accountId, side: 'DEBIT' | 'CREDIT', amount }`，`amount` 为正安全整数。
- `assertBalancedLines(lines)`：至少 2 行，每行合法，借方合计等于贷方合计；否则抛 `ValidationError('LEDGER_UNBALANCED')`（field `lines`）。
- `applyLines(accounts, lines)`：就地把每行金额加到 `accounts[accountId].debit` 或 `.credit`（科目不存在先建 `{ debit: 0, credit: 0 }`），返回 `accounts`。
- `trialBalance(accounts)` → `{ totalDebit, totalCredit, clearingMicros, availableMicros, heldMicros, revenueMicros, balanced }`：`totalDebit` / `totalCredit` 为所有科目发生额合计；后四项为对应科目的 `normalBalance`（`availableMicros`、`heldMicros` 是所有租户之和）；`balanced = totalDebit === totalCredit && clearingMicros === availableMicros + heldMicros + revenueMicros`。
- **守恒公理**：任何时刻 `balance(SYS:CLEARING) === Σ AVAILABLE + Σ HELD + balance(SYS:REVENUE)`，且每个 `AVAILABLE`、`HELD` 余额 `>= 0`。

### 6.2 `ledgerService.js`

记录结构：

- Tenant：`{ tenantId, name, maxConcurrentLeases, createdAt }`
- Tx：`{ txId, tenantId, kind, lines, amountMicros, holdId, runId, refTxId, reversedBy, idempotencyKey, memo, at }`；`kind` 在 `TX_KINDS = ['TOPUP', 'HOLD', 'SETTLE', 'REVERSAL']` 里；`amountMicros` 为借方合计；没有的引用为 `null`；`memo` 默认 `''`。
- Hold：`{ holdId, tenantId, runId, amountMicros, status: 'OPEN' | 'SETTLED', actualMicros, holdTxId, settleTxId, createdAt, settledAt }`（未结算时 `actualMicros`、`settleTxId`、`settledAt` 为 `null`）。

每笔交易：`txId = formatSeqId('tx', ++counters.tx)`，`applyLines` 记入 `state.billing.accounts`，追加到 `state.billing.txs`。分录行按下面写的顺序排列，金额为 0 的行省略。

**draft 函数**（供 `scheduler` / `leaseManager` 的 reducer 在同一提交内调用，参数已校验）：

- `holdOnDraft(draft, ctx, { tenantId, amountMicros, runId = null })`：`AVAILABLE` 余额 `< amountMicros` 抛 `InsufficientFundsError`，`details` 为 `{ tenantId, availableMicros, requiredMicros }`。生成 HOLD 交易 `[DEBIT AVAILABLE, CREDIT HELD]` 与 `OPEN` 冻结（`holdId = formatSeqId('hld', ++counters.hld)`），发 `billing.hold`，返回 `{ hold, tx }`。
- `settleOnDraft(draft, ctx, { holdId, actualMicros })`：冻结须为 `OPEN`（否则 `InvalidStateError('HOLD_NOT_OPEN')`）。设 `H = hold.amountMicros`，`A = actualMicros`。生成 SETTLE 交易，分录依次为：`DEBIT HELD H`；`A > H` 时 `DEBIT AVAILABLE (A - H)`（`AVAILABLE` 不足抛 `InsufficientFundsError`）；`A > 0` 时 `CREDIT REVENUE A`；`H > A` 时 `CREDIT AVAILABLE (H - A)`。冻结置 `SETTLED`、记 `actualMicros`、`settleTxId`、`settledAt = ctx.at`，发 `billing.settle`（`refundMicros = max(0, H - A)`、`extraMicros = max(0, A - H)`），返回 `{ hold, tx }`。

`createLedgerService({ engine })` 登记 5 个操作，返回下面的方法。写方法都是 `async`，在一个提交里完成全部校验与变更。**幂等**：带 `idempotencyKey` 的写方法以 `(租户, 键)` 为准，全部四种写方法共用一个命名空间 `state.billing.idempotency`；下文“指纹”指参与比较的规范化字段。

- `async createTenant({ tenantId, name, maxConcurrentLeases = 4 })`：`tenantId` 合法；`name` 1–100 字（去空白）；`maxConcurrentLeases` 为 1–64 的整数。已存在抛 `ConflictError('TENANT_EXISTS')`。开户：建 `AVAILABLE`、`HELD` 两个科目（`{ debit: 0, credit: 0 }`），发 `tenant.created`，返回 Tenant。
- `getTenant(tenantId)`（不存在抛 `NotFoundError`）、`listTenants()`（按 `tenantId` 升序）。
- `async topUp({ tenantId, amountMicros, idempotencyKey = null, memo = '' })`：`amountMicros` 为正 micros；`memo` 为不超过 200 字的字符串（不去空白）。租户不存在抛 `NotFoundError`。分录 `[DEBIT SYS:CLEARING, CREDIT AVAILABLE]`，发 `billing.topup`，返回 Tx。指纹：`amountMicros`、`memo`。
- `async createHold({ tenantId, amountMicros, runId = null, idempotencyKey = null })`：`amountMicros` 为正 micros；`runId` 为 `null` 或字符串。租户不存在抛 `NotFoundError`；余额不足 402。用 `holdOnDraft`，返回 `{ hold, tx }`。指纹：`amountMicros`、`runId`。
- `async settleHold({ holdId, actualMicros, idempotencyKey = null })`：`actualMicros` 为非负 micros。冻结不存在抛 `NotFoundError`。幂等键的租户为冻结的租户。用 `settleOnDraft`，返回 `{ hold, tx }`。指纹：`holdId`、`actualMicros`。
- `async reverseTx({ txId, tenantId = null, idempotencyKey = null, memo = '' })`：交易不存在，或 `tenantId` 不为 `null` 且与交易的租户不同，抛 `NotFoundError`。只能冲正 `TOPUP` 和 `actualMicros > 0` 的 `SETTLE`，否则 `InvalidStateError('TX_NOT_REVERSIBLE')`；已冲正过（`reversedBy !== null`）抛 `ConflictError('TX_ALREADY_REVERSED')`。生成 `REVERSAL` 交易（`refTxId` 为原交易，原交易记 `reversedBy`，原交易其它字段不变）：
  - 冲正 `TOPUP`：分录与原交易借贷对调 `[DEBIT AVAILABLE, CREDIT SYS:CLEARING]`，`AVAILABLE` 不足抛 `InsufficientFundsError`。
  - 冲正 `SETTLE`：退还收入 `[DEBIT SYS:REVENUE A, CREDIT AVAILABLE A]`（`A` 为该冻结的 `actualMicros`），冻结保持 `SETTLED`。
  - 发 `billing.reversal`，返回新的 Tx。指纹：`txId`、`memo`。
- **写方法的判定顺序**：参数校验 400 → 不存在 404 → 幂等（键已用过且指纹相同：不写任何东西，返回该键当初结果的**当前**记录，`txId` / `holdId` 不变；指纹不同：`ConflictError('IDEMPOTENCY_KEY_REUSED')`）→ 状态 422 → 冲突 409 → 余额 402。
- `getBalance(tenantId)` → `{ tenantId, availableMicros, heldMicros }`（租户不存在抛 `NotFoundError`）。
- `getTransaction(txId)`、`getHold(holdId)`：不存在抛 `NotFoundError`。
- `listTransactions({ tenantId = null, kind = null, limit = 50, cursor = null } = {})` → `{ items, nextCursor }`：按 `txId` 升序；`tenantId` / `kind` 为 `null` 时不过滤（`kind` 须在 `TX_KINDS` 里）；`limit` 为 1–500 的整数；`cursor` 为 `null` 或 `txId`（只取序号更大的）；还有更多时 `nextCursor` 为本页最后一条的 `txId`，否则为 `null`。
- `listHolds({ tenantId = null, status = null } = {})`：按 `holdId` 升序。
- `trialBalance()`：`accounts.trialBalance(state.billing.accounts)`。

并发：所有写操作经引擎互斥锁串行执行，`Promise.all` 并发冻结不会透支。

## 7. DAG 编排（`src/dag/`）

### 7.1 `graph.js`：工作流规格与纯函数

工作流规格 `spec`：

```js
{
  workflowId, name = workflowId, onFailure = 'FAIL_RUN',   // 'FAIL_RUN' | 'SKIP_DOWNSTREAM'
  nodes: [{
    id, deps = [], handler, params = {},
    timeoutMs = 30000, maxRetries = 0,
    backoffBaseMs = 1000, backoffFactor = 2, maxBackoffMs = 60000,
    pricing = { baseMicros: 0, retryMicros: 0, perSecMicros: 0 },
  }],
}
```

`validateWorkflowSpec(spec)` 返回规范化的 `{ workflowId, name, onFailure, nodes, topoOrder }`（`nodes` 保持输入顺序，每个节点补齐全部默认值，`deps` 升序，`pricing` 三项补齐 0）。按下面的顺序校验，第一处错误即抛：

1. `spec` 为普通对象（field `spec`）；`workflowId` 合法；`name` 1–100 字（去空白）；`onFailure` 为两者之一；`nodes` 为 1–100 个元素的数组（field `nodes`）。
2. 按数组顺序逐个节点、按以下字段顺序：节点为普通对象（field `nodes`）；`id` 合法（field `nodeId`）；`handler` 匹配 `/^[a-z][a-z0-9_.-]{0,63}$/`；`deps` 为字符串数组；`params` 为普通对象；`timeoutMs` 1–3600000；`maxRetries` 0–10；`backoffBaseMs` 0–3600000；`backoffFactor` 1–10；`maxBackoffMs` 为 `backoffBaseMs`–86400000（以上均为整数）；`pricing` 为普通对象，三项为非负 micros（field 为 `pricing.baseMicros` 等）。
3. 节点 `id` 重复：`ValidationError('DAG_DUPLICATE_NODE')`，`details` 为 `{ field: 'nodeId', nodeId }`（第二次出现的那个）。
4. 同一节点的 `deps` 有重复：`ValidationError('DAG_DUPLICATE_DEP')`；依赖了不存在的节点：`ValidationError('DAG_UNKNOWN_DEP')`；`details` 均为 `{ field: 'deps', nodeId, dep }`。按节点数组顺序、`deps` 原顺序找第一个。
5. 有环：`topoSort` 抛出的 `DAG_CYCLE`（自依赖也是环）。
6. 参数模板引用检查：`params` 里（深度遍历对象和数组）每个以 `$nodes.` 开头的字符串，第二段（节点 ID）必须是该节点的祖先，否则 `ValidationError('TEMPLATE_INVALID_REF')`，`details` 为 `{ field: 'params', nodeId, ref }`。

纯函数（`nodes` 为带 `id`、`deps` 的节点数组）：

- `topoSort(nodes)`：Kahn 算法，每一步从入度为 0（依赖都已输出）的节点里取 `id` 最小的输出，返回 `id` 数组，结果唯一。有节点无法输出时抛 `ValidationError('DAG_CYCLE')`，`details` 为 `{ field: 'nodes', cycle }`，`cycle` 唯一确定：从剩余节点中 `id` 最小者出发，每步走到它在剩余节点里 `id` 最小的依赖，直到某节点第二次出现；`cycle` 为该节点第一次出现到第二次出现之间的路径（首尾都是它）。例：`a` 依赖 `b`、`b` 依赖 `a` → `['a', 'b', 'a']`；`a` 依赖自己 → `['a', 'a']`。
- `ancestors(nodes, id)`：`id` 的全部传递依赖，升序数组。`descendants(nodes, id)`：全部传递依赖它的节点，升序数组。
- `resolveParams(params, { input, outputs })`：深拷贝 `params`，把每个**整串**为模板引用的字符串换成引用的值（深拷贝），其它字符串原样保留（不做串内插值）：
  - `'$input'` → 整个 `input`；`'$input.<path>'` → `input` 中的值。
  - `'$nodes.<nodeId>'` → `outputs[nodeId]`；`'$nodes.<nodeId>.<path>'` → 其中的值。
  - `<path>` 按 `.` 分段，每段非空；对象按自有属性取值，数组只接受 `/^(0|[1-9]\d*)$/` 下标。
  - 任何一段取不到（不存在、中途遇到非对象、空段、`outputs` 里没有该节点）抛 `ValidationError('TEMPLATE_UNRESOLVED')`，`details` 为 `{ field: 'params', ref }`。
- `billedSeconds(ms)` = `Math.floor((ms + 999) / 1000)`（`ms` 为非负整数）。
- `computeAttemptCost(node, attempt, billedMs)`：`billedSec = billedSeconds(billedMs)`；`attempt === 1` 时为 `baseMicros + billedSec * perSecMicros`，`attempt >= 2` 时为 `retryMicros + billedSec * perSecMicros`。
- `computeNodeMaxCost(node)` = `baseMicros + maxRetries * retryMicros + (1 + maxRetries) * billedSeconds(timeoutMs) * perSecMicros`。
- `computeBackoffMs(node, attempts)` = `Math.min(maxBackoffMs, backoffBaseMs * backoffFactor ** (attempts - 1))`（`attempts >= 1` 为已做的尝试次数，无随机抖动）。

### 7.2 记录结构与状态机

- Workflow：`{ tenantId, workflowId, name, onFailure, nodes, topoOrder, createdAt }`（`nodes` 为规范化节点）。
- Run：`{ runId, tenantId, workflowId, status, onFailure, input, topoOrder, nodes, holdId, holdIds, heldMicros, costMicros, unsettledMicros, idempotencyKey, cancelReason, createdAt, updatedAt, finishedAt }`。`nodes` 为对象 `nodeId -> RunNode`；`holdId` 为当前未结算的冻结（没有为 `null`），`holdIds` 为该运行所有冻结（按创建顺序）；`heldMicros` 为所有冻结金额之和；`costMicros` 为累计实际费用；`unsettledMicros` 为尚未结算的实际费用。
- RunNode：`{ nodeId, deps, handler, params, resolvedParams, timeoutMs, maxRetries, backoffBaseMs, backoffFactor, maxBackoffMs, pricing, status, attempts, leaseEpoch, leaseId, workerId, leaseExpiresAt, nextAttemptAt, output, lastError, costMicros, dlqId, startedAt, finishedAt }`。初始 `attempts = 0`、`leaseEpoch = 0`、`costMicros = 0`，其余引用和时间为 `null`。`lastError` 为 `{ code, message, retryable }` 或 `null`。
- Lease：`{ leaseId, tenantId, runId, nodeId, workerId, epoch, attempt, status, ttlMs, claimedAt, expiresAt, endedAt }`，`status` 在 `LEASE_STATUSES = ['ACTIVE', 'COMPLETED', 'FAILED', 'EXPIRED', 'REVOKED']` 里。
- DlqEntry：`{ dlqId, tenantId, runId, nodeId, attempts, error, status: 'OPEN' | 'REPLAYED', createdAt, replayedAt }`。
- `RUN_STATUSES = ['RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED']`。运行建立即为 `RUNNING`；允许的流转只有 `RUNNING → SUCCEEDED | FAILED | CANCELLED` 和死信重放的 `FAILED → RUNNING`。
- `NODE_STATUSES = ['WAITING', 'READY', 'LEASED', 'RETRY_WAIT', 'SUCCEEDED', 'DEAD_LETTERED', 'SKIPPED', 'CANCELLED']`。终态为 `SUCCEEDED`、`DEAD_LETTERED`、`SKIPPED`、`CANCELLED`。

### 7.3 公共处理步骤（reducer 内部，均用 `ctx.at` 作当前时间）

- **就绪**（节点的依赖全部 `SUCCEEDED` 时，或根节点在提交运行时）：用 `resolveParams(node.params, { input: run.input, outputs: 各祖先的 output })` 算出 `resolvedParams`，成功则置 `READY` 并发 `node.ready`；抛 `TEMPLATE_UNRESOLVED` 则按“死信”处理，`error = { code: 'TEMPLATE_UNRESOLVED', message, retryable: false }`，费用 0。
- **尝试计费**：一次尝试结束（完成、失败、租约过期）时，`billedMs = min(结束时刻 - lease.claimedAt, node.timeoutMs)`，其中过期的结束时刻取 `lease.expiresAt`；费用 `computeAttemptCost(node, lease.attempt, billedMs)` 加到 `node.costMicros`、`run.costMicros`、`run.unsettledMicros`。被取消的进行中尝试不计费。
- **失败去向**：尝试失败后，若 `error.retryable` 为真、`node.attempts <= node.maxRetries`，且运行未处于“FAIL_RUN 失败中”（运行 `onFailure` 为 `FAIL_RUN` 且已有 `DEAD_LETTERED` 节点），则置 `RETRY_WAIT`，`nextAttemptAt = ctx.at + computeBackoffMs(node, node.attempts)`，发 `node.retry_scheduled`；否则进死信。
- **死信**：新建 DlqEntry（`dlqId = formatSeqId('dlq', ++counters.dlq)`，`OPEN`），节点置 `DEAD_LETTERED`、记 `dlqId`、`lastError`、`finishedAt`，发 `node.dead_lettered`，然后按 `onFailure` 级联：
  - `FAIL_RUN`：该运行所有 `WAITING`、`READY`、`RETRY_WAIT` 节点置 `SKIPPED`（按 `topoOrder` 依次发 `node.skipped`）。`LEASED` 节点继续，它们之后的完成照常接受，失败一律直接进死信。
  - `SKIP_DOWNSTREAM`：只把该节点的传递后继中 `WAITING`、`READY`、`RETRY_WAIT` 的置 `SKIPPED`（按 `topoOrder`），其它分支照常执行。
- **结束检查**（每次节点状态变化后）：运行为 `RUNNING` 且所有节点都是终态时结束：全部 `SUCCEEDED` → `SUCCEEDED`，否则 → `FAILED`；记 `finishedAt`，发 `run.succeeded` / `run.failed`；然后若 `holdId` 不为 `null`，用 `settleOnDraft(holdId, run.unsettledMicros)` 结算（发 `billing.settle`），`unsettledMicros = 0`、`holdId = null`。

### 7.4 `scheduler.js`：工作流、运行与死信

`createScheduler({ engine })` 登记 4 个操作，返回：

- `async createWorkflow(tenantId, spec)`：`tenantId` 合法 → `validateWorkflowSpec(spec)` → 租户不存在 `NotFoundError` → 同租户同 `workflowId` 已存在 `ConflictError('WORKFLOW_EXISTS')`。发 `workflow.created`，返回 Workflow。
- `getWorkflow(tenantId, workflowId)`（不存在抛 `NotFoundError`）、`listWorkflows(tenantId)`（按 `workflowId` 升序）。
- `async submitRun({ tenantId, workflowId, input = {}, idempotencyKey = null })`：`input` 为普通对象（field `input`）。工作流不存在抛 `NotFoundError`。幂等（`state.dag.runIdempotency`，指纹为 `workflowId`、`input`）：同指纹返回原运行的当前记录、不写任何东西，异指纹 `ConflictError('IDEMPOTENCY_KEY_REUSED')`。然后在一个提交里：
  1. 新建运行（`runId = formatSeqId('run', ++counters.run)`，`RUNNING`，节点全部 `WAITING`，复制工作流的节点定义），发 `run.created`（`heldMicros` 为下一步的冻结额）。
  2. 冻结额 `= Σ computeNodeMaxCost(节点)`；大于 0 时 `holdOnDraft`（不足抛 402，整个提交不生效、不消耗编号），记入 `holdId`、`holdIds`、`heldMicros`；为 0 时不冻结。
  3. 按 `topoOrder` 让无依赖的节点就绪（7.3），然后做结束检查。
  返回运行记录。
- `getRun(tenantId, runId)`：`tenantId` 为 `null` 时不限租户；不存在或租户不同抛 `NotFoundError`。
- `listRuns({ tenantId = null, status = null, workflowId = null, limit = 50, cursor = null } = {})` → `{ items, nextCursor }`，按 `runId` 升序，分页规则同 `listTransactions`。
- `async cancelRun({ tenantId, runId, reason = '' })`：运行不存在 / 租户不同 `NotFoundError`；不是 `RUNNING` 抛 `InvalidStateError('RUN_NOT_RUNNING')`。所有非终态节点按 `topoOrder` 置 `CANCELLED`（发 `node.cancelled`），其中 `LEASED` 节点的租约置 `REVOKED`、记 `endedAt`；运行置 `CANCELLED`、记 `cancelReason`、`finishedAt`，发 `run.cancelled`；有未结算冻结则按 `unsettledMicros` 结算。返回运行记录。
- `listDlq({ tenantId = null, status = null } = {})`：按 `dlqId` 升序。
- `async replayDlq({ tenantId, dlqId, extraRetries = 1, overrideParams = null })`：`extraRetries` 为 0–10 的整数；`overrideParams` 为 `null` 或普通对象。条目不存在 / 租户不同 `NotFoundError`；条目不是 `OPEN` 抛 `InvalidStateError('DLQ_NOT_OPEN')`；运行不是 `FAILED` 抛 `InvalidStateError('RUN_NOT_FAILED')`。在一个提交里：
  1. 受影响节点 = 死信节点 ∪ 所有 `SKIPPED` 且不是**其它** `DEAD_LETTERED` 节点后继的节点。
  2. 重置：死信节点 `params = overrideParams ?? 原 params`、`maxRetries = extraRetries`；所有受影响节点 `attempts = 0`、`output`、`lastError`、`dlqId`、`nextAttemptAt`、`leaseId`、`workerId`、`leaseExpiresAt`、`finishedAt` 置 `null`（`leaseEpoch` 不重置，`costMicros` 保留累计）。依赖全部 `SUCCEEDED` 的受影响节点要就绪：参数模板解析失败时整个重放抛 `ValidationError('TEMPLATE_UNRESOLVED')`，不做任何改动；其余置 `WAITING`。
  3. 新冻结额 = 受影响节点（按重置后的定义）的 `computeNodeMaxCost` 之和；大于 0 时 `holdOnDraft`（不足 402，整个重放不生效）。
  4. 条目置 `REPLAYED`、记 `replayedAt`；运行置 `RUNNING`、`finishedAt = null`。
  5. 事件顺序：`dlq.replayed` → `billing.hold`（若有）→ 按 `topoOrder` 对置为 `READY` 的节点发 `node.ready`。
  返回运行记录。

### 7.5 `leaseManager.js`：租约与 fencing

`createLeaseManager({ engine, maxConcurrentWorkers = 16, defaultLeaseTtlMs = 10000 })`（`maxConcurrentWorkers` 1–1024，`defaultLeaseTtlMs` 1000–600000）登记 5 个操作，返回：

- `async claim({ tenantId, workerId, leaseTtlMs = defaultLeaseTtlMs })`：`leaseTtlMs` 为 1000–600000 的整数。租户不存在 `NotFoundError`。在一个提交里：
  1. **回收过期租约**（所有租户）：`ACTIVE` 且 `expiresAt <= ctx.at` 的租约按 `leaseId` 升序逐个：置 `EXPIRED`、记 `endedAt`，发 `node.lease_expired`，按 7.3 计费，错误为 `{ code: 'LEASE_EXPIRED', message, retryable: true }`，走“失败去向”，再做结束检查。
  2. **容量**：本租户 `ACTIVE` 租约数 `>= tenant.maxConcurrentLeases`，或全局 `ACTIVE` 租约数 `>= maxConcurrentWorkers`，则不领取。
  3. **候选**：本租户 `RUNNING` 运行里 `READY` 的节点，以及 `nextAttemptAt <= ctx.at` 的 `RETRY_WAIT` 节点；按 `(run.createdAt, runId, nodeId)` 升序取第一个。
  4. 领取：`node.attempts += 1`、`node.leaseEpoch += 1`，新建 `ACTIVE` 租约（`leaseId = formatSeqId('lse', ++counters.lse)`，`epoch = node.leaseEpoch`，`attempt = node.attempts`，`ttlMs = leaseTtlMs`，`claimedAt = ctx.at`，`expiresAt = ctx.at + leaseTtlMs`），节点置 `LEASED` 并记 `leaseId`、`workerId`、`leaseExpiresAt`、`nextAttemptAt = null`，首次尝试时记 `startedAt`；发 `node.leased`。
  5. 返回 `{ lease, task }`，`task = { leaseId, runId, nodeId, handler, params: resolvedParams, attempt, epoch, timeoutMs }`；没有可领的返回 `null`。既没回收也没领取时用 `noChange(null)`，不写 WAL。
- 下面三个写回方法的公共校验（按顺序）：`workerId` 合法、`epoch` 为正整数（400）→ 租约不存在或租户不同 `NotFoundError` → **fencing**，不满足抛 `LeaseConflictError('LEASE_FENCING_MISMATCH')`，`details` 为 `{ leaseId, reason }`，`reason` 按以下顺序取第一个：`lease.status !== 'ACTIVE'` → `'STATUS'`；`workerId` 不同 → `'WORKER'`；`epoch !== lease.epoch` 或 `epoch !== node.leaseEpoch` → `'EPOCH'`；`lease.expiresAt <= ctx.at` → `'EXPIRED'`。fencing 失败不改任何状态、不写 WAL（旧 Worker 的迟到写回因此无法污染状态）。
- `async heartbeat({ tenantId, leaseId, workerId, epoch })`：`expiresAt = ctx.at + lease.ttlMs`，同步更新 `node.leaseExpiresAt`，返回租约。
- `async complete({ tenantId, leaseId, workerId, epoch, output = null })`：租约置 `COMPLETED`、记 `endedAt`；计费；节点置 `SUCCEEDED`、记 `output`（`undefined` 按 `null`）、`finishedAt`；发 `node.succeeded`；按 `topoOrder` 找依赖已全部 `SUCCEEDED` 的 `WAITING` 后继逐个就绪（就绪失败进死信并立即级联，已被级联置为 `SKIPPED` 的不再处理）；最后结束检查。返回租约。
- `async fail({ tenantId, leaseId, workerId, epoch, error })`：`error` 为普通对象，`code` 匹配 `/^[A-Z][A-Z0-9_]{0,63}$/`，`message` 为不超过 500 字的字符串（默认 `''`），`retryable` 为布尔（默认 `true`）（field `error`）。租约置 `FAILED`、记 `endedAt`；计费；节点记 `lastError`，走“失败去向”；结束检查。返回租约。
- `async reclaimExpired()`：只做 `claim` 的第 1 步，返回被回收的 `leaseId` 升序数组（没有时 `noChange([])`）。
- `getLease(tenantId, leaseId)`（`tenantId` 为 `null` 时不限租户；不存在或租户不同抛 `NotFoundError`）、`listLeases({ tenantId = null, status = null } = {})`（按 `leaseId` 升序）。

事件顺序汇总：
- `submitRun`：`run.created` → `billing.hold` → 各根节点 `node.ready` 或（`node.dead_lettered` → 级联 `node.skipped`）→ 结束时 `run.failed` → `billing.settle`。
- `claim`：每个过期租约 `node.lease_expired` →（`node.retry_scheduled` 或 `node.dead_lettered` → `node.skipped`…）→ 可能的 `run.*` → `billing.settle`；最后 `node.leased`。
- `complete`：`node.succeeded` → 新就绪的 `node.ready` / 死信与级联 → `run.*` → `billing.settle`。
- `fail`：`node.retry_scheduled` 或（`node.dead_lettered` → `node.skipped`…）→ `run.*` → `billing.settle`。
- `cancelRun`：`node.cancelled`… → `run.cancelled` → `billing.settle`。

### 7.6 `workerPool.js`：异步并发执行

`createWorkerPool({ client, handlers, workerId, concurrency = 1, pollIntervalMs = 100, timers = systemTimers })`：`workerId` 合法；`concurrency` 1–64；`pollIntervalMs` 1–60000；`handlers` 为普通对象，值都是函数（field `handlers`）。

- `client` 接口（由 `app.workerClient(tenantId)` 或测试提供，都返回 Promise）：`claim({ workerId })` → `{ lease, task } | null`；`heartbeat({ leaseId, workerId, epoch })`；`complete({ leaseId, workerId, epoch, output })`；`fail({ leaseId, workerId, epoch, error })`。
- 执行一个任务：
  1. 建 `AbortController`；`timers.setTimeout(超时, task.timeoutMs)`；每隔 `Math.max(1, Math.floor(lease.ttlMs / 3))` 毫秒用 `timers.setTimeout` 发一次 `heartbeat`。
  2. 调用 `handlers[task.handler](task.params, { signal, attempt, runId, nodeId, leaseId })`，与中止竞争。
  3. 结果：正常返回 → `complete`（`output` 为返回值，`undefined` 按 `null`）；超时 → 中止 `signal` 并**立即** `fail`，`error = { code: 'TIMEOUT', message, retryable: true }`（不等 handler 结束）；handler 抛错 → `fail`，`code` 为错误的 `code`（是匹配 `/^[A-Z][A-Z0-9_]{0,63}$/` 的字符串时）否则 `'HANDLER_ERROR'`，`message` 为 `String(err?.message ?? err)` 前 500 字，`retryable = err?.retryable !== false`；没有该 handler → `fail`，`{ code: 'UNKNOWN_HANDLER', message, retryable: false }`。
  4. 心跳被拒（任何错误）→ 中止 `signal`，不再上报，计为 `lost`。`complete` / `fail` 被拒 → 计为 `lost`。
  5. 结束后清掉该任务的超时和心跳定时器。
- `async runUntilIdle()`：只要在途数 `< concurrency` 就 `claim`；拿到任务就并发执行；`claim` 返回 `null` 时若无在途任务则结束，否则等任一在途任务结束后再试。返回 `stats()`。`claim` 抛错时等在途任务结束后 reject 该错误。
- `start()`：持续运行：同上，但 `claim` 返回 `null` 时用 `timers.setTimeout` 等 `pollIntervalMs` 再试；`claim` 抛错也等 `pollIntervalMs` 再试。重复调用无效果。
- `async stop({ graceful = true } = {})`：停止领取；`graceful` 为真时等在途任务执行并上报完；为假时中止所有在途任务（不上报，租约留待过期回收）。清掉所有定时器，返回 `stats()`。
- `stats()` → `{ inFlight, maxInFlight, claimed, completed, failed, lost }`（`completed` / `failed` 为被接受的上报次数）。

## 8. 运维（`src/ops/integrity.js`）

- `INTEGRITY_CODES`：`['LEDGER_UNBALANCED', 'NEGATIVE_BALANCE', 'HOLD_MISMATCH', 'LEASE_INCONSISTENT', 'EVENT_SEQUENCE_GAP', 'WAL_LSN_MISMATCH']`。
- `verifySystemIntegrity(state, { lastLsn = null, now = null } = {})`：纯函数，不改 `state`。返回 `{ ok, checkedAt: now, issues, trialBalance }`，`issues` 为 `{ code, message, details }[]`（`message` 不属于契约），`ok = issues.length === 0`，`trialBalance = accounts.trialBalance(state.billing.accounts)`。按下面的顺序检查、逐条追加：
  1. `LEDGER_UNBALANCED`：(a) 按 `txId` 顺序，每笔借贷合计不等的交易 → `{ txId }`；(b) 用全部交易的分录重新累计各科目发生额，与 `state.billing.accounts` 不同的科目（两边科目的并集，缺的按 0）按 `accountId` 升序 → `{ accountId }`；(c) 守恒公理不成立 → `{ clearingMicros, availableMicros, heldMicros, revenueMicros }`。
  2. `NEGATIVE_BALANCE`：`normalBalance < 0` 的科目按 `accountId` 升序 → `{ accountId, balance }`。
  3. `HOLD_MISMATCH`：对每个租户（`state.tenants` 与持有 `HELD` 科目或冻结的租户的并集，升序），`HELD` 余额不等于该租户 `OPEN` 冻结金额之和 → `{ tenantId, heldMicros, openHoldsMicros }`。
  4. `LEASE_INCONSISTENT`：(a) 按 `leaseId` 升序，`ACTIVE` 租约的节点不存在、不是 `LEASED`、`node.leaseId !== leaseId` 或 `node.leaseEpoch !== lease.epoch` → `{ leaseId, runId, nodeId }`；(b) 按 `(runId, nodeId)` 升序，`LEASED` 节点的 `leaseId` 不指向一个 `ACTIVE` 租约 → `{ leaseId: node.leaseId, runId, nodeId }`。
  5. `EVENT_SEQUENCE_GAP`：第一个 `items[i].eventId !== i + 1` 的位置 → `{ index: i, expected: i + 1, actual }`（只报一条）；没有这种位置但 `lastEventId !== items.length` → `{ index: null, expected: items.length, actual: lastEventId }`。
  6. `WAL_LSN_MISMATCH`：仅在给了 `lastLsn` 时检查。按事件顺序找第一个 `lsn > lastLsn` 或 `lsn` 小于前一事件 `lsn` 的事件 → `{ eventId, lsn, lastLsn }`（只报一条）。

## 9. HTTP（`src/http/`）

### 9.1 `router.js`

- `BODY_LIMIT_BYTES = 1048576`（1 MiB）。
- `createRouter()` → `{ add(method, pattern, handler, meta = {}), match(method, pathname) }`。`pattern` 形如 `/v1/runs/:runId/cancel`，`:name` 段匹配一个非空、不含 `/` 的段，用 `decodeURIComponent` 解码（解码失败视为不匹配）。路径严格匹配（末尾多 `/` 不匹配）。`match` 返回：
  - `{ status: 'ok', route: { method, pattern, handler, meta }, params }`
  - `{ status: 'not_found' }`：没有任何路由的路径匹配
  - `{ status: 'method_not_allowed', allow }`：路径匹配但方法不对，`allow` 为该路径允许的方法，升序数组
- `readJsonBody(req, { limit = BODY_LIMIT_BYTES } = {})` → Promise<普通对象>：`content-length` 头大于 `limit`，或实际读到的字节超过 `limit`，抛 `PayloadTooLargeError`；空体返回 `{}`；不是合法 JSON 或不是普通对象抛 `ValidationError('INVALID_JSON')`（field `body`）。
- `sendJson(res, status, body, headers = {})`：`content-type: application/json; charset=utf-8`，写 `JSON.stringify(body)`。
- `sendError(res, err, headers = {})`：`ChronoMeshError` 用它的 `status`，响应体 `{ error: { code, message, details } }`；其它错误一律 500，`{ error: { code: 'INTERNAL_ERROR', message: 'internal error', details: null } }`。`RateLimitError` 另加头 `retry-after: Math.max(1, Math.ceil(retryAfterMs / 1000))`、`x-ratelimit-limit`、`x-ratelimit-remaining: 0`。

### 9.2 `sse.js`

- `parseLastEventId(headerValue, queryValue)`：`headerValue`（`last-event-id` 请求头）不为 `undefined` 时只用它，否则用 `queryValue`（`?lastEventId=`）；都没有返回 `null`；值不匹配 `/^(0|[1-9]\d*)$/` 或不是安全整数抛 `ValidationError('INVALID_LAST_EVENT_ID')`（field `lastEventId`）；否则返回整数。
- `formatSseEvent(event)` → `` `id: ${eventId}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n` ``。
- `createSseHub({ eventBus, timers = systemTimers, heartbeatMs = 15000 })` → `{ open(res, { tenantId, runId = null, lastEventId = null, headers = {} }), close(), size() }`：
  - `open`：写状态 200 与头 `content-type: text/event-stream; charset=utf-8`、`cache-control: no-cache`、`connection: keep-alive`（加上 `headers`），立即写 `: connected\n\n`。先订阅实时事件（先缓存），再在 `lastEventId !== null` 时回放所有 `eventId > lastEventId` 的已持久化事件，然后输出缓存；全程记 `lastSentId`，只写 `eventId > lastSentId` 的事件，因此回放与实时交界处不重不漏。只投递 `tenantId` 相同（且给了 `runId` 时 `runId` 相同）的事件。每 `heartbeatMs` 写一次 `: ping\n\n`。连接关闭时取消订阅并清定时器。
  - `close()`：结束（`res.end()`）所有连接、取消订阅、清定时器。`size()`：当前连接数。

### 9.3 `server.js`

`createHttpServer(app, { bodyLimitBytes = BODY_LIMIT_BYTES, sseHeartbeatMs = 15000 } = {})` → `{ server, listen(port = 0, host = '127.0.0.1'), close() }`：`server` 为 `http.Server`；`listen` resolve `{ port, url }`（`url` 为 `` `http://${host}:${port}` ``）；`close()` 先关闭全部 SSE 连接，再关闭服务器和所有连接（`closeAllConnections`），resolve 后不留任何句柄；不关闭 `app`。

每个请求按顺序处理：

1. 路由匹配：没有路径匹配 → 404 `ROUTE_NOT_FOUND`；方法不对 → 405，头 `allow` 为允许的方法用 `, ` 连接（如 `GET, POST`），体 `{ error: { code: 'METHOD_NOT_ALLOWED', message, details: { allow } } }`。
2. 公共路由（只有 `GET /v1/health`）跳过 3–5。
3. 认证：`authorization` 头缺失 → 401 `UNAUTHORIZED`；不是 `Bearer <token>` 形式 → 401 `TOKEN_MALFORMED`；否则 `app.authenticate(token)`。
4. 授权：`authorize(principal, 路由权限, { tenantId: 查询参数 tenantId })`（没给查询参数就不传），403 `FORBIDDEN` / `CROSS_TENANT_FORBIDDEN`。请求体里的 `tenantId` 字段对租户路由一律忽略，租户只来自令牌。
5. 限流：`app.limiter.consume(principal.tenantId, 'api')`，429 时按 9.1 带头。`POST /v1/runs` 在 `api` 之后再 `consume(principal.tenantId, 'submit')`（`api` 已扣的不退）。通过后，本请求此后的所有响应（含后续 4xx）都带 `x-ratelimit-limit`、`x-ratelimit-remaining`（取 `api` 桶的结果）。
6. POST 读请求体（413，然后 400 `INVALID_JSON`）。
7. 交给业务方法：参数 400 → 不存在 404 → 409 / 422 / 402（按第 6、7 节）。
8. 查询参数 `limit` 须匹配 `/^\d+$/` 且在 1–500（否则 400，field `limit`）；`status`、`kind` 不合法也 400。

成功响应：标 201 的为新建，其余 200。路由表（权限为空的是公共路由）：

| 方法与路径 | 权限 | 请求 | 响应 |
| --- | --- | --- | --- |
| `GET /v1/health` | — | — | 200 `{ ok: true, lastLsn, lastEventId }` |
| `POST /v1/admin/tenants` | `tenant:admin` | `{ tenantId, name, maxConcurrentLeases? }` | 201 Tenant |
| `POST /v1/admin/tokens` | `tenant:admin` | `{ sub, tenantId, role, ttlSec? }` | 201 `issue` 的结果 |
| `POST /v1/admin/compact` | `tenant:admin` | — | 200 `{ lastLsn }` |
| `GET /v1/admin/verify` | `tenant:admin` | — | 200 完整性报告 |
| `POST /v1/tokens/revoke` | `token:revoke` | `{ jti }` | 200 `{ jti, revokedAt }`（owner 只能吊销本租户的，别的租户 404；sysadmin 不限） |
| `POST /v1/billing/topup` | `billing:write` | `{ amountMicros, idempotencyKey?, memo? }` | 201 Tx |
| `GET /v1/billing/balance` | `billing:read` | — | 200 `{ tenantId, availableMicros, heldMicros }` |
| `GET /v1/billing/ledger` | `billing:read` | 查询 `kind`、`limit`、`cursor` | 200 `{ items, nextCursor }`（本租户） |
| `POST /v1/billing/tx/:txId/reverse` | `billing:write` | `{ idempotencyKey?, memo? }` | 201 Tx（别的租户的交易 404） |
| `POST /v1/workflows` | `workflow:write` | 工作流规格 | 201 Workflow |
| `GET /v1/workflows` | `workflow:read` | — | 200 `{ items }` |
| `GET /v1/workflows/:workflowId` | `workflow:read` | — | 200 Workflow |
| `POST /v1/runs` | `run:submit` | `{ workflowId, input?, idempotencyKey? }` | 201 Run |
| `GET /v1/runs` | `run:read` | 查询 `status`、`workflowId`、`limit`、`cursor` | 200 `{ items, nextCursor }` |
| `GET /v1/runs/:runId` | `run:read` | — | 200 Run |
| `POST /v1/runs/:runId/cancel` | `run:control` | `{ reason? }` | 200 Run |
| `GET /v1/dlq` | `dlq:read` | 查询 `status` | 200 `{ items }` |
| `POST /v1/dlq/:dlqId/replay` | `dlq:replay` | `{ extraRetries?, overrideParams? }` | 200 Run |
| `POST /v1/leases/claim` | `lease:work` | `{ workerId, leaseTtlMs? }` | 200 `{ lease, task }`，没有可领的为 `{ lease: null, task: null }` |
| `POST /v1/leases/:leaseId/heartbeat` | `lease:work` | `{ workerId, epoch }` | 200 Lease |
| `POST /v1/leases/:leaseId/complete` | `lease:work` | `{ workerId, epoch, output? }` | 200 Lease |
| `POST /v1/leases/:leaseId/fail` | `lease:work` | `{ workerId, epoch, error }` | 200 Lease |
| `GET /v1/events/stream` | `events:read` | 头 `Last-Event-ID`，查询 `lastEventId`、`runId` | SSE（9.2），`lastEventId` 非法 400 |

## 10. 应用与命令行

### 10.1 `src/app.js`

`async createChronoMeshApp({ dataDir, masterKeys, activeKid, clock = systemClock, timers = systemTimers, defaults = {} })`：`dataDir` 为非空字符串（field `dataDir`）；`masterKeys`、`activeKid` 按 5.1。`defaults` 可含 `leaseTtlMs`（10000）、`maxConcurrentWorkers`（16）、`rateLimits`（`DEFAULT_RATE_LIMITS`）、`repairTail`（`true`）、`fsync`（`true`）。依次创建引擎、令牌服务、记账服务、调度器、租约管理器，`open({ repairTail })`，再创建事件总线和限流器。恢复失败时 reject 该 `CorruptionError`。返回：

- `dataDir`（`path.resolve` 后）、`clock`、`timers`、`engine`、`events`（事件总线）、`tokens`、`ledger`、`scheduler`、`leases`、`limiter`
- `authenticate(token)` → `tokens.verify(token)`
- `workerClient(tenantId, { leaseTtlMs } = {})` → 7.6 的 `client`，把 `tenantId` 绑定到 `leases` 的各方法上
- `verify()` → `verifySystemIntegrity(engine.getState(), { lastLsn: engine.getLastLsn(), now: clock.now() })`
- `async compact()` → `engine.compact()`
- `async close()` → `engine.close()`

### 10.2 `src/cli/main.js`

`async runCli(argv, { dataDir, masterKeys, activeKid, clock = systemClock, stdout, stderr })` → 退出码。`bin/chronomesh.js` 从环境变量 `CHRONOMESH_DATA_DIR`、`CHRONOMESH_KEYS`（`kid=secret,kid2=secret2`）、`CHRONOMESH_ACTIVE_KID` 取值后调用它。

- 选项只有 `--名字 值` 一种写法，可以出现在任何位置；全局选项：`--data-dir <dir>`（覆盖 `dataDir`）、`--token <token>`、`--json`（无值）。同一选项重复时后者生效。
- **退出码**：`0` 成功；`1` 业务或鉴权错误（任何 `ChronoMeshError`，含数据损坏）以及 `audit verify` 发现问题；`2` 用法错误。
- **用法错误（退出码 2）**：没有命令、未知命令或子命令、未知选项、选项缺值、位置参数个数不对、数字参数不匹配 `/^\d+$/`、`--input` 不是 JSON 对象、`--file` 读不到或不是 JSON、没有 `dataDir`、`masterKeys` 为空。stderr 输出以 `usage:` 开头的一行，不打开数据目录。
- **错误输出（退出码 1）**：stderr 一行 `` `error: ${code}: ${message}` ``，stdout 不输出。
- 需要令牌的命令：没给 `--token` 抛 `AuthenticationError('UNAUTHORIZED')`；令牌校验与权限同 HTTP 第 3、4 步（不限流）。本地管理命令（下表标“本地”的）不需要令牌：持有主密钥的本机操作者就是管理员。
- `--json` 时成功结果以 `JSON.stringify(结果) + '\n'` 写到 stdout；否则按下表的文本（每行以 `\n` 结尾，`\t` 为制表符）。
- 每次运行结束前关闭应用。

| 命令 | 权限 | `--json` 结果 | 文本输出 |
| --- | --- | --- | --- |
| `tenant create <tenantId> --name <name> [--max-leases <n>]` | 本地 | Tenant | `tenant <tenantId> created` |
| `tenant list` | 本地 | Tenant[] | 每个 `<tenantId>\t<name>\t<maxConcurrentLeases>`；没有时 `no tenants` |
| `token issue --sub <sub> --tenant <tenantId 或 *> --role <role> [--ttl <sec>]` | 本地 | `issue` 的结果 | 令牌字符串 |
| `token revoke <jti>` | `token:revoke` | `{ jti, revokedAt }` | `revoked <jti>` |
| `billing topup <amountMicros> [--key <k>] [--memo <m>]` | `billing:write` | Tx | `<txId> topup <amountMicros>` |
| `billing balance` | `billing:read` | 余额对象 | `available <availableMicros> held <heldMicros>` |
| `billing ledger [--limit <n>] [--cursor <txId>]` | `billing:read` | `{ items, nextCursor }` | 每笔 `<txId>\t<kind>\t<amountMicros>` |
| `billing reverse <txId> [--key <k>]` | `billing:write` | Tx | `<新txId> reverses <txId>` |
| `workflow create --file <path>` | `workflow:write` | Workflow | `workflow <workflowId> created (<节点数> nodes)` |
| `workflow list` | `workflow:read` | Workflow[] | 每个 `<workflowId>\t<节点数>` |
| `run submit <workflowId> [--input <json>] [--key <k>]` | `run:submit` | Run | `<runId> <status>` |
| `run list [--status <s>]` | `run:read` | `{ items, nextCursor }` | 每个 `<runId>\t<workflowId>\t<status>` |
| `run show <runId>` | `run:read` | Run | 首行 `<runId> <workflowId> <status> cost=<costMicros>`，然后按 `topoOrder` 每节点 `  <nodeId>\t<status>\tattempts=<attempts>` |
| `run cancel <runId> [--reason <r>]` | `run:control` | Run | `<runId> CANCELLED` |
| `dlq list` | `dlq:read` | DlqEntry[] | 每条 `<dlqId>\t<runId>\t<nodeId>\t<status>` |
| `dlq replay <dlqId> [--extra-retries <n>]` | `dlq:replay` | Run | `<runId> <status>` |
| `storage compact` | 本地 | `{ lastLsn }` | `compacted at lsn <lastLsn>` |
| `audit verify` | 本地 | 完整性报告 | 没问题 `integrity ok`；有问题每条 `<code>\t<message>`，退出码 1 |

列表类命令的租户都取令牌的租户。
