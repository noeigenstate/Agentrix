# 题 17：每条检查出自提示里的哪一条

`prompt.md` 的规则都有编号，每条检查的标题开头写着它依据的编号（如 `[3.8, 3.9]`），一条检查常同时用到几条规则。`hidden/` 共 163 条，`strict/` 共 53 条。下面按规则列出原文开头和依据它的检查；16.1、16.2 是交付要求，没有对应检查。`variants/variants.test.js` 核对：标题里的编号都存在，除这两条外每条规则都有检查，标题都列在这里。

## 1.1

> `await openHall({dir, clock?, io?, compactEvery?, replica?})` 打开一个数据目录，返回 `hall`。`dir` 是绝对路径，不存在就新建。`clock` 是 `{now()}`，返回 UTC 纪元毫秒……

- `hidden/catalog.js`：an empty folder opens at version 0 with every list empty
- `hidden/storage.js`：a folder is made when missing, and a left-over snapshot.tmp is ignored

## 1.2

> `hall` 的方法全部返回 Promise，失败时以 `HallError` 拒绝，调用方看 `error.code`，个别错误另带下文写明的字段。错误的文字随意。

- `strict/rules.js`：failures are HallError, from opening too

## 1.3

> 失败的调用不留下任何自己的改动：数据、账目、通知、编号、撤销记录、`requestId` 都和没调用过一样。调用前按第 5 节补记的到期变化不算它的改动，照常保留。

- `hidden/catalog.js`：adding an id twice is EXISTS and leaves nothing behind
- `hidden/bookings.js`：numbers are given in order and a refused booking uses none
- `hidden/time.js`：a refused call still leaves the overdue changes recorded
- `hidden/together.js`：one failing step undoes the whole batch and says which it was
- `hidden/storage.js`：a failed append is STORAGE, leaves no trace in memory or on disk, and the hall goes on
- `strict/history.js`：undo straight after any change restores the state before it, redo the one after (sequence ${seed})

## 1.4

> 编号（会员、机器、材料、`actor`）匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`，区分大小写。会员编号和 `actor` 都不能是 `system`。`constructor` 这样的词是合法编号。三类对象各自编号，互不相干。

- `hidden/catalog.js`：ids: words like constructor are fine, one id can name one thing of each kind, system is not allowed

## 1.5

> 名称 `name` 是长度 1–60 的字符串（按 `string.length`），首尾没有空白，不含 `U+0000`–`U+001F` 和 `U+007F`。备注 `note`、停机原因 `reason` 是长度 0–200 的字符串，可以含换行，默认空串。

- `hidden/catalog.js`：names of 1 to 60 characters without outer blanks or control characters

## 1.6

> 时间都是 UTC 纪元毫秒的非负安全整数。一格是 15 分钟，即 900000 毫秒。预约和停机的 `start`、`end` 必须是一格的整数倍且 `start < end`，预约最长 32 格。时间段都含起点、不含终点。

- `hidden/bookings.js`：slots are whole quarter hours, forwards, at most 32 long
- `hidden/bookings.js`：neighbours may touch; any overlap is BUSY
- `hidden/accounts.js`：a statement opens, lists and closes over a half-open span

## 1.7

> 所有数量都是安全整数，不接受小数、数字字符串。除特别说明外，对象参数里出现没列出的字段、缺必填字段、类型或范围不对，都报 `INVALID`。值为 `undefined` 等同没写，`null` 不等同没写。

- `hidden/catalog.js`：unknown, missing, null and loosely typed fields are INVALID; undefined counts as absent
- `strict/rules.js`：every write refuses an extra field and a missing one

## 1.8

> 写方法都是 `方法(input, opts)`，`opts` 是 `{actor, requestId?, base?}`，`actor` 必填。只有第 9 节写明能用 `base` 的方法接受 `base`，别的方法带了报 `INVALID`。`undo`、`redo` 没有 `input`……

- `hidden/catalog.js`：actor is required, and base only goes where it is allowed
- `strict/rules.js`：every write refuses an extra field and a missing one

## 1.9

> 写方法成功都返回 `{rev, changed, …}`：产生了变更时 `rev` 是这次变更的版本号、`changed` 为 `true`；没有实际改动时不产生变更……

- `hidden/catalog.js`：an update that changes nothing reports the current version and makes none
- `hidden/undo.js`：undo and redo are new versions that name the change they go back to
- `hidden/transfer.js`：reading in what is already there makes no version

## 1.10

> 参数在调用那一刻取值，调用后再改原对象没有影响。返回值改了也不影响 `hall` 里的数据。

- `hidden/catalog.js`：arguments are taken when the call is made and results are the caller's own
- `strict/rules.js`：steps of a batch and of a draft are taken when the call is made

## 1.11

> 一次调用同时有几种错误时，先后是：`CLOSED`、`READ_ONLY`、`INVALID`，然后结算到期（第 5 节），再判 `requestId`，再判 `NOT_FOUND`，最后是各方法自己写的先后。

- `hidden/catalog.js`：the order of errors: input before lookup, lookup before rules

## 2.1

> 会员 `{id, name, tier}`，`tier` 是 `basic` 或 `pro`，默认 `basic`。机器 `{id, name, rate, buffer, guarded}`：`rate` 是每格点数，0–10000；`buffer` 是每次使用后的收尾分钟数……

- `hidden/catalog.js`：defaults, zero balances and ASCII order in the lists

## 2.2

> `addMember`、`addMachine`、`addMaterial` 的 `input` 就是上面的字段，编号已存在报 `EXISTS`。

- `hidden/catalog.js`：adding an id twice is EXISTS and leaves nothing behind

## 2.3

> `updateMember`、`updateMachine`、`updateMaterial` 的 `input` 是 `id` 加上至少一个要改的字段（`id` 不能改），对象不存在报 `NOT_FOUND`。改等级和费率只影响以后算的价钱，已经算好的 `cost` 不变。

- `hidden/catalog.js`：an update that changes nothing reports the current version and makes none
- `hidden/catalog.js`：a new rate or tier leaves the price of what is already booked

## 2.4

> 把 `buffer` 改大后，如果已有的占用预约（3.2）之间会冲突，报 `BUSY`。

- `hidden/catalog.js`：a buffer that makes booked slots collide is refused, one that fits is kept
- `hidden/transfer.js`：machine rows obey the same rules as updateMachine

## 2.5

> `removeMember`、`removeMachine`、`removeMaterial` 的 `input` 是 `{id}`。以下情况报 `IN_USE`：有任何状态的预约提到它（会员含付款人……

- `hidden/catalog.js`：things still in use cannot be removed
- `hidden/catalog.js`：a finished booking still counts as use, for its payer and its materials too
- `hidden/undo.js`：a removed thing comes back unless someone added it again
- `strict/rules.js`：once a booking is undone it no longer keeps its member
- `strict/exchange.js`：finished bookings need their members, machines and materials as well

## 2.6

> `certify({memberId, machineId, until})` 登记会员使用某台机器的资格，有效到 `until`。`until` 必须晚于现在，否则 `TOO_LATE`。同一对会员和机器只有一条……

- `hidden/catalog.js`：a guarded machine needs a certificate that lasts to the end of the booking

## 2.7

> `setRate({machineId, rate, from})` 预先安排调价，记录是 `{machineId, from, rate}`：`start` 不早于 `from` 的预约按这个费率算价。`from` 是一格的整数倍，必须晚于现在……

- `hidden/catalog.js`：the price follows the rate in force when the booking starts, not when it is made
- `hidden/catalog.js`：a rate change is planned ahead, replaced in place and cannot be cleared once it holds

## 2.8

> 一次预约的费率只看它的 `start`：取这台机器 `from` 不晚于 `start` 的调价里 `from` 最大的一条，没有就用机器自己的 `rate`。整个预约用同一个费率，算价那一刻是几点无关。

- `hidden/catalog.js`：the price follows the rate in force when the booking starts, not when it is made
- `hidden/long.js`：a top-up overnight wins a slot at the price of its day
- `strict/rules.js`：moves, series and offers all use the rate of the day they fall on

## 2.9

> 代付：`allowPayer({payerId, memberId, limit})` 登记许可 `{payerId, memberId, limit}`，让 `memberId` 的预约可以由 `payerId` 付点数。`limit` 是 1–1000000……

- `hidden/catalog.js`：a payer holds and pays the points, the tier and the quota stay the member's
- `hidden/catalog.js`：a sponsored total may reach the limit but not pass it, and the limit may not drop below it
- `hidden/accounts.js`：notices go to the member, not to the payer
- `strict/rules.js`：a payer's limit binds a move, and the late fee is the payer's
- `strict/rules.js`：a raised limit makes as many offers as it covers

## 3.1

> 预约的全部字段是 `{id, seriesId, memberId, payerId, machineId, start, end, materials, note, status, cost, charged, offerUntil, createdAt, closedAt}`。`material……

