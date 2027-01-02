# 题 21：每个隐藏得分点出自提示里的哪几条

`hidden/` 共 40 个得分点，每点是一条顶层测试，标题开头写着它依据的规则编号（如 `[2.3, 2.6, 4.4, 6.3]`），都跨两章以上；只考单条规则的检查不设分。每点先用手算的例子，再用评分时抽的种子编几段随机经过，与只按提示另写的第二本账 `hidden/model.js` 逐次比较，最后只用公开查询核对流水总和（8.5）。种子打印在测试输出里，批量对比时由 `BENCH_SEED` 给出，设 `SPLITBOOK_SEED` 可重现；`SPLITBOOK_STORIES` 改每点的段数。

`variants/variants.test.js` 核对：参考答案全过、起始项目全不过、标题与本表对得上、每个各错一处的变体至少丢一点、每点至少被一个变体弄丢。

没有得分点写到的规则（只作为别的检查的前提，或由可见测试覆盖）：1.1、1.6、1.7、1.8、2.1、2.2、3.6、3.7、3.8、3.11、4.1、4.3、8.1。

## 1.2

> `book` 的方法都是同步的，只收一个对象参数，整个省略等同 `{}`；没有写明返回什么的方法返回 `{}`。失败时抛 `BookError`，调用方看 `error.code`，个别错误另带下文写……

- `hidden/exchange.js`：the command line does what the book does, and a failure leaves the file alone

## 1.3

> 失败的调用不留下任何改动，也不占用编号（`R`、`I`、`T` 的数字和 `seq`）。

- `hidden/money.js`：refunds may at no moment exceed the amount of that moment, and a refusal uses no number
- `hidden/exchange.js`：a batch sees its own steps, and gives back every number when one of them fails
- `hidden/exchange.js`：a preview is the coming closing to the letter, and changes nothing
- `hidden/exchange.js`：an imported table is the same as its calls one by one, closed months and numbers included

## 1.4

> 一次调用同时有几种错误时，报这个顺序里最前的一种：`INVALID`、`EXISTS`、`NOT_FOUND`、`STATE`、`CLOSED`、`EARLY`、`NO_TERMS`、`EXCEEDS……

- `hidden/money.js`：refunds may at no moment exceed the amount of that moment, and a refusal uses no number
- `hidden/reopen.js`：terms of a closed month wait for its reopening, the last day in service included
- `hidden/exchange.js`：a table names every bad row by the call it stands for, as if the bad rows were not there

## 1.5

> 人、销售、方案、客户的编号由调用方给，匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`，区分大小写，四类互不相干。`constructor` 这样的词是合法编号。退款、调整项……

- `hidden/money.js`：refunds may at no moment exceed the amount of that moment, and a refusal uses no number
- `hidden/closing.js`：statements and their lines stand in order, for everybody there was at the closing
- `hidden/exchange.js`：a batch sees its own steps, and gives back every number when one of them fails

## 1.9

> 参数在调用那一刻取值，调用后再改原对象没有影响；改返回值也不影响账本。

- `hidden/exchange.js`：a preview is the coming closing to the letter, and changes nothing

## 1.10

> 按编号排序时，调用方给的编号按 ASCII 顺序，账本给的编号按数字部分从小到大。

- `hidden/closing.js`：statements and their lines stand in order, for everybody there was at the closing
- `hidden/reopen.js`：reopening drops what is due and keeps what is paid, which then counts against the month

## 1.11

> 所有计算都要精确，不能有浮点误差。最后结果超出安全整数的情况不会出现，中间结果则可能超出。“四舍五入”指取最近的整数，正好一半时远离零（−2.5 得 −3）。

- `hidden/money.js`：the net is changed into home money as a whole, its tiers are added up, and each is rounded once
- `hidden/money.js`：left-over units go one each to the largest remainders, then by the order of the shares in force

## 2.3

