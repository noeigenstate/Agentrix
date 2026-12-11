请在这个已经能运行的图书室借阅系统（`shelfkeep`，纯 Node 20+ ES 模块，零依赖）上新增一个公共的“通知总线”模块和六个功能部分。项目现有 27 个源码文件和 `test/` 下 5 组测试，`npm test`（即 `node --test`）现在全部通过；结构、记录格式和现有命令行见 `README.md`。

## 总要求

- 现有 5 组测试必须继续全部通过，现有函数和命令的行为不能改变。现有文件里只有 `src/cli/registry.js` 需要修改（注册新命令）；**不要修改 `src/features/circulation.js`**，会员被冻结后不能借书由现有的借书检查自然拦住。
- 复用现有代码：`src/core/errors.js` 的错误类（下文的 `ValidationError`、`NotFoundError`、`ConflictError`、`StateError` 都是它们；构造函数第二个参数是 `details`）、`src/core/clock.js`、`src/core/validate.js`、`src/core/text.js`、`src/core/id.js`、`src/store/jsonFile.js`（`createCollection(file, prefix)` 生成 `<prefix>-0001` 这样的编号，编号只增不减，删除后也不复用）、`src/domain/policy.js` 的 `DEFAULT_POLICY`，以及命令行的 `ctx = { dataDir, now, stores, json, stdout, stderr }`。
- 下文用到的现有函数，实际行为如下（不要改它们）：
  - `toUtcIso(date)` 返回 `date.toISOString()`；`toUtcDate(date)` 返回 UTC 日期 `YYYY-MM-DD`；`addUtcDays('2026-03-01', 3)` 返回 `'2026-03-04'`。
  - `slugify(text)`：转小写，每一段连续的非 `a-z0-9` 字符换成一个 `-`，去掉首尾的 `-`；结果为空或参数不是字符串时抛 `ValidationError`。
  - `normalizeTags(tags)`：`undefined`/`null` 得 `[]`；否则须为数组，每项去首尾空白并转小写，长度 1–32，去重保留第一次出现的顺序，最多 20 个，不合规抛 `ValidationError`。
  - `countAvailableCopies(book, loans)`：已归档的书返回 0，否则为 `totalCopies` 减去 `loans` 里该书 `status === 'active'` 的借阅数（不低于 0）。
  - `overdueDays(loan, asOf)`：`asOf`（`YYYY-MM-DD`）超过 `loan.dueDate` 的整天数，不低于 0（到期当天为 0，次日为 1）；`isLoanOverdue(loan, today)`：借阅为 `active` 且 `overdueDays > 0`。
  - `formatCents(cents)`：`1234` → `"$12.34"`，`5` → `"$0.05"`，`250000` → `"$2500.00"`（没有千分位）。
  - `formatTable(headers, rows)`（`src/cli/format.js`）：各列按最宽的单元格补空格，列间两个空格，行尾不留空格，每行以 `\n` 结尾。
- 所有时间都来自注入的 `now()`（默认 `() => new Date()`），按 UTC 计算；“当前时间”写作 `toUtcIso(now())`，“今天”写作 `toUtcDate(now())`。文本输出一律用 `\n` 换行。
- 新的 store 和通知总线与现有 store 一样，每次调用都直接读写数据目录下的 JSON 文件，不在内存里缓存记录：同一目录上开的多个实例（包括命令行）必须立即看到彼此的写入。所有返回给调用方的记录都是副本，改它不影响已存的数据。
- “按 `createdAt`/`id` 升序”指先比 `createdAt`，相同时比 `id`（可用 `src/core/id.js` 的 `byCreatedAtThenId`）。下文各服务的参数名就是调用方传入的名字：`books`、`members`、`loans` 是 `createStores(dataDir)` 返回的现有 store，`holds`、`fines`、`lists` 是本次新增的 store。

## 新增公共模块：通知总线（`src/core/noticeBus.js`）