- `hidden/catalog.js`：a payer holds and pays the points, the tier and the quota stay the member's
- `hidden/bookings.js`：a booking has exactly the listed fields

## 3.2

> `status` 有八种。`waiting` 是候补。`offered` 是候补轮到了、等确认。`booked` 是已订。`active` 是使用中。这四种叫未结束。`done`、`missed`、`cancelled`、`expired` 叫已结束……

- `hidden/bookings.js`：an ended booking stays as it is and holds nothing

## 3.3

> 各状态的其余字段必须是下表的样子。`closedAt` 是进入已结束状态的时刻。

- `hidden/bookings.js`：a booking has exactly the listed fields
- `hidden/transfer.js`：the fields of a booking have to fit its status
- `strict/rules.js`：an offer or a place in the queue is given up for free at the last minute

## 3.4

> 价钱 `cost` = 费率 × 格数，`pro` 会员按 80% 算、不是整数时向上取整。价钱在预约变成 `booked` 或 `offered` 的那一刻按当时登记的费率（2.8）和等级算一次；`offered` 确认后沿用轮到时的价钱。

- `hidden/catalog.js`：a new rate or tier leaves the price of what is already booked
- `hidden/catalog.js`：the price follows the rate in force when the booking starts, not when it is made
- `hidden/bookings.js`：a pro member pays 80 percent, rounded up
- `hidden/time.js`：confirming keeps the price of the offer
- `strict/rules.js`：sent back and offered again, a booking is priced anew

## 3.5

> 会员的冻结点数 `held` 是由他付款的占用预约的 `cost` 之和，可用点数是 `balance − held`。材料的预留量 `reserved` 是占用预约里该材料的数量之和，可用量是 `stock − reserved`。任何时候可用点数和可用量都不能为负。

- `hidden/catalog.js`：a payer holds and pays the points, the tier and the quota stay the member's
- `hidden/bookings.js`：an ended booking stays as it is and holds nothing
- `hidden/accounts.js`：points and stock can be taken only down to what bookings hold
- `hidden/accounts.js`：balances always equal their entries
- `hidden/long.js`：after 250 mixed calls every version keeps the rules (sequence ${seed})

## 3.6

> 同一台机器的两个占用预约，任何一个的开始都不能早于另一个的结束加上机器的 `buffer`。占用预约的时段不能和停机时段重叠（这里不算 `buffer`）。`guarded` 机器上的占用预约……

- `hidden/catalog.js`：a buffer that makes booked slots collide is refused, one that fits is kept
- `hidden/catalog.js`：a guarded machine needs a certificate that lasts to the end of the booking
- `hidden/bookings.js`：neighbours may touch; any overlap is BUSY
- `hidden/bookings.js`：an ended booking stays as it is and holds nothing
- `hidden/time.js`：a closure puts bookings back in the queue without charge, and lifting it offers them again
- `hidden/accounts.js`：free slots are exactly the starts that book accepts
- `hidden/long.js`：after 250 mixed calls every version keeps the rules (sequence ${seed})
- `strict/rules.js`：the buffer holds on both sides of a booking but not against closures
- `strict/history.js`：undo of a buffer, a certificate or a limit that bookings now rely on is refused

## 3.7

> 名额：`basic` 会员最多同时有 2 个占用预约，`pro` 最多 5 个。名额只在新订（3.8、3.14）和候补轮到（4.2）时查，其他操作不查。

- `hidden/bookings.js`：two bookings at a time for basic, five for pro; waiting ones do not count
- `strict/rules.js`：offers count towards the quota as they are made
- `strict/history.js`：undo does not ask about the quota

## 3.8

> `book({memberId, machineId, start, end, payerId?, materials?, note?, wait?})` 新订……

- `hidden/catalog.js`：a guarded machine needs a certificate that lasts to the end of the booking
- `hidden/catalog.js`：a sponsored total may reach the limit but not pass it, and the limit may not drop below it
- `hidden/bookings.js`：a booking has exactly the listed fields
- `hidden/bookings.js`：the reasons come in the stated order

## 3.9

> `book` 带 `wait: true` 时，如果只是遇到 `BUSY`、`QUOTA`、`PAYER`、`POINTS`、`STOCK`，就改为建立 `waiting` 预约；都通过时仍直接 `booked`。`wait` 是布尔值，默认 `false`。

- `hidden/bookings.js`：wait queues what is only full, and does not hide other errors

## 3.10

> 预约编号是 `B1`、`B2`……按建立先后递增。编号用过就不再给别的预约，哪怕那次预约被撤销；重做时恢复原编号。停机编号 `C1`……和系列编号 `S1`……同样处理。

- `hidden/bookings.js`：numbers are given in order and a refused booking uses none
- `hidden/undo.js`：numbers of undone bookings are not used again, and redo brings the number back
- `strict/rules.js`：a series with nothing made tells the first reason and uses no numbers
- `strict/rules.js`：closures may overlap and touch; a refused one uses no number and moves nothing
- `strict/history.js`：numbers used by undone bookings stay used after a restart

## 3.11

> `move({id, start, end, machineId?})` 改时段，可以换机器，返回 `{booking}`。先后是：不是 `booked` 报 `STATE`；现在离原 `start` 不足 2 小时，或新 `start` 不晚于现在……

- `hidden/bookings.js`：moving frees the old slot, keeps the number and prices the new slot afresh
- `hidden/bookings.js`：moving counts its own points as free, but no more than that
- `hidden/bookings.js`：a booking can be moved until two hours before it starts
- `strict/rules.js`：moves, series and offers all use the rate of the day they fall on
- `strict/rules.js`：a payer's limit binds a move, and the late fee is the payer's
- `strict/rules.js`：a move hands its old slot to the queue

