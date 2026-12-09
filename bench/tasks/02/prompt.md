请帮我给这个工单系统加上**工单评论**功能，需要同时打通数据与业务层、HTTP 接口与网页页面，以及命令行工具：

1. **数据与业务层（`src/tickets.js` 及存储兼容）**：
   - 每条工单都带有 `comments` 数组（新建工单默认为 `[]`）；读取旧版本生成的 JSON 数据文件时，即使已有工单缺少 `comments` 字段，也要自动按 `[]` 兼容处理，不能报错。
   - 在工单服务上新增 `addComment(ticketId, { author, body })` 方法：
     - 工单不存在时抛出 `NotFoundError`。
     - `author` 和 `body` 必须是非空字符串（去除首尾空白后不能为空），存储时保存去除首尾空白后的内容；否则抛出 `ValidationError` 且不得改动已有数据。
     - 每条评论对象格式为 `{ id, author, body, createdAt }`，其中 `id` 为该工单下从 `1` 开始递增的正整数（`1, 2, 3...`），`createdAt` 为 ISO-8601 时间字符串。
     - 添加评论时同步更新工单的 `updatedAt` 并持久化到数据文件，返回新建的评论对象。
   - `getTicket(id)` 和 `listTickets(filters)` 返回的工单对象都要包含按添加顺序排列的 `comments` 数组。

2. **HTTP 接口与网页页面（`src/server.js`、`src/views.js`）**：
   - 新增接口 `POST /api/tickets/:id/comments`，接收 JSON 请求体 `{ author, body }`：
     - 成功返回状态码 `201` 和新建的评论对象 JSON。
     - 请求体不是合法 JSON，或 `author`/`body` 校验不通过时，返回 `400` 和 `{ error: "..." }`。
     - 工单不存在时返回 `404` 和 `{ error: "..." }`。
   - `GET /api/tickets` 和 `GET /api/tickets/:id` 返回的工单 JSON 包含 `comments` 数组。
   - 网页列表页 `GET /` 展示每条工单的评论数量（在表格里新增“评论数”一列显示数字）。
   - 网页详情页 `GET /tickets/:id` 展示该工单的所有评论（显示每条评论的作者和内容；没有评论时显示“暂无评论”），作者与内容必须做 HTML 转义，防止标签或脚本原样输出。

3. **命令行工具与输出（`src/cli.js`、`src/format.js`）**：
   - 新增子命令 `comment <id> --author <作者> --body <内容>`：为指定工单添加评论，并输出包含工单编号和评论编号的成功信息；缺少参数、内容为空或工单不存在时向 stderr 输出错误并以非零状态码退出。
   - `show <id>` 的输出增加评论部分（展示每条评论的作者和内容；没有评论时显示“暂无评论”）。
   - `list` 的输出中展示每条工单的评论数量（例如新增“评论数”一列显示数字）。

做完的标准：
- 上述业务层、HTTP/网页层和命令行功能全部打通且持久化一致；
- 为新增功能补充测试，运行 `npm test` 全部通过，原有功能和接口保持兼容。