导出 `createNoticeBus(dataDir, { now = () => new Date() } = {})`，通知存在 `dataDir` 下的 `notices.json`，编号前缀 `NT`（`NT-0001`）。一条通知是 `{ id, type, memberId, message, payload, createdAt, readAt }`，新建时 `createdAt` 为当前时间、`readAt` 为 `null`。下面的方法都是同步的：

1. `publish({ type, memberId, message, payload = {} })`：
   - `type`、`memberId`、`message` 都先去掉首尾空白再校验，存的是去空白后的值：`type` 须匹配 `/^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/`；`memberId` 为 1–32 个字符；`message` 为 1–300 个字符；不是字符串也算不合规。`payload` 省略时为 `{}`，给出时须为普通对象（原型是 `Object.prototype` 或 `null` 的对象；`null`、数组、字符串、数字都不行）。不合规抛 `ValidationError`，此时不写入、也不通知订阅者。
   - 先写入文件，再按订阅顺序同步调用每个订阅回调，每个回调拿到这条通知自己的一份深拷贝；某个回调抛错时忽略它，不影响写入，也不影响后面的回调。返回这条通知的深拷贝（之后改调用方传入的 `payload` 或改返回值，都不影响已存的通知）。
2. `list({ memberId, type, unreadOnly = false } = {})`：`memberId`、`type` 给出时按存储值精确相等筛选；`unreadOnly` 为 `true` 时只留 `readAt === null` 的；按 `createdAt`/`id` 升序返回。
3. `markRead(id)`：没有这条通知抛 `NotFoundError`；未读的把 `readAt` 设为当前时间，已读的保持原来的 `readAt` 不变（重复调用幂等）；返回这条通知。
4. `markAllRead(memberId)`：`memberId` 去首尾空白后须为非空字符串（否则 `ValidationError`）；把该会员全部未读通知的 `readAt` 设为当前时间，返回 `{ memberId, markedCount }`。
5. `getUnreadCount(memberId)`：`memberId` 校验同上；返回该会员未读通知的条数（整数，没有通知时为 0）。
6. `subscribe(fn)`：`fn` 不是函数抛 `ValidationError`；返回 `unsubscribe()`，调用后不再通知这个订阅，重复调用无副作用。订阅只属于这个总线实例。

## 一、批量馆藏导入（`src/features/catalogImport.js`）

导出 `isValidIsbn13(raw)` 和 `createCatalogImportService({ books, now })`，后者返回 `{ importRecords, importJsonl }`。