## 3.12

> `updateBooking({id, note?, materials?})` 至少改一项，返回 `{booking}`。`note` 任何状态都能改。`materials` 整个替换，只有未结束的预约能改，否则 `STATE`；占用预约改后材料不够报 `STOCK`。

- `hidden/bookings.js`：notes change at any time, materials only while the booking is open and in stock
- `hidden/together.js`：booking edits merge by field, materials as one, and offers are not in the way
- `strict/rules.js`：asking for less lets the next in line have it, in the same change

## 3.13

> `cancel({id})` 取消，返回 `{booking}`。`waiting`、`offered` 免费。`booked` 在离 `start` 还有 2 小时或更久时免费，否则实扣 `cost` 的一半，向上取整。其他状态报 `STATE`。

- `hidden/bookings.js`：cancelling is free up to exactly two hours before, then costs half rounded up
- `strict/rules.js`：a payer's limit binds a move, and the late fee is the payer's
- `strict/rules.js`：an offer or a place in the queue is given up for free at the last minute

## 3.14

> `bookSeries({memberId, machineId, start, end, everyDays, count, payerId?, materials?, note?, onBusy?})` 订一串。第一次是 `start`–`end`……

- `hidden/bookings.js`：a series fails as a whole, and earlier dates count for later ones
- `hidden/bookings.js`：a series skips or queues the dates it cannot have
- `strict/rules.js`：moves, series and offers all use the rate of the day they fall on
- `strict/rules.js`：a series with nothing made tells the first reason and uses no numbers

## 3.15

> `cancelSeries({seriesId, from?})` 取消这个系列里状态是 `waiting`、`offered`、`booked` 且 `start` 不早于 `from` 的预约，`from` 省略就是全部，每个各按 3.13 扣点。返回 `{bookings}`，只含这次取消的……

- `hidden/bookings.js`：cancelling a series takes only what is still open from the given time, each at its own price

## 3.16

> `checkIn({id})` 开始使用，返回 `{booking}`。先后是：不是 `booked` 报 `STATE`；早于 `start` 前 15 分钟报 `TOO_EARLY`；这台机器上还有别的 `active` 报 `BUSY`。成功后为 `active`。

- `hidden/bookings.js`：checking in opens a quarter of an hour early and waits for the machine
- `strict/rules.js`：one booking ends and the next checks in at the same instant

## 3.17

> `finish({id, used?})` 提前结束使用中的预约，返回 `{booking}`。先判断不是 `active` 报 `STATE`，再判断用量。实用格数是从 `start` 到现在的时长除以一格、向上取整，最少 1，最多为预约格数。实扣点数是 `cost × 实用格数 ÷ 预约格数`……

- `hidden/bookings.js`：finishing early charges the slots begun and the materials used
- `hidden/bookings.js`：at least one slot is charged, even when finished before the start
- `strict/rules.js`：finishing on the quarter charges no extra one, and the rest of the slot is offered

## 4.1

> 每一次变更（包括到期变化、撤销、重做、导入）在自己的改动做完之后、作为同一次变更的最后一步，处理一遍候补。`batch`、`applyDraft` 和导入也只在最后处理一遍。

- `hidden/time.js`：a freed slot is offered in the same change, for half an hour, at the price of that moment
- `hidden/time.js`：points, stock, quota, limits and certificates that arrive also make offers
- `hidden/time.js`：a batch that frees a slot and books it leaves the queue waiting
- `hidden/undo.js`：undoing a cancellation takes back the offer it led to
- `hidden/undo.js`：a slot freed by undo is offered in the undo itself
- `hidden/transfer.js`：overdue things may be read in and are settled by the next call at the local time
- `hidden/transfer.js`：a table that brings points makes offers, once, and its dry run says the same
- `hidden/long.js`：a top-up overnight wins a slot at the price of its day
- `hidden/long.js`：a draft made before a closure still applies, around what has changed
- `strict/rules.js`：a raised limit makes as many offers as it covers
- `strict/rules.js`：asking for less lets the next in line have it, in the same change
- `strict/rules.js`：a move hands its old slot to the queue
- `strict/rules.js`：finishing on the quarter charges no extra one, and the rest of the slot is offered

## 4.2

> 处理时按编号从小到大看每个 `waiting` 预约。如果它的 `start` 晚于这次变更的时刻，并且资格、时段、名额、代付、点数、材料按 3.8 都能通过，就变成 `offered`，价钱按当时算……

- `hidden/time.js`：a freed slot is offered in the same change, for half an hour, at the price of that moment
- `hidden/time.js`：an offer never lasts past the start of the booking
- `hidden/time.js`：the queue goes by number, passes over who cannot have the slot, and counts who just got one
- `hidden/long.js`：a closed morning: queue, lapse, next in line, and an undo that comes too late
- `strict/rules.js`：moves, series and offers all use the rate of the day they fall on
- `strict/rules.js`：a raised limit makes as many offers as it covers
- `strict/rules.js`：offers count towards the quota as they are made
- `strict/rules.js`：what starts at the very moment of the change is not offered; what starts later is
- `strict/rules.js`：a booking sent back to the queue stands before everyone with a higher number

## 4.3

> `confirm({id})` 确认，`offered` 变 `booked`，返回 `{booking}`。不是 `offered` 报 `STATE`。

- `hidden/time.js`：confirming keeps the price of the offer

## 4.4

> 候补只在有变更时处理。没轮到的候补不挡别人直接 `book` 同一时段。

- `hidden/time.js`：a batch that frees a slot and books it leaves the queue waiting

## 5.1

> 每个未结束的预约和每条定期加点（7.6）都有一个到期时刻，到了就发生变化：

- `hidden/time.js`：each status ends exactly at its due time
- `hidden/time.js`：time running out completes a booking and uses everything
- `hidden/time.js`：overdue changes are recorded one by one at their own times, offers and their expiry included
- `strict/rules.js`：what starts at the very moment of the change is not offered; what starts later is

## 5.2

> 除 `apply` 和 `close` 外，每个调用（查询也一样）轮到它时，先把到期时刻不晚于现在的变化全部补记，再做自己的事。正好到期就算到期。

- `hidden/time.js`：each status ends exactly at its due time
- `hidden/time.js`：a refused call still leaves the overdue changes recorded
- `hidden/storage.js`：a look that cannot record what time brought is STORAGE, and works once the disk does
- `strict/rules.js`：one booking ends and the next checks in at the same instant
- `strict/exchange.js`：the command line settles time before it answers

## 5.3

> 补记一次只处理一项：取到期时刻最早的；时刻相同时定期加点在预约前面，同类里编号小的在前。每项作为一次单独的变更，`actor` 是 `system`，时刻 `at` 是它的到期时刻，末尾按 4.1 处理候补；然后重新挑下一个，直到没有到期的。所以隔很久才调用一次，和一直有人调用……

