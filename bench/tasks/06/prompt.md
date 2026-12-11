请给这个工时记录小系统（`timelog`）加上“记工时”功能，从存储一直打通到命令行报表。

这个功能分五层，后一层调用前一层：

1. **数据层**（`src/data/entryRepo.js`）：把工时记录存进一个 JSON 文件，能新增、查询、按条件列出、删除；记录编号只增不减，重启后也不重复。
2. **服务层**（`src/service/timeService.js`）：记工时的规则——项目名、分钟数、日期、备注的校验，默认记到今天，不能记到将来，同一天所有项目合计不能超过 24 小时；另外提供列表、删除和按项目汇总。
3. **HTTP 接口**（`src/http/handler.js`）：`POST /entries`、`GET /entries`、`DELETE /entries/<id>`、`GET /summary`，统一的 JSON 响应和错误码。
4. **客户端**（`src/client/apiClient.js`）：调用上面的 HTTP 接口，把错误响应和连不上服务都转换成 `ApiError`。
5. **命令行与报表**（`src/cli/main.js`）：`log`、`list`、`rm`、`report` 四个子命令，`report` 能输出文本、CSV 和 Markdown 三种格式。

现在这五个文件里只有空壳。每一层的函数名、参数、返回值、错误约定和输出格式都写在 `docs/interfaces.md` 里，请严格按照这份说明实现，不要改动说明里的接口。`src/errors.js`、`src/server.js` 和 `bin/` 下的两个入口已经写好，不需要修改。

做完的标准：五层全部按 `docs/interfaces.md` 实现；用 `node bin/server.js` 启动服务后，可以用 `node bin/timelog.js log web 1h30m`、`node bin/timelog.js report --format md` 等命令完整地记录、查看、删除工时并导出报表；每一层补充对应的单元测试，运行 `npm test` 全部通过。