1. `isValidIsbn13(raw)`：不是字符串返回 `false`；去掉所有空格和连字符 `-` 后须恰好 13 位数字；设前 12 位为 `d[0]`…`d[11]`，`sum = Σ d[i] × (i 为偶数 ? 1 : 3)`，当 `(10 - sum % 10) % 10` 等于第 13 位时返回 `true`，否则 `false`。（现有的 `normalizeIsbn` 只检查 13 位数字、不验校验位，保持不变。）
2. `importRecords(records, { onConflict = 'skip', dryRun = false } = {})`：
   - `records` 不是数组、`onConflict` 不是 `'skip'`、`'merge'`、`'fail'` 之一、`dryRun` 不是布尔值，都抛 `ValidationError`。
   - 每行须为对象（非 `null`、非数组）：`{ isbn, title, author, totalCopies, tags = [] }`。`isbn` 须通过 `isValidIsbn13`，存的是去掉空格和 `-` 后的 13 位数字；`title`、`author` 去首尾空白后为 1–120 个字符；`totalCopies` 为正整数；`tags` 经 `normalizeTags`。不满足的行是“错误行”。
   - 一行的 ISBN 与库里任何一本书（包括已归档的）相同，或与本批中排在它前面、且不是错误行的某一行相同，就是“冲突行”。
   - 新建的书与现有 `addBook` 建出的记录字段一致：`{ id, isbn, title, author, totalCopies, tags, archived: false, createdAt, updatedAt }`，两个时间都为当前时间。
   - `onConflict: 'fail'`：先检查全部行。有错误行时抛 `ValidationError`，`details.errors` 为全部错误行的 `{ index, message }`（按 `index` 升序，此时不再看冲突）；没有错误行但有冲突行时抛 `ConflictError`，`details.conflicts` 为全部冲突行的 `{ index, isbn }`（按 `index` 升序）。抛错时什么都不写；否则逐行新建。
   - `onConflict: 'skip'` 或 `'merge'`：按顺序逐行处理，一行出错不影响其它行。错误行记为 `failed`。非冲突行新建，记为 `created`。冲突行：`skip` 时不动那本书，记为 `skipped`；`merge` 时若那本书已归档，这一行记为 `failed`，错误信息恰好是 `'cannot merge into archived book'`，书不变；否则把这一行的 `totalCopies` 加到那本书上，`tags` 为原有标签后面接上这一行里原来没有的标签（保持顺序），`title`、`author` 不变，`updatedAt` 设为当前时间，记为 `merged`。与本批前面新建的行冲突时，同样作用在那本新书上。
   - 返回 `{ total, dryRun, created, merged, skipped, failed, results, errors }`：`total` 为行数，四个计数为各动作的行数；`results` 每行一项、按 `index` 升序，为 `{ index, isbn, action, bookId }`：`isbn` 是这一行的 ISBN 本身合法时规范化后的 13 位数字，ISBN 不合法时为 `null`；`bookId` 对 `created` 是新书的 `id`，对 `merged`/`skipped` 是那本书的 `id`，对 `failed` 是 `null`。`errors` 为全部 `failed` 行的 `{ index, message }`（按 `index` 升序，`message` 为非空字符串）。空数组返回全零的报告（`results`、`errors` 都是 `[]`）。
   - `dryRun: true` 时照常算出同样的报告，但什么都不写；本该新建的书 `bookId` 为 `null`（合并到或跳过本批“新建”的书时也是 `null`）。
3. `importJsonl(text, options = {})`：`text` 不是字符串抛 `ValidationError`。按 `/\r?\n/` 拆行，只含空白的行跳过；其余每行须是一个 JSON 对象（非 `null`、非数组），解析失败或不是对象时抛 `ValidationError`，错误信息里包含 `line <n>`（`n` 是从 1 数起的原文行号，空行也计数）。先检查完全部行再导入，所以有坏行时什么都不写。然后把得到的对象数组连同 `options` 交给 `importRecords`（`index` 是它在这个数组里的位置）。

## 二、主题书单（`src/store/listStore.js`、`src/features/readingLists.js`）

1. `createListStore(dataDir)`：存在 `lists.json`，编号前缀 `RL`；提供 `create`、`get`、`getBySlug`、`list`、`update`、`remove`。书单记录为 `{ id, slug, title, description, tags, bookIds, createdAt, updatedAt }`。
2. `createReadingListService({ lists, books, loans, now })` 返回下列方法；凡是修改了书单的方法都把 `updatedAt` 设为当前时间并返回更新后的书单：
   - `createList({ title, slug, description = '', tags = [], bookIds = [] })`：`title` 去首尾空白后 1–100 个字符；`slug` 给出时取 `slugify(slug)`，否则取 `slugify(title)`；已有书单用这个 slug 时抛 `ConflictError`；`description` 须为字符串，去首尾空白后最多 300 个字符；`tags` 经 `normalizeTags`；`bookIds` 须为字符串数组且不重复（否则 `ValidationError`），每本书都须存在（否则 `NotFoundError`）且未归档（否则 `StateError`），保持给出的顺序。存的是去空白后的 `title`、`description`，`createdAt`、`updatedAt` 为当前时间。
   - `addBook(listId, bookId)`：书单或书不存在抛 `NotFoundError`，书已归档抛 `StateError`，已在书单里抛 `ConflictError`；加到末尾。
   - `removeBook(listId, bookId)`：书单不存在或书不在书单里抛 `NotFoundError`；删掉它，其余顺序不变。
   - `reorderBooks(listId, bookIds)`：书单不存在抛 `NotFoundError`；`bookIds` 须为数组，不重复，且与书单现有的书完全是同一组（不多、不少、不换）（否则 `ValidationError`）；书单改为这个顺序。
   - `getListWithAvailability(idOrSlug)`：先按 `id` 精确查找，找不到再按 `slugify(idOrSlug)` 查 slug；都找不到抛 `NotFoundError`。返回 `{ ...书单, items, totalBooks, availableBooks, allAvailable }`：`items` 按 `bookIds` 顺序，每项 `{ bookId, isbn, title, author, totalCopies, availableCopies, archived }`，`availableCopies` 为 `countAvailableCopies(书, 当前全部在借借阅)`（已归档的书为 0，不扣预约）；`totalBooks` 为书的数量；`availableBooks` 为 `availableCopies > 0` 的书的数量；`allAvailable` 为 `totalBooks > 0 && availableBooks === totalBooks`（空书单为 `false`）。之后被归档的书仍留在书单里，只是显示为 `availableCopies: 0`、`archived: true`。
   - `listReadingLists({ tag } = {})`：给出 `tag` 时它须为去首尾空白后非空的字符串（否则 `ValidationError`），转小写后只留 `tags` 里有它的书单；按 `slug` 升序（字符串比较）返回。
   - `deleteList(id)`：不存在抛 `NotFoundError`；删除后返回 `{ deleted: true, id }`。