> 一种货币在某月的汇率，是登记的月份不晚于该月的汇率里最晚的一个。本位币的汇率永远是 1。

- `hidden/money.js`：a late correction is valued at the rate of the sale's month, not of its own

## 2.4

> 换成本位币：最小单位金额 × 汇率 × 10 的（本位币位数 − 该货币位数）次方，四舍五入到本位币最小单位。

- `hidden/money.js`：the net is changed into home money as a whole, its tiers are added up, and each is rounded once

## 2.5

> 从本位币换成别的货币：最小单位金额 ÷ 汇率 × 10 的（该货币位数 − 本位币位数）次方，四舍五入到该货币最小单位。

- `hidden/closing.js`：a payout is changed into the person's currency at the rate of the month being closed

## 2.6

> 一笔销售不论何时计算，都用销售日期所在月的汇率，它的退款和更正也一样。调整项（4.8）用它自己日期所在月的汇率，付款（7.1）用被关的那个月的汇率。

- `hidden/money.js`：a late correction is valued at the rate of the sale's month, not of its own
- `hidden/month.js`：an item taken back leaves again under its own month, at the rate it came in with
- `hidden/closing.js`：a payout is changed into the person's currency at the rate of the month being closed

## 2.7

> `NO_RATE` 只在计算时报，登记销售、退款、调整项时不查汇率。错误带 `missing`，是 `{currency, month}` 的数组：缺的货币和 2.6 说的月份，不重复，按月份、再按货……

- `hidden/money.js`：closing wants the rate of every foreign sale and item there is, even of those taken back
- `hidden/exchange.js`：a question about a past month sees no later fact and wants only its own rates

## 2.8

> 关账需要的汇率有两批。第一批是日期不晚于该月末的每一笔外币销售和外币调整项，不管有没有作废、退光或撤下；第一批有缺就只报第一批。第二批是这次真要付出的每一笔外币付款。

- `hidden/money.js`：closing wants the rate of every foreign sale and item there is, even of those taken back
- `hidden/money.js`：a rate for paying out is wanted only when something is really paid out in that currency

## 3.1

> `addPerson({id, name, currency?, minPayout?, start})` 登记一个人：收款货币（默认本位币）、最低付款额（本位币，0–1000000000，默认 0）……

- `hidden/closing.js`：the whole units are taken first and then held against the least payout; the rest and debts go on

## 3.2

> `updatePerson({id, name?, currency?, minPayout?})` 至少改一项，否则 `INVALID`。人不存在报 `NOT_FOUND`，别的方法提到不存在的人也……

- `hidden/money.js`：a rate for paying out is wanted only when something is really paid out in that currency
- `hidden/reopen.js`：a month closed again pays only what is left, by the payee's terms of today

## 3.3

> `leave({personId, date})` 登记离职，`date` 是最后一个在职日，早于入职日报 `EARLY`；再登记就覆盖，`null` 表示取消离职。一个人在入职日到离职日之间（含两头……

- `hidden/money.js`：whoever is not in service on the day of the sale is left out, and the others share it all
- `hidden/month.js`：a lead gets a share of each one's allowed, rounded apart, if in service on the last day
- `hidden/month.js`：the guarantee shrinks with the days in service, counts what a lead gets, and follows late facts
- `hidden/closing.js`：someone who has left gets all at once, has debts written off, and later money in full
- `hidden/reopen.js`：terms of a closed month wait for its reopening, the last day in service included

## 3.4

> 下面 3.6–3.12 的约定和 2.2 的汇率、3.3 的离职统称条件。条件不能改到已关账的月份：`month`、`from` 或离职日（新的和已登记的都算）落在已关账的月份，报 `CLOSED`。……

- `hidden/reopen.js`：terms of a closed month wait for its reopening, the last day in service included

## 3.5

