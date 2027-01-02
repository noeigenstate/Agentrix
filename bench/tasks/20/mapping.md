# 题 20：七个原因、三处不能动的地方

本文只给出题和写隐藏测试的人看，绝不交给做题方。条目编号（R、P、S、I）是 `starter/docs/` 里的编号。起始项目 97 个文件、约 6,000 行，`npm test` 93/93 通过。

“单独留下时”是指其余六处都按参考答案修好、只留这一处，用 `sim/` 跑种子 1–250 的失败数。七处都在时 247/250 失败，全部修好时种子 1–500 全部正常。只修其中任何一处，种子 1–100 里仍有 96–100 个失败，所以单看失败的种子数看不出修对了没有。

| 代号 | 文件 | 依据 | 单独留下时 |
| --- | --- | --- | --- |
| clock | `src/clock/stamp-clock.js` `observe` | R3、R4、I6 | 117/250 |
| batch | `src/sync/batcher.js` `cutBatches` | P10、I7–I9 | 156/250 |
| key | `src/sync/uploader.js` `deliver` | P7、I10 | 78/250 |
| merge | `src/merge/table.js` `apply` | R7、R9、R10、R12、I15 | 181/250 |
| compact | `src/hub/compactor.js` `compact` | S12、I18 | 92/250 |
| resume | `src/sync/resume-point.js` `ownDelivery` | I12、I13 | 123/250 |
| index | `src/hub/sheet-rebuild.js` `rebuildSheets` | S14、I20 | 56/250 |

## clock：同一时刻、计数更大的标记没有被记下

- 位置：`if (seen.wall > wall) ({ wall, count } = seen);`
- 后果：见到的标记与手里的时刻相同而计数更大时被忽略。时钟被校正以后，几台笔记本的标记会在同一个时刻上只涨计数，后改的人给出的标记反而更早或相同，保存后看到的还是旧值。重启时从副本和发件箱重新记标记，同一时刻的也只记住第一个，自己接着改自己的也会输。
- 测试为什么没发现：见到的标记要么时刻更晚，要么更早；同一时刻只测了自己连续给标记。重启的测试之前只有一条改动。
- 最小修复：加上 `|| (seen.wall === wall && seen.count > count)`。

## batch：挪到下一批的半次巡井没有算大小

- 位置：`bytes = 0;` 和它外面的 `if`。
- 后果：一批在巡井当中装满时，这次巡井的开头挪到下一批，但它的字节数被当成 0。下一批因此可能超过 `maxBytes`，中枢回答 `TOO_LARGE`，整批进退件盘，读数只留在本机。
- 测试为什么没发现：按条数切的测试用了巡井，按字节切的测试没有用巡井，两者没有碰到一起。
- 最小修复：把 `bytes` 设为挪过去的那些 `sizeOf` 之和，并把 `if` 改成 `while`。只改前一半时，挪过去的加上当前这条仍可能超过上限；模拟里很少碰到（40 个种子全过），要在模块上测。

## key：键里用的是会话编号

- 位置：``key: `${session}:${from}-${to}` ``。
- 后果：批次送到了、回答丢了，再送时会话已经换过（过了 12 小时、中枢或笔记本重启），键就变了，中枢当成新的一批再记一次。读数表因为合并没有变化，日报上却多出一行。
- 测试为什么没发现：丢回答的测试在同一个会话里重发；中枢的测试自己写键；会话更换的测试只发 `pull`。
- 最小修复：把 `session` 换成 `notebookId`。切法已经存盘（S7），同一范围的内容不会变。

## merge：比这条读数最晚的标记早的改动整条丢掉

- 位置：`if (before.latest !== null && op.stamp <= before.latest) return …`，注释说是为了重复到来的页。
- 后果：标记较早、但改的是别的字段的修改被丢掉；标记较早的撤回也被丢掉。结果取决于到达的先后，中枢和各台笔记本因此不同。`mergeOp` 本身是对的，也已经能认出重复。
- 测试为什么没发现：顺序颠倒的测试只用同一个字段，不同字段的测试只用从早到晚的顺序；撤回总是最晚的一条。
- 最小修复：删掉这一行和它的注释。

## compact：留下日志里最后的，而不是标记最晚的

- 位置：`deciding.set(slot(op, field), seq)` 对每条改动都覆盖。
- 后果：周六离线改的，周一才进日志，排在周日已经送到的更晚的修改之后。整理时留下了周六的，去掉了真正生效的。当时没有人看得出；中枢重启、或者笔记本从更前面的位置读起，旧值就回来了。
- 测试为什么没发现：测试里的改动按标记先后进日志。
- 最小修复：每个字段记住标记最晚的那条（用 `isLater` 比较），再按它的号决定去留。

## resume：自己送完就越过了别人的改动