## 三、预约排队（`src/store/holdStore.js`、`src/features/holds.js`）

1. `createHoldStore(dataDir)`：存在 `holds.json`，编号前缀 `HD`；提供 `create`、`get`、`list`、`listOpenByBook`、`listOpenByMember`、`update`（“未结”指 `waiting` 或 `ready`）。预约记录为 `{ id, bookId, memberId, status, createdAt, readyAt, expiresAt, fulfilledAt, cancelledAt, loanId }`，`status` 为 `waiting`、`ready`、`fulfilled`、`cancelled`、`expired` 之一，尚未发生的字段为 `null`。
2. 一本书的“有效余册” = `countAvailableCopies(书, 当前全部在借借阅)` − 该书 `ready` 预约的个数。一条 `waiting` 预约的“队位”是它在该书全部 `waiting` 预约（按 `createdAt`/`id` 升序）中从 1 数起的位置；其它状态的预约队位为 `null`。
3. `createHoldService({ holds, books, members, loans, circulation, noticeBus, policy = DEFAULT_POLICY, now })`，其中 `circulation` 是现有的 `createCirculationService` 实例，`noticeBus` 是通知总线：
   - `placeHold({ memberId, bookId })`：依次检查：会员或书不存在抛 `NotFoundError`；书已归档、会员 `status` 不是 `active`、该会员未结预约数（所有书合计）已达 `policy.maxActiveHoldsPerMember`，都抛 `StateError`；该会员正借着这本书、或已有这本书的未结预约，抛 `ConflictError`；有效余册大于 0（直接借就行）抛 `StateError`。通过后新建 `waiting` 预约（`createdAt` 为当前时间），返回 `{ ...预约, position }`（`position` 为队位）。
   - `fulfillNextHold(bookId)`：书不存在抛 `NotFoundError`；书已归档、有效余册 ≤ 0 或没有 `waiting` 预约时返回 `null`。否则严格按队位取第 1 位（即使该会员已被冻结也不跳过），置为 `ready`，`readyAt` 为当前时间，`expiresAt = addUtcDays(今天, policy.holdPickupDays)`；发布通知 `{ type: 'hold.ready', memberId: 该预约的会员, message: 'Hold <id> for "<书名>" is ready for pickup until <expiresAt>', payload: { holdId, bookId, expiresAt } }`；返回更新后的预约。
   - `expireStaleHolds()`：找出全部 `ready` 且 `expiresAt < 今天` 的预约（`expiresAt` 等于今天的当天仍有效），按 `bookId` 升序、再按 `id` 升序逐个置为 `expired`，并各发布 `{ type: 'hold.expired', memberId, message: 'Hold <id> expired', payload: { holdId, bookId } }`。全部置完后，对涉及的每本书（按 `bookId` 升序）反复调用 `fulfillNextHold(bookId)`，直到它返回 `null`。返回 `{ expiredIds, promotedIds }`（各按上面的处理顺序）。
   - `claimHold(holdId)`：不存在抛 `NotFoundError`；不是 `ready`，或 `expiresAt < 今天`，抛 `StateError`，预约保持原状态不变。然后调用 `circulation.borrowBook({ memberId, bookId })`，它抛出的错误（例如会员被冻结、已达借阅上限）原样抛出，预约仍保持 `ready`；成功后预约置为 `fulfilled`，`fulfilledAt` 为当前时间，`loanId` 为新借阅的 `id`，返回 `{ hold, loan }`。
   - `cancelHold(holdId)`：不存在抛 `NotFoundError`；不是 `waiting` 或 `ready` 抛 `StateError`。置为 `cancelled`，`cancelledAt` 为当前时间，发布 `{ type: 'hold.cancelled', memberId, message: 自定, payload: { holdId, bookId } }`；原状态是 `ready` 时随后立即调用 `fulfillNextHold(bookId)`。返回 `{ hold, promotedHold }`（`promotedHold` 为那次调用的结果，原状态是 `waiting` 时为 `null`）。
   - `listHolds({ bookId, memberId, status } = {})`：`status` 给出时须为上面五种之一（否则 `ValidationError`）；按给出的条件精确筛选，按 `createdAt`/`id` 升序，每条附上 `position`（队位）。

