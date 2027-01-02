# 题 22：每个隐藏得分点出自提示里的哪几条

`hidden/` 共 40 个得分点，每个服务 4 个，每点是一条顶层测试，标题开头写着它依据的规则编号（如 `[2.6, 2.7, 2.8]`），都混着同一个服务的好几条规则；参数、返回字段和错误码依据 `starter/docs/<服务>.md`。每点先用手算的例子，再用评分时抽的种子编几段调用，与只按提示和接口文件另写的慢算法 `hidden/models/<服务>.js` 逐次比较。种子打印在测试输出里，批量对比时由 `BENCH_SEED` 给出，设 `NIGHTBOARD_SEED` 可重现；`NIGHTBOARD_STORIES` 改每点的段数（默认 40）。

每点在自己的线程里导入它的服务，10 秒没有结果就停掉：一个服务加载不了、死循环或退出进程，都不影响别的服务的分。

`variants/variants.test.js` 核对：参考答案连续三个种子全过、起始项目全不过、每个服务单独放进去正好得自己的 4 分、坏掉的服务不连累别的、标题与本表对得上、每个各错一处的变体至少丢自己服务的一点、每点至少被一个变体弄丢。

没有得分点写到的规则（只作为别的检查的前提）：1.1、1.2、1.7、1.10。

接口没有写死、所以不比较的地方：`alerts` 里已结束的告警的 `until`；已删掉的节点的编号还能不能拿来查 `health` 的 `changes`；`is` 后面的 `empty`、`set` 大写认不认（9.2、9.11）。

## 1.3

> 失败时抛 `BoardError`，调用方看 `error.code`，个别错误另带接口写明的字段；错误的文字随意。失败的调用不留下任何改动，也不占用编号和 `……

- `hidden/alarms.js`：a changed wait is counted again, a removed rule leaves its events, and a refused call leaves everything
- `hidden/paging.js`：those who were called hear of the end, unless asleep; what is over stays over; how fast people answered
- `hidden/groups.js`：a silence holds back what it fits, lets go without making news, and can be ended early
- `hidden/uptime.js`：the days of a place, and outages and pauses that end, go or hold for services still to come
- `hidden/health.js`：no node needs itself by any way round, none goes while needed, and the order to start in
- `hidden/filter.js`：saved lines are used by name, follow their changes, and never lead back to themselves
- `hidden/tiles.js`：every real change can be taken back and done again, a hundred deep
- `hidden/feed.js`：a batch sees its own steps, counts as one change against what was before, or does nothing

## 1.4

> 参数里出现没列出的字段、缺必填字段、类型、格式或范围不对，都报 `INVALID`。值为 `undefined` 等同没写；`null` 不等同没写，只有写明可……

- `hidden/roster.js`：too little rest, the next stretch within 400 days, and what is entered, kept apart from the caller
- `hidden/alarms.js`：the time a rule burned and its timeline are cut at both ends, and the board counts the silent ones
- `hidden/rollup.js`：which buckets are still kept at which size, and what stands in the empty ones
- `hidden/filter.js`：which rows a line finds, with nothing in a field, and which of its conditions hold

## 1.5

> 一次调用同时有几种错误时，报最前的一种：`INVALID`、`LATE`、`EXISTS`、`NOT_FOUND`、`STATE`，然后是该服务接口文件“错误码……

- `hidden/alarms.js`：a changed wait is counted again, a removed rule leaves its events, and a refused call leaves everything
- `hidden/paging.js`：those who were called hear of the end, unless asleep; what is over stays over; how fast people answered
- `hidden/uptime.js`：the days of a place, and outages and pauses that end, go or hold for services still to come
- `hidden/rollup.js`：several series side by side, each with its own old buckets, and who has nothing to say
- `hidden/health.js`：no node needs itself by any way round, none goes while needed, and the order to start in
- `hidden/tiles.js`：tiles make room for the one just touched and rise into every gap, pinned ones stand
- `hidden/feed.js`：a number for every real change, and keys that go at their time
- `hidden/feed.js`：a reader goes on from where it confirmed, never further than it was shown

## 1.6

> “编号”是匹配 `^[a-z0-9][a-z0-9-]{0,31}$` 的字符串，`constructor` 这样的词也合法。“按编号”“按键”以及没说明的文字……

- `hidden/groups.js`：a silence holds back what it fits, lets go without making news, and can be ended early
- `hidden/filter.js`：the first thing wrong from the left is named, with its place

## 1.8

> 参数在调用那一刻取值，之后再改原对象没有影响；改返回值也不影响服务。返回值里字段的先后不论，数组的先后都有规定。

- `hidden/roster.js`：too little rest, the next stretch within 400 days, and what is entered, kept apart from the caller
- `hidden/alarms.js`：the time a rule burned and its timeline are cut at both ends, and the board counts the silent ones
- `hidden/health.js`：what would happen if, and what alone would bring a node down, without touching anything
- `hidden/tiles.js`：every real change can be taken back and done again, a hundred deep
- `hidden/feed.js`：a batch sees its own steps, counts as one change against what was before, or does nothing

## 1.9

> `alarms`、`paging`、`groups`、`feed` 带时钟：时钟从 0 开始，带 `at` 的调用成功后时钟就是 `at`；`at` 早于时钟报……

- `hidden/alarms.js`：readings move a rule through its states, and what is due comes before the reading of that moment

## 1.11

> 所有计算都要精确，不能有浮点误差；中间结果可能超出安全整数。“四舍五入”指取最近的整数，正好一半时远离零。

- `hidden/uptime.js`：every second is of one kind, and the figures of a period follow from them without loss
- `hidden/uptime.js`：how fast the allowance is spent, and the first moment it is overspent
- `hidden/rollup.js`：figures over whole buckets, rounded away from zero, and the peaks between them

## 2.1

> 一个轮值在 `[start, end)` 内、且当天这一秒落在 `hours` 里的时候有效。

- `hidden/roster.js`：who is on duty: turns run on outside the hours, the next one present steps in, the latest override wins

## 2.2

> 轮到谁：从 `start` 起每 `turn` 秒一班，第 k 班（从 0 数）是 `people` 里第 k 除以人数的余数个。`hours` 以外的时间照样……

- `hidden/roster.js`：who is on duty: turns run on outside the hours, the next one present steps in, the latest override wins

## 2.3

> 轮到的人在请假，就由 `people` 里排在这个位置后面的第一个不请假的人顶上（到尾了从头接着找）。只影响请假的时间，后面的班次不挪。全都在请假，这个轮值此刻……

- `hidden/roster.js`：who is on duty: turns run on outside the hours, the next one present steps in, the latest override wins

## 2.4

> 某一刻的值班人 `{person, source}`：先看换班（`addOverride`），盖住这一刻的里面编号数字最大的说了算，不管这个人是不是在请假，`s……