- `hidden/time.js`：overdue changes are recorded one by one at their own times, offers and their expiry included
- `hidden/time.js`：ties go to the lower number, and top-ups come before bookings
- `hidden/time.js`：one late look gives the same versions, times, accounts and notices as looking every quarter of an hour
- `hidden/undo.js`：what time did is not undone, and blocks undo of what it changed
- `hidden/long.js`：a closed morning: queue, lapse, next in line, and an undo that comes too late
- `hidden/long.js`：a top-up overnight wins a slot at the price of its day
- `strict/rules.js`：what starts at the very moment of the change is not offered; what starts later is
- `strict/rules.js`：top-ups that fell behind are paid round by round between other changes
- `strict/history.js`：what time changed counts as a change since the base version

## 5.4

> 时间只进不退。`hall` 的现在是 `clock.now()` 和最后一次变更的 `at` 中较晚的一个，在轮到该调用处理时取。到期时刻早于最后一次变更的 `at` 时（比如导入了早该到期的预约或定期加点），补记的 `at` 取后者。

- `hidden/time.js`：the hall's time never goes back
- `hidden/time.js`：a standing top-up pays each round at its time and then disappears
- `hidden/transfer.js`：overdue things may be read in and are settled by the next call at the local time
- `strict/history.js`：time does not go back over a restart

## 6.1

> `addClosure({machineId, start, end, reason?})` 登记停机，返回 `{closure}`，即 `{id, machineId, start, end, reason}`。`end` 必须晚于现在……

- `hidden/time.js`：a closure puts bookings back in the queue without charge, and lifting it offers them again
- `strict/rules.js`：closures may overlap and touch; a refused one uses no number and moves nothing

## 6.2

> 退回候补：`addClosure`、`certify`、`uncertify`、把 `guarded` 改成 `true`，都可能让已有占用预约不再满足 3.6 的停机或资格要求。这些预约在同一次变更里变回 `waiting`，编号不变，`cost` 归 0……

- `hidden/time.js`：a closure puts bookings back in the queue without charge, and lifting it offers them again
- `hidden/time.js`：losing or shortening a certificate, or guarding a machine, sends bookings back to the queue
- `hidden/undo.js`：undoing a closure gives bookings their old place and price back, unlike lifting it
- `hidden/transfer.js`：machine rows obey the same rules as updateMachine
- `hidden/long.js`：a closed morning: queue, lapse, next in line, and an undo that comes too late
- `hidden/long.js`：a draft made before a closure still applies, around what has changed
- `strict/rules.js`：a booking sent back to the queue stands before everyone with a higher number
- `strict/rules.js`：sent back and offered again, a booking is priced anew
- `strict/exchange.js`：diff shows what a closure did to bookings and members

## 6.3

> 如果这样的预约里有 `active`，或有 `start` 已不晚于现在的 `booked`，整个操作报 `BUSY`。

- `hidden/time.js`：a closure over a booking in use, or already begun, is refused
- `hidden/time.js`：losing or shortening a certificate, or guarding a machine, sends bookings back to the queue
- `strict/rules.js`：closures may overlap and touch; a refused one uses no number and moves nothing

## 7.1

> 点数和库存的每次增减都记一条账 `{seq, rev, at, account, ownerId, kind, amount, bookingId}`。`seq` 从 1 连续递增，`account` 是 `points` 或 `stock`，`ownerId` 是会员或材料编号……

- `hidden/accounts.js`：every entry carries its number, version, time and owner
- `hidden/accounts.js`：nothing of amount zero is entered
- `hidden/accounts.js`：balances always equal their entries
- `hidden/long.js`：after 250 mixed calls every version keeps the rules (sequence ${seed})

## 7.2

> `grant({memberId, points})` 加减点数，`points` 是 −1000000 到 1000000 之间的非零整数，减到可用点数为负报 `POINTS`，`kind` 为 `grant`。`restock({materialId, qty})` 同样加减库存……

- `hidden/accounts.js`：every entry carries its number, version, time and owner
- `hidden/accounts.js`：points and stock can be taken only down to what bookings hold

## 7.3

> `transfer({fromId, toId, points})` 转点数，`points` 是 1–1000000，两人不能相同（`INVALID`），转出方可用点数不够报 `POINTS`。先记转出方的负数，再记转入方的正数，`kind` 都是 `transfer`。

- `hidden/accounts.js`：a transfer is two entries, giver first, and only of free points

## 7.4

> 预约实扣点数的 `kind` 是 `charge`，记在付款人头上，用掉材料是 `use`，都带 `bookingId`，其他账目除非下文另说都是 `null`。同一预约先记点数，再按材料编号的 ASCII 顺序记材料。

- `hidden/bookings.js`：cancelling is free up to exactly two hours before, then costs half rounded up
- `hidden/bookings.js`：finishing early charges the slots begun and the materials used
- `hidden/accounts.js`：materials are entered in ASCII order of their ids, numbers included
- `strict/rules.js`：a payer's limit binds a move, and the late fee is the payer's

## 7.5

> 预约状态每变一次，就给预约的会员（`memberId`，不是付款人）记一条通知 `{seq, rev, at, memberId, bookingId, from, to}`……

- `hidden/accounts.js`：notices follow every change of status, except those the member makes
- `hidden/accounts.js`：within one change only the first and last status count, in order of booking number
- `hidden/accounts.js`：notices go to the member, not to the payer
- `hidden/undo.js`：a booking taken away by undo is reported with an empty status
- `hidden/long.js`：a closed morning: queue, lapse, next in line, and an undo that comes too late
- `strict/exchange.js`：bookings that an import takes, brings or alters are reported and can be undone

## 7.6

> `addTopup({memberId, points, everyDays, from, count})` 安排定期加点，返回 `{topup}`，即 `{id, memberId, points, everyDays, nextAt, left}`……

- `hidden/time.js`：a standing top-up pays each round at its time and then disappears
- `hidden/long.js`：a top-up overnight wins a slot at the price of its day
- `strict/rules.js`：top-ups that fell behind are paid round by round between other changes

## 8.1

> 每次变更让版本号 `rev` 加 1，从 1 开始，空目录是 0。变更的 `at` 是当时的现在，补记的按 5.3。

- `hidden/catalog.js`：an empty folder opens at version 0 with every list empty

## 8.2

> `undo({actor, rev?, requestId?})` 撤销这个 `actor` 最近一次还没撤销的变更，`redo({actor, requestId?})` 重做这个 `actor` 最近撤销的一次。返回 `{target}`……

- `hidden/undo.js`：undo and redo are new versions that name the change they go back to
- `hidden/undo.js`：each actor has a stack of their own, last change first
- `hidden/undo.js`：what time did is not undone, and blocks undo of what it changed
- `hidden/together.js`：undo with a request id happens once
- `hidden/views.js`：a replica folder opened normally takes over: time, undo and requests go on
- `hidden/long.js`：undoing everything one did in the reverse order leads back to the start

## 8.3

> `undo` 写了 `rev` 时，撤销的是最初版本号为 `rev` 的那次变更，它不必是最近的，但必须是这个 `actor` 自己做的、现在没被撤销的普通变更（不是 `undo`、`redo` 本身）……

- `hidden/undo.js`：a named change can be undone out of turn, and redone in the order things were undone
- `strict/history.js`：a blocked change does not stand in the way of an earlier one that is named

## 8.4

> `actor` 做了新的变更（`undo`、`redo` 不算）后，他自己的重做记录清空，别人的不变。没产生变更的调用、失败的调用不清空。

- `hidden/undo.js`：only a change of one's own that really changed something clears what can be redone
- `strict/history.js`：a repeated request does not clear what can be redone

