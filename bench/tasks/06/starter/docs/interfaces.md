# timelog 各层接口说明

“记工时”功能分五层，后一层只调用前一层：

```
数据层 src/data/entryRepo.js → 服务层 src/service/timeService.js → HTTP 接口 src/http/handler.js
  → 客户端 src/client/apiClient.js → 命令行与报表 src/cli/main.js
```

`src/server.js`（把前三层接成 HTTP 服务）、`bin/server.js`、`bin/timelog.js` 和 `src/errors.js` 已经写好，不用改。

## 共用约定

- 日期：`YYYY-MM-DD` 字符串，必须是真实存在的日期（`2024-02-30`、`2024-2-3` 都不是）。
- 工时记录（entry）：`{ id, project, minutes, date, note }`，`id` 是正整数，`minutes` 是整数分钟，`note` 没有时为 `''`。
- 错误类（`src/errors.js`）：`ValidationError`（输入不合法）、`NotFoundError`（记录不存在）、`ApiError`（客户端收到的错误，`error.status` 为 HTTP 状态码，连不上服务时为 `0`）。

## 1. 数据层 `createEntryRepo(filePath)`

返回一个对象，方法都是同步的。只负责存取，不做输入校验（输入由服务层保证）。

| 方法 | 返回 |
| --- | --- |
| `add({ project, minutes, date, note })` | 存下并返回带新 `id` 的记录 `{ id, project, minutes, date, note }`；只保存这五个字段，传入的其他字段忽略。 |
| `get(id)` | 记录；不存在时返回 `null`。 |
| `list({ project, from, to } = {})` | 记录数组。`project` 精确匹配；`from`、`to` 都含当天；没给的条件不限制。按 `date` 升序，同一天按 `id` 升序。 |
| `remove(id)` | 删掉返回 `true`，不存在返回 `false`。 |

- 返回的记录都是副本：调用方修改它们不影响已存的数据。
- `id` 从 1 开始递增，删除之后、重新打开同一个文件之后都不会重复使用。
- 文件内容为 `{ "nextId": <下一个 id>, "entries": [ ... ] }`，每次 `add`、`remove` 后立即写回。文件不存在时视为空，第一次写入时创建（包括不存在的上级目录）。旧版本的文件可能没有 `nextId`，这时下一个 `id` 为现有最大 `id` 加 1。
- 每次调用都重新读文件，所以同一个文件上的两个 repo 能看到彼此的修改，也不会发出相同的 `id`。

## 2. 服务层 `createTimeService(repo, { now = () => new Date() } = {})`

`repo` 是第 1 层的对象（只用上面四个方法）。方法都是同步的，校验不通过时抛出 `ValidationError`，且不调用 `repo` 的写方法。

- `logTime({ project, minutes, date, note })` → `repo.add(...)` 的返回值。
  - `project`：字符串，去掉首尾空格后 1–40 个字符，按去掉空格后的值保存。
  - `minutes`：`number` 类型的整数，1–1440。
  - `date`：不给（`undefined`）时取 `now()` 的 UTC 日期；给了必须是合法日期，且不能晚于 `now()` 的 UTC 日期。
  - `note`：不给时为 `''`；给了必须是字符串，去掉首尾空格后不超过 200 个字符，按去掉空格后的值保存。
  - 同一天（所有项目合计）已记的分钟数加上本次超过 1440 时拒绝。
- `listEntries({ project, from, to } = {})` → `repo.list(filter)` 的返回值。`from`、`to` 给了就必须是合法日期，且 `from` 不能晚于 `to`；`project` 给了就必须是去掉首尾空格后非空的字符串。传给 `repo.list` 的 `filter` 只含给了的键，`project` 去掉首尾空格。
- `deleteEntry(id)` → `undefined`。`id` 必须是正整数；`repo.remove(id)` 返回 `false` 时抛出 `NotFoundError`。
- `summary({ from, to } = {})` → `{ from, to, totalMinutes, projects }`。日期校验同 `listEntries`；没给的 `from`、`to` 返回 `null`。`projects` 是 `[{ project, minutes, entries }]`（`entries` 为记录条数），按 `minutes` 降序，相同时按项目名的字符编码升序。

## 3. HTTP 接口 `createHandler(service)`

返回 `async (req, res) => {}`，交给 `http.createServer` 使用，只调用第 2 层的四个方法（服务方法可能是同步的，也可能返回 Promise，都要支持）。有响应体时一律是 JSON，响应头 `content-type: application/json; charset=utf-8`。

| 请求 | 调用 | 成功响应 |
| --- | --- | --- |
| `POST /entries`，请求体是 JSON 对象 | `service.logTime(body)` | `201`，记录 |
| `GET /entries?project=&from=&to=` | `service.listEntries(filter)` | `200`，记录数组 |
| `DELETE /entries/<id>` | `service.deleteEntry(Number(<id>))` | `204`，没有响应体 |
| `GET /summary?from=&to=` | `service.summary(filter)` | `200`，汇总 |