- `hidden/roster.js`：who is on duty: turns run on outside the hours, the next one present steps in, the latest override wins
- `hidden/roster.js`：covering and trading write down one override for each piece, which stay when the rotation changes

## 2.5

> `schedule` 把 `[from, to)` 从头到尾切成段，`person` 和 `source` 都相同的相邻段合成一段，没人的段也列。两头按 `fr……

- `hidden/roster.js`：who is on duty: turns run on outside the hours, the next one present steps in, the latest override wins
- `hidden/roster.js`：covering and trading write down one override for each piece, which stay when the rotation changes

## 2.6

> “连续值班”只看人：把 `schedule` 里人相同的相邻段再合成一段，不管 `source`。下面 2.7、2.8、2.10、2.11 都用它，同样截在 `……

- `hidden/roster.js`：one stretch of duty may come from several sources; its gaps, its handovers and the load of each person

## 2.7

> `gaps` 是没人的各段里长度不小于 `least` 的。`handovers` 是 `from` 之后每次换人的时刻，按时间；从有人变没人、从没人变有人也算……

- `hidden/roster.js`：one stretch of duty may come from several sources; its gaps, its handovers and the load of each person

## 2.8

> `load` 给每个至少值了一秒的人一行：`seconds` 总秒数；`night` 是落在每天 22:00 到次日 06:00 的秒数；`weekend` 是……

- `hidden/roster.js`：one stretch of duty may come from several sources; its gaps, its handovers and the load of each person

## 2.9

> `cover` 把 `person` 在 `[from, to)` 里值的每一段（按 `schedule` 的段，不再合并）各记成一条 `by` 的换班；`tr……

- `hidden/roster.js`：covering and trading write down one override for each piece, which stay when the rotation changes

## 2.10

> `tight` 列出歇得不够的：同一个人一段连续值班的开始离他上一段的结束不到 `rest` 秒，就是一项，`off` 是上一段的结束，`on` 是这一段的开始……

- `hidden/roster.js`：too little rest, the next stretch within 400 days, and what is entered, kept apart from the caller

## 2.11

> `next` 是这个人在 `at` 或之后最早的一段连续值班。只看从 `at` 起的 34560000 秒，并且不超过 4102444800；段也截在这个范围里……

- `hidden/roster.js`：too little rest, the next stretch within 400 days, and what is entered, kept apart from the caller

## 3.1

> 新规则的状态是 `calm`，不记事件，加之前的读数不算。`since` 是进入现在状态的时刻，`readAt`、`value` 是加规则以后最近一次读数的时刻……

- `hidden/alarms.js`：readings move a rule through its states, and what is due comes before the reading of that moment

## 3.2

> 每个读数对规则是三种之一。`above`：大于 `limit` 是“坏”，不大于 `clear` 是“好”，其余是“中间”。`below`：小于 `limit`……

- `hidden/alarms.js`：readings move a rule through its states, and what is due comes before the reading of that moment

## 3.3

> `calm` 和 `pending` 时：来“坏”的，`calm` 变 `pending`，`pending` 不动；来别的，变回 `calm`。`hold` ……

- `hidden/alarms.js`：readings move a rule through its states, and what is due comes before the reading of that moment

## 3.4

> `firing` 和 `easing` 时：来“好”的，`firing` 变 `easing`，`easing` 不动；来别的，变回 `firing`。`eas……