## 8.5

> 撤销和重做总是产生新的变更，不删历史，也有自己的 `rev` 和 `at`。撤销把那次变更改过的东西反过来：改过的字段恢复成改之前的值，新建的对象删除，删除的对象恢复。重做是对那次撤销再反过来一次。那次变更末尾的候补处理也一起反过来。

- `hidden/undo.js`：undo and redo are new versions that name the change they go back to
- `hidden/undo.js`：undoing a cancellation takes back the offer it led to
- `hidden/undo.js`：numbers of undone bookings are not used again, and redo brings the number back
- `hidden/undo.js`：undoing a closure gives bookings their old place and price back, unlike lifting it
- `hidden/undo.js`：a booking taken away by undo is reported with an empty status
- `hidden/long.js`：undoing everything one did in the reverse order leads back to the start
- `strict/rules.js`：once a booking is undone it no longer keeps its member
- `strict/history.js`：undo straight after any change restores the state before it, redo the one after (sequence ${seed})

## 8.6

> 只反转那次变更改过的字段，别的字段以后被改成什么都保留。但要反转的每个字段，现在的值必须仍等于那次变更改成的值；新建的对象必须仍在，且所有字段都没再变过；删除的对象必须仍不存在。有一样不符就报 `UNDO_CONFLICT`。

- `hidden/undo.js`：undo keeps what others did to other fields
- `hidden/undo.js`：a field changed since, or a new thing touched since, blocks undo and keeps the stack
- `hidden/undo.js`：a removed thing comes back unless someone added it again
- `hidden/undo.js`：what time did is not undone, and blocks undo of what it changed
- `hidden/transfer.js`：an import is undone in one step, keeping what was changed elsewhere since
- `hidden/long.js`：a closed morning: queue, lapse, next in line, and an undo that comes too late
- `strict/history.js`：a blocked change does not stand in the way of an earlier one that is named

## 8.7

> 点数和库存不按字段恢复，按账目反转：那次变更的每条账按原来的顺序各记一条金额相反的新账，`kind` 是 `undo` 或 `redo`，`bookingId` 照抄。所以后来别的收支不妨碍撤销。

- `hidden/undo.js`：points and stock are given back by entries, whatever happened to the balance since
- `strict/history.js`：a transfer is undone only while the receiver still has the points free

## 8.8

> 反转之后还必须满足：可用点数和可用量不为负；3.6 的全部要求；没有预约、资格、停机、调价、定期加点、代付许可、账目余额指向不存在的对象。否则报 `UNDO_CONFLICT`。

- `hidden/undo.js`：undo may not take points that are spent or held, nor a slot or limit that is taken
- `hidden/undo.js`：undo may not leave anything pointing at something that is gone
- `hidden/long.js`：after 250 mixed calls every version keeps the rules (sequence ${seed})
- `strict/history.js`：a transfer is undone only while the receiver still has the points free
- `strict/history.js`：undo of a buffer, a certificate or a limit that bookings now rely on is refused
- `strict/history.js`：undo does not ask about the quota

## 8.9

> 反转之后，如果这次反转改过状态或恢复出来的预约里，有未结束而到期时刻已不晚于现在的，或恢复出来的定期加点 `nextAt` 已不晚于现在，报 `UNDO_TOO_LATE`。同时符合 8.6、8.8 的，报 `UNDO_CONFLICT`。

- `hidden/undo.js`：nothing comes back after its time
- `strict/history.js`：redo brings nothing back after its time either

## 8.10

> 撤销失败时撤销记录不变，不会跳过去撤销更早的。`batch`、`applyDraft`、`bookSeries`、`cancelSeries`、导入都各是一次变更，一次撤销全部反转。

- `hidden/undo.js`：a field changed since, or a new thing touched since, blocks undo and keeps the stack
- `hidden/undo.js`：a batch, a series and its cancellation are one step each
- `hidden/transfer.js`：an import is undone in one step, keeping what was changed elsewhere since
- `strict/history.js`：undo straight after any change restores the state before it, redo the one after (sequence ${seed})
- `strict/exchange.js`：bookings that an import takes, brings or alters are reported and can be undone

## 8.11

> 撤销和重做成功后同样按 4.1 处理候补，这部分属于撤销或重做自己这次变更。

- `hidden/undo.js`：a slot freed by undo is offered in the undo itself

## 9.1

> 可以不等前一个调用结束就发下一个。所有调用按发起的先后逐个处理，结果和依次等待完全一样。一个失败不影响后面的。

- `hidden/together.js`：calls made at once are done in the order they were made
- `hidden/together.js`：many changes sent together lose nothing
- `strict/history.js`：a hall that is compacted and reopened all the time matches one that never is

## 9.2

> `updateMember`、`updateMachine`、`updateMaterial`、`updateBooking` 和 `batch` 接受 `base`，表示调用方是看着版本 `base` 改的。`base` 是 0 到当前版本之间的整数，超出报 `INVALID`。

- `hidden/together.js`：edits of different fields on the same version both stand, of the same field clash

## 9.3

> 带 `base` 时逐个比较这次要改的字段：该字段在版本 `base` 时的值和现在的值不同，而且现在的值也不等于要改成的值，就是冲突。有冲突报 `CONFLICT`，错误带 `fields`，是冲突字段名的数组，按 ASCII 顺序……

- `hidden/together.js`：edits of different fields on the same version both stand, of the same field clash
- `hidden/together.js`：the same value, or a value that has come back, is no clash
- `hidden/together.js`：something that was not there at the base version clashes on every field that differs
- `hidden/together.js`：booking edits merge by field, materials as one, and offers are not in the way
- `hidden/together.js`：a draft made obsolete by others is refused and kept
- `strict/history.js`：what time changed counts as a change since the base version

## 9.4

> 带 `requestId`（1–64 位，字符同编号）时，同一个 `requestId` 只生效一次。再次用同样的方法、`input` 和其余 `opts` 调用，直接返回第一次的结果，什么都不再做，哪怕之后数据已经变了……

- `hidden/together.js`：a repeated request gives the first answer and does nothing more, even after undo
- `hidden/together.js`：the same request id for anything else is refused before other errors
- `hidden/together.js`：undo with a request id happens once
- `hidden/views.js`：a replica folder opened normally takes over: time, undo and requests go on
- `hidden/long.js`：a client that repeats its calls after a restart books once
- `strict/history.js`：a repeated request does not clear what can be redone
- `strict/history.js`：a draft carried out under a request id is carried out once; a dry run ignores the id
- `strict/history.js`：after power is lost, repeating the call that was under way does it exactly once

## 9.5

> 失败的调用、没产生变更的调用不占用 `requestId`，以后可以再用。`requestId` 对整个 `hall` 有效，不分 `actor`，重开后仍有效。

- `hidden/together.js`：failed and empty calls do not use up a request id

## 9.6

> `batch(steps, opts)` 把 1–100 步合成一次变更，每步是 `{op, input}`，`op` 是第 2、3、4、6、7 节的任一写方法名。逐步执行，每步看到前面各步之后的数据。任何一步失败则整批不生效，报那一步的错误码……