## 四、逾期罚款（`src/store/fineStore.js`、`src/features/fines.js`）

1. `createFineStore(dataDir)`：存在 `fines.json`，编号前缀 `FN`；提供 `create`、`get`、`getByLoanId`、`list`、`listByMember`、`update`。罚款记录为 `{ id, loanId, memberId, bookId, overdueDays, amountCents, paidCents, waivedCents, status, createdAt, updatedAt, settledAt, history }`，每笔借阅最多一条罚款；`status` 为 `open`、`paid`、`waived` 之一；未付余额 `remainingCents = amountCents - paidCents - waivedCents`；`history` 是流水数组，每项 `{ action, amountCents, note, at }`（`action` 为 `assessed`、`paid`、`waived`，`at` 为当前时间）。
2. `createFineService({ fines, loans, members, noticeBus, policy = DEFAULT_POLICY, now })`：
   - 罚款额：已还的借阅以 `returnedAt.slice(0, 10)` 为准日（还书后不再增加），在借的以今天为准日；`days = overdueDays(借阅, 准日)`；应罚额 `target = min(days × policy.dailyFineCents, policy.maxFineCents)`。
   - 冻结检查（对某个会员）：`unpaid` = 该会员全部 `open` 罚款的未付余额之和。`unpaid >= policy.freezeThresholdCents` 且会员为 `active` 时，用会员 store 把会员改为 `frozen`（同时更新 `updatedAt`），并发布 `{ type: 'member.frozen', memberId, message: 自定, payload: { memberId, unpaidCents: unpaid } }`；`unpaid < freezeThresholdCents` 且会员为 `frozen` 时改回 `active`，发布 `member.unfrozen`（`payload` 同上）；其它情况不动。
   - `assessOverdueFines()`：按借阅 `id` 升序检查全部借阅（在借和已还都看），`days <= 0` 的跳过：
     - 这笔借阅还没有罚款：新建 `open` 罚款，`overdueDays: days`，`amountCents: target`，`paidCents`、`waivedCents` 为 0，`createdAt`、`updatedAt` 为当前时间，`settledAt: null`，`history: [{ action: 'assessed', amountCents: target, note: '', at }]`；发布 `{ type: 'fine.assessed', memberId: 借阅的会员, message: 自定, payload: { fineId, loanId, amountCents, overdueDays } }`（`payload` 里是罚款更新后的值）；计入 `createdIds`。
     - 已有罚款且 `target > amountCents`：`amountCents` 改为 `target`，`overdueDays` 改为 `days`，`updatedAt` 为当前时间，`history` 追加 `{ action: 'assessed', amountCents: 增加的金额, note: '', at }`；若该罚款已结清（`paid` 或 `waived`），改回 `open` 并把 `settledAt` 置为 `null`；同样发布 `fine.assessed`；计入 `updatedIds`。
     - 其它情况什么都不做（同一天重复运行不改任何记录、不发任何通知）。
     - 全部借阅处理完后，对每个有罚款记录的会员按 `memberId` 升序做冻结检查。返回 `{ createdIds, updatedIds, frozenMemberIds }`（最后一项是这次被冻结的会员）。
   - `payFine(fineId, amountCents, { note = '' } = {})`：依次检查：不存在抛 `NotFoundError`；不是 `open` 抛 `StateError`；`amountCents` 须为安全整数、`>= 1` 且 `<= remainingCents`，`note` 须为字符串、去首尾空白后最多 200 个字符（否则 `ValidationError`）。`paidCents` 增加，`history` 追加 `{ action: 'paid', amountCents, note, at }`（`note` 去首尾空白），余额归零时置为 `paid` 并把 `settledAt` 设为当前时间，`updatedAt` 为当前时间；发布 `{ type: 'fine.paid', memberId, message: 自定, payload: { fineId, amountCents, remainingCents: 付款后的余额 } }`；然后对该会员做冻结检查。返回 `{ fine, unfrozen }`，`unfrozen` 表示这次冻结检查是否把会员解冻了。
   - `waiveFine(fineId, { reason } = {})`：依次检查：不存在抛 `NotFoundError`；不是 `open` 抛 `StateError`；`reason` 须为去首尾空白后 1–200 个字符的字符串（否则 `ValidationError`）。把全部余额转入 `waivedCents`，置为 `waived`，`settledAt`、`updatedAt` 为当前时间，`history` 追加 `{ action: 'waived', amountCents: 这次减免的金额, note: reason, at }`（`reason` 去首尾空白）；发布 `{ type: 'fine.waived', memberId, message: 自定, payload: { fineId, waivedCents: 这次减免的金额, reason } }`；然后做冻结检查。返回 `{ fine, unfrozen }`。
   - 通知的先后：先发 `fine.*`，再发冻结检查产生的 `member.*`。
   - `getMemberFineSummary(memberId)`：会员不存在抛 `NotFoundError`；返回 `{ memberId, memberStatus, totalAssessedCents, totalPaidCents, totalWaivedCents, unpaidCents, openFineCount, frozen }`：前三项是该会员全部罚款的 `amountCents`、`paidCents`、`waivedCents` 之和，`unpaidCents` 和 `openFineCount` 只算 `open` 罚款，`frozen` 为 `memberStatus === 'frozen'`。
   - `listFines({ memberId, status } = {})`：`status` 给出时须为 `open`、`paid`、`waived` 之一（否则 `ValidationError`）；精确筛选，按 `createdAt`/`id` 升序返回罚款记录。