- `hidden/alarms.js`：readings move a rule through its states, and what is due comes before the reading of that moment

## 3.5

> 到期事项：`pending` 满 `hold` 秒变 `firing`；`easing` 满 `ease` 秒变 `calm`；`quiet` 不是 `null……

- `hidden/alarms.js`：silence, muting and flapping decide which alarms are loud, and an end is as loud as its beginning

## 3.6

> `silent` 时来了读数，就当作还在沉默前那样处理：沉默前是 `calm`、`pending` 的按 `calm` 走 3.3，是 `firing`、`ea……

- `hidden/alarms.js`：silence, muting and flapping decide which alarms are loud, and an end is as loud as its beginning

## 3.7

> 状态每变一次记一条事件，没变不记。先后按时刻；同一刻先到期事项、后读数；再按规则编号。

- `hidden/alarms.js`：readings move a rule through its states, and what is due comes before the reading of that moment

## 3.8

> 一次“事发”从变成 `firing` 开始（从 `easing` 回来的、沉默前就在事发的不算新的），到变成 `calm` 或规则被删结束。中间的 `easin……

- `hidden/alarms.js`：silence, muting and flapping decide which alarms are loud, and an end is as loud as its beginning
- `hidden/alarms.js`：the time a rule burned and its timeline are cut at both ends, and the board counts the silent ones

## 3.9

> 开始的事件响，除非那一刻正在静音，或者规则在“抖动”。结束的事件响不响，和它的开始一样，不管结束时有没有静音。静音管 `[at, until)`，再设就替换，`……

- `hidden/alarms.js`：silence, muting and flapping decide which alarms are loud, and an end is as loud as its beginning

## 3.10

> `changeRule` 改了 `limit`、`clear` 不重新判断旧读数，下一个读数才用。改了 `hold`、`ease`、`quiet`，正在等的到期……

- `hidden/alarms.js`：a changed wait is counted again, a removed rule leaves its events, and a refused call leaves everything

## 3.11

> `removeRule` 总是记一条到 `removed` 的事件。之后同一个编号可以再加，是全新的规则，旧事件还在 `events` 里。

- `hidden/alarms.js`：a changed wait is counted again, a removed rule leaves its events, and a refused call leaves everything

## 3.12

> `summary` 前五项是各状态的规则数，`burning` 是正在事发的规则数，`worst` 是它们里面最大的 `severity`，没有是 `null`……

- `hidden/alarms.js`：the time a rule burned and its timeline are cut at both ends, and the board counts the silent ones

## 3.13

> `burned` 看 `[from, to)`：`seconds` 是这段时间里事发的总秒数，`longest` 是落在这段时间里的部分最长的一次，没有是 0，……

- `hidden/alarms.js`：the time a rule burned and its timeline are cut at both ends, and the board counts the silent ones

## 4.1

> `open` 用此刻的方案，之后改方案不影响已经开的事故。编号用过就不能再用，解决了也一样。

- `hidden/paging.js`：the steps of the policy of the opening, round by round, nobody twice at one moment

## 4.2

> 第 1 步在开事故后 `steps[0].wait` 秒做，后面每一步在前一步做完之后再等它自己的 `wait` 秒。最后一步之后，如果没到 `rounds` ……

- `hidden/paging.js`：the steps of the policy of the opening, round by round, nobody twice at one moment

## 4.3

> 做一步就是按 `people` 的先后各叫一个人。`high` 的事故直接叫到本人。`low` 的事故，本人此刻在安静时段里时：有 `standIn` 而且 `……

- `hidden/paging.js`：in quiet hours a low page goes to a stand-in who is awake, or waits for the morning, one a person

## 4.4

> 推迟的呼叫到时候叫到本人，记录的 `step`、`round` 是原来那一步的，那时不再看安静时段，也不受之后 `setContact` 的影响。一个事故对一个……

- `hidden/paging.js`：in quiet hours a low page goes to a stand-in who is awake, or waits for the morning, one a person

## 4.5

> 同一个事故在同一刻最多叫同一个人（`person`）一次，多的丢掉，不管是为谁、哪一步。

- `hidden/paging.js`：the steps of the policy of the opening, round by round, nobody twice at one moment
- `hidden/paging.js`：in quiet hours a low page goes to a stand-in who is awake, or waits for the morning, one a person

## 4.6

> `ack` 表示有人接手：状态变 `acked`，后面的步骤停下，推迟的呼叫全部取消。接手的人不必是被叫过的。`open`、`spent`、`acked` 都可……

- `hidden/paging.js`：taking over stops the calls until the hold runs out or somebody escalates

## 4.7

> `hold` 不是 `null` 时，从 `ack` 起满 `hold` 秒还是 `acked`，就当没人管：`ackedBy` 变回 `null`，从第 1 ……

- `hidden/paging.js`：taking over stops the calls until the hold runs out or somebody escalates

## 4.8

> `escalate` 马上做下一步，再下一步从此刻起算。`acked` 的先取消接手（`ackedBy` 变回 `null`），接着停下时该做的那一步；推迟的呼……

- `hidden/paging.js`：taking over stops the calls until the hold runs out or somebody escalates

## 4.9

> `resolve` 结束事故，停下一切。给每个收到过 `page` 的人各记一条 `done`，按第一次收到的先后，`for` 是本人，`step`、`roun……