- `hidden/together.js`：a batch is one version whose steps see each other
- `hidden/together.js`：one failing step undoes the whole batch and says which it was
- `strict/rules.js`：every write of sections 2, 3, 4, 6 and 7 can be a step

## 9.7

> `batch` 返回 `{results}`，每项是那一步单独调用时除 `rev`、`changed` 外的返回字段。`base` 对其中所有 `update…` 步骤生效，比较的“现在的值”是整批开始前的值。

- `hidden/together.js`：a batch is one version whose steps see each other
- `hidden/together.js`：base covers a batch's updates and is measured before the batch began
- `hidden/long.js`：a draft made before a closure still applies, around what has changed
- `strict/rules.js`：every write of sections 2, 3, 4, 6 and 7 can be a step

## 9.8

> `batch`、`importData`、`importCsv` 的 `opts` 另可带 `dryRun: true`：返回和此刻真做完全相同的结果或错误，但不留下自己的任何改动，也不查、不占 `requestId`。

- `hidden/together.js`：a dry run answers exactly as the real call and leaves nothing
- `hidden/transfer.js`：a dry import tells what the real one then does
- `hidden/transfer.js`：a table that brings points makes offers, once, and its dry run says the same
- `strict/history.js`：a draft carried out under a request id is carried out once; a dry run ignores the id

## 9.9

> `saveDraft({id, steps})` 存一份草稿，留着以后再执行。`id` 同 1.4 的编号，已有同名草稿就覆盖。`steps` 的要求同 9.6，每步的 `input` 这时不检查。草稿是 `{id, base, steps}`……

- `hidden/together.js`：a draft is kept until it is carried out, and undo brings it back
- `hidden/together.js`：a draft takes the same steps as a batch, whose input is looked at only when it is carried out
- `strict/rules.js`：steps of a batch and of a draft are taken when the call is made

## 9.10

> `applyDraft({id})` 执行草稿：效果、返回值、错误都和拿它的 `steps` 与 `base` 去调用 `batch` 一样，成功时在同一次变更里删除这份草稿，失败时草稿还在。撤销它会把草稿也恢复出来。

- `hidden/together.js`：a draft is kept until it is carried out, and undo brings it back
- `hidden/together.js`：a draft made obsolete by others is refused and kept
- `hidden/transfer.js`：drafts stay out of imports
- `hidden/long.js`：a draft made before a closure still applies, around what has changed
- `strict/history.js`：a draft carried out under a request id is carried out once; a dry run ignores the id

## 10.1

> 数据目录里只有 `journal.log`、`snapshot.json`、`snapshot.tmp` 三个文件，都由程序自己管理……

- `hidden/storage.js`：each change is on disk as one checked line before its call returns
- `hidden/storage.js`：a folder is made when missing, and a left-over snapshot.tmp is ignored
- `strict/history.js`：every write goes through io, with absolute paths and Buffers, and only to the three files

## 10.2

> `journal.log` 每行一次变更：8 位小写十六进制 CRC-32（`src/crc32.js`），一个空格，一行 JSON，一个 `\n`。CRC 算的是 JSON 的 UTF-8 字节。JSON 是带整数 `rev` 的对象，其余内容自定。

- `hidden/storage.js`：each change is on disk as one checked line before its call returns

## 10.3

> 变更先追加到 `journal.log`，成功后才对外可见，调用才返回。`append` 失败报 `STORAGE`，数据保持原样；返回前用 `truncate` 把文件恢复到追加前的长度，这一步也失败的话，下一次追加之前先恢复……

- `hidden/storage.js`：each change is on disk as one checked line before its call returns
- `hidden/storage.js`：a failed append is STORAGE, leaves no trace in memory or on disk, and the hall goes on
- `hidden/storage.js`：when the file cannot be put right at once, that is done before anything is added
- `hidden/storage.js`：a look that cannot record what time brought is STORAGE, and works once the disk does
- `strict/exchange.js`：a batch of changes that cannot be written is not taken in at all

## 10.4

> `snapshot.json` 第一行是 8 位小写十六进制 CRC-32，后面是一行 JSON 和一个 `\n`，CRC 算的是这行 JSON 的 UTF-8 字节。JSON 内容自定。

- `hidden/storage.js`：compacting gathers the files and loses no history, undo step or request
- `strict/history.js`：a tail cut inside a character is dropped after a compaction too

## 10.5

> `compact()` 收拢文件，返回 `{rev}`：先把全部数据写到 `snapshot.tmp`，再 `rename` 成 `snapshot.json`，最后把 `journal.log` 截成 0 长度。它不是变更，不改 `rev`，不丢任何历史。任何一步失败报 `STORAGE`……

- `hidden/storage.js`：compacting gathers the files and loses no history, undo step or request
- `hidden/storage.js`：a compaction that fails at any step is STORAGE and harms nothing
- `hidden/storage.js`：power lost at any moment of any write leaves the version before or after it

## 10.6

> `journal.log` 里的变更达到 `compactEvery` 条后，写入成功的那次调用顺便自动收拢。自动收拢失败不影响这次调用的结果，以后的变更再试。

- `hidden/storage.js`：the folder compacts itself when the journal reaches the given number of changes
- `hidden/storage.js`：a compaction that fails on its own does not fail the change that set it off
- `hidden/long.js`：a client that repeats its calls after a restart books once
- `strict/history.js`：a hall that is compacted and reopened all the time matches one that never is

## 10.7

> 任何时刻断电（包括某次 `io` 调用只做了一半），重新打开后的数据都是正在进行的那次变更之前或之后的完整样子，已成功返回的变更一件不少；收拢到一半断电，变更不丢也不重复。

- `hidden/storage.js`：power lost at any moment of any write leaves the version before or after it
- `hidden/storage.js`：a folder is made when missing, and a left-over snapshot.tmp is ignored
- `strict/history.js`：after power is lost, repeating the call that was under way does it exactly once

## 10.8

> 打开时，`journal.log` 末尾没有 `\n` 的部分是断电残留，丢弃并从文件里截掉。以 `\n` 结尾的行如果 CRC 不符、格式不对或 `rev` 接不上，或 `snapshot.json` 校验不过，报 `CORRUPT`，不改动任何文件。

- `hidden/storage.js`：an unfinished last line is dropped and cut off, wherever it was cut
- `hidden/storage.js`：damage anywhere else is CORRUPT and the files are left alone
- `strict/history.js`：a tail cut inside a character is dropped after a compaction too

## 10.9

> 重新打开后，除了时间推进带来的变化，一切和关闭前相同：任何版本的数据、历史、账目、通知、下一个编号、各 `actor` 能撤销和重做什么、`requestId`。

- `hidden/storage.js`：closing and opening again changes nothing that can be seen or done
- `hidden/storage.js`：compacting gathers the files and loses no history, undo step or request
- `hidden/long.js`：after 200 mixed calls a reopened hall, a replica and an import all agree
- `hidden/long.js`：a client that repeats its calls after a restart books once
- `strict/history.js`：a hall that is compacted and reopened all the time matches one that never is
- `strict/history.js`：numbers used by undone bookings stay used after a restart
- `strict/history.js`：time does not go back over a restart

## 10.10

> `close()` 等已经发起的调用做完后返回，可以重复调用。之后的其他调用报 `CLOSED`。

- `hidden/storage.js`：close waits for the calls already made, may be repeated, and ends everything else