> 带 `from` 的约定从 `from` 月起生效，直到同一对象下一个 `from` 更晚的约定；同一对象同一个 `from` 再设就覆盖。某月用哪个约定，只看 `from` 不晚于该月的里面最晚的一……

- `hidden/money.js`：a sale without its own plan or shares follows the client's terms of its month, looked up each time
- `hidden/month.js`：an old month is worked out again by its own terms, from the facts known by now
- `hidden/closing.js`：each month's holdback comes back after the number of months agreed for that month

## 3.9

> `setTarget({personId, month, amount, bonus})` 设一个月的目标：`amount` 是 1–1000000000000，`bonus` 是 0–1000000……

- `hidden/month.js`：the bonus comes at exactly the target, goes under the monthly cap, and goes again with a refund

## 3.10

> `setLead({personId, from, leadId, bps})` 设上级和提成比例，`bps` 是 1–10000。`leadId` 为 `null` 表示没有上级，这时 `bps` ……

- `hidden/month.js`：a lead gets a share of each one's allowed, rounded apart, if in service on the last day

## 3.12

> `setHoldback({personId, from, bps, months})` 设暂扣：`bps` 是 0–10000，`months` 是 1–12。没设过就不扣。怎么扣、怎么还见 6.6……

- `hidden/closing.js`：money is held back from commission and its later changes together, never from anything else
- `hidden/closing.js`：each month's holdback comes back after the number of months agreed for that month
- `hidden/reopen.js`：what a reopened month held back, gave back or carried on is as if it had never been

## 4.2

> 销售没写 `planId` 就用客户约定里的，没写 `shares` 也用客户约定里的，两项各管各的。用的是销售日期所在月的约定，每次计算时现查，不是登记时抄下来。方案也用销售日期所在月生效的版本。登……

- `hidden/money.js`：a sale without its own plan or shares follows the client's terms of its month, looked up each time

## 4.4