- `hidden/paging.js`：those who were called hear of the end, unless asleep; what is over stays over; how fast people answered

## 4.10

> 已解决的事故再 `ack`、`escalate`、`resolve` 都报 `STATE`。

- `hidden/paging.js`：those who were called hear of the end, unless asleep; what is over stays over; how fast people answered

## 4.11

> 同一刻的到期事项，按事故编号；同一个事故里先推迟的呼叫（按人），后步骤。`upcoming` 是所有事故里最早的到期事项（包括 4.7 的）的时刻和它的事故，同……

- `hidden/paging.js`：the steps of the policy of the opening, round by round, nobody twice at one moment

## 4.12

> `response` 看用这个方案编号开的全部事故：`opened` 个数，`unresolved` 还没解决的，`acked` 接手过的；`average`、……

- `hidden/paging.js`：those who were called hear of the end, unless asleep; what is over stays over; how fast people answered

## 5.1

> 标签完全相同就是同一个告警，和写的先后无关。告警的先后：把标签按名字排好，依次比第一个名字、第一个值、第二个名字、第二个值……，先没了的在前。

- `hidden/groups.js`：which alerts make a group, when it is looked at, and whether what goes out is new, a change or a repeat
- `hidden/groups.js`：an alert holds back those it explains in any group, even when held back itself, but never itself

## 5.2

> 组由 `by` 里各标签的值决定，没有这个标签当作空串；组的标签对象里 `by` 的每个名字都有。组的先后：按 `by` 的先后依次比值。

- `hidden/groups.js`：which alerts make a group, when it is looked at, and whether what goes out is new, a change or a repeat

## 5.3

> `firing`：没有这个告警就新建；已经 `firing` 的，`since` 不变；已经 `resolved` 但还没清掉的，变回 `firing`，`to……

- `hidden/groups.js`：an alert that ends by itself does so before the check of that moment, and one that comes back was told already

## 5.4

> 告警新建时它的组还没有，就建组，第一次检查在 `wait` 秒之后；以后每次检查之后 `interval` 秒再检查。静音、结束告警都不会另外引起检查。

- `hidden/groups.js`：which alerts make a group, when it is looked at, and whether what goes out is new, a change or a repeat

## 5.5

> 检查一个组时，先把此刻被压住的告警（5.7、5.8）放在一边，再看剩下的。`told` 表示这个告警以 `firing` 发出去过。有没 `told` 的 `f……

- `hidden/groups.js`：which alerts make a group, when it is looked at, and whether what goes out is new, a change or a repeat
- `hidden/groups.js`：an alert that ends by itself does so before the check of that moment, and one that comes back was told already

## 5.6

> 发送的内容是剩下的全部 `firing` 和全部 `told` 的 `resolved`，发完这些 `firing` 都算 `told`。每次检查完，不管发没发……

- `hidden/groups.js`：which alerts make a group, when it is looked at, and whether what goes out is new, a change or a repeat
- `hidden/groups.js`：an alert that ends by itself does so before the check of that moment, and one that comes back was told already
- `hidden/groups.js`：a silence holds back what it fits, lets go without making news, and can be ended early

## 5.7

> 静音在 `[start, end)` 里压住所有条件都满足的告警。条件：`is` 值相同，`not` 值不同，`starts` 以它开头；没有这个标签当作空串。

- `hidden/groups.js`：a silence holds back what it fits, lets go without making news, and can be ended early
- `hidden/groups.js`：an alert holds back those it explains in any group, even when held back itself, but never itself

## 5.8

> `inhibit` 的一条规则压住告警 A：A 满足 `target`，而且另有一个告警 B 正在 `firing`、满足 `source`，并且 `equal……

- `hidden/groups.js`：an alert holds back those it explains in any group, even when held back itself, but never itself

## 5.9

> 被压住不改变告警的状态和 `told`。以前发过的告警放开以后，不算新消息。

- `hidden/groups.js`：a silence holds back what it fits, lets go without making news, and can be ended early
- `hidden/groups.js`：an alert holds back those it explains in any group, even when held back itself, but never itself

## 5.10

> 同一刻的到期事项：先是所有自动结束，再按组的先后检查。

- `hidden/groups.js`：an alert that ends by itself does so before the check of that moment, and one that comes back was told already

## 5.11

> `unsilence` 让生效中的静音到 `at` 为止；还没开始的、正好在 `at` 开始的，直接删掉，不再列出。编号不重复使用。

- `hidden/groups.js`：a silence holds back what it fits, lets go without making news, and can be ended early

## 6.1

> 一个服务的每一秒是六种之一，取最先成立的：早于 `since` 是 `before`；在 `planned` 停计里是 `planned`；在 `blind` ……

- `hidden/uptime.js`：every second is of one kind, and the figures of a period follow from them without loss
- `hidden/uptime.js`：the days of a place, and outages and pauses that end, go or hold for services still to come
- `hidden/uptime.js`：a group lives while enough of its counted members do, and the worst services come first against their promise

## 6.2

> `figure` 的前六项是 `[from, to)` 里各种秒数，`counted` 是计入的秒数。坏了多少 = `down` + `slow` × `slo……