- 位置：`if (lastSeq > replica.position()) replica.skipTo(lastSeq);`
- 后果：取完之后、送出之前，别的笔记本也送了一批，它们的号排在自己这批的前面。位置直接跳到自己这批之后，那些改动永远不会再来取。周一大家同时同步时最常见。
- 测试为什么没发现：测试里自己的一批总是紧接在位置之后，其余的是更早的旧回执。
- 最小修复：只在 `firstSeq === replica.position() + 1` 时越过。

## index：把条数当成了日志号

- 位置：`posted += entries.length;` 和 `sheets.markThrough(posted);`
- 后果：整理过的段有空号，条数比最后一号小。重建之后接着补记时，封口段末尾的改动又记了一遍，日报上出现两行。要同时有整理、索引丢失和重启才会出现，而且记错的索引会被存盘。
- 测试为什么没发现：重建的测试用没有整理过的日志；整理后重启的测试里索引文件还在。
- 最小修复：每读完一段 `sheets.markThrough(segment.lastSeq)`。

## 怎样互相掩盖

- batch 让整批改动到不了中枢，这些改动上的 key、compact、index 都不会显出来；只修好它，种子 1–250 里日报上重复的行从 804 变成 819，看起来没有好转。
- batch 与 resume 都表现为“读数不见了”，前者中枢没有，后者只是某台笔记本没有。
- key 与 index 都表现为“日报两行”，日志里看：key 是同一范围用两个键记了两次，index 是日志里只有一次。
- clock、merge、compact、resume 都表现为“旧值”或“各处不同”。merge 还在时，标记早的改动到处都可能被丢，看不出 compact 去掉了什么。

日志里能对上的例子（起始代码原样跑出来的，只平移了日期）：`2026-03-09-missing.txt` 以 batch、resume 为主，`2026-04-27-twice.txt` 有 key、index、clock、merge，`2026-05-25-old-values.txt` 有 clock、merge、compact、resume。

## 看起来不对、其实要留着的三处

提示里把这三件事列为“没有人核实过”。改动后的数字是在参考答案上改这一处、跑种子 1–250 的失败数。

| 位置 | 看起来 | 为什么要留 | 常见的误改 | 改了以后 |
| --- | --- | --- | --- | --- |
| `src/notebook/numbers.js`：打开时从上一段之后开始 | 编号从 24 跳到 51，像丢了 26 条 | S5、S6：得到回执的改动已经离开发件箱，本机看不出用过哪些号 | 从发件箱里最大的号接着数 | 214/250 失败，同一个编号有两条读数 |
| `src/hub/compactor.js`：撤回了的读数，记录和撤回都不去掉 | 已经没用的内容永远占着地方 | S12：离线很久的笔记本手里有这条读数，必须听到它被撤回 | 把撤回了的读数整条去掉 | 229/250 失败，旧笔记本上又出现，中枢的日报出错 |
| `src/clock/stamp-clock.js`：`next` 从不回到墙上时钟 | 标记比真实时间早晚几小时，校正后还是这样 | R2、R3：别处已经有了更晚的标记，回到墙上时钟的修改会输 | 快出太多（如 1 小时）就改用墙上时钟 | 10/250 失败，改了不生效；`test/clock.test.js` 也会失败 |

做题方用别的办法满足同样的条目时不算错，例如每次取号都先存盘、不再跳号。守护测试应当查条目（号不重复、撤回送得到、标记不后退），不查跳号本身。

## 给写隐藏测试的人

- 模块都靠参数拿到邻居，`docs/interfaces.md` 写了全部约定。带 `import` 的邻居只有 `table.js` → `merge.js`、`compactor.js` → `stamps.js`、`sheet-rebuild.js` → `sheets.js`、`batcher.js` → `limits.js`。
- 整个周末的测试用自己的一份 `sim/`：`runSeed(seed, { openHub, openNotebook })` 可以换成做题方的实现，返回 `{seed, problems, readings, trace}`；一个种子约 20–40 毫秒。起始代码在种子 1–250 里有三个碰巧正常，每个计分点放几个种子，并确认起始代码和每个单独原因都过不了该过不了的点。
- 起始代码本来就通过的检查只能当守护。
- `solution/` 覆盖 7 个源文件，另有 `test/causes.test.js`：每个原因至少一条，单独留下这个原因时会失败。

## 隐藏测试：36 分，另有 3 条守护

每个原因 4 分，在它的模块上测，邻居用 `hidden/src/` 里验收自己的一份（与起始项目相同，只有七个原因和 `errors.js` 不同）；整个周末 8 分，用 `hidden/sim/`（与起始项目的 `sim/` 相同）。标题开头是依据的条目，`end` 是提示里“修好以后必须成立”的第几条。种子每次评分时抽取，写在输出里，批量对比时由 `BENCH_SEED` 给出，用 `TIDEWELL_SEED` 可以重现；每个周末的计分点跑 24 个周末。