> `correctSale({id, date, amount?, planId?, shares?})` 更正一笔销售，至少写一项，否则 `INVALID`。取值要求和错误同 4.1、4.2；`amo……

- `hidden/money.js`：a late correction is valued at the rate of the sale's month, not of its own
- `hidden/money.js`：corrections count by their dates, field by field, whatever the order they were recorded in
- `hidden/money.js`：a corrected plan brings its own clawback days, also for refunds that came before
- `hidden/money.js`：left-over units go one each to the largest remainders, then by the order of the shares in force

## 4.5

> `voidSale({id, date})` 从 `date` 起作废一笔销售。已作废的销售再登记退款、更正、作废都报 `STATE`，不管日期是哪天。

- `hidden/money.js`：closing wants the rate of every foreign sale and item there is, even of those taken back
- `hidden/money.js`：refunds may at no moment exceed the amount of that moment, and a refusal uses no number

## 4.6

> 退款、更正、作废的日期早于销售日期报 `EARLY`。同一笔销售的退款和更正按日期、同一天按登记的先后排列；排在后面的更正逐项盖过前面的，和登记的先后无关。排好后，在每一个位置上，到那里为止的全部退款……

- `hidden/money.js`：corrections count by their dates, field by field, whatever the order they were recorded in
- `hidden/money.js`：refunds may at no moment exceed the amount of that moment, and a refusal uses no number
- `hidden/exchange.js`：a table names every bad row by the call it stands for, as if the bad rows were not there

## 4.7

> 销售、退款、更正、作废、调整项及其撤下都是事实。事实随时可以登记，日期落在已关账的月份也照收，不报 `CLOSED`，也不改动已经关好的账；影响按 6.3–6.5 在下一次关账时补上。

- `hidden/money.js`：a refund counts from its own month, and only within the clawback days of the plan of the sale's month
- `hidden/month.js`：a refund in an early month gives room under the yearly cap to the later ones
- `hidden/reopen.js`：late facts join their own month when it is closed again, and the old statement stays
- `hidden/exchange.js`：an imported table is the same as its calls one by one, closed months and numbers included

## 4.8

> `addItem({personId, date, currency?, amount})` 给一个人登记一笔调整项（奖励为正，扣款为负），返回 `{id}`。`amount` 是 −10000000……

- `hidden/month.js`：an item is no commission: no cap, target, lead, guarantee or holdback looks at it

## 4.9

> `removeItem({id, date})` 从 `date` 起撤下一笔调整项，之后它算 0。已撤下的报 `STATE`，早于调整项日期报 `EARLY`。

- `hidden/money.js`：closing wants the rate of every foreign sale and item there is, even of those taken back
- `hidden/month.js`：an item taken back leaves again under its own month, at the rate it came in with

## 4.10

> “截至 N 月”指只看日期不晚于 N 月最后一天的事实，不管什么时候登记的。日期更晚的事实当作还没有，哪怕已经登记。

- `hidden/money.js`：corrections count by their dates, field by field, whatever the order they were recorded in
- `hidden/money.js`：a refund counts from its own month, and only within the clawback days of the plan of the sale's month
- `hidden/exchange.js`：a question about a past month sees no later fact and wants only its own rates

## 5.1

> 退款只有在退款日距销售日不超过方案的 `clawbackDays` 天时才减佣金，正好等于也算；更晚的退款不减佣金，但照样受 4.6 限制。用的是截至 N 月时这笔销售所用方案的版本（4.2、4.4）……

- `hidden/money.js`：a corrected plan brings its own clawback days, also for refunds that came before
- `hidden/money.js`：a refund counts from its own month, and only within the clawback days of the plan of the sale's month

## 5.2

> 一笔销售截至 N 月的净额 = 那时的 `amount` − 截至 N 月、按 5.1 要减的退款之和；已作废的净额是 0。

- `hidden/money.js`：the net is changed into home money as a whole, its tiers are added up, and each is rounded once

## 5.3

> 佣金：先把净额整个按 2.4 换成本位币，再按 `tiers` 分段算。第一段从 0 到它的 `upTo`，下一段从上一个 `upTo` 到自己的 `upTo`，每段里的金额只乘自己的 `bps`。各……

- `hidden/money.js`：the net is changed into home money as a whole, its tiers are added up, and each is rounded once

## 5.4

> 分佣金的人是 `shares` 里销售日期当天在职的人。不在职的剔除，佣金由剩下的人按各自的 `parts` 分完；一个都不剩，这笔佣金就没有人得。

- `hidden/money.js`：whoever is not in service on the day of the sale is left out, and the others share it all

## 5.5

> 分法：每人先得 佣金 × 自己的 `parts` ÷ 参加分的人的 `parts` 之和，向下取整；剩下的最小单位一个一个给小数部分最大的人，每人最多一个，小数部分相同时 `shares` 里排在前面……

- `hidden/money.js`：whoever is not in service on the day of the sale is left out, and the others share it all
- `hidden/money.js`：left-over units go one each to the largest remainders, then by the order of the shares in force

## 5.6

> 一个人某月的业绩 `gross` 是日期在该月的销售分给他的佣金之和。该月设了目标且 `gross` 不低于 `amount` 时，另有奖金 `bonus`；否则奖金是 0。

- `hidden/month.js`：the bonus comes at exactly the target, goes under the monthly cap, and goes again with a refund
- `hidden/month.js`：an item is no commission: no cap, target, lead, guarantee or holdback looks at it

## 5.7

> 一个人某月的应得 `allowed`：`gross` 加奖金，先不超过该月的 `monthly`，再不超过该月的 `yearly` 减去他同一日历年里更早各月的 `allowed` 之和（减成负数算 ……

- `hidden/month.js`：the bonus comes at exactly the target, goes under the monthly cap, and goes again with a refund
- `hidden/month.js`：a refund in an early month gives room under the yearly cap to the later ones

## 5.8

> 上级提成：M 月的上级得到 下属 M 月的 `allowed` × `bps` ÷ 10000，每个下属单独四舍五入。上级在 M 月最后一天不在职就没有。提成不进上级自己的业绩、目标和上限，也不再往上……

- `hidden/month.js`：a lead gets a share of each one's allowed, rounded apart, if in service on the last day
- `hidden/exchange.js`：a question about a past month sees no later fact and wants only its own rates

## 5.9

> 保底：某月的 `allowed` 加他得到的提成不到保底额时，补足差额。该月只有部分日子在职的，保底额先按 在职天数 ÷ 该月天数 折算，四舍五入；一天都不在职就是 0。

- `hidden/month.js`：the guarantee shrinks with the days in service, counts what a lead gets, and follows late facts
- `hidden/month.js`：an item is no commission: no cap, target, lead, guarantee or holdback looks at it

## 5.10

> 第 5 节的每个数都是“M 月的数，截至 N 月”（N 不早于 M）：M 决定用哪月的条件，N 决定看哪些事实。

- `hidden/month.js`：an old month is worked out again by its own terms, from the facts known by now

## 6.1

> `close({month})` 关一个月。只能关最早的未关账月份，否则报 `ORDER`（已关的月份也报 `ORDER`）。第一个可关的是 `firstMonth`。关 2099-12 报 `INV……

