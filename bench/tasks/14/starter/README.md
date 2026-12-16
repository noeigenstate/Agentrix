# relayhub

relayhub 在 Node 20+ 运行。`src/index.js` 命名导出 `openHub`、`createServer`、`runCli`、`RelayError`。

## 打开网关

`await openHub({dir,secret,config,send,clock?,random?,equal?,writeBytes?,adminToken?})` 打开单个网关。

- `dir` 为专用绝对目录，`secret` 是非空 UTF-8 字符串，`adminToken` 可省略，提供时为 1–128 位 ASCII 字母、数字、下划线或短横线。
- `config={endpoints,routes,maxInFlight?,maxRetries?,timeoutMs?}`。
- 标识符均为 1–32 位 ASCII 字母、数字、下划线或短横线，区分大小写，不去空白。
- `endpoints` 为非空不重复端点标识符数组。
- `routes` 为非空规则数组，旧规则 `{type,to}`，`type` 精确匹配事件类型或用 `"*"` 匹配全部，`to` 必须是已配置端点。
- 三个整数选项依次默认 4、2、1000，有效范围依次为 1–16、0–5、1–60000。

`clock` 有 `now()`、`setTimeout(fn,ms)`、`clearTimeout(handle)`，默认系统时钟和计时器。时间均为 UTC 纪元毫秒，按非负安全整数、非递减且加上延迟仍安全的时钟运行。`random()` 默认 `Math.random`，范围 [0,1)。`equal(expected,actual)` 接受两个摘要 Buffer，返回布尔值。`await writeBytes(path,bytes)` 将完整 Buffer 写入指定路径，默认用 Node 文件写入，可能中途拒绝。

`send(message,{signal})` 是外部投递适配器，返回 100–599 的 HTTP 状态整数或相应 Promise，可抛错或拒绝。只通过该适配器投递。`signal` 为本次请求的 AbortSignal。

调用方提供有效的目录、函数、时钟和信号。网关方法均返回 Promise，失败以 `RelayError` 拒绝，按 `.code` 判断。入口参数和返回的业务数据按值隔离。每个目录同时仅开一个网关，关闭后可重开。

## 网关方法

`hub.accept(raw,headers)` 接收 UTF-8 原文 Buffer 和小写键签名头，JSON 为一件 `{id,type,key,payload}` 或按顺序的 1–32 件数组。前三项均为标识符，`payload` 可为任意 JSON 值，每个命中端点得到一份 `body`，旧规则直接复制 `payload`。返回 `{accepted,queued}`，前者是输入顺序的事件 id 数组，后者是产生的投递数。

`hub.runDue({signal}={})` 仅执行一轮，信号可省，返回启动顺序的投递 id 数组。

`hub.close(graceMs=1000)` 成功无返回值。

`hub.list()` 按队列顺序返回全部投递，每行 `{id,eventId,type,key,endpoint,body,status,attempts,dueAt,reason,failedAt}`。

- `id` 为 `eventId`、英文冒号和 `endpoint` 相连。
- `send` 的 `message` 含前六项和 `attempt`，首次为 1。
- `status` 为 `pending`、`sending`、`delivered` 或 `failed`。
- `attempts` 是自接收或最近重放以来的结算次数。
- `dueAt` 仅待发时为到期毫秒，`failedAt` 仅失败终止时为失败毫秒，其他为 `null`。
- `reason` 是上次失败原因，初始和成功为 `null`。

`hub.stats()` 返回 `{accepted,pending,sending,delivered,failed}`，`accepted` 数不同事件，其余数当前投递。

## HTTP 与命令行

`createServer(hub)` 同步返回尚未监听的 Node HTTP 服务器，监听和关服由调用者负责。`POST /events` 接原文成功 202 同 `accept`，`GET /stats` 成功 200 同 `stats`。

`runCli(argv,{baseUrl,token?,stdout,stderr})` 接不含程序名的字符串数组、无尾斜杠的 HTTP 服务地址及可写流，返回退出码的 Promise。旧命令 `stats` 请求 `GET /stats`。

`bin/relayhub.js` 从 `RELAY_URL` 和可选 `RELAY_TOKEN` 取参数，沿用退出码。
