# 命令行

`node bin/tidewell.js <文件夹> <命令> [参数]`。文件夹要么是一台笔记本，要么是中枢，第一次用 `init-…` 说明是哪一种。成功退出 0，做不成退出 1，命令看不懂退出 2；错误写到 `stderr`，以错误码开头。

## 笔记本

| 命令 | 作用 |
| --- | --- |
| `init-notebook <id> <hub>` | 设为笔记本，`<hub>` 是中枢的地址，如 `http://10.0.0.5:7420` |
| `record <well> <measure> <value> [--note …] [--quality …] [--at …]` | 记录读数，打印编号。`--at` 是 UTC 时间，如 `2026-03-06T17:20Z` |
| `amend <reading> [--value …] [--note …] [--quality …]` | 修改 |
| `withdraw <reading>` | 撤回 |
| `import-paper <file>` | 导入打成表格的纸质记录，列是 `well,time,measure,value,unit,note`；有一行不对就一条都不记 |
| `sync` | 与中枢交换 |
| `waiting` | 还有多少没送出 |
| `refused` | 中枢不收的改动 |

## 中枢

| 命令 | 作用 |
| --- | --- |
| `init-hub` | 设为中枢 |
| `enrol <id> [owner]` | 登记一台笔记本 |
| `notebooks` | 列出登记过的 |
| `serve [--port …] [--host …]` | 在 HTTP 上接待笔记本，默认端口 7420，每六小时整理一次 |
| `sheet <well> <day>` | 打印一张日报 |
| `sheets` | 列出有哪些日报 |
| `permit <month>` | 一个月的抽水量报告，交给水务部门 |
| `housekeeping` | 整理日志、存下索引 |
| `hub-status` | 一些数字 |

中枢在 HTTP 上还有给人看的页面：`GET /status`、`GET /readings`（加 `?withdrawn` 也列撤回的）、`GET /sheets/<井>/<站日>`。

## 两边都有

| 命令 | 作用 |
| --- | --- |
| `wells [stretch]` | 列出井，可以只列 `north`、`middle`、`south` 一段 |
| `list [--well …] [--all]` | 列出读数，`--all` 包括撤回的 |
| `csv` | 全部读数的表格 |
| `gaps <first> <last> [--stretch …]` | 这些站日里哪些井没有可用的水位 |
| `history <well> <measure>` | 一口井一个项目逐日的变化 |

测量项目：`level`（m）、`salinity`（PSU）、`temperature`（°C）、`acidity`（pH）、`turbidity`（NTU）、`purge`（采样前抽掉的水，L）。纸质记录里还可以用 cm、ft、in、ppt、F、gal。