- `hidden/exchange.js`：a spoilt saved book is refused with the first entry that cannot have been written

## 6.2

> 关 N 月给当时已登记的每个人各出一张结算单，按编号排列，哪怕全是 0。结算单的行是 `{kind, origin, ref, amount}`，`amount` 是本位币，为 0 的行不写。

- `hidden/closing.js`：statements and their lines stand in order, for everybody there was at the closing

## 6.3

> N 月自己的 `allowed` 记成一行 `earned`，`origin` 是 N。对每个更早的月份 M，把 M 月截至 N 月的 `allowed` 和现在处于关账状态的各月结算单里 `orig……

- `hidden/money.js`：a late correction is valued at the rate of the sale's month, not of its own
- `hidden/money.js`：a sale without its own plan or shares follows the client's terms of its month, looked up each time
- `hidden/money.js`：corrections count by their dates, field by field, whatever the order they were recorded in
- `hidden/money.js`：a corrected plan brings its own clawback days, also for refunds that came before
- `hidden/money.js`：a refund counts from its own month, and only within the clawback days of the plan of the sale's month
- `hidden/month.js`：a refund in an early month gives room under the yearly cap to the later ones
- `hidden/month.js`：an old month is worked out again by its own terms, from the facts known by now
- `hidden/closing.js`：money is held back from commission and its later changes together, never from anything else
- `hidden/closing.js`：a payout is changed into the person's currency at the rate of the month being closed
- `hidden/reopen.js`：late facts join their own month when it is closed again, and the old statement stays
- `hidden/exchange.js`：an imported table is the same as its calls one by one, closed months and numbers included

## 6.4

> 提成和保底同样办理：`override` 行按下属和 `origin` 各一行，`ref` 是下属编号；`guarantee` 行按 `origin` 各一行，`ref` 是 `null`。N 月自己……

- `hidden/month.js`：an old month is worked out again by its own terms, from the facts known by now
- `hidden/month.js`：a lead gets a share of each one's allowed, rounded apart, if in service on the last day
- `hidden/month.js`：the guarantee shrinks with the days in service, counts what a lead gets, and follows late facts

## 6.5

> 调整项记成 `item` 行，`ref` 是它的编号，`origin` 是它日期所在的月份，金额是它截至 N 月的本位币金额和已关各月里它已有的行之和的差额。撤下按同样办法冲回。

- `hidden/month.js`：an item taken back leaves again under its own month, at the rate it came in with
- `hidden/reopen.js`：what a reopened month held back, gave back or carried on is as if it had never been

## 6.6

> 暂扣：这张结算单的 `earned` 和 `adjust` 行之和大于 0 时，按 N 月的约定扣下 和 × `bps` ÷ 10000，向下取整，记成一行负的 `hold`，`origin` 是 N……

- `hidden/month.js`：an item is no commission: no cap, target, lead, guarantee or holdback looks at it
- `hidden/closing.js`：money is held back from commission and its later changes together, never from anything else

## 6.7

> 放还：H 月扣下的，在关 H 月之后第 `months` 个月（按 H 月的约定）时全额放还，记成一行正的 `release`，`origin` 是 H，`ref` 是 `null`。一个人已离开时，……

- `hidden/closing.js`：each month's holdback comes back after the number of months agreed for that month
- `hidden/closing.js`：someone who has left gets all at once, has debts written off, and later money in full
- `hidden/reopen.js`：what a reopened month held back, gave back or carried on is as if it had never been

## 6.8

> 结算单是 `{month, version, personId, opening, lines, paid, total, payable, payoutId, carry}`。`opening` 是……

- `hidden/closing.js`：the whole units are taken first and then held against the least payout; the rest and debts go on
- `hidden/reopen.js`：reopening drops what is due and keeps what is paid, which then counts against the month
- `hidden/reopen.js`：balances agree with statements, payouts and ledger at every step of a reopening
- `hidden/exchange.js`：the tables show the statement in force, in main units of each currency

## 6.9

> 已离开的人算到最后 `total` 是负数时，加一行 `writeoff` 把 `total` 补成 0，`origin` 是 N，`ref` 是 `null`。以后再有补给他的钱照付，不追回冲销过的……

- `hidden/closing.js`：someone who has left gets all at once, has debts written off, and later money in full

## 6.10

> `payable`：`total` 不大于 0 时是 0。否则把 `total` 向下取到 `payUnit` 的整数倍，结果小于这个人的 `minPayout` 就是 0。已离开的人不看 `payU……