## 五、预约与通知命令（`src/cli/commands/holdCmd.js`、`src/cli/commands/noticeCmd.js`）

在 `src/cli/registry.js` 里注册 `hold` 和 `notice` 两个命令，写法与现有命令一致（`src/cli/args.js` 的 `parseArgs`、`requirePositionals`、`requireFlags`、`runSubcommand`、`UsageError`，`src/cli/format.js` 的 `formatTable`、`writeResult`）。命令里用到的服务和通知总线都用 `ctx.dataDir` 与 `ctx.now` 构造。

通用规则（第六部分的命令同样适用）：成功退出码 0；服务抛出的 `ShelfkeepError` 退出码 1；用法错误抛 `UsageError`、退出码 2——包括缺少或未知的子命令、缺少位置参数、缺少必需的选项、选项后面缺值；出错时 stdout 不输出，stderr 输出 `error: <信息>\n`（`runCli` 已经这样处理）。带 `--json` 时把下面说的“JSON”内容按 `writeJson` 输出，否则输出文本。列表为空时输出给出的那一行文字（JSON 为 `[]`），否则用 `formatTable` 输出表格，值为 `null` 的格子写 `-`。

1. `hold`：
   - `hold place <memberId> <bookId>`：文本 `hold <id> waiting (#<position>) for <bookId>`；JSON 为 `placeHold` 的返回值。
   - `hold list [--book <bookId>] [--member <memberId>] [--status <status>]`：调用 `listHolds`；空时 `no holds`；表头 `ID BOOK MEMBER STATUS POS EXPIRES`，`POS` 为 `position`，`EXPIRES` 为 `expiresAt`；JSON 为数组。
   - `hold fulfill <bookId>`：有预约就绪时文本 `hold <id> ready for <memberId> until <expiresAt>`，没有时 `no waiting hold promoted`；JSON 为 `{ promoted }`（就绪的预约或 `null`）。
   - `hold expire`：文本 `expired <expiredIds 个数>, promoted <promotedIds 个数>`；JSON 为 `expireStaleHolds` 的返回值。
   - `hold claim <holdId>`：文本 `claimed <hold.id> -> loan <loan.id> due <loan.dueDate>`；JSON 为 `{ hold, loan }`。
   - `hold cancel <holdId>`：文本 `cancelled <hold.id>`，有 `promotedHold` 时再输出一行 `promoted <promotedHold.id> for <promotedHold.memberId>`；JSON 为 `{ hold, promotedHold }`。
