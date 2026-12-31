请把这个纯 Node 的共享工坊预约与账目系统（`makerhall`）做完整。工坊有会员、机器和材料：会员用点数预约机器，排不上就候补，用完按实际扣点数和材料。工作人员会同时操作，会撤销，会断电，会在几处之间倒数据，所以时间、撤销、恢复、并发和导入导出必须对得上。

项目用 ES 模块，只用 Node 20+ 内置模块，在 Windows、macOS、Linux 上都要能跑。`package.json`、`bin/makerhall.js`、`src/errors.js`、`src/io.js`、`src/crc32.js` 已经写好，不要改。`src/index.js` 的三个导出 `openHall`、`runCli`、`HallError` 保持不变。`src/hall.js` 和 `src/cli.js` 现在只是抛 `not implemented` 的空壳，内部怎么分模块由你决定。下面的方法、字段、错误码和文件格式都是对外约定，编号只是为了方便引用。

## 1 共用约定

1.1 `await openHall({dir, clock?, io?, compactEvery?, replica?})` 打开一个数据目录，返回 `hall`。`dir` 是绝对路径，不存在就新建。`clock` 是 `{now()}`，返回 UTC 纪元毫秒，默认系统时钟；程序自己不设定时器。`io` 默认是 `src/io.js` 的 `defaultIo`。`compactEvery` 是 1–100000 的整数，默认 500。`replica` 是布尔值，默认 `false`。同一目录同时只会有一个 `hall`。

1.2 `hall` 的方法全部返回 Promise，失败时以 `HallError` 拒绝，调用方看 `error.code`，个别错误另带下文写明的字段。错误的文字随意。

1.3 失败的调用不留下任何自己的改动：数据、账目、通知、编号、撤销记录、`requestId` 都和没调用过一样。调用前按第 5 节补记的到期变化不算它的改动，照常保留。