- `hidden/money.js`：a rate for paying out is wanted only when something is really paid out in that currency
- `hidden/closing.js`：someone who has left gets all at once, has debts written off, and later money in full
- `hidden/closing.js`：the whole units are taken first and then held against the least payout; the rest and debts go on
- `hidden/reopen.js`：a month closed again pays only what is left, by the payee's terms of today

## 6.11

> 行的顺序按 `kind`：`earned`、`adjust`、`override`、`guarantee`、`item`、`hold`、`release`、`writeoff`；同类按 `origin……

- `hidden/closing.js`：statements and their lines stand in order, for everybody there was at the closing
- `hidden/reopen.js`：the ledger writes each line down twice and takes back the latest month first

## 6.12

> `close` 返回 `{month, version, statements, payouts}`，`payouts` 是这次新建的付款，按编号。`version` 是这个月第几次关账，从 1 开始……

- `hidden/exchange.js`：a preview is the coming closing to the letter, and changes nothing

## 7.1

> `payable` 大于 0 就新建一笔付款 `{id, month, version, personId, amount, currency, payAmount, status, paidOn}`……

- `hidden/closing.js`：a payout is changed into the person's currency at the rate of the month being closed

## 7.2

> `markPaid({id, date})` 登记已付，`status` 变 `paid`，`paidOn` 是 `date`，返回这笔付款。付款不存在报 `NOT_FOUND`，不是 `due` 报……

- `hidden/reopen.js`：balances agree with statements, payouts and ledger at every step of a reopening

## 7.3

> `reopen({month, reason})` 重开一个月，连同它之后所有已关的月份一起，从最晚的开始。这个月没关账报 `STATE`。返回 `{reopened, dropped}`：重开的月份……

- `hidden/reopen.js`：reopening drops what is due and keeps what is paid, which then counts against the month
- `hidden/reopen.js`：terms of a closed month wait for its reopening, the last day in service included
- `hidden/reopen.js`：the ledger writes each line down twice and takes back the latest month first
- `hidden/exchange.js`：a saved book holds the calls as they were written, and goes on like the one it came from

## 7.4

> 重开的月份的结算单不再算数：行不算“已有的行”，`carry` 不再往后传，扣下的和放还的都当没发生。日期落在这些月份的迟到事实，重新关账时自然归到自己的月份。

- `hidden/reopen.js`：what a reopened month held back, gave back or carried on is as if it had never been
- `hidden/reopen.js`：late facts join their own month when it is closed again, and the old statement stays

## 7.5

> 重开时，这些月份里 `due` 的付款变成 `dropped`；`paid` 的是真付出去的钱，保持不变。重新关一个月时，结算单的 `paid` 是这个人这个月此前各次关账留下的 `paid` 付款的……

- `hidden/reopen.js`：reopening drops what is due and keeps what is paid, which then counts against the month
- `hidden/reopen.js`：a month closed again pays only what is left, by the payee's terms of today
- `hidden/exchange.js`：the tables show the statement in force, in main units of each currency

## 7.6

> 重新关账照常按 6.10 决定还付不付，`minPayout` 和 `payUnit` 只看扣掉 `paid` 以后的 `total`。一个人一个月因此可以有几笔付款。

- `hidden/reopen.js`：a month closed again pays only what is left, by the payee's terms of today

## 7.7

> 旧的结算单原样保留，可以按 `version` 查到（10.3）。

- `hidden/reopen.js`：late facts join their own month when it is closed again, and the old statement stays
- `hidden/exchange.js`：a saved book holds the calls as they were written, and goes on like the one it came from

## 8.2

> 关账时按结算单的先后、行的先后，每行记一笔：`owed` 记行的 `amount`，对方科目记相反数。对方科目是：`hold`、`release` 用 `held`，`writeoff` 用 `los……

