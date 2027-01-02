# 模块之间的约定

这里写的文件、导出、参数和返回值是固定的，别的部分和现场的工具都照着用。每个模块只依赖这里写的约定，不依赖邻居的内部做法。没写在这里的内部函数可以随意调整。

`now` 一律是返回 UTC 毫秒的函数，`report(event, details)` 是可省略的记事函数，没有返回值。

## 对外

I1 `openNotebook({id, disk, link, now?, sleep?, limits?, report?})`（`src/notebook/notebook.js`）返回一台笔记本：

| 方法 | 作用 |
| --- | --- |
| `startVisit(well)` | 开始一次巡井，返回 `visit` |
| `record({well, measure, value, note?, quality?, takenAt?, visit?})` | 记录读数，返回编号 |
| `amend(reading, {value?, note?, quality?, visit?})` | 修改，至少一个字段 |
| `withdraw(reading, {visit?})` | 撤回 |
| `readings({withdrawn?})`、`reading(id)` | 读数，形如 `{id, well, takenAt, measure, by, value, note, quality, withdrawn}`，按编号排序 |
| `sync()` | 与中枢交换一次，返回 `{ok, reason, received, delivered}` 的 Promise。线路问题不抛错，`reason` 是错误码 |
| `status()` | `{id, waiting, refused, position, ahead}` |
| `refused()` | 退件盘的内容 `{op, reason}` |

没有这条读数是 `NOT_FOUND`，已撤回的是 `WITHDRAWN`，参数不对是 `INVALID`。做完的修改立刻能在本机看到。

I2 `openHub({disk, now?, limits?, segmentOps?, report?})`（`src/hub/hub.js`）返回中枢：`enrol(id, owner?)`、`notebooks()`、`handle(text)`（一段请求得到一段回答）、`readings({withdrawn?})`、`reading(id)`、`sheet(well, day)`、`sheets()`、`housekeeping()`（返回 `{dropped}`）、`status()`。

I3 `link` 是 `{send(text)}`，返回回答文字的 Promise，失败时以 `LINK_DOWN` 或 `LINK_TIMEOUT` 拒绝。

I4 `disk` 见 `storage.md` S1。`createMemDisk()` 的 `attach()` 给出一个可用的磁盘并作废前一个；`cutAfter(writes, fraction)` 安排断电。

I5 上限 `limits`：`maxOps`（一批最多几条）、`maxBytes`（一个请求最多几字节）、`pageSize`、`attempts`（一个请求最多发几次）、`retryMs`、`sessionMs`。

## 标记

I6 `createStampClock({node, now})`（`src/clock/stamp-clock.js`）返回 `{observe(stamp), next(), ahead()}`。`observe` 记下见到的标记，`next` 给出下一条自己的改动的标记，满足 R3、R5；计数用满以后时刻加 1 毫秒。`ahead()` 是标记比墙上时钟快多少毫秒，不快就是 0。

## 送出

I7 `cutBatches(ops, {maxOps, maxBytes})`（`src/sync/batcher.js`）把改动切成批次，返回数组的数组。所有批次依次接起来就是 `ops`，不多、不少、不乱。

I8 每批最多 `maxOps` 条；每条按 `sizeOf(op)`（JSON 的字节数加一个逗号）计，合计加上信封 `ENVELOPE_BYTES` 不超过 `maxBytes`。唯一的例外是单独一条就放不下的改动，它自己成一批。

I9 紧挨着的、`visit` 相同的改动是一次巡井。只要一次巡井能装进一批，就不拆开。不属于巡井（`visit` 为 `null`）的改动各算各的。装不进一批的巡井从新的一批开始，装满再续下一批。在 I7–I9 的限制下，每批尽量往后装。

I10 `createUploader({notebookId, outbox, tray, inFlight, resumePoint, ask, limits, report?})`（`src/sync/uploader.js`）返回 `{push()}`，送出发件箱里的全部改动，返回中枢收下的条数。遇到线路错误时拒绝，下一次 `push` 从没有得到回执的那批继续。它用到的邻居：

| 邻居 | 约定 |
| --- | --- |
| `ask(build)` | 以当前会话的编号调用 `build(session)` 得到请求，发出去，返回回答。会话失效时换一个会话再调用一次 `build`。失败时以错误码拒绝 |
| `outbox` | `pending()`、`range(from, to)`、`confirm(number)`：忘掉号不大于 `number` 的全部改动 |
| `tray` | `put(ops, reason)` |
| `inFlight` | `current()`：当前批次的 `{from, to}` 或 `null`；`plan(batches)` 存下切法；`advance()` 划掉当前批次 |
| `resumePoint` | `ownDelivery({firstSeq, lastSeq})`：收到回执时告诉它 |

## 取回

I11 `createPuller({resumePoint, ask, limits, report?})`（`src/sync/puller.js`）返回 `{pull()}`，从当前位置一页一页取到没有为止，返回取到的条数。

I12 `createResumePoint({replica})`（`src/sync/resume-point.js`）返回 `{position(), pageTaken(page), ownDelivery(receipt)}`。位置是 p，意思是：日志 1 到 p 号的改动，这台笔记本都有了（或者已经被整理掉）。位置不会后退。

I13 `ownDelivery` 在 I12 允许时，让位置越过自己刚送出的改动，省得再取一遍。别的笔记本可能在两次请求之间送过改动，回执的号前面可以有它们的。

I14 `replica`：`position()`、`takePage(ops, next)`、`takeOwn(op)`、`skipTo(next)`、`table`。每个方法返回时，改变已经存盘。

## 合并

I15 `createTable(rows?)`（`src/merge/table.js`）返回 `{apply(op), row(id), rows(), size(), views({withdrawn?})}`。表的内容满足 R7–R12。`apply` 返回 `{row, changed}`，`changed` 为 `false` 表示这条改动没有带来任何新内容，表也没有动。

I16 `mergeOp(row, op)`（`src/merge/merge.js`）返回新的一行，不改原来的；没有变化时返回原来那个对象。

## 中枢里面

I17 `openLog(disk, {segmentOps})`（`src/hub/log.js`）返回日志：

| 方法 | 作用 |
| --- | --- |
| `append({key, notebook, at, ops})` | 记一批，返回 `{firstSeq, lastSeq}` |
| `lastSeq()` | 最后一号，空日志是 0 |
| `segments()`、`sealed()` | 全部的段；封口的段。都按号从小到大 |
| `deliveries()` | 所有批次的行 |
| `entriesAfter(after)` | 号大于 `after` 的全部 `{seq, op}` |
| `page(after, limit)` | 见 P11、P12 |

一段是 `{firstSeq, lastSeq, entries, deliveries, keep(wanted)}`。`lastSeq` 是段里最后一批的最后一号。`keep` 只留下 `wanted(entry)` 为真的改动，存盘，返回去掉了几条。

I18 `compact(log)`（`src/hub/compactor.js`）整理日志，返回去掉的条数，满足 S11–S13。

I19 `createSheets(stored?)`（`src/hub/sheets.js`）返回 `{post(entry), through(), markThrough(seq), lines(well, day), keys(), dump()}`。`post` 不检查一条改动是不是记过，由调用的人保证每条只记一次。

I20 `rebuildSheets(log)` 和 `catchUp(sheets, log)`（`src/hub/sheet-rebuild.js`）返回与日志一致的索引，满足 S14，此时 `through()` 等于 `log.lastSeq()`。`catchUp` 只记 `through()` 之后的。

I21 `createIntake({log, receipts, table, sheets, now, report?})`（`src/hub/intake.js`）返回 `{deliver(message, notebook)}`，满足 P6–P9。