2. `notice`：
   - `notice list [--member <memberId>] [--type <type>] [--unread-only]`：空时 `no notices`；表头 `ID MEMBER TYPE READ MESSAGE`，`READ` 为 `yes`/`no`；JSON 为数组。
   - `notice read <noticeId>`：文本 `marked <id> read`，JSON 为这条通知。`notice read --all --member <memberId>`：文本 `marked <markedCount> read for <memberId>`，JSON 为 `{ memberId, markedCount }`。同时给出 `<noticeId>` 和 `--all`、`--all` 没有 `--member`、两者都没给、或不带 `--all` 却给了 `--member`，都是用法错误（退出码 2）。
   - `notice unread <memberId>`：文本为未读条数一行（如 `3`），JSON 为 `{ memberId, unreadCount }`；`memberId` 不合规时由 `getUnreadCount` 抛出的 `ValidationError` 退出码为 1。

## 六、报表与罚款、报表命令（`src/features/reports.js`、`src/cli/commands/fineCmd.js`、`src/cli/commands/reportCmd.js`）

1. `createReportService({ books, members, loans, holds, fines, noticeBus, policy = DEFAULT_POLICY, now })`：
   - `getLibrarySummary()`：返回 `{ asOf, books: { totalTitles, activeTitles, archivedTitles, totalCopies, availableCopies }, members: { total, active, frozen }, loans: { active, overdue, returned }, holds: { waiting, ready }, fines: { openCount, unpaidCents, collectedCents, waivedCents } }`。`asOf` 为今天；`totalTitles` 为全部书的数量，`activeTitles`、`archivedTitles` 为未归档、已归档的数量；`totalCopies`、`availableCopies` 只算未归档的书（`availableCopies` 用 `countAvailableCopies`，不扣预约）；`loans.overdue` 为满足 `isLoanOverdue(借阅, 今天)` 的借阅数；`holds` 为两种状态的预约数；`openCount`、`unpaidCents` 只算 `open` 罚款，`collectedCents`、`waivedCents` 为全部罚款的 `paidCents`、`waivedCents` 之和。
   - `getOverdueReport()`：只列在借且逾期的借阅，每项 `{ loanId, bookId, bookTitle, memberId, memberName, dueDate, overdueDays, estimatedFineCents, assessedFineCents }`：`overdueDays` 按今天计算，`estimatedFineCents = min(overdueDays × dailyFineCents, maxFineCents)`，`assessedFineCents` 为这笔借阅已有罚款的 `amountCents`（没有为 0）。按 `overdueDays` 降序、再按 `loanId` 升序。
   - `getMemberStanding(memberId)`：会员不存在抛 `NotFoundError`；返回 `{ member: { id, name, email, status, maxLoans }, activeLoans, overdueLoans, openHolds, unpaidCents, openFineCount, unreadNoticeCount, canBorrow }`：`activeLoans`、`overdueLoans` 为该会员在借、在借且逾期的借阅数；`openHolds` 为未结预约数；`unpaidCents`、`openFineCount` 只算 `open` 罚款；`unreadNoticeCount` 为 `noticeBus.getUnreadCount(memberId)`；`canBorrow` 为 `status === 'active' && activeLoans < maxLoans`。