- `hidden/reopen.js`：the ledger writes each line down twice and takes back the latest month first

## 8.3

> `markPaid` 记一笔：`owed` 记负的 `amount`，`cash` 记正的。`kind` 是 `payment`，`month`、`version` 是付款的，`origin` 是付款……

- `hidden/reopen.js`：the ledger writes each line down twice and takes back the latest month first

## 8.4

> 重开时从最晚的月份开始，把那次关账按 8.2 记下的每一行按原来的先后各记一行金额相反的，`kind` 是 `reversal`，其余字段照抄。已付款的流水不冲。

- `hidden/reopen.js`：the ledger writes each line down twice and takes back the latest month first

## 8.5

> 任何时候全部流水之和是 0；每个人 `owed` 之和 = 最后一个已关月份的 `carry`（没有结算单算 0）+ 他 `due` 付款的 `amount` 之和 − 他在未关账月份里 `paid`……

- `hidden/reopen.js`：balances agree with statements, payouts and ledger at every step of a reopening

## 9.1

> `batch({steps})` 依次执行 1–200 步，每步 `{op, input?}`，`op` 是第 2、3、4、6、7 节里任一会改账的方法名。返回 `{results}`，是各步的返回值……

- `hidden/exchange.js`：a batch sees its own steps, and gives back every number when one of them fails
- `hidden/exchange.js`：a spoilt saved book is refused with the first entry that cannot have been written

## 9.2

> `preview()` 返回此刻关最早的未关账月份会得到的结果，和 `close` 的返回值完全一样（包括付款编号），错误也一样，但什么都不改。

- `hidden/exchange.js`：a preview is the coming closing to the letter, and changes nothing

## 9.3

> `exportBook()` 返回一行 JSON 文字 `{format: "splitbook", version: 1, options, log}`。`log` 是所有成功的改账调用，按先后，每……

- `hidden/exchange.js`：a saved book holds the calls as they were written, and goes on like the one it came from
- `hidden/exchange.js`：a spoilt saved book is refused with the first entry that cannot have been written
- `hidden/exchange.js`：the command line does what the book does, and a failure leaves the file alone