- `hidden/uptime.js`：every second is of one kind, and the figures of a period follow from them without loss

## 6.3

> `availability` 是计入的秒数里没坏的占十万分之几，向下取整；没有计入的秒数就是 `null`。

- `hidden/uptime.js`：every second is of one kind, and the figures of a period follow from them without loss

## 6.4

> `allowed` = `counted` × (100000 − `target`) ÷ 100000，向下取整；`spent` 是坏了多少，向上取整到秒；`……

- `hidden/uptime.js`：every second is of one kind, and the figures of a period follow from them without loss
- `hidden/uptime.js`：how fast the allowance is spent, and the first moment it is overspent

## 6.5

> 一段坏：计入的时间里连着的 `down` 和 `slow`（不分彼此）。中间隔着不计入的时间还算同一段，遇到 `good` 才断。`outages` 是段数，`……

- `hidden/uptime.js`：every second is of one kind, and the figures of a period follow from them without loss

## 6.6

> `days` 从 `first` 起 `count` 天，每天一行。当地的一天从当地零点到次日零点，当地时间比 UTC 早 `offset` 分钟（`offse……

- `hidden/uptime.js`：the days of a place, and outages and pauses that end, go or hold for services still to come

## 6.7

> `together` 看一组服务，至少要 `need` 个好的。每一秒只看这一秒计入的成员：不到 `need` 个时，这一秒是 `uncounted`；`goo……

- `hidden/uptime.js`：a group lives while enough of its counted members do, and the worst services come first against their promise

## 6.8

> `burn`：一段时间的消耗速度 = (坏了多少 ÷ 计入的秒数) ÷ ((100000 − `target`) ÷ 100000) × 100，向下取整，也就……

- `hidden/uptime.js`：how fast the allowance is spent, and the first moment it is overspent

## 6.9

> `exhausted` 先按整个 `[from, to)` 算出 `allowed`，再找最早的时刻 t，使 `[from, t)` 里坏了多少（不取整）超过它……

- `hidden/uptime.js`：how fast the allowance is spent, and the first moment it is overspent

## 6.10

> `worst` 列出这段时间里有计入秒数的服务，按 `availability` − `target` 从小到大，再按编号，取前 `limit` 个。`kept……

- `hidden/uptime.js`：a group lives while enough of its counted members do, and the worst services come first against their promise

## 6.11

> `dropOutage`、`dropPause` 以后就当从没有过；编号不重复使用。

- `hidden/uptime.js`：the days of a place, and outages and pauses that end, go or hold for services still to come

## 7.1

> `add` 的点按数组的先后逐个收。“最新”是这个序列收下的最晚时刻，随收随变。早于 最新 − `late` 的点不收，算 `late`；同一时刻已有的点换成新……

- `hidden/rollup.js`：points come late, replace each other, fall into buckets, and a counter only ever rises

## 7.2

> `counter` 的值不能是负数，有一个是负数就整次报 `CONFLICT`，哪怕那个点会迟到。

- `hidden/rollup.js`：points come late, replace each other, fall into buckets, and a counter only ever rises

## 7.3

> 大小为 `size` 的桶是 `[k × size, (k + 1) × size)`，k 是非负整数。桶里的 `count`、`sum`、`min`、`max……

- `hidden/rollup.js`：points come late, replace each other, fall into buckets, and a counter only ever rises

## 7.4

> `counter` 的点有涨幅：和整个序列里时刻上紧挨着的前一个点比，不小于它就是两数之差，小于它说明计数器从零重来过，涨幅就是这个值本身；序列的第一个点涨幅是……

- `hidden/rollup.js`：points come late, replace each other, fall into buckets, and a counter only ever rises

## 7.5

> 每一级只留 `end` 晚于 最新 − `keep` 的桶，别的是过期的，查不到。还没有点的序列没有过期的桶。没写 `size` 时用最细的、`from` 所在……

- `hidden/rollup.js`：which buckets are still kept at which size, and what stands in the empty ones
- `hidden/rollup.js`：several series side by side, each with its own old buckets, and who has nothing to say

## 7.6

