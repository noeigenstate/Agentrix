# 笔记本与中枢之间

P1 一个请求是一段 JSON 文字，一个回答也是。回答是 `{ok: true, …}` 或 `{ok: false, code, message}`。走 HTTP 时，请求是对 `<中枢>/sync` 的 POST。

P2 请求整段超过 `maxBytes` 字节（UTF-8）时，中枢回答 `TOO_LARGE`，不看内容。读不懂的请求是 `BAD_REQUEST`。这两种是最终的，原样再发没有意义。

P3 线路出错有两种。`LINK_DOWN` 是根本没有发出去。`LINK_TIMEOUT` 是没有等到回答：请求可能没有到，也可能中枢已经做完、回答丢了，笔记本分不清。`BUSY` 是中枢请稍后再来。

## 会话

P4 `{type: "open", notebook}` 得到 `{session}`。没有登记过的笔记本是 `NOT_ENROLLED`。

P5 一台笔记本同时只有一个会话。`sessionMs`（通常 12 小时）没有用就失效；中枢重启后所有会话都失效。会话失效时中枢回答 `SESSION`，笔记本重新打开一个再问。会话只说明是谁在问，不说明别的。

## 送出改动

P6 `{type: "deliver", session, notebook, key, from, to, ops}`。`ops` 是发件箱里号在 `from` 到 `to` 之间的全部改动，按号从小到大。号之间可以有空缺。`key` 是 1–120 个字符的文字。

P7 键标识的是这一批改动，不是某一次发送。笔记本在得到回执之前，不论隔多久、中间发生过什么，再送这批改动时，中枢都要能靠键认出来。内容不同的两批，键也不同，包括来自两台笔记本的。

P8 中枢第一次见到一个键时，把整批作为一个整体记进日志，回答回执 `{firstSeq, lastSeq, repeated: false}`：这批改动依次得到 `firstSeq` 到 `lastSeq`，中间不夹别的。再次见到这个键时，什么都不记，回答同样的两个号和 `repeated: true`，哪怕中枢重启过、日志整理过。

P9 中枢只认键，不逐条检查改动是不是来过。

P10 一批得到 `TOO_LARGE` 或 `BAD_REQUEST` 后，笔记本把这批改动放进退件盘，等人处理，然后继续后面的。只有单独一条就超过上限的改动才应当走到这一步（见 I8）。

## 取回改动

P11 `{type: "pull", session, after, limit}` 得到一页 `{entries, next, more}`。`entries` 是 `{seq, op}` 的数组，号大于 `after`、不大于 `next`。

P12 一页按号数算：`next` 最多比 `after` 大 `limit`。被整理掉的改动仍然占着它的号，所以一页可以比 `limit` 少，也可以一条都没有而 `more` 仍为 `true`。下一页从 `next` 继续，而不是从最后一条的号继续。

P13 自己送出的改动也会随页回来。再并进去一次没有害处（R10）。