## 9.4

> `loadBook(text)` 返回一本和导出时完全一样的账：所有查询结果、所有编号、以后的行为都相同，再导出得到逐字节相同的文字。两本账经过同样的调用，导出的文字也相同，不管参数对象里键的先后。

- `hidden/exchange.js`：a saved book holds the calls as they were written, and goes on like the one it came from

## 9.5

> `loadBook` 的文字不是合法 JSON，根部字段多、少或不对，`options` 不合规，报 `IMPORT`，`index` 是 `null`。`log` 里某项不是 9.3 说的样子，或照……

- `hidden/exchange.js`：a spoilt saved book is refused with the first entry that cannot have been written

## 9.6

> `importSales({text, dryRun?})` 从 CSV 登记销售和退款。第一条非空行必须正好是 `type,id,date,client,currency,amount,plan,s……

- `hidden/exchange.js`：a table names every bad row by the call it stands for, as if the bad rows were not there

## 9.7

> 逐行处理，每行等同一次 `addSale` 或 `addRefund`，后面的行看得到前面成功的行。全部成功才生效，返回 `{sales, refunds}`，是两种行的条数。有问题时报 `IMPOR……

- `hidden/exchange.js`：a table names every bad row by the call it stands for, as if the bad rows were not there
- `hidden/exchange.js`：an imported table is the same as its calls one by one, closed months and numbers included
- `hidden/exchange.js`：the command line does what the book does, and a failure leaves the file alone

## 9.8

> `exportCsv({kind, month?})` 返回 CSV 文字，每行（含最后一行）以 `\r\n` 结尾，第一行是列名，`null` 是空格子。`kind` 是：

- `hidden/exchange.js`：the tables show the statement in force, in main units of each currency

## 9.9

> `statement` 表是该月现行的结算单，月份没关账报 `STATE`。每个人依次是：一行 `opening`；各行原样；`paid` 不为 0 时一行 `paid`，金额是它的相反数；`paya……

- `hidden/exchange.js`：the tables show the statement in force, in main units of each currency

## 9.10

> 表里的金额写成主单位，小数位数正好是货币的 `digits`（0 位时没有小数点），负数前加 `-`，没有千分位。`payAmount` 用付款货币的位数，其余用本位币的。

- `hidden/exchange.js`：the tables show the statement in force, in main units of each currency

## 10.1

> `sale({id, asOf})` 返回一笔销售截至 `asOf` 月的样子 `{id, date, currency, amount, refunded, net, home, planId, c……

- `hidden/money.js`：left-over units go one each to the largest remainders, then by the order of the shares in force
- `hidden/exchange.js`：a question about a past month sees no later fact and wants only its own rates

## 10.2

> `earnings({personId, month, asOf})` 返回 `{personId, month, gross, bonus, allowed, overrides, guarante……

- `hidden/exchange.js`：a question about a past month sees no later fact and wants only its own rates

## 10.3

> `statement({personId, month, version?})` 返回结算单。不写 `version` 是现行的，这个月没关账报 `STATE`；写了就是那一次的，不管后来有没有重开，……

- `hidden/reopen.js`：balances agree with statements, payouts and ledger at every step of a reopening

## 10.4

> `await runCli(argv, {stdout, stderr})` 返回退出码，`stdout`、`stderr` 有 `write(text)`。第一个参数是账本文件（内容就是 `expo……

- `hidden/exchange.js`：the command line does what the book does, and a failure leaves the file alone

## 10.5

> 成功退出 0。`BookError` 向 `stderr` 写一行，以错误码加英文冒号开头，退出 1；要读的文件不存在按 `NOT_FOUND`，别的读写失败按 `STORAGE`。命令或方法不认识、……

- `hidden/exchange.js`：the command line does what the book does, and a failure leaves the file alone
