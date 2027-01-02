请把这个纯 Node 的月度佣金结算账本（`splitbook`）做完整。销售办公室每个月把成交的佣金分给经手的人：有分成、有上限、有退款、有迟到的更正、有几种货币，已经关掉的月份有时还要重新打开。每一笔钱都要对得上。

项目用 ES 模块，只用 Node 20+ 内置模块，在 Windows、macOS、Linux 上都要能跑。`package.json`、`bin/splitbook.js`、`src/index.js`、`src/errors.js`、`src/dates.js`、`src/csv.js`、`src/files.js` 已经写好，不要改。`src/book.js` 和 `src/cli.js` 现在只是抛 `not implemented` 的空壳，内部怎么分模块由你决定。下面共 90 条规则，都是普通规则，没有先后轻重之分，任何几条碰到一起时都同时成立；编号只是为了方便引用。

## 1 共用约定

1.1 `src/index.js` 导出 `createBook`、`loadBook`、`runCli`、`BookError`。`createBook(options)` 返回一本空账 `book`，`options` 是 `{home, digits, firstMonth, payUnit?}`：本位币代码、本位币小数位数、第一个月份、付款单位（1–1000000 的整数，默认 1）。

1.2 `book` 的方法都是同步的，只收一个对象参数，整个省略等同 `{}`；没有写明返回什么的方法返回 `{}`。失败时抛 `BookError`，调用方看 `error.code`，个别错误另带下文写明的字段。错误的文字随意。

1.3 失败的调用不留下任何改动，也不占用编号（`R`、`I`、`T` 的数字和 `seq`）。

1.4 一次调用同时有几种错误时，报这个顺序里最前的一种：`INVALID`、`EXISTS`、`NOT_FOUND`、`STATE`、`CLOSED`、`EARLY`、`NO_TERMS`、`EXCEEDS`、`ORDER`、`NO_RATE`。