1.4 编号（会员、机器、材料、`actor`）匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`，区分大小写。会员编号和 `actor` 都不能是 `system`。`constructor` 这样的词是合法编号。三类对象各自编号，互不相干。

1.5 名称 `name` 是长度 1–60 的字符串（按 `string.length`），首尾没有空白，不含 `U+0000`–`U+001F` 和 `U+007F`。备注 `note`、停机原因 `reason` 是长度 0–200 的字符串，可以含换行，默认空串。

1.6 时间都是 UTC 纪元毫秒的非负安全整数。一格是 15 分钟，即 900000 毫秒。预约和停机的 `start`、`end` 必须是一格的整数倍且 `start < end`，预约最长 32 格。时间段都含起点、不含终点。

1.7 所有数量都是安全整数，不接受小数、数字字符串。除特别说明外，对象参数里出现没列出的字段、缺必填字段、类型或范围不对，都报 `INVALID`。值为 `undefined` 等同没写，`null` 不等同没写。

1.8 写方法都是 `方法(input, opts)`，`opts` 是 `{actor, requestId?, base?}`，`actor` 必填。只有第 9 节写明能用 `base` 的方法接受 `base`，别的方法带了报 `INVALID`。`undo`、`redo` 没有 `input`，只收 `opts`。

1.9 写方法成功都返回 `{rev, changed, …}`：产生了变更时 `rev` 是这次变更的版本号、`changed` 为 `true`；没有实际改动时不产生变更，`rev` 是当前版本号、`changed` 为 `false`。省略号是各方法另外写明的字段。返回的预约是整次变更（包括末尾的候补处理）完成后的样子。

1.10 参数在调用那一刻取值，调用后再改原对象没有影响。返回值改了也不影响 `hall` 里的数据。

1.11 一次调用同时有几种错误时，先后是：`CLOSED`、`READ_ONLY`、`INVALID`，然后结算到期（第 5 节），再判 `requestId`，再判 `NOT_FOUND`，最后是各方法自己写的先后。

## 2 会员、机器、材料、资格

2.1 会员 `{id, name, tier}`，`tier` 是 `basic` 或 `pro`，默认 `basic`。机器 `{id, name, rate, buffer, guarded}`：`rate` 是每格点数，0–10000；`buffer` 是每次使用后的收尾分钟数，0–120 且是 15 的倍数，默认 0；`guarded` 表示要有资格才能用，默认 `false`。材料 `{id, name}`。新会员点数为 0，新材料库存为 0。

2.2 `addMember`、`addMachine`、`addMaterial` 的 `input` 就是上面的字段，编号已存在报 `EXISTS`。

2.3 `updateMember`、`updateMachine`、`updateMaterial` 的 `input` 是 `id` 加上至少一个要改的字段（`id` 不能改），对象不存在报 `NOT_FOUND`。改等级和费率只影响以后算的价钱，已经算好的 `cost` 不变。

2.4 把 `buffer` 改大后，如果已有的占用预约（3.2）之间会冲突，报 `BUSY`。

2.5 `removeMember`、`removeMachine`、`removeMaterial` 的 `input` 是 `{id}`。以下情况报 `IN_USE`：有任何状态的预约提到它（会员含付款人，材料是指出现在预约的 `materials` 里）；会员或机器还有资格记录；机器还有停机或调价记录；会员还有定期加点（7.6）或代付许可（无论哪一方）；会员点数不为 0；材料库存不为 0。

2.6 `certify({memberId, machineId, until})` 登记会员使用某台机器的资格，有效到 `until`。`until` 必须晚于现在，否则 `TOO_LATE`。同一对会员和机器只有一条，再登记就覆盖 `until`。不要求机器是 `guarded`。`uncertify({memberId, machineId})` 删除这一条，没有就报 `NOT_FOUND`。

2.7 `setRate({machineId, rate, from})` 预先安排调价，记录是 `{machineId, from, rate}`：`start` 不早于 `from` 的预约按这个费率算价。`from` 是一格的整数倍，必须晚于现在，否则 `TOO_LATE`；同一台机器同一个 `from` 再设就覆盖。`clearRate({machineId, from})` 删除一条，没有报 `NOT_FOUND`，`from` 已不晚于现在报 `TOO_LATE`。

2.8 一次预约的费率只看它的 `start`：取这台机器 `from` 不晚于 `start` 的调价里 `from` 最大的一条，没有就用机器自己的 `rate`。整个预约用同一个费率，算价那一刻是几点无关。

2.9 代付：`allowPayer({payerId, memberId, limit})` 登记许可 `{payerId, memberId, limit}`，让 `memberId` 的预约可以由 `payerId` 付点数。`limit` 是 1–1000000，两人不能相同（`INVALID`）。同一对只有一条，再登记就覆盖 `limit`。`denyPayer({payerId, memberId})` 删除，没有报 `NOT_FOUND`。改小或删除后，如果这一对现有代付的占用预约 `cost` 之和会超过许可（删除算 0），报 `IN_USE`。

## 3 预约

3.1 预约的全部字段是 `{id, seriesId, memberId, payerId, machineId, start, end, materials, note, status, cost, charged, offerUntil, createdAt, closedAt}`。`materials` 是 `{材料编号: 数量}`，数量 1–100000，可以是空对象。`seriesId` 单次预约为 `null`。`payerId` 是付点数的会员，默认就是 `memberId`；等级、名额、资格、通知都看 `memberId`，冻结和实扣点数都算在 `payerId` 头上。`createdAt` 是建立时刻。

3.2 `status` 有八种。`waiting` 是候补。`offered` 是候补轮到了、等确认。`booked` 是已订。`active` 是使用中。这四种叫未结束。`done`、`missed`、`cancelled`、`expired` 叫已结束，不再变化（撤销除外）。`offered`、`booked`、`active` 三种叫占用预约，占住机器时段、点数和材料；其他状态什么都不占。

3.3 各状态的其余字段必须是下表的样子。`closedAt` 是进入已结束状态的时刻。

| status | cost | charged | offerUntil | closedAt |
| --- | --- | --- | --- | --- |
| `waiting` | 0 | `null` | `null` | `null` |
| `offered` | 算好的价钱 | `null` | 确认期限 | `null` |
| `booked`、`active` | 算好的价钱 | `null` | `null` | `null` |
| `done`、`missed`、`cancelled` | 结束前的 `cost` | 实扣点数 | `null` | 时刻 |
| `expired` | 结束前的 `cost` | 0 | `null` | 时刻 |

3.4 价钱 `cost` = 费率 × 格数，`pro` 会员按 80% 算、不是整数时向上取整。价钱在预约变成 `booked` 或 `offered` 的那一刻按当时登记的费率（2.8）和等级算一次；`offered` 确认后沿用轮到时的价钱。

3.5 会员的冻结点数 `held` 是由他付款的占用预约的 `cost` 之和，可用点数是 `balance − held`。材料的预留量 `reserved` 是占用预约里该材料的数量之和，可用量是 `stock − reserved`。任何时候可用点数和可用量都不能为负。

3.6 同一台机器的两个占用预约，任何一个的开始都不能早于另一个的结束加上机器的 `buffer`。占用预约的时段不能和停机时段重叠（这里不算 `buffer`）。`guarded` 机器上的占用预约，会员对这台机器的资格 `until` 必须不早于预约的 `end`。`payerId` 和 `memberId` 不同的占用预约必须有代付许可，且同一对的占用预约 `cost` 之和不超过 `limit`。

3.7 名额：`basic` 会员最多同时有 2 个占用预约，`pro` 最多 5 个。名额只在新订（3.8、3.14）和候补轮到（4.2）时查，其他操作不查。

3.8 `book({memberId, machineId, start, end, payerId?, materials?, note?, wait?})` 新订，返回 `{booking}`。会员、机器、材料不存在报 `NOT_FOUND`。然后按这个先后判断：`start` 不晚于现在报 `TOO_LATE`；没有够用的资格报 `CERT`；时段被占或停机报 `BUSY`；名额满报 `QUOTA`；代付没有许可或会超过 `limit` 报 `PAYER`；付款人可用点数不够报 `POINTS`；材料不够报 `STOCK`。都通过就是 `booked`。

3.9 `book` 带 `wait: true` 时，如果只是遇到 `BUSY`、`QUOTA`、`PAYER`、`POINTS`、`STOCK`，就改为建立 `waiting` 预约；都通过时仍直接 `booked`。`wait` 是布尔值，默认 `false`。

3.10 预约编号是 `B1`、`B2`……按建立先后递增。编号用过就不再给别的预约，哪怕那次预约被撤销；重做时恢复原编号。停机编号 `C1`……和系列编号 `S1`……同样处理。

3.11 `move({id, start, end, machineId?})` 改时段，可以换机器，返回 `{booking}`。先后是：不是 `booked` 报 `STATE`；现在离原 `start` 不足 2 小时，或新 `start` 不晚于现在，报 `TOO_LATE`；再按 3.8 判 `CERT`、`BUSY`、`PAYER`、`POINTS`，判断时不算它自己原来占的时段和点数。价钱按现在的费率和等级重算。

3.12 `updateBooking({id, note?, materials?})` 至少改一项，返回 `{booking}`。`note` 任何状态都能改。`materials` 整个替换，只有未结束的预约能改，否则 `STATE`；占用预约改后材料不够报 `STOCK`。

3.13 `cancel({id})` 取消，返回 `{booking}`。`waiting`、`offered` 免费。`booked` 在离 `start` 还有 2 小时或更久时免费，否则实扣 `cost` 的一半，向上取整。其他状态报 `STATE`。

3.14 `bookSeries({memberId, machineId, start, end, everyDays, count, payerId?, materials?, note?, onBusy?})` 订一串。第一次是 `start`–`end`，之后每次推后 `everyDays` 天（1–31），共 `count` 次（2–12）。返回 `{seriesId, bookings, skipped}`。逐次按 3.8 判断，后一次把前一次算在内。`onBusy` 决定遇到 `BUSY`、`QUOTA`、`PAYER`、`POINTS`、`STOCK` 时怎么办：`fail`（默认）整串失败、报这个错；`skip` 跳过这一次，不占编号，把它的 `start` 放进 `skipped`；`wait` 建立候补。其他错误总是让整串失败。一次都没建立时，报第一次遇到的错误。

3.15 `cancelSeries({seriesId, from?})` 取消这个系列里状态是 `waiting`、`offered`、`booked` 且 `start` 不早于 `from` 的预约，`from` 省略就是全部，每个各按 3.13 扣点。返回 `{bookings}`，只含这次取消的，按编号从小到大。系列不存在报 `NOT_FOUND`，没有可取消的报 `STATE`。

3.16 `checkIn({id})` 开始使用，返回 `{booking}`。先后是：不是 `booked` 报 `STATE`；早于 `start` 前 15 分钟报 `TOO_EARLY`；这台机器上还有别的 `active` 报 `BUSY`。成功后为 `active`。

3.17 `finish({id, used?})` 提前结束使用中的预约，返回 `{booking}`。先判断不是 `active` 报 `STATE`，再判断用量。实用格数是从 `start` 到现在的时长除以一格、向上取整，最少 1，最多为预约格数。实扣点数是 `cost × 实用格数 ÷ 预约格数`，向上取整。`used` 是 `{材料编号: 实际用量}`，用量从 0 到预约的数量；没写的材料按全部用掉算；写了预约里没有的材料，或用量超过预约的数量，报 `INVALID`。结束后为 `done`，预约的 `start`、`end`、`materials` 不变。

## 4 候补

4.1 每一次变更（包括到期变化、撤销、重做、导入）在自己的改动做完之后、作为同一次变更的最后一步，处理一遍候补。`batch`、`applyDraft` 和导入也只在最后处理一遍。

4.2 处理时按编号从小到大看每个 `waiting` 预约。如果它的 `start` 晚于这次变更的时刻，并且资格、时段、名额、代付、点数、材料按 3.8 都能通过，就变成 `offered`，价钱按当时算，`offerUntil` 是变更时刻加 30 分钟和 `start` 中较早的一个。前面轮到的预约对后面的算占用。通不过的跳过，不挡后面的。

4.3 `confirm({id})` 确认，`offered` 变 `booked`，返回 `{booking}`。不是 `offered` 报 `STATE`。

4.4 候补只在有变更时处理。没轮到的候补不挡别人直接 `book` 同一时段。

## 5 时间推进

5.1 每个未结束的预约和每条定期加点（7.6）都有一个到期时刻，到了就发生变化：

| status | 到期时刻 | 结果 | `op` |
| --- | --- | --- | --- |
| `waiting` | `start` | `expired` | `expire` |
| `offered` | `offerUntil` | `expired` | `expire` |
| `booked` | `start` 加 15 分钟 | `missed`，实扣 `cost` 的一半、向上取整，材料不扣 | `miss` |
| `active` | `end` | `done`，实扣全部 `cost`，材料全部用掉 | `complete` |
| （定期加点） | `nextAt` | 加一次点数，见 7.6 | `topup` |

5.2 除 `apply` 和 `close` 外，每个调用（查询也一样）轮到它时，先把到期时刻不晚于现在的变化全部补记，再做自己的事。正好到期就算到期。

5.3 补记一次只处理一项：取到期时刻最早的；时刻相同时定期加点在预约前面，同类里编号小的在前。每项作为一次单独的变更，`actor` 是 `system`，时刻 `at` 是它的到期时刻，末尾按 4.1 处理候补；然后重新挑下一个，直到没有到期的。所以隔很久才调用一次，和一直有人调用，得到的版本、时刻、账目、通知完全一样。

5.4 时间只进不退。`hall` 的现在是 `clock.now()` 和最后一次变更的 `at` 中较晚的一个，在轮到该调用处理时取。到期时刻早于最后一次变更的 `at` 时（比如导入了早该到期的预约或定期加点），补记的 `at` 取后者。

## 6 停机与失去资格

6.1 `addClosure({machineId, start, end, reason?})` 登记停机，返回 `{closure}`，即 `{id, machineId, start, end, reason}`。`end` 必须晚于现在，否则 `TOO_LATE`。停机之间可以重叠。`removeClosure({id})` 删除。

6.2 退回候补：`addClosure`、`certify`、`uncertify`、把 `guarded` 改成 `true`，都可能让已有占用预约不再满足 3.6 的停机或资格要求。这些预约在同一次变更里变回 `waiting`，编号不变，`cost` 归 0，`offerUntil` 归 `null`，不扣点。

6.3 如果这样的预约里有 `active`，或有 `start` 已不晚于现在的 `booked`，整个操作报 `BUSY`。

## 7 账目与通知

7.1 点数和库存的每次增减都记一条账 `{seq, rev, at, account, ownerId, kind, amount, bookingId}`。`seq` 从 1 连续递增，`account` 是 `points` 或 `stock`，`ownerId` 是会员或材料编号，`amount` 带正负号且不为 0（为 0 就不记），`rev`、`at` 是所在变更的。`balance`、`stock` 永远等于各自账目之和。

7.2 `grant({memberId, points})` 加减点数，`points` 是 −1000000 到 1000000 之间的非零整数，减到可用点数为负报 `POINTS`，`kind` 为 `grant`。`restock({materialId, qty})` 同样加减库存，不够减报 `STOCK`，`kind` 为 `restock`。

7.3 `transfer({fromId, toId, points})` 转点数，`points` 是 1–1000000，两人不能相同（`INVALID`），转出方可用点数不够报 `POINTS`。先记转出方的负数，再记转入方的正数，`kind` 都是 `transfer`。

7.4 预约实扣点数的 `kind` 是 `charge`，记在付款人头上，用掉材料是 `use`，都带 `bookingId`，其他账目除非下文另说都是 `null`。同一预约先记点数，再按材料编号的 ASCII 顺序记材料。

7.5 预约状态每变一次，就给预约的会员（`memberId`，不是付款人）记一条通知 `{seq, rev, at, memberId, bookingId, from, to}`，`seq` 从 1 连续递增；但这次变更的 `actor` 就是该会员本人时不记。新建的 `from` 是 `null`；预约因撤销或导入而消失时 `to` 是 `null`。一次变更里同一预约只比较变更前和变更后的状态，不同才记一条，会员取变更后的（消失时取变更前的）；多条按预约编号从小到大。

7.6 `addTopup({memberId, points, everyDays, from, count})` 安排定期加点，返回 `{topup}`，即 `{id, memberId, points, everyDays, nextAt, left}`，编号 `P1`、`P2`……规则同 3.10。`points` 是 1–1000000，`everyDays` 是 1–31，`count` 是 1–100，`from` 是一格的整数倍且必须晚于现在（否则 `TOO_LATE`）。一开始 `nextAt` 是 `from`，`left` 是 `count`。每到 `nextAt` 加一次 `points`，`kind` 为 `topup`，`left` 减 1，`nextAt` 推后 `everyDays` 天；加完最后一次，这条记录就在那次变更里删除。`stopTopup({id})` 提前删除。

## 8 版本、撤销、重做

8.1 每次变更让版本号 `rev` 加 1，从 1 开始，空目录是 0。变更的 `at` 是当时的现在，补记的按 5.3。

8.2 `undo({actor, rev?, requestId?})` 撤销这个 `actor` 最近一次还没撤销的变更，`redo({actor, requestId?})` 重做这个 `actor` 最近撤销的一次。返回 `{target}`，是最初那次变更的 `rev`。没有可撤销或可重做的报 `NOTHING`。各 `actor` 的撤销记录互不影响。`system` 的变更不能撤销。

8.3 `undo` 写了 `rev` 时，撤销的是最初版本号为 `rev` 的那次变更，它不必是最近的，但必须是这个 `actor` 自己做的、现在没被撤销的普通变更（不是 `undo`、`redo` 本身），否则 `NOTHING`。别的变更的撤销顺序不变。`redo` 总是先重做最后撤销的；重做回来的变更算这个 `actor` 最近的一次。

8.4 `actor` 做了新的变更（`undo`、`redo` 不算）后，他自己的重做记录清空，别人的不变。没产生变更的调用、失败的调用不清空。

8.5 撤销和重做总是产生新的变更，不删历史，也有自己的 `rev` 和 `at`。撤销把那次变更改过的东西反过来：改过的字段恢复成改之前的值，新建的对象删除，删除的对象恢复。重做是对那次撤销再反过来一次。那次变更末尾的候补处理也一起反过来。

8.6 只反转那次变更改过的字段，别的字段以后被改成什么都保留。但要反转的每个字段，现在的值必须仍等于那次变更改成的值；新建的对象必须仍在，且所有字段都没再变过；删除的对象必须仍不存在。有一样不符就报 `UNDO_CONFLICT`。

8.7 点数和库存不按字段恢复，按账目反转：那次变更的每条账按原来的顺序各记一条金额相反的新账，`kind` 是 `undo` 或 `redo`，`bookingId` 照抄。所以后来别的收支不妨碍撤销。

8.8 反转之后还必须满足：可用点数和可用量不为负；3.6 的全部要求；没有预约、资格、停机、调价、定期加点、代付许可、账目余额指向不存在的对象。否则报 `UNDO_CONFLICT`。

8.9 反转之后，如果这次反转改过状态或恢复出来的预约里，有未结束而到期时刻已不晚于现在的，或恢复出来的定期加点 `nextAt` 已不晚于现在，报 `UNDO_TOO_LATE`。同时符合 8.6、8.8 的，报 `UNDO_CONFLICT`。

8.10 撤销失败时撤销记录不变，不会跳过去撤销更早的。`batch`、`applyDraft`、`bookSeries`、`cancelSeries`、导入都各是一次变更，一次撤销全部反转。

8.11 撤销和重做成功后同样按 4.1 处理候补，这部分属于撤销或重做自己这次变更。

## 9 同时修改

9.1 可以不等前一个调用结束就发下一个。所有调用按发起的先后逐个处理，结果和依次等待完全一样。一个失败不影响后面的。

9.2 `updateMember`、`updateMachine`、`updateMaterial`、`updateBooking` 和 `batch` 接受 `base`，表示调用方是看着版本 `base` 改的。`base` 是 0 到当前版本之间的整数，超出报 `INVALID`。

9.3 带 `base` 时逐个比较这次要改的字段：该字段在版本 `base` 时的值和现在的值不同，而且现在的值也不等于要改成的值，就是冲突。有冲突报 `CONFLICT`，错误带 `fields`，是冲突字段名的数组，按 ASCII 顺序，整个调用不生效。没改到同一字段的两处修改都保留。对象在版本 `base` 时不存在，按每个字段都不同算。`materials` 整个算一个字段。

9.4 带 `requestId`（1–64 位，字符同编号）时，同一个 `requestId` 只生效一次。再次用同样的方法、`input` 和其余 `opts` 调用，直接返回第一次的结果，什么都不再做，哪怕之后数据已经变了，或那次变更已被撤销。方法或内容不同报 `REQUEST_REUSED`。比较内容时不管对象里键的先后。

9.5 失败的调用、没产生变更的调用不占用 `requestId`，以后可以再用。`requestId` 对整个 `hall` 有效，不分 `actor`，重开后仍有效。

9.6 `batch(steps, opts)` 把 1–100 步合成一次变更，每步是 `{op, input}`，`op` 是第 2、3、4、6、7 节的任一写方法名。逐步执行，每步看到前面各步之后的数据。任何一步失败则整批不生效，报那一步的错误码，错误另带 `index`（从 0 开始）。每步的 `input` 格式不对也算那一步失败；`steps` 本身不是数组、长度不对或 `op` 不认识是整个调用 `INVALID`，不带 `index`。

9.7 `batch` 返回 `{results}`，每项是那一步单独调用时除 `rev`、`changed` 外的返回字段。`base` 对其中所有 `update…` 步骤生效，比较的“现在的值”是整批开始前的值。

9.8 `batch`、`importData`、`importCsv` 的 `opts` 另可带 `dryRun: true`：返回和此刻真做完全相同的结果或错误，但不留下自己的任何改动，也不查、不占 `requestId`。

9.9 `saveDraft({id, steps})` 存一份草稿，留着以后再执行。`id` 同 1.4 的编号，已有同名草稿就覆盖。`steps` 的要求同 9.6，每步的 `input` 这时不检查。草稿是 `{id, base, steps}`，`base` 是保存它的那次变更的 `rev`。`dropDraft({id})` 删除草稿。这几个方法和 `applyDraft` 不能放进 `batch` 或草稿的步骤里。

9.10 `applyDraft({id})` 执行草稿：效果、返回值、错误都和拿它的 `steps` 与 `base` 去调用 `batch` 一样，成功时在同一次变更里删除这份草稿，失败时草稿还在。撤销它会把草稿也恢复出来。

## 10 存储与断电恢复

10.1 数据目录里只有 `journal.log`、`snapshot.json`、`snapshot.tmp` 三个文件，都由程序自己管理，缺哪个都算空。所有对它们的改动都通过 `io` 的四个方法：`append(file, bytes)` 追加、`write(file, bytes)` 整个写入、`rename(from, to)`、`truncate(file, length)`。参数是绝对路径和 Buffer，返回 Promise，任何一步都可能失败，也可能写了一部分才失败。

10.2 `journal.log` 每行一次变更：8 位小写十六进制 CRC-32（`src/crc32.js`），一个空格，一行 JSON，一个 `\n`。CRC 算的是 JSON 的 UTF-8 字节。JSON 是带整数 `rev` 的对象，其余内容自定。

10.3 变更先追加到 `journal.log`，成功后才对外可见，调用才返回。`append` 失败报 `STORAGE`，数据保持原样；返回前用 `truncate` 把文件恢复到追加前的长度，这一步也失败的话，下一次追加之前先恢复，还不行就继续报 `STORAGE`。磁盘好了以后同一个 `hall` 能继续用。

10.4 `snapshot.json` 第一行是 8 位小写十六进制 CRC-32，后面是一行 JSON 和一个 `\n`，CRC 算的是这行 JSON 的 UTF-8 字节。JSON 内容自定。

10.5 `compact()` 收拢文件，返回 `{rev}`：先把全部数据写到 `snapshot.tmp`，再 `rename` 成 `snapshot.json`，最后把 `journal.log` 截成 0 长度。它不是变更，不改 `rev`，不丢任何历史。任何一步失败报 `STORAGE`，数据不受影响，`hall` 能继续用。

10.6 `journal.log` 里的变更达到 `compactEvery` 条后，写入成功的那次调用顺便自动收拢。自动收拢失败不影响这次调用的结果，以后的变更再试。

10.7 任何时刻断电（包括某次 `io` 调用只做了一半），重新打开后的数据都是正在进行的那次变更之前或之后的完整样子，已成功返回的变更一件不少；收拢到一半断电，变更不丢也不重复。

10.8 打开时，`journal.log` 末尾没有 `\n` 的部分是断电残留，丢弃并从文件里截掉。以 `\n` 结尾的行如果 CRC 不符、格式不对或 `rev` 接不上，或 `snapshot.json` 校验不过，报 `CORRUPT`，不改动任何文件。

10.9 重新打开后，除了时间推进带来的变化，一切和关闭前相同：任何版本的数据、历史、账目、通知、下一个编号、各 `actor` 能撤销和重做什么、`requestId`。

10.10 `close()` 等已经发起的调用做完后返回，可以重复调用。之后的其他调用报 `CLOSED`。

## 11 整体导出与导入

11.1 `exportData({rev?})` 返回一段 JSON 文字，内容是 `{format: "makerhall", version: 1, rev, at, nextBooking, nextClosure, nextSeries, nextTopup, members, machines, materials, certs, rates, allowances, topups, closures, bookings}`。各数组与 `state()`（14.1）相同，但会员没有 `held`，材料没有 `reserved`。草稿不导出，导入也不动草稿。四个 `next…` 是下一个编号的数字部分，一开始是 1。写了 `rev` 就导出那个版本时的样子。

11.2 数据相同、`rev` 和 `at` 也相同时，两次导出的文字逐字节相同，与怎么走到这一步、是否重开过、是不是副本无关。

11.3 `importData(text, opts)` 让会员、机器、材料、资格、调价、代付许可、定期加点、停机、预约和文件完全一致：没有的新建，不同的改掉，文件里没有的删除。返回 `{added, updated, removed, unchanged}`，是九类对象合计的个数。文件的 `rev`、`at` 只要求是非负整数，不影响本地版本和时间。四个 `next…` 取本地和文件中较大的。与本地没有差别就不产生变更；只有 `next…` 变大也算有变更。

11.4 导入造成的余额和库存差额记账，`kind` 是 `import`：先会员后材料，各按编号的 ASCII 顺序。被删除的会员和材料记到 0。

11.5 文件有问题时报 `IMPORT`，带 `problems`，是 `{path}` 的数组。不是合法 JSON、根部字段不对（多、少、类型错）、`next…` 不大于文件里已用的最大编号时，只报一项 `path` 为空串的。

11.6 否则列出每个有问题的对象，`path` 形如 `bookings[3]`，下标从 0 开始，每个对象最多一次，按 `members`、`machines`、`materials`、`certs`、`rates`、`allowances`、`topups`、`closures`、`bookings` 再按下标排列。分四步判断，前一步有问题的预约不参加后一步。

- 第一步，对象自身：字段不全或多余、值不合规、不符合 3.3 的表（`charged` 还要在 0 到 `cost` 之间，`offerUntil` 不晚于 `start`），或编号与前面的对象重复。资格以会员加机器为编号，调价以机器加 `from`、代付许可以付款人加会员为编号。`topups` 的 `left` 是 1–100。
- 第二步，引用：提到的会员、机器、材料在文件里没有。
- 第三步，占用预约：资格不够，要代付却没有许可，与停机重叠，或与文件里排在前面的占用预约冲突。有问题的资格、许可、停机当作不存在；机器本身有问题时，不判断它上面的预约。
- 第四步，会员的 `balance` 小于冻结点数，材料的 `stock` 小于预留量，算这个会员或材料有问题；代付许可的 `limit` 小于这一对占用预约的 `cost` 之和，算这条许可有问题。`balance` 和 `stock` 必须是非负安全整数，否则在第一步就算有问题。

11.7 导入不查名额，也不管预约、定期加点是否早该到期；早该到期的由下一次调用按 5.4 补记。

11.8 任何版本的导出，导入到空目录后再导出，除 `rev`、`at` 外与原文一致。

## 12 表格

12.1 `exportCsv(kind, {rev?})` 返回 CSV 文字，`kind` 和列如下，列按此顺序，行的顺序同 `state()`，`ledger` 按 `seq`。写了 `rev` 就是那个版本时的样子。

| kind | 列 |
| --- | --- |
| `members` | `id,name,tier,balance,held` |
| `machines` | `id,name,rate,buffer,guarded` |
| `materials` | `id,name,stock,reserved` |
| `bookings` | `id,seriesId,memberId,payerId,machineId,start,end,materials,note,status,cost,charged,offerUntil,createdAt,closedAt` |
| `ledger` | `seq,rev,at,account,ownerId,kind,amount,bookingId` |

12.2 每行（含最后一行）以 `\r\n` 结尾。格子含逗号、双引号、回车或换行时用双引号包住，内部双引号写两个，其他情况不加引号。`null` 是空格子。时间写成 `2026-01-05T09:00:00.000Z` 的样子，`ledger` 的 `at` 也是。`materials` 列写成 `glue:2;wood:3`，按材料编号的 ASCII 顺序。

12.3 `importCsv(kind, text, opts)` 只收 `members`、`machines`、`materials`，其他 `kind` 报 `INVALID`。第一行是列名，可以少列、顺序随意，但必须有 `id`；列名不认识或重复就是第一行有问题。接受开头的 BOM，接受 `\n` 或 `\r\n` 换行，末行可以没有换行，跳过完全空的行。加引号的格子里可以有换行和逗号。

12.4 逐行处理：编号已存在就只改表里有的列，不存在就新建（账目按行的先后），此时必须有 `name` 列，机器还必须有 `rate` 列，其余没有的列取 2.1 的默认值。`balance`、`stock` 是要改成的数，差额记账，`kind` 是 `import`，不改没提到的对象。`held`、`reserved` 列不管写了什么都忽略。

12.5 数字是十进制整数，不带正号、多余的零或空格；`guarded` 只能是 `true` 或 `false`。空格子就是空文本，不表示“不改”。

12.6 有问题时报 `IMPORT`，带 `problems`，是 `{line}` 的数组，列出所有有问题的行，从小到大。`line` 是这条记录开始处在文件里的行号，从 1 开始，格子里的换行也算行。第一行有问题时只报它。有问题的情况是：格子数和列名数不同；引号用错（没有闭合、出现在没加引号的格子中间、闭合后还有别的字符）；值不合规；编号在前面的行出现过；新建时缺必需的列；改动本身按第 2、6 节会报错；改后 `balance` 小于冻结点数或 `stock` 小于预留量。

12.7 编号重复是和前面所有的行比，哪怕前面那一行自己有问题。

12.8 返回 `{added, updated, removed, unchanged}`，按行计数，`removed` 总是 0。改 `guarded` 时按 6.2 退回候补。

12.9 自己导出的 `members`、`machines`、`materials` 表导入到空目录得到同样的对象，导入回原处不产生变更。

## 13 副本

13.1 `changes({after?, limit?})` 返回 `{changes, rev, more}`：`rev` 大于 `after`（默认 0）的变更，最多 `limit` 条（1–1000，默认 100），`rev` 是当前版本，`more` 表示后面还有。每条变更是带 `rev` 的普通对象，其余内容自定，经 `JSON.stringify`、`JSON.parse` 后仍能用。

13.2 用 `replica: true` 打开的是副本。副本的查询不补记到期变化，写方法、`undo`、`redo` 和导入都报 `READ_ONLY`。`compact`、`changes`、`close` 照常。

13.3 `apply(changes)` 把别处 `changes()` 的结果并进副本，返回 `{applied, skipped, rev}`。不是副本报 `NOT_REPLICA`，参数不是数组或元素不是带正整数 `rev` 的对象报 `INVALID`。必须按 `rev` 从小到大、连续，否则 `INVALID`。

13.4 本地已有的版本如果内容相同就跳过，内容不同报 `DIVERGED`。第一条新的变更必须正好接在本地版本后面，否则报 `GAP`。报错时整批都不生效。`DIVERGED` 先于 `GAP` 判断。

13.5 副本收到第 N 版后，和来源在第 N 版时完全一样：10.9 列出的每一样都相同。

13.6 副本目录关闭后不带 `replica` 重新打开，就成为正常的 `hall`，从那一刻起自己补记到期变化，能接着撤销、重做、识别 `requestId`。正常目录也可以改用副本方式打开。

## 14 查询

14.1 `state({rev?, at?})` 返回 `{rev, at, members, machines, materials, certs, rates, allowances, topups, closures, bookings, drafts}`。`at` 是该版本变更的时刻，版本 0 为 0。会员是 `{id, name, tier, balance, held}`，机器是 `{id, name, rate, buffer, guarded}`，材料是 `{id, name, stock, reserved}`，资格是 `{memberId, machineId, until}`，调价见 2.7，代付许可见 2.9，定期加点见 7.6，停机见 6.1，预约见 3.1，草稿见 9.9。会员、机器、材料、草稿按编号的 ASCII 顺序，资格按会员再按机器，调价按机器再按 `from`，代付许可按付款人再按会员，定期加点、停机、预约按编号的数字从小到大。

14.2 写 `rev` 得到那个版本的样子，大于当前版本报 `NOT_FOUND`（`exportData`、`exportCsv` 的 `rev` 相同）。写 `at` 得到 `at` 不晚于它的最后一个版本。两个都写报 `INVALID`。

14.3 `history({after?, limit?, actor?})` 返回 `rev` 大于 `after` 的变更数组，每项 `{rev, at, actor, op, target}`，从早到晚，最多 `limit` 条（1–1000，默认 100），写了 `actor` 只要他的。`op` 是方法名，补记的见 5.1。`target` 只有 `undo`、`redo` 有值，是最初那次变更的 `rev`，其他为 `null`。

14.4 `ledger({account?, ownerId?, after?})` 返回账目数组，`notices({memberId?, after?})` 返回通知数组，`after` 是 `seq`，条件都要满足，按 `seq` 从小到大。查不到的编号得到空数组。

14.5 `statement({memberId, from, to})` 返回 `{memberId, opening, closing, entries}`：`entries` 是该会员 `at` 在时段内的点数账目，`opening` 是时段开始前的余额，`closing` 是时段结束时的余额。会员不存在报 `NOT_FOUND`。

14.6 `usage({from, to})` 返回数组，对每台现有机器给出 `{machineId, done, missed, cancelled, expired, points}`，按机器编号的 ASCII 顺序。四个计数是现在处于该状态、`closedAt` 在时段内的预约数。`points` 是这台机器的预约带 `bookingId` 的点数账目在时段内的净支出，撤销退回的要减掉；`bookingId` 现在不存在的不算。

14.7 `freeSlots({machineId, from, to, slots, memberId?})` 返回数组，是所有能订的 `start`：一格的整数倍，晚于现在，不早于 `from`，`start` 加 `slots` 格（1–32）不晚于 `to`，按 3.6 与现有占用预约和停机都不冲突；写了 `memberId` 时还要资格够用。不管名额、点数和材料。`to − from` 最多 31 天。机器或会员不存在报 `NOT_FOUND`。

14.8 `diff({from, to})` 比较两个版本的 `state()`，返回数组，每项 `{table, id, change, fields}`。`from`、`to` 是 0 到当前版本之间的版本号，大于当前版本报 `NOT_FOUND`，谁大谁小都可以。`table` 是 `state()` 里的数组名，`change` 是 `added`、`removed` 或 `changed`，`fields` 在 `changed` 时是不同字段的名字、按 ASCII 顺序，另两种是空数组。只列有差别的，按 14.1 里数组出现的先后，同一类里按 14.1 的顺序。资格的 `id` 写成 `ann:laser` 的样子，代付许可的写成 `付款人:会员`，调价的 `id` 是机器编号、冒号、`from` 的十进制数。

14.9 14.5–14.7 的 `from`、`to` 是任意时间，必须 `from < to`，否则 `INVALID`。查询的参数对象整个省略等同 `{}`。

## 15 命令行

15.1 `await runCli(argv, {stdout, stderr, clock?})` 返回退出码。`stdout`、`stderr` 有 `write(text)`。第一个参数是数据目录（相对路径按当前目录算），第二个是命令。每次运行打开目录、做一件事、关闭。

15.2 `<目录> call <方法> [JSON …]`：后面每个参数是一段 JSON，按位置传给该方法，成功后向 `stdout` 写一行返回值的 JSON。方法是上文 `hall` 除 `close`、`apply` 外的任一方法。

15.3 `<目录> export <文件>`：把 `exportData()` 的文字写进文件，输出一行 `{"rev":N}`。`<目录> csv <kind> <文件>` 同样写 `exportCsv(kind)`。目标文件先写在旁边再换名，失败时原文件不变。目标在数据目录里面报 `INVALID`，什么都不写。

15.4 `<目录> import <文件> --actor <编号> [--dry-run]`：按 `importData` 导入，输出一行返回值的 JSON。

15.5 成功退出 0。`HallError` 向 `stderr` 写一行，以错误码加英文冒号开头，退出 1；读写目标文件失败按 `STORAGE` 处理。命令或方法不认识、`call` 的参数比方法能收的多、其他命令的参数个数或选项不对、`call` 的参数不是合法 JSON，向 `stderr` 写一行以 `USAGE:` 开头的文字，退出 2，不打开目录。失败时 `stdout` 没有输出。

## 16 交付

16.1 `npm test` 要通过。请为自己写的规则补上测试。

16.2 不加依赖，不联网，不要求多进程同时用一个目录。