2. 在 `src/cli/registry.js` 里注册 `fine` 和 `report`。下面的金额文本一律用 `formatCents`：
   - `fine assess`：文本 `assessed <createdIds 个数> new, <updatedIds 个数> updated, <frozenMemberIds 个数> frozen`；JSON 为 `assessOverdueFines` 的返回值。
   - `fine list [--member <memberId>] [--status <status>]`：空时 `no fines`；表头 `ID MEMBER LOAN AMOUNT UNPAID STATUS`，`AMOUNT` 为 `amountCents`、`UNPAID` 为未付余额；JSON 为罚款记录数组。
   - `fine pay <fineId> --amount <cents> [--note <text>]`：缺少 `--amount`，或它不匹配 `/^\d+$/`，或小于 1，都是用法错误（退出码 2）。文本 `paid <这次付的金额> on <fineId>, remaining <付款后的余额>`；JSON 为 `{ fine, unfrozen }`。
   - `fine waive <fineId> --reason <text>`：缺少 `--reason` 是用法错误。文本 `waived <fineId>`，若会员因此解冻再输出一行 `member <memberId> unfrozen`；JSON 为 `{ fine, unfrozen }`。
   - `fine summary <memberId>`：文本 `member <memberId> (<memberStatus>): unpaid <unpaidCents>, open fines <openFineCount>`；JSON 为 `getMemberFineSummary` 的返回值。
   - `report summary`：JSON 为 `getLibrarySummary` 的返回值；文本为 6 行：
     ```
     asOf: <asOf>
     books: <activeTitles> active (<availableCopies>/<totalCopies> available)
     members: <active> active, <frozen> frozen
     loans: <active> active (<overdue> overdue)
     holds: <waiting> waiting, <ready> ready
     fines: <openCount> open (<unpaidCents> unpaid)
     ```
   - `report overdue`：空时 `no overdue loans`；表头 `LOAN MEMBER BOOK DUE DAYS UNPAID_EST`，依次为 `loanId`、`memberId`、`bookId`、`dueDate`、`overdueDays`、`estimatedFineCents`；JSON 为数组。
   - `report member <memberId>`：JSON 为 `getMemberStanding` 的返回值；文本为 6 行：
     ```
     member: <id> <name> (<status>)
     loans: <activeLoans>/<maxLoans> (<overdueLoans> overdue)
     holds: <openHolds>
     fines: <openFineCount> open (<unpaidCents> unpaid)
     notices: <unreadNoticeCount> unread
     canBorrow: <yes 或 no>
     ```

## 完成标准

通知总线和六个部分全部按上面实现；`src/cli/registry.js` 注册了 `book`、`member`、`loan`、`hold`、`notice`、`fine`、`report` 七组命令（`listCommandNames()` 返回这七个名字的升序数组），在同一个数据目录上能用 `node bin/shelfkeep.js` 把借书、预约、领取、计罚、缴费、报表完整走一遍；为通知总线和每个部分在 `test/` 下补充单元测试，`npm test` 全部通过（包括原有的 5 组测试）。