- 查询参数：`filter` 只含出现且值不为空串的参数。
- 请求体不是合法 JSON，或者不是普通对象（数组、`null`、数字等）：`400`，`{ "error": "invalid JSON body" }`，不调用服务。
- 服务抛出 `ValidationError`：`400`；`NotFoundError`：`404`；响应体都是 `{ "error": <错误的 message> }`。其他错误：`500`，`{ "error": "internal error" }`，不泄露原错误信息。
- 路径不存在：`404`，`{ "error": "not found" }`。路径存在但方法不对：`405`，`{ "error": "method not allowed" }`，并带 `allow` 响应头：`/entries` 为 `GET, POST`，`/entries/<id>` 为 `DELETE`，`/summary` 为 `GET`。

## 4. 客户端 `createClient(baseUrl, { fetch = globalThis.fetch } = {})`

返回对象，方法与第 2 层同名，都返回 Promise，只通过第 3 层的 HTTP 接口工作。请求用 `fetch(url, { method, headers, body })`，`url` 是字符串。

| 方法 | 请求 | 结果 |
| --- | --- | --- |
| `logTime(input)` | `POST <base>/entries`，`body` 为 `JSON.stringify(input)`，请求头 `content-type: application/json` | 记录 |
| `listEntries({ project, from, to } = {})` | `GET <base>/entries?...` | 记录数组 |
| `deleteEntry(id)` | `DELETE <base>/entries/<id>` | `undefined` |
| `summary({ from, to } = {})` | `GET <base>/summary?...` | 汇总 |

- `baseUrl` 末尾有没有 `/` 都可以，也可以带路径（`http://host:4300/api/` → `http://host:4300/api/entries`）。
- 查询串只放值为非空字符串的参数，并正确编码（项目名可能有空格、`&`、中文）；一个都没有时不带 `?`。
- 响应状态不是 2xx：抛出 `ApiError(status, message)`，`message` 取响应体 JSON 的 `error` 字段（是字符串时），否则为 `HTTP <status>`。
- `fetch` 本身失败（连不上）：抛出 `ApiError(0, 'cannot reach server: ' + 原错误的 message)`。
- 2xx（`204` 除外）但响应体不是 JSON：抛出 `ApiError(status, 'invalid JSON response')`。

## 5. 命令行与报表 `runCli(argv, { client, stdout, stderr })`

`argv` 不含 `node` 和脚本路径；`stdout`、`stderr` 只用 `write(text)`；只调用第 4 层的 `client`。返回 Promise，结果是退出码。

时间写成 `H:MM`：90 分钟为 `1:30`，5 分钟为 `0:05`，1440 分钟为 `24:00`。选项写成 `--名字 值`；每个子命令只接受下面列出的选项。

| 子命令 | 调用 | 标准输出（每行以 `\n` 结尾） |
| --- | --- | --- |
| `log <project> <时长> [--date D] [--note 文字]` | `client.logTime({ project, minutes, date, note })`，没给的选项不放进对象 | `logged #<id> <project> <H:MM> on <date>` |
| `list [--project P] [--from D] [--to D]` | `client.listEntries(filter)`，`filter` 只含给了的选项 | 每条一行 `#<id>  <date>  <H:MM>  <project>`，`note` 不为空时行尾再加两个空格和 `note`；没有记录时输出 `no entries` |
| `rm <id>` | `client.deleteEntry(Number(id))` | `removed #<id>` |
| `report [--from D] [--to D] [--format text\|csv\|md]` | `client.summary(filter)`，`filter` 只含给了的 `from`、`to` | 见下 |

- `<时长>`：纯数字为分钟（`90`），或 `<整数>h`、`<整数>m`、`<整数>h<整数>m`（`2h`、`45m`、`1h30m`）。其他写法是用法错误。
- `<id>` 必须全是数字。
- 报表（`format` 默认 `text`，按汇总里 `projects` 的顺序；`projects` 为空时三种格式都只输出 `no entries`）：
  - `text`：每个项目一行 `<H:MM>  <project>`，最后一行 `<H:MM>  total`。
  - `csv`：第一行 `project,minutes,hours,entries`；每个项目一行，`hours` 为分钟数除以 60 保留两位小数（`1.50`）；项目名含逗号、双引号或换行时用双引号包起来并把 `"` 写成 `""`；最后一行 `TOTAL,<总分钟>,<总小时>,<总条数>`。
  - `md`：前两行 `| Project | Time | Share |` 和 `| --- | ---: | ---: |`；每个项目一行 `| <project> | <H:MM> | <占比>% |`，占比为该项目分钟数占总分钟数的百分比，保留一位小数，项目名里的 `|` 写成 `\|`；最后一行 `| **Total** | <H:MM> | 100.0% |`。
- 成功返回 `0`。用法错误（没有子命令、未知子命令或选项、参数个数不对、选项缺值、时长或 `id` 写法不对、未知报表格式）：不调用 `client`，向 `stderr` 写一行 `error: <说明>`，返回 `2`。`client` 抛出错误：向 `stderr` 写一行 `error: <错误的 message>`，返回 `1`。