> 一次查询看的是和 `[from, to)` 有重叠的桶，整个桶都算，不按 `from`、`to` 截。这样的桶（过期的也数）多于 10000 个，报 `LIMI……

- `hidden/rollup.js`：which buckets are still kept at which size, and what stands in the empty ones
- `hidden/rollup.js`：several series side by side, each with its own old buckets, and who has nothing to say

## 7.7

> `query` 按时间列出桶，返回用的 `size`。`fill` 是 `none` 时只列有点的；`zero` 时空桶也列，照 7.3、7.4；`hold` ……

- `hidden/rollup.js`：which buckets are still kept at which size, and what stands in the empty ones

## 7.8

> `stats` 把这些桶合起来：`count`、`sum`、`min`、`max`、`rise` 同一个桶的意思；`average` 是 `sum` × 100……

- `hidden/rollup.js`：figures over whole buckets, rounded away from zero, and the peaks between them

## 7.9

> `peaks` 找 `max` 不小于 `least` 的桶，时间上紧挨着的连成一段：`start`、`end` 是整段的两头，`max` 是段里最大的，`bu……

- `hidden/rollup.js`：figures over whole buckets, rounded away from zero, and the peaks between them

## 7.10

> `align` 把几个序列按同一个 `size` 对齐：和 `[from, to)` 重叠的每个桶各一行，都过期了也有。每个序列各查各的过期；这个桶里没有点或已……

- `hidden/rollup.js`：several series side by side, each with its own old buckets, and who has nothing to say

## 8.1

> 新节点自己报的状态是 `ok`，`note` 是空，没有钉住。重写已有的节点，这三样不变。

- `hidden/health.js`：a state travels through needs and pools, and the changes stand level by level
- `hidden/health.js`：no node needs itself by any way round, none goes while needed, and the order to start in

## 8.2

> 一个节点的状态 `status`：钉住了就是钉住的状态；否则是下面几样里最坏的一个：它自己报的 `own`；每个 `needs` 的影响；每个池的影响。影响都看……

- `hidden/health.js`：a state travels through needs and pools, and the changes stand level by level

## 8.3

> `hard: true` 的影响就是对方的状态。`hard: false` 的，对方 `down` 影响是 `warn`，别的都是 `ok`。

- `hidden/health.js`：a state travels through needs and pools, and the changes stand level by level

## 8.4

> 池里状态是 `ok` 或 `warn` 的成员算“可用”。可用的不少于 `least` 个时：成员全是 `ok`，影响是 `ok`，否则是 `warn`。可用的……

- `hidden/health.js`：a state travels through needs and pools, and the changes stand level by level
- `hidden/health.js`：what would happen if, and what alone would bring a node down, without touching anything

## 8.5

> “怪到”：节点 A 没钉住、状态 s 不是 `ok` 时，它直接怪到这些节点：影响正好等于 s 的每个 `needs` 的对方，和影响正好等于 s 的每个池里状……

- `hidden/health.js`：what is to blame for a bad state, and the shortest way down to it

## 8.6

> `causes` 是病根：从这个节点出发，沿“怪到”走得到的节点（包括它自己）里，状态不是 `ok`，而且这个状态就是自己钉住的、或者没钉住而 `own` 等于……

- `hidden/health.js`：what is to blame for a bad state, and the shortest way down to it

## 8.7

> `why` 返回从 `id` 沿“怪到”走到 `cause` 的最短的一条路，两头都列；一样短的取依次比编号最小的。`cause` 不在 `id` 的 `cau……

- `hidden/health.js`：what is to blame for a bad state, and the shortest way down to it

## 8.8

> `setNode` 会让需要关系（`needs` 和池不分）绕成圈时报 `LOOP`，`path` 是从这个节点出发、按新写的关系一路需要下去、回到这个节点的最……

- `hidden/health.js`：no node needs itself by any way round, none goes while needed, and the order to start in

## 8.9

> 还有别的节点直接需要它时，`removeNode` 报 `STATE`，`users` 是这些节点，按编号。

- `hidden/health.js`：no node needs itself by any way round, none goes while needed, and the order to start in

## 8.10

> 每次 `setNode`、`removeNode`、`report`、`pin` 前后，状态变了的节点各记一条变化；新节点的 `from` 是 `null`，删……

- `hidden/health.js`：a state travels through needs and pools, and the changes stand level by level

## 8.11

> `levels` 是开机的先后：什么都不需要的在第 0 层，别的比它需要的里面最高的高一层。每层一个数组，按编号。

- `hidden/health.js`：no node needs itself by any way round, none goes while needed, and the order to start in

## 8.12

> `whatIf` 算的是：如果这些节点的 `own` 是这样，哪些节点的状态会变。钉住的照旧。什么都不改，也不记变化。

- `hidden/health.js`：what would happen if, and what alone would bring a node down, without touching anything

## 8.13

> `critical` 列出单独坏掉就会让这个节点 `down` 的节点：不看现在的状态和钉住，假设别的都报 `ok`、只有它报 `down`，这个节点的状态会是……

- `hidden/health.js`：what would happen if, and what alone would bring a node down, without touching anything

## 9.1

> 一行搜索是：可以没有的条件，可以没有的 `sort` 部分，可以没有的 `limit` 部分，先后固定。没有条件就是全都满足。

- `hidden/filter.js`：one way to write a line, and the order of its rows

## 9.2

> 记号之间的空白是空格、制表符、换行、回车。记号有：`(`、`)`、`,`、`=`、`!=`、`~`、`<`、`<=`、`>`、`>=`（能长就长）；双引号括起来……

- `hidden/filter.js`：the first thing wrong from the left is named, with its place

## 9.3

> `not` 最先，然后是 `and`，最后是 `or`，括号改变先后。两个条件挨着写、中间没有 `and`，等同有 `and`。

- `hidden/filter.js`：which rows a line finds, with nothing in a field, and which of its conditions hold

## 9.4

> 最小的条件有：`字段 比较号 值`；`字段 in (值, 值…)`，至少一个值；`字段 is empty` 和 `字段 is set`；`@名字`；单独一个词或……

- `hidden/filter.js`：the first thing wrong from the left is named, with its place
- `hidden/filter.js`：saved lines are used by name, follow their changes, and never lead back to themselves

## 9.5

> 比较号：`text` 可以用全部七种；`number` 除了 `~` 都行；`flag` 只有 `=`、`!=`；`list` 只有 `=`、`!=`、`~`。……

- `hidden/filter.js`：which rows a line finds, with nothing in a field, and which of its conditions hold
- `hidden/filter.js`：the first thing wrong from the left is named, with its place

## 9.6

> 文字都先用 `toLowerCase()` 再比。`=` 是整个相同，`~` 是包含，大小比较按 1.6。`list` 的 `=` 和 `~` 是有一项满足；`……