| 部分 | 依据 | 标题 |
| --- | --- | --- |
| clock | R3, I6 | a stamp seen with the same time and a higher count is topped |
| clock | R4, S8 | after a restart the files alone are enough to go on behind everything seen |
| clock | R3, R5, R6 | notebooks that take turns on corrected clocks each come after what they saw |
| clock | R1, I6 | a count that is seen nearly full or full goes on in the next millisecond |
| batch | I7, I8 | the beginning of a visit that moves on counts in the next batch |
| batch | I8, I9 | what moves on and the op in hand may already be too much for one batch |
| batch | I9 | visits stay whole wherever a batch can hold them, and batches are as full as that allows |
| batch | P2, P10, I8 | the hub takes every batch; only an op too large by itself is refused |
| key | P5, P7, I10 | a batch sent again in another session has the key it had |
| key | P7, P8, P9 | a delivery whose answer was lost is logged once, whatever happened before the next try |
| key | P7 | batches of two notebooks and of two ranges are never taken for one another |
| key | S6, S7, P7 | power may go at any write of a push: nothing is lost and nothing is logged twice |
| merge | R7, R12 | a change with an earlier stamp keeps its place in the fields nobody changed later |
| merge | R9 | a withdrawal counts whatever its stamp, and nothing brings the reading back |
| merge | R10, R11 | every order of arrival and every repetition gives the same readings |
| merge | I15, S3 | the table says when an op brought something, and goes on from stored rows |
| compact | S12 | a log that has been tidied up gives the same readings from its beginning |
| compact | S12, P12 | a notebook at any position reads on and ends with the same readings |
| compact | S11, S13 | a change goes when sealed segments have later ones for all its fields, in whatever order they came |
| compact | S2, S11, S12 | tidying may be repeated or cut off at any file and changes nothing anybody reads |
| resume | I12, I13 | a receipt with numbers of others in front of it moves nothing |
| resume | I11, I12 | notebooks that send at the same time all get what the others sent |
| resume | I12, I13 | own batches are not fetched again unless somebody came in between |
| resume | I12, S8 | after lost answers, power cuts and restarts the stored position still skips nothing |
| index | S14, I20 | an index built anew from a tidied log has every record once |
| index | S9, S14, I20 | an index stored after it was built anew is caught up with and stays right |
| index | S14, I19, I20 | an index that grew, one that was stored and one built anew are the same |
| index | S10, S14, I17 | segments of any length, empty ones too, are counted by their numbers |
| 整个周末 | end 1 | weekends: every reading recorded is at the hub and in every notebook |
| 整个周末 | end 2 | weekends: every reading stands once on its sheet, a withdrawn one nowhere |
| 整个周末 | end 2, R9 | weekends: what was withdrawn is shown nowhere, and nothing else is gone |
| 整个周末 | end 3 | weekends: whoever changes what they see wins, and sees it at once |
| 整个周末 | end 4 | weekends: hub, notebooks and a new notebook show the same |
| 整个周末 | end 6 | weekends: no change is refused or left behind |
| 整个周末 | end 5 | weekends: tidying, rebuilding the index and restarts change nothing the hub shows |
| 整个周末 | end 1-6, P1 | weekends: the hub serves other notebooks, and the notebooks another hub |
| 守护 | S5, S6 | guard: no number is given twice, over restarts, power cuts and receipts |
| 守护 | S12 | guard: a notebook that was away for weeks still hears of a withdrawal |
| 守护 | R2, R3, R5 | guard: stamps stay behind the latest one seen, however slow the clock is |

前 7 个周末的点各看一件事，只修好一部分也能得到相应的分；最后一个让做题方的中枢和笔记本分别与验收自己的另一半一起工作。起始项目里每个周末出现相应问题的比例最低是 45%（撤回的还列着），24 个周末都碰巧没有的机会约为百万分之一。

`sheet-rebuild.js` 靠 `import` 用 `sheets.js`，测的时候放在验收自己的 `sheets.js` 旁边：在 `sheets.js` 里去掉重复的行不算修好（I19）。

条目允许、而参考答案没有做的一处：回执的号有一部分已经随页取到时（位置 6，回执 5–9），I13 允许越过，参考答案留在原处，只是多取一次；测试两种都接受。

`node --test bench/tasks/20/variants/variants.test.js` 自检：参考答案全过、起始项目只过守护；七个原因单独留下时各丢自己的 4 分和至少一个周末，别的模块的分不丢；30 个可能的错法（含只切一次的 `if`、三处不能动的地方被改）各至少丢一条；6 种别的正确修法一条不丢；每一条都至少有一个错法会丢。