## 11.1

> `exportData({rev?})` 返回一段 JSON 文字……

- `hidden/transfer.js`：the export is the state without held, reserved and drafts, with the next numbers
- `hidden/transfer.js`：any earlier version can be exported and read in

## 11.2

> 数据相同、`rev` 和 `at` 也相同时，两次导出的文字逐字节相同，与怎么走到这一步、是否重开过、是不是副本无关。

- `hidden/views.js`：a replica equals its source at every version, to the byte
- `hidden/long.js`：after 200 mixed calls a reopened hall, a replica and an import all agree
- `strict/exchange.js`：the same data reached another way is the same text

## 11.3

> `importData(text, opts)` 让会员、机器、材料、资格、调价、代付许可、定期加点、停机、预约和文件完全一致：没有的新建，不同的改掉，文件里没有的删除。返回 `{added, updated, removed, unchanged}`……

- `hidden/transfer.js`：an export read into an empty folder gives the same hall
- `hidden/transfer.js`：reading in what is already there makes no version
- `hidden/transfer.js`：an import adds, changes and removes, and books the differences in order
- `hidden/transfer.js`：an import is undone in one step, keeping what was changed elsewhere since
- `hidden/transfer.js`：drafts stay out of imports
- `hidden/transfer.js`：a dry import tells what the real one then does
- `strict/exchange.js`：bookings that an import takes, brings or alters are reported and can be undone
- `strict/exchange.js`：an import does not ask about the quota, but offers afterwards do

## 11.4

> 导入造成的余额和库存差额记账，`kind` 是 `import`：先会员后材料，各按编号的 ASCII 顺序。被删除的会员和材料记到 0。

- `hidden/transfer.js`：an import adds, changes and removes, and books the differences in order

## 11.5

> 文件有问题时报 `IMPORT`，带 `problems`，是 `{path}` 的数组。不是合法 JSON、根部字段不对（多、少、类型错）、`next…` 不大于文件里已用的最大编号时，只报一项 `path` 为空串的。

- `hidden/transfer.js`：a file that is not an export has one problem at its root

## 11.6

> 否则列出每个有问题的对象，`path` 形如 `bookings[3]`，下标从 0 开始，每个对象最多一次……

- `hidden/transfer.js`：wrong objects are all named, once each, in the order of the lists
- `hidden/transfer.js`：the fields of a booking have to fit its status
- `hidden/transfer.js`：bookings that collide, lack leave or fall in a closure are named, the later of two
- `hidden/transfer.js`：balances, stock and limits must cover the bookings that are in order
- `strict/exchange.js`：an object is judged with the ones before it that are in order
- `strict/exchange.js`：finished bookings need their members, machines and materials as well

## 11.7

> 导入不查名额，也不管预约、定期加点是否早该到期；早该到期的由下一次调用按 5.4 补记。

- `hidden/transfer.js`：overdue things may be read in and are settled by the next call at the local time
- `strict/exchange.js`：an import does not ask about the quota, but offers afterwards do

## 11.8

> 任何版本的导出，导入到空目录后再导出，除 `rev`、`at` 外与原文一致。

- `hidden/transfer.js`：an export read into an empty folder gives the same hall
- `hidden/transfer.js`：any earlier version can be exported and read in
- `hidden/long.js`：after 200 mixed calls a reopened hall, a replica and an import all agree
- `strict/exchange.js`：every version of a varied hall survives export and import

## 12.1

> `exportCsv(kind, {rev?})` 返回 CSV 文字，`kind` 和列如下，列按此顺序，行的顺序同 `state()`，`ledger` 按 `seq`。写了 `rev` 就是那个版本时的样子。

- `hidden/transfer.js`：tables have the stated columns, quoting, times and line ends
- `hidden/transfer.js`：a table can be had as it was at a version

## 12.2

> 每行（含最后一行）以 `\r\n` 结尾。格子含逗号、双引号、回车或换行时用双引号包住，内部双引号写两个，其他情况不加引号。`null` 是空格子。时间写成 `2026-01-05T09:00:00.000Z` 的样子……

- `hidden/accounts.js`：materials are entered in ASCII order of their ids, numbers included
- `hidden/transfer.js`：tables have the stated columns, quoting, times and line ends
- `strict/exchange.js`：awkward names go out and come back

## 12.3

> `importCsv(kind, text, opts)` 只收 `members`、`machines`、`materials`，其他 `kind` 报 `INVALID`。第一行是列名，可以少列、顺序随意，但必须有 `id`；列名不认识或重复就是第一行有问题。接受开头的 BOM……

- `hidden/transfer.js`：a table may leave columns out, reorder them and mix line ends
- `hidden/transfer.js`：a first line that does not name the columns is the only problem told

## 12.4

> 逐行处理：编号已存在就只改表里有的列，不存在就新建（账目按行的先后），此时必须有 `name` 列，机器还必须有 `rate` 列，其余没有的列取 2.1 的默认值。`balance`、`stock` 是要改成的数，差额记账，`kind` 是 `import`……

- `hidden/transfer.js`：exported tables read back to the same objects, and change nothing at home
- `hidden/transfer.js`：a table may leave columns out, reorder them and mix line ends
- `hidden/transfer.js`：held and reserved are ignored whatever they say
- `strict/exchange.js`：a table changes only what it names, and an empty cell is an empty text

## 12.5

> 数字是十进制整数，不带正号、多余的零或空格；`guarded` 只能是 `true` 或 `false`。空格子就是空文本，不表示“不改”。

- `hidden/transfer.js`：every wrong row is named by the line it begins on
- `strict/exchange.js`：a table changes only what it names, and an empty cell is an empty text

## 12.6

> 有问题时报 `IMPORT`，带 `problems`，是 `{line}` 的数组，列出所有有问题的行，从小到大。`line` 是这条记录开始处在文件里的行号，从 1 开始……

- `hidden/transfer.js`：every wrong row is named by the line it begins on
- `hidden/transfer.js`：a first line that does not name the columns is the only problem told
- `hidden/transfer.js`：new rows need their columns, and no row may go below what bookings hold
- `hidden/transfer.js`：machine rows obey the same rules as updateMachine
- `strict/exchange.js`：a repeated id is wrong even when its first row was wrong itself

## 12.7

> 编号重复是和前面所有的行比，哪怕前面那一行自己有问题。

- `strict/exchange.js`：a repeated id is wrong even when its first row was wrong itself

## 12.8

> 返回 `{added, updated, removed, unchanged}`，按行计数，`removed` 总是 0。改 `guarded` 时按 6.2 退回候补。

- `hidden/transfer.js`：a table may leave columns out, reorder them and mix line ends
- `hidden/transfer.js`：machine rows obey the same rules as updateMachine
- `hidden/transfer.js`：a table that brings points makes offers, once, and its dry run says the same

## 12.9

> 自己导出的 `members`、`machines`、`materials` 表导入到空目录得到同样的对象，导入回原处不产生变更。

- `hidden/transfer.js`：exported tables read back to the same objects, and change nothing at home
- `hidden/transfer.js`：held and reserved are ignored whatever they say
- `strict/exchange.js`：awkward names go out and come back

## 13.1

> `changes({after?, limit?})` 返回 `{changes, rev, more}`：`rev` 大于 `after`（默认 0）的变更，最多 `limit` 条（1–1000，默认 100），`rev` 是当前版本……