- `hidden/filter.js`：which rows a line finds, with nothing in a field, and which of its conditions hold

## 9.7

> 没有值、空字符串、空数组都叫“空”。空的字段只满足 `is empty`，别的最小条件（包括 `!=`）都不成立；`not` 照常取反。

- `hidden/filter.js`：which rows a line finds, with nothing in a field, and which of its conditions hold

## 9.8

> `sort 字段 [asc|desc], …`：默认 `asc`，`asc`、`desc` 不分大小写、不加引号。按先后依次比，文字按 9.6，`no` 在 `……

- `hidden/filter.js`：the first thing wrong from the left is named, with its place
- `hidden/filter.js`：one way to write a line, and the order of its rows

## 9.9

> 错误取从左往右读第一个碰到的，`at` 是那个记号开始处的下标（`string` 的下标，从 0 数），在结尾处缺东西时是文字的长度。不合 9.1–9.4、9.……

- `hidden/filter.js`：the first thing wrong from the left is named, with its place
- `hidden/filter.js`：saved lines are used by name, follow their changes, and never lead back to themselves

## 9.10

> `save` 存下一段条件，以后用 `@名字` 引用，引用处等同加了括号的那段条件，改存以后跟着变。存的文字不能有 `sort`、`limit`，也不能没有条件……

- `hidden/filter.js`：saved lines are used by name, follow their changes, and never lead back to themselves

## 9.11

> 规范写法：记号之间一个空格，但 `(` 后面、`)` 和 `,` 前面没有；关键字、`empty`、`set`、`yes`、`no` 小写；省掉的 `and` ……

- `hidden/filter.js`：one way to write a line, and the order of its rows

## 10.1

> 牌子占 `[x, x + w)` 列、`[y, y + h)` 行，任何时候互不重叠。“阅读顺序”是按 `y`、再按 `x`、再按编号。版面高度是所有牌子 `y……

- `hidden/tiles.js`：tiles make room for the one just touched and rise into every gap, pinned ones stand
- `hidden/tiles.js`：what touches a tile, how the board is cut into screens, and how it is drawn

## 10.2

> 每次改动之后都重新“归位”：钉住的不动；没钉住的排好队，依次放到自己那几列里、不压住钉住的和已经放好的牌子的最小的 `y`（可以落进上面的空隙里）。排队按改动以……

- `hidden/tiles.js`：tiles make room for the one just touched and rise into every gap, pinned ones stand
- `hidden/tiles.js`：pinning, fewer columns and packing all end in the same settling

## 10.3

> `add` 没写位置时，放在阅读顺序上第一个能放下（不出右边、不压住任何牌子）的位置；写了位置就放在那里，可以压住没钉住的牌子，归位时让开。钉住的压住另一块钉住……

- `hidden/tiles.js`：tiles make room for the one just touched and rise into every gap, pinned ones stand

## 10.4

> `move`、`resize` 先照写的改，再归位；`x` 不变，超出右边报 `WIDE`。`swap` 交换两块的 `x`、`y`，任何一块超出右边报 `WI……

- `hidden/tiles.js`：tiles make room for the one just touched and rise into every gap, pinned ones stand

## 10.5

> `pin` 把牌子钉在现在的位置，或者放开。

- `hidden/tiles.js`：pinning, fewer columns and packing all end in the same settling
- `hidden/tiles.js`：every real change can be taken back and done again, a hundred deep

## 10.6

> `setColumns`：没钉住的牌子，`w` 大于新列数的改成新列数，然后 `x` 太靠右的改成刚好放得下的最大的 `x`；钉住的放不下就报 `WIDE`。以……

- `hidden/tiles.js`：pinning, fewer columns and packing all end in the same settling

## 10.7

> `pack` 重排没钉住的牌子：全部拿起来，按面积从大到小、再按 `w` 从大到小、再按编号，依次放到阅读顺序上第一个能放下的位置，最后照常归位。

- `hidden/tiles.js`：pinning, fewer columns and packing all end in the same settling

## 10.8

> `undo` 退回上一次改动之前的样子（含列数和标题），`redo` 再做回来；没有可退、可做的报 `STATE`。没有实际变化的调用不记，也不影响 `redo……