1.5 人、销售、方案、客户的编号由调用方给，匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`，区分大小写，四类互不相干。`constructor` 这样的词是合法编号。退款、调整项、付款的编号由账本给，分别是 `R1`、`R2`……，`I1`、`I2`……，`T1`、`T2`……，按建立先后递增。

1.6 金额都是最小货币单位的安全整数。参数里出现没列出的字段、缺必填字段、类型、格式或范围不对，都报 `INVALID`。值为 `undefined` 等同没写；`null` 不等同没写，只有写明可以是 `null` 的字段才接受。

1.7 日期是真实存在的 `YYYY-MM-DD`，月份是 `YYYY-MM`，都在 2000 到 2099 年之间。除 `addPerson` 的 `start` 和 `markPaid` 的 `date` 外，参数里的日期和月份落在 `firstMonth` 之前的报 `INVALID`。没有时钟：账本从不看今天是几号，日期可以在将来。

1.8 `name` 和 `reason` 是长度 1–200 的字符串（按 `string.length`），首尾没有空白，不含 `U+0000`–`U+001F` 和 `U+007F`。

1.9 参数在调用那一刻取值，调用后再改原对象没有影响；改返回值也不影响账本。

1.10 按编号排序时，调用方给的编号按 ASCII 顺序，账本给的编号按数字部分从小到大。

1.11 所有计算都要精确，不能有浮点误差。最后结果超出安全整数的情况不会出现，中间结果则可能超出。“四舍五入”指取最近的整数，正好一半时远离零（−2.5 得 −3）。

## 2 货币

2.1 货币代码匹配 `^[A-Z]{3}$`，小数位数 `digits` 是 0–3。`addCurrency({code, digits})` 登记一种货币，代码已有报 `EXISTS`，本位币一开始就有。提到没登记的货币报 `NOT_FOUND`。

2.2 `setRate({currency, month, rate})` 登记某月的汇率：1 个主单位的该货币值 `rate` 个主单位的本位币。`rate` 是字符串，匹配 `^(0|[1-9]\d{0,3})(\.\d{1,8})?$` 且大于 0。同月再设就覆盖。给本位币设汇率报 `INVALID`。

2.3 一种货币在某月的汇率，是登记的月份不晚于该月的汇率里最晚的一个。本位币的汇率永远是 1。

2.4 换成本位币：最小单位金额 × 汇率 × 10 的（本位币位数 − 该货币位数）次方，四舍五入到本位币最小单位。

2.5 从本位币换成别的货币：最小单位金额 ÷ 汇率 × 10 的（该货币位数 − 本位币位数）次方，四舍五入到该货币最小单位。

2.6 一笔销售不论何时计算，都用销售日期所在月的汇率，它的退款和更正也一样。调整项（4.8）用它自己日期所在月的汇率，付款（7.1）用被关的那个月的汇率。

2.7 `NO_RATE` 只在计算时报，登记销售、退款、调整项时不查汇率。错误带 `missing`，是 `{currency, month}` 的数组：缺的货币和 2.6 说的月份，不重复，按月份、再按货币的 ASCII 顺序。

2.8 关账需要的汇率有两批。第一批是日期不晚于该月末的每一笔外币销售和外币调整项，不管有没有作废、退光或撤下；第一批有缺就只报第一批。第二批是这次真要付出的每一笔外币付款。

## 3 人和条件

3.1 `addPerson({id, name, currency?, minPayout?, start})` 登记一个人：收款货币（默认本位币）、最低付款额（本位币，0–1000000000，默认 0）、入职日。编号已有报 `EXISTS`。

3.2 `updatePerson({id, name?, currency?, minPayout?})` 至少改一项，否则 `INVALID`。人不存在报 `NOT_FOUND`，别的方法提到不存在的人也一样。新的货币和最低付款额从下一次关账起用，不管关的是哪个月；已有的付款不变。

3.3 `leave({personId, date})` 登记离职，`date` 是最后一个在职日，早于入职日报 `EARLY`；再登记就覆盖，`null` 表示取消离职。一个人在入职日到离职日之间（含两头）的日子在职；没有离职日就一直在职。离职日所在月不晚于 N 月的人，在关 N 月时算“已离开”。

3.4 下面 3.6–3.12 的约定和 2.2 的汇率、3.3 的离职统称条件。条件不能改到已关账的月份：`month`、`from` 或离职日（新的和已登记的都算）落在已关账的月份，报 `CLOSED`。要改就先重开（7.3）。

3.5 带 `from` 的约定从 `from` 月起生效，直到同一对象下一个 `from` 更晚的约定；同一对象同一个 `from` 再设就覆盖。某月用哪个约定，只看 `from` 不晚于该月的里面最晚的一个。

3.6 `setPlan({id, from, tiers, clawbackDays})` 设佣金方案。`tiers` 是 1–10 个 `{upTo, bps}`：`upTo` 是本位币金额，正整数、严格递增、不超过 1000000000000，最后一个必须是 `null`（没有上界），别的不能是 `null`；`bps` 是万分之几，0–10000。`clawbackDays` 是 0–3650 的整数，或 `null`（不限天数）。

3.7 `setAgreement({clientId, from, planId, shares})` 设客户约定：这个客户的销售默认用哪个方案、怎么分。`clientId` 不用先登记。`shares` 是 1–20 个 `{personId, parts}`，`parts` 是 1–10000 的整数，同一个人只能出现一次。方案编号从没设过报 `NOT_FOUND`；设过但在 `from` 月还没生效报 `NO_TERMS`。

3.8 `setCap({personId, from, monthly, yearly})` 设上限，两项各是 0–1000000000000 的整数，或 `null`（不限）。没设过就是都不限。

3.9 `setTarget({personId, month, amount, bonus})` 设一个月的目标：`amount` 是 1–1000000000000，`bonus` 是 0–1000000000。只管这一个月，再设就覆盖。

3.10 `setLead({personId, from, leadId, bps})` 设上级和提成比例，`bps` 是 1–10000。`leadId` 为 `null` 表示没有上级，这时 `bps` 必须是 0。自己当自己的上级报 `INVALID`；两个人互为上级是允许的。

3.11 `setGuarantee({personId, from, amount})` 设每月保底，0–1000000000，没设过是 0。

3.12 `setHoldback({personId, from, bps, months})` 设暂扣：`bps` 是 0–10000，`months` 是 1–12。没设过就不扣。怎么扣、怎么还见 6.6 和 6.7。

## 4 销售、退款、更正、调整项

4.1 `addSale({id, date, currency?, amount, clientId?, planId?, shares?})` 登记一笔销售，返回 `{id}`。`currency` 默认本位币，`amount` 是 1–100000000，`shares` 同 3.7。没写 `clientId` 时 `planId` 和 `shares` 都必须写，否则 `INVALID`。编号已有报 `EXISTS`，作废的编号也不能再用。

4.2 销售没写 `planId` 就用客户约定里的，没写 `shares` 也用客户约定里的，两项各管各的。用的是销售日期所在月的约定，每次计算时现查，不是登记时抄下来。方案也用销售日期所在月生效的版本。登记时需要的客户约定或方案在那个月还没有，报 `NO_TERMS`；写出的 `planId` 从没设过，报 `NOT_FOUND`。

4.3 `addRefund({saleId, date, amount})` 登记退款，`amount` 是该销售货币的 1–100000000，返回 `{id}`。

4.4 `correctSale({id, date, amount?, planId?, shares?})` 更正一笔销售，至少写一项，否则 `INVALID`。取值要求和错误同 4.1、4.2；`amount` 是更正后的原始成交额，不扣退款。写过的项从更正日期起代替原来的，包括代替客户约定里的；没写的项不变。

4.5 `voidSale({id, date})` 从 `date` 起作废一笔销售。已作废的销售再登记退款、更正、作废都报 `STATE`，不管日期是哪天。

4.6 退款、更正、作废的日期早于销售日期报 `EARLY`。同一笔销售的退款和更正按日期、同一天按登记的先后排列；排在后面的更正逐项盖过前面的，和登记的先后无关。排好后，在每一个位置上，到那里为止的全部退款之和都不能超过那时的 `amount`，否则这次登记报 `EXCEEDS`。作废不参加这项检查。

4.7 销售、退款、更正、作废、调整项及其撤下都是事实。事实随时可以登记，日期落在已关账的月份也照收，不报 `CLOSED`，也不改动已经关好的账；影响按 6.3–6.5 在下一次关账时补上。

4.8 `addItem({personId, date, currency?, amount})` 给一个人登记一笔调整项（奖励为正，扣款为负），返回 `{id}`。`amount` 是 −100000000 到 100000000 之间的非零整数，货币默认本位币。它不算业绩：不分成、不进上限、目标、提成和保底。人在不在职都可以。

4.9 `removeItem({id, date})` 从 `date` 起撤下一笔调整项，之后它算 0。已撤下的报 `STATE`，早于调整项日期报 `EARLY`。

4.10 “截至 N 月”指只看日期不晚于 N 月最后一天的事实，不管什么时候登记的。日期更晚的事实当作还没有，哪怕已经登记。

## 5 一个月该得多少

5.1 退款只有在退款日距销售日不超过方案的 `clawbackDays` 天时才减佣金，正好等于也算；更晚的退款不减佣金，但照样受 4.6 限制。用的是截至 N 月时这笔销售所用方案的版本（4.2、4.4）。

5.2 一笔销售截至 N 月的净额 = 那时的 `amount` − 截至 N 月、按 5.1 要减的退款之和；已作废的净额是 0。

5.3 佣金：先把净额整个按 2.4 换成本位币，再按 `tiers` 分段算。第一段从 0 到它的 `upTo`，下一段从上一个 `upTo` 到自己的 `upTo`，每段里的金额只乘自己的 `bps`。各段先加起来再除以 10000，最后只四舍五入一次。

5.4 分佣金的人是 `shares` 里销售日期当天在职的人。不在职的剔除，佣金由剩下的人按各自的 `parts` 分完；一个都不剩，这笔佣金就没有人得。

5.5 分法：每人先得 佣金 × 自己的 `parts` ÷ 参加分的人的 `parts` 之和，向下取整；剩下的最小单位一个一个给小数部分最大的人，每人最多一个，小数部分相同时 `shares` 里排在前面的先得。

5.6 一个人某月的业绩 `gross` 是日期在该月的销售分给他的佣金之和。该月设了目标且 `gross` 不低于 `amount` 时，另有奖金 `bonus`；否则奖金是 0。

5.7 一个人某月的应得 `allowed`：`gross` 加奖金，先不超过该月的 `monthly`，再不超过该月的 `yearly` 减去他同一日历年里更早各月的 `allowed` 之和（减成负数算 0）。截掉的部分作废，不留到以后。

5.8 上级提成：M 月的上级得到 下属 M 月的 `allowed` × `bps` ÷ 10000，每个下属单独四舍五入。上级在 M 月最后一天不在职就没有。提成不进上级自己的业绩、目标和上限，也不再往上提成。

5.9 保底：某月的 `allowed` 加他得到的提成不到保底额时，补足差额。该月只有部分日子在职的，保底额先按 在职天数 ÷ 该月天数 折算，四舍五入；一天都不在职就是 0。

5.10 第 5 节的每个数都是“M 月的数，截至 N 月”（N 不早于 M）：M 决定用哪月的条件，N 决定看哪些事实。

## 6 关账

6.1 `close({month})` 关一个月。只能关最早的未关账月份，否则报 `ORDER`（已关的月份也报 `ORDER`）。第一个可关的是 `firstMonth`。关 2099-12 报 `INVALID`。没有任何事实的月份也要关。

6.2 关 N 月给当时已登记的每个人各出一张结算单，按编号排列，哪怕全是 0。结算单的行是 `{kind, origin, ref, amount}`，`amount` 是本位币，为 0 的行不写。

6.3 N 月自己的 `allowed` 记成一行 `earned`，`origin` 是 N。对每个更早的月份 M，把 M 月截至 N 月的 `allowed` 和现在处于关账状态的各月结算单里 `origin` 为 M 的 `earned`、`adjust` 行之和比较，差额记成一行 `adjust`，`origin` 是 M。这两种行的 `ref` 是 `null`。

6.4 提成和保底同样办理：`override` 行按下属和 `origin` 各一行，`ref` 是下属编号；`guarantee` 行按 `origin` 各一行，`ref` 是 `null`。N 月自己的和更早月份的差额都用同一个 `kind`。

6.5 调整项记成 `item` 行，`ref` 是它的编号，`origin` 是它日期所在的月份，金额是它截至 N 月的本位币金额和已关各月里它已有的行之和的差额。撤下按同样办法冲回。

6.6 暂扣：这张结算单的 `earned` 和 `adjust` 行之和大于 0 时，按 N 月的约定扣下 和 × `bps` ÷ 10000，向下取整，记成一行负的 `hold`，`origin` 是 N，`ref` 是 `null`。已离开的人不再扣。

6.7 放还：H 月扣下的，在关 H 月之后第 `months` 个月（按 H 月的约定）时全额放还，记成一行正的 `release`，`origin` 是 H，`ref` 是 `null`。一个人已离开时，还没放还的全部在这次放还，每个 H 月一行。

6.8 结算单是 `{month, version, personId, opening, lines, paid, total, payable, payoutId, carry}`。`opening` 是上一个月结算单的 `carry`，没有就是 0。`paid` 见 7.5。`total` = `opening` + 各行之和 − `paid`。`carry` = `total` − `payable`，可以是负数，也就是欠款留到下月。

6.9 已离开的人算到最后 `total` 是负数时，加一行 `writeoff` 把 `total` 补成 0，`origin` 是 N，`ref` 是 `null`。以后再有补给他的钱照付，不追回冲销过的。

6.10 `payable`：`total` 不大于 0 时是 0。否则把 `total` 向下取到 `payUnit` 的整数倍，结果小于这个人的 `minPayout` 就是 0。已离开的人不看 `payUnit` 和 `minPayout`，`total` 全付。

6.11 行的顺序按 `kind`：`earned`、`adjust`、`override`、`guarantee`、`item`、`hold`、`release`、`writeoff`；同类按 `origin` 从早到晚，再按 `ref`（1.10）。

6.12 `close` 返回 `{month, version, statements, payouts}`，`payouts` 是这次新建的付款，按编号。`version` 是这个月第几次关账，从 1 开始。

## 7 付款与重开

7.1 `payable` 大于 0 就新建一笔付款 `{id, month, version, personId, amount, currency, payAmount, status, paidOn}`，按结算单的先后编号，结算单的 `payoutId` 是它的编号，没有付款时是 `null`。`amount` 是本位币的 `payable`；`currency` 是这个人的收款货币，`payAmount` 是按 2.5 换成该货币的数，换成 0 也照样建立。`status` 一开始是 `due`，`paidOn` 是 `null`。

7.2 `markPaid({id, date})` 登记已付，`status` 变 `paid`，`paidOn` 是 `date`，返回这笔付款。付款不存在报 `NOT_FOUND`，不是 `due` 报 `STATE`。

7.3 `reopen({month, reason})` 重开一个月，连同它之后所有已关的月份一起，从最晚的开始。这个月没关账报 `STATE`。返回 `{reopened, dropped}`：重开的月份，从晚到早；作废的付款编号，按编号。之后要从 `month` 起重新逐月关账。

7.4 重开的月份的结算单不再算数：行不算“已有的行”，`carry` 不再往后传，扣下的和放还的都当没发生。日期落在这些月份的迟到事实，重新关账时自然归到自己的月份。

7.5 重开时，这些月份里 `due` 的付款变成 `dropped`；`paid` 的是真付出去的钱，保持不变。重新关一个月时，结算单的 `paid` 是这个人这个月此前各次关账留下的 `paid` 付款的 `amount` 之和；第一次关账时是 0。

7.6 重新关账照常按 6.10 决定还付不付，`minPayout` 和 `payUnit` 只看扣掉 `paid` 以后的 `total`。一个人一个月因此可以有几笔付款。

7.7 旧的结算单原样保留，可以按 `version` 查到（10.3）。

## 8 流水

8.1 流水是只增不改的行 `{seq, month, version, personId, account, kind, origin, ref, amount}`，`seq` 从 1 连续递增。`account` 有 `owed`（欠这个人的）、`expense`、`held`、`loss`、`cash`。每笔动作记两行，先 `owed` 后对方科目，金额相反。

8.2 关账时按结算单的先后、行的先后，每行记一笔：`owed` 记行的 `amount`，对方科目记相反数。对方科目是：`hold`、`release` 用 `held`，`writeoff` 用 `loss`，其余用 `expense`。`kind`、`origin`、`ref` 照抄。

8.3 `markPaid` 记一笔：`owed` 记负的 `amount`，`cash` 记正的。`kind` 是 `payment`，`month`、`version` 是付款的，`origin` 是付款的 `month`，`ref` 是付款编号。建立付款和付款作废都不记流水。

8.4 重开时从最晚的月份开始，把那次关账按 8.2 记下的每一行按原来的先后各记一行金额相反的，`kind` 是 `reversal`，其余字段照抄。已付款的流水不冲。

8.5 任何时候全部流水之和是 0；每个人 `owed` 之和 = 最后一个已关月份的 `carry`（没有结算单算 0）+ 他 `due` 付款的 `amount` 之和 − 他在未关账月份里 `paid` 付款的 `amount` 之和。

## 9 成批、导出、导入

9.1 `batch({steps})` 依次执行 1–200 步，每步 `{op, input?}`，`op` 是第 2、3、4、6、7 节里任一会改账的方法名。返回 `{results}`，是各步的返回值。后一步看得到前一步的结果。任何一步失败则整批不生效，报那一步的错误，另带从 0 开始的 `index`。`steps` 本身不对、某步不是这种对象或 `op` 不认识，报 `INVALID`，不带 `index`；某步的 `input` 不对，带 `index`。

9.2 `preview()` 返回此刻关最早的未关账月份会得到的结果，和 `close` 的返回值完全一样（包括付款编号），错误也一样，但什么都不改。

9.3 `exportBook()` 返回一行 JSON 文字 `{format: "splitbook", version: 1, options, log}`。`log` 是所有成功的改账调用，按先后，每项 `{op, input}`；`batch` 算一项，`importSales` 也算一项。`input` 是调用时写的参数，没写的字段不补默认值，整个省略记成 `{}`；`importSales` 只记 `text`。查询、失败的调用、`preview` 和试导入（9.7）不进 `log`。

9.4 `loadBook(text)` 返回一本和导出时完全一样的账：所有查询结果、所有编号、以后的行为都相同，再导出得到逐字节相同的文字。两本账经过同样的调用，导出的文字也相同，不管参数对象里键的先后。

9.5 `loadBook` 的文字不是合法 JSON，根部字段多、少或不对，`options` 不合规，报 `IMPORT`，`index` 是 `null`。`log` 里某项不是 9.3 说的样子，或照做会失败，报 `IMPORT`，`index` 是第一个这样的项的下标，从 0 开始。

9.6 `importSales({text, dryRun?})` 从 CSV 登记销售和退款。第一条非空行必须正好是 `type,id,date,client,currency,amount,plan,shares`，否则只报这一行（全是空行时报第 1 行）。`src/csv.js` 已经会读写这种文字（BOM、两种换行、引号、行号）。`type` 是 `sale` 或 `refund`。空格子等同没写。`refund` 行的 `id` 是销售编号，`client`、`currency`、`plan`、`shares` 必须是空的。`shares` 写成 `ann:2;bob:1`，份数是不带多余的零的十进制整数。`amount` 是主单位的十进制数，匹配 `^(0|[1-9]\d*)(\.\d+)?$`，小数位数不能超过这笔销售货币的 `digits`。

9.7 逐行处理，每行等同一次 `addSale` 或 `addRefund`，后面的行看得到前面成功的行。全部成功才生效，返回 `{sales, refunds}`，是两种行的条数。有问题时报 `IMPORT`，什么都不改，带 `problems`，是 `{line, code}` 的数组，按行号列出每个有问题的行：`line` 是记录开始处的行号，`code` 是那次调用会报的错误码，格子数不对、引号用错、格子内容不合规是 `INVALID`。有问题的行当作不存在，后面的行照常判断。小数位数和金额范围要查到货币以后才判断，不合规也是 `INVALID`；查不到货币或销售时就不判断这两样。`dryRun: true` 返回或抛出同样的结果，但不改账。

9.8 `exportCsv({kind, month?})` 返回 CSV 文字，每行（含最后一行）以 `\r\n` 结尾，第一行是列名，`null` 是空格子。`kind` 是：

| kind | 列 | 行 |
| --- | --- | --- |
| `payouts` | `id,month,version,person,amount,currency,payAmount,status,paidOn` | 全部付款；写了 `month` 只要那个月的 |
| `statement` | `person,kind,origin,ref,amount` | 见 9.9，`month` 必填 |
| `ledger` | `seq,month,version,person,account,kind,origin,ref,amount` | 全部流水；写了 `month` 只要那个月的 |

9.9 `statement` 表是该月现行的结算单，月份没关账报 `STATE`。每个人依次是：一行 `opening`；各行原样；`paid` 不为 0 时一行 `paid`，金额是它的相反数；`payable` 不为 0 时一行 `payout`，金额是它的相反数，`ref` 是付款编号；一行 `carry`。`opening`、`paid`、`payout`、`carry` 的 `origin` 是空的，除 `payout` 外 `ref` 也是空的。

9.10 表里的金额写成主单位，小数位数正好是货币的 `digits`（0 位时没有小数点），负数前加 `-`，没有千分位。`payAmount` 用付款货币的位数，其余用本位币的。

## 10 查询与命令行

10.1 `sale({id, asOf})` 返回一笔销售截至 `asOf` 月的样子 `{id, date, currency, amount, refunded, net, home, planId, commission, shares, voided}`：`refunded` 是截至那时的全部退款（不管减不减佣金），`net` 见 5.2，`home` 是它换成的本位币，`shares` 是参加分的人 `{personId, amount}`，按 `shares` 的先后，分到 0 的也列，`voided` 是布尔值。作废后 `amount`、`refunded` 照旧。`asOf` 早于销售所在月报 `EARLY`。`NO_RATE` 只看这一笔。

10.2 `earnings({personId, month, asOf})` 返回 `{personId, month, gross, bonus, allowed, overrides, guarantee}`，是第 5 节的数，`overrides` 是 `{personId, amount}`，按下属编号，不列 0，`guarantee` 是要补的差额。`asOf` 早于 `month` 报 `EARLY`。`NO_RATE` 看截至 `asOf` 的全部外币销售，不看调整项。

10.3 `statement({personId, month, version?})` 返回结算单。不写 `version` 是现行的，这个月没关账报 `STATE`；写了就是那一次的，不管后来有没有重开，没有那一次报 `NOT_FOUND`。关账时还没登记的人报 `NOT_FOUND`。`payouts({month?, personId?, status?})` 返回付款数组，按编号；`ledger({personId?, account?})` 返回流水数组，按 `seq`；条件都要满足。`balance({personId})` 返回 `{owed, due, carry}`，是 8.5 里的前三个数。`person({personId})` 返回 `{id, name, currency, minPayout, start, end}`，`end` 没有时是 `null`。`overview()` 返回 `{home, firstOpen, closings}`：本位币代码、最早的未关账月份、历次关账 `{month, version, status, reason}`（按关账的先后，`status` 是 `closed` 或 `reopened`，`reason` 是重开的原因，没重开是 `null`；连带重开的月份写同一个原因）。

10.4 `await runCli(argv, {stdout, stderr})` 返回退出码，`stdout`、`stderr` 有 `write(text)`。第一个参数是账本文件（内容就是 `exportBook()` 的文字），第二个是命令：`<文件> new <options 的 JSON>` 新建，文件已有报 `EXISTS`，输出 `{}`；`<文件> call <方法> [参数的 JSON]` 调用 `book` 的任一方法，输出返回值的 JSON；`<文件> import <CSV 文件> [--dry-run]` 按 `importSales` 导入，输出返回值的 JSON；`<文件> csv <kind> [月份]` 原样输出 `exportCsv` 的文字。JSON 都输出成一行加 `\n`。账有改动才写文件，先写在旁边再换名。

10.5 成功退出 0。`BookError` 向 `stderr` 写一行，以错误码加英文冒号开头，退出 1；要读的文件不存在按 `NOT_FOUND`，别的读写失败按 `STORAGE`。命令或方法不认识、参数个数不对、选项不对、参数不是合法 JSON，向 `stderr` 写一行以 `USAGE:` 开头的文字，退出 2，不读写任何文件。失败时 `stdout` 没有输出，账本文件不变。

## 例子

本位币 `EUR`（2 位），`firstMonth` 是 `2026-01`，`payUnit` 是 100。下面的金额都是最小单位。

条件都从 2026-01 起：`USD`（2 位）一月汇率 `0.9`；方案 `std` 的 `tiers` 是 `[{upTo: 100000, bps: 1000}, {upTo: null, bps: 500}]`，`clawbackDays` 是 30；客户 `acme` 用 `std`，`ann` 2 份、`bob` 1 份；`ann` 每月上限 12000，上级是 `eva`（`bps` 500），暂扣 `bps` 1000、1 个月。`ann`、`eva` 2025-01-01 入职，`bob` 2026-01-15 入职；`eva` 的 `minPayout` 是 1000。

一月有两笔 `acme` 的销售：`s1` 在 2026-01-10，USD 200000；`s2` 在 2026-01-20，EUR 50001。

- `s1` 换成 180000，佣金 100000 × 10% + 80000 × 5% = 14000。`bob` 那天还没入职，全归 `ann`。
- `s2` 的佣金是 5000.1，得 5000，分成 3333.33 和 1666.67，多出的一个单位给 `bob`：`ann` 3333，`bob` 1667。
- 关一月：

| 人 | 行 | `total` | `payable` | `carry` |
| --- | --- | --- | --- | --- |
| `ann` | `earned` 12000（业绩 17333，截到上限），`hold` −1200 | 10800 | 10800（`T1`） | 0 |
| `bob` | `earned` 1667 | 1667 | 1600（`T2`） | 67 |
| `eva` | `override` 600（`ref` 是 `ann`） | 600 | 0 | 600 |

`T1` 登记已付。之后登记两笔二月的退款：`s1` 在 2026-02-09 退 USD 120000，正好 30 天，要减；`s2` 在 2026-02-20 退 10000，已经 31 天，不减。二月的 `USD` 汇率设成 `0.8`，不影响 `s1`。

- 截至二月，`s1` 净额 80000，换成 72000，佣金 7200。`ann` 一月的业绩是 7200 + 3333 = 10533，没到上限。
- 关二月：

| 人 | `opening` | 行（`origin` 都是 2026-01） | `total` | `payable` | `carry` |
| --- | --- | --- | --- | --- | --- |
| `ann` | 0 | `adjust` −1467，`release` 1200 | −267 | 0 | −267 |
| `bob` | 67 | 无 | 67 | 0 | 67 |
| `eva` | 600 | `override` −73（10533 的 5% 得 527，减去 600） | 527 | 0 | 527 |

`reopen({month: '2026-01', …})` 返回 `{reopened: ['2026-02', '2026-01'], dropped: ['T2']}`。再登记 `s1` 在 2026-01-31 退 USD 80000，然后重新关两个月：

- 一月（`version` 2）：截至一月 `s1` 净额 120000，换成 108000，佣金 10400。`ann` 业绩 13733，仍截到 12000，`hold` −1200，`paid` 10800，`total` 0，不再付。`bob` 和上次一样，新付款是 `T3`。
- 二月（`version` 2）：`s1` 已退光，`ann` 一月只剩 3333，`adjust` −8667，`release` 1200，`carry` −7467；`eva` 的 `override` 是 167 − 600 = −433，`carry` 167。

## 交付

`npm test` 要通过，请为自己写的规则补上测试。不加依赖，不联网。