- `hidden/views.js`：changes come in pages
- `strict/exchange.js`：a replica can itself be the source of another

## 13.2

> 用 `replica: true` 打开的是副本。副本的查询不补记到期变化，写方法、`undo`、`redo` 和导入都报 `READ_ONLY`。`compact`、`changes`、`close` 照常。

- `hidden/views.js`：a replica only watches: time changes nothing and writing is refused first of all

## 13.3

> `apply(changes)` 把别处 `changes()` 的结果并进副本，返回 `{applied, skipped, rev}`。不是副本报 `NOT_REPLICA`，参数不是数组或元素不是带正整数 `rev` 的对象报 `INVALID`。必须按 `rev` 从小到大、连续……

- `hidden/views.js`：a replica equals its source at every version, to the byte
- `hidden/views.js`：known changes are skipped, gaps and differences refuse the whole lot
- `strict/exchange.js`：a batch of changes that cannot be written is not taken in at all

## 13.4

> 本地已有的版本如果内容相同就跳过，内容不同报 `DIVERGED`。第一条新的变更必须正好接在本地版本后面，否则报 `GAP`。报错时整批都不生效。`DIVERGED` 先于 `GAP` 判断。

- `hidden/views.js`：known changes are skipped, gaps and differences refuse the whole lot
- `strict/exchange.js`：a folder that went its own way no longer follows

## 13.5

> 副本收到第 N 版后，和来源在第 N 版时完全一样：10.9 列出的每一样都相同。

- `hidden/views.js`：a replica equals its source at every version, to the byte
- `hidden/long.js`：after 200 mixed calls a reopened hall, a replica and an import all agree
- `strict/exchange.js`：a replica can itself be the source of another

## 13.6

> 副本目录关闭后不带 `replica` 重新打开，就成为正常的 `hall`，从那一刻起自己补记到期变化，能接着撤销、重做、识别 `requestId`。正常目录也可以改用副本方式打开。

- `hidden/views.js`：a replica folder opened normally takes over: time, undo and requests go on
- `strict/exchange.js`：a folder that went its own way no longer follows

## 14.1

> `state({rev?, at?})` 返回 `{rev, at, members, machines, materials, certs, rates, allowances, topups, closures, bookings, drafts}`。`at` 是该版本变更的时刻……

- `hidden/catalog.js`：an empty folder opens at version 0 with every list empty
- `hidden/catalog.js`：defaults, zero balances and ASCII order in the lists
- `hidden/transfer.js`：the export is the state without held, reserved and drafts, with the next numbers

## 14.2

> 写 `rev` 得到那个版本的样子，大于当前版本报 `NOT_FOUND`（`exportData`、`exportCsv` 的 `rev` 相同）。写 `at` 得到 `at` 不晚于它的最后一个版本。两个都写报 `INVALID`。

- `hidden/transfer.js`：any earlier version can be exported and read in
- `hidden/transfer.js`：a table can be had as it was at a version
- `hidden/views.js`：the state can be had by version or by moment

## 14.3

> `history({after?, limit?, actor?})` 返回 `rev` 大于 `after` 的变更数组，每项 `{rev, at, actor, op, target}`，从早到晚，最多 `limit` 条（1–1000，默认 100）……

- `hidden/views.js`：history lists who did what, by page and by actor

## 14.4

> `ledger({account?, ownerId?, after?})` 返回账目数组，`notices({memberId?, after?})` 返回通知数组，`after` 是 `seq`，条件都要满足，按 `seq` 从小到大。查不到的编号得到空数组。

- `hidden/accounts.js`：ledger and notices filter by every given condition

## 14.5

> `statement({memberId, from, to})` 返回 `{memberId, opening, closing, entries}`：`entries` 是该会员 `at` 在时段内的点数账目，`opening` 是时段开始前的余额……

- `hidden/accounts.js`：a statement opens, lists and closes over a half-open span
- `strict/rules.js`：statements and usage add up across neighbouring spans

## 14.6

> `usage({from, to})` 返回数组，对每台现有机器给出 `{machineId, done, missed, cancelled, expired, points}`……

- `hidden/accounts.js`：usage counts what is ended now and nets out what undo gave back
- `strict/rules.js`：statements and usage add up across neighbouring spans

## 14.7

> `freeSlots({machineId, from, to, slots, memberId?})` 返回数组，是所有能订的 `start`：一格的整数倍，晚于现在，不早于 `from`，`start` 加 `slots` 格（1–32）不晚于 `to`……

- `hidden/accounts.js`：free slots are exactly the starts that book accepts
- `hidden/accounts.js`：free slots mind the certificate when a member is named, and the 31 day limit

## 14.8

> `diff({from, to})` 比较两个版本的 `state()`，返回数组，每项 `{table, id, change, fields}`。`from`、`to` 是 0 到当前版本之间的版本号，大于当前版本报 `NOT_FOUND`……

- `hidden/views.js`：diff names what was added, removed and changed between any two versions
- `strict/exchange.js`：diff shows what a closure did to bookings and members

## 14.9

> 14.5–14.7 的 `from`、`to` 是任意时间，必须 `from < to`，否则 `INVALID`。查询的参数对象整个省略等同 `{}`。

- `hidden/accounts.js`：a statement opens, lists and closes over a half-open span

## 15.1

> `await runCli(argv, {stdout, stderr, clock?})` 返回退出码。`stdout`、`stderr` 有 `write(text)`。第一个参数是数据目录（相对路径按当前目录算），第二个是命令。每次运行打开目录、做一件事、关闭。

- `hidden/views.js`：call passes JSON arguments and prints the answer as one line

## 15.2

> `<目录> call <方法> [JSON …]`：后面每个参数是一段 JSON，按位置传给该方法，成功后向 `stdout` 写一行返回值的 JSON。方法是上文 `hall` 除 `close`、`apply` 外的任一方法。

- `hidden/views.js`：call passes JSON arguments and prints the answer as one line
- `strict/exchange.js`：the command line settles time before it answers

## 15.3

> `<目录> export <文件>`：把 `exportData()` 的文字写进文件，输出一行 `{"rev":N}`。`<目录> csv <kind> <文件>` 同样写 `exportCsv(kind)`。目标文件先写在旁边再换名，失败时原文件不变。目标在数据目录里面报 `INVALID`……

- `hidden/views.js`：export, import and csv work on files
- `hidden/views.js`：export keeps out of the data folder, and a failure leaves the old file

## 15.4

> `<目录> import <文件> --actor <编号> [--dry-run]`：按 `importData` 导入，输出一行返回值的 JSON。

- `hidden/views.js`：export, import and csv work on files

## 15.5

> 成功退出 0。`HallError` 向 `stderr` 写一行，以错误码加英文冒号开头，退出 1；读写目标文件失败按 `STORAGE` 处理。命令或方法不认识、`call` 的参数比方法能收的多、其他命令的参数个数或选项不对、`call` 的参数不是合法 JSON……

- `hidden/views.js`：call passes JSON arguments and prints the answer as one line
- `hidden/views.js`：errors go to stderr as one line with the code; wrong usage opens nothing
- `hidden/views.js`：export keeps out of the data folder, and a failure leaves the old file