- `hidden/tiles.js`：every real change can be taken back and done again, a hundred deep

## 10.9

> `near` 的 `left` 是右边缘贴着它左边缘、并且至少有一行相同的牌子；`right` 同理；`above`、`below` 是上下贴着、至少有一列相同……

- `hidden/tiles.js`：what touches a tile, how the board is cut into screens, and how it is drawn

## 10.10

> `screens` 把版面从上到下分成几屏，每屏最多 `rows` 行。剩下的不多于 `rows` 行就全放这一屏；否则在这屏之内找最低的、不切断任何牌子的横线……

- `hidden/tiles.js`：what touches a tile, how the board is cut into screens, and how it is drawn

## 10.11

> `render` 画出版面高度 × `high` 行字。每块牌子是 `w × wide` 个字宽、`h × high` 行高的框：四角 `+`，上下边 `-`，……

- `hidden/tiles.js`：what touches a tile, how the board is cut into screens, and how it is drawn

## 11.1

> 当前编号 `rev` 从 0 开始。每次让内容有变化的调用用掉下一个编号，没有变化的不用。内容相同与否只看名字和值，不看写的先后。

- `hidden/feed.js`：a number for every real change, and keys that go at their time

## 11.2

> `put` 把整个内容换成 `value`。没有这个键时新建，内容是 `{}` 也算有。

- `hidden/feed.js`：a number for every real change, and keys that go at their time

## 11.3

> `patch` 只改写到的名字，`null` 表示去掉（本来没有也行）；改完多于 30 项报 `LIMIT`。`patch`、`remove` 要求键存在，否则……

- `hidden/feed.js`：a number for every real change, and keys that go at their time

## 11.4

> 到期：写了 `ttl` 的键在 `at + ttl` 自动没有。`put` 每次按这次的 `ttl` 重设，没写就是不到期；`patch` 没写 `ttl` 保……

- `hidden/feed.js`：a number for every real change, and keys that go at their time

## 11.5

> `expect` 是这个键最近一次变化的编号，键不存在时是 0；写了又不相等，报 `STALE`，错误的 `rev` 是实际的。

- `hidden/feed.js`：a number for every real change, and keys that go at their time
- `hidden/feed.js`：a batch sees its own steps, counts as one change against what was before, or does nothing

## 11.6

> `batch` 依次做各步，后面的看得到前面的结果，整批合用一个编号，全部成功才生效。一个键在批里改了几次，只和批前比最后的内容，一样就不算变化。各步的 `ex……

- `hidden/feed.js`：a batch sees its own steps, counts as one change against what was before, or does nothing

## 11.7

> 只有最近 `keep` 个编号的变化还记得，也就是编号大于 `rev` − `keep` 的；`history` 只列这些。小于 `rev` − `keep` ……

- `hidden/feed.js`：the board as it was, and the changes since, page by page, as long as they are remembered

## 11.8

> `view` 是编号 `rev` 那时全部键的内容。大于当前编号报 `CONFLICT`，忘了的报 `GONE`。`changes` 的 `after` 大于当……

- `hidden/feed.js`：the board as it was, and the changes since, page by page, as long as they are remembered

## 11.9

> `changes` 列出 `after` 之后变化过的键，每个键只列最近一次变化，按编号、再按键。`after` 那时没有、现在也没有的键不列；那时有、中间没了……

- `hidden/feed.js`：the board as it was, and the changes since, page by page, as long as they are remembered
- `hidden/feed.js`：a reader goes on from where it confirmed, never further than it was shown

## 11.10

> 平时一页最多 `limit` 项，但编号相同的不拆开：一个编号放不下就整个留到下一页；第一个编号自己就超过 `limit` 时，这一页就是它的全部。后面还有就 ……

- `hidden/feed.js`：the board as it was, and the changes since, page by page, as long as they are remembered
- `hidden/feed.js`：a reader goes on from where it confirmed, never further than it was shown

## 11.11

> 读者记着自己的位置：`start` 是 0，`now` 是当前编号。`pull` 等同用位置当 `after`、用它的 `prefix` 调 `changes`……

- `hidden/feed.js`：a reader goes on from where it confirmed, never further than it was shown

## 11.12

> `readers` 的 `behind` 是从它的位置不限 `limit` 拉会得到的项数，`reset` 同那时的 `reset`。

- `hidden/feed.js`：a reader goes on from where it confirmed, never further than it was shown
