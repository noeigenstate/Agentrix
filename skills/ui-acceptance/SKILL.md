---
name: ui-acceptance
description: Inspect changed Agentrix views in an isolated real application window before a beta or stable release. Capture both themes and window sizes, measure layout, exercise controls and report unverified states.
---

# 发布前的真实窗口验收

发布改过界面的版本前，列出这次变动涉及的界面、状态和操作。在提交前对当前工作区运行验收。需要确认已发版本的表现时，指定该版本的可执行程序，按清单核对实际版本。

## 运行

在项目根目录运行。省略界面名称会检查全部界面，多写几个名称会依次检查。

```sh
node scripts/ui-acceptance.mjs
node scripts/ui-acceptance.mjs mentions directory stuck
node scripts/ui-acceptance.mjs --executable "<app-executable>" member-window memory results routing
```

| 名称 | 要看的状态 |
| --- | --- |
| mentions | 在群聊输入 @，查看图标、名字和五种状态标记 |
| directory | 成员在线、干活、待确认、三种卡住原因、两种离线原因和未读回复 |
| member-window | 从成员列表或群聊打开窗口，查看标题栏的状态点和离线时钟 |
| stuck | 点三种卡住的成员，核对原因、三个按钮的实际点击和 Esc |
| memory | 群聊里的一行键和说明，展开后的正文及原话 |
| results | 角色交回摘要中的通过数、失败数及各自的颜色 |
| routing | 支持极速的型号逐档选择，普通型号的快速开关分别打开、关闭 |
| picture-mention | 输入框附一张夹具图片并 @ 产品后发送三次：主进程拒收、回执未送达、送达；核对请求带图、气泡图片和送达状态、输入框是否留下内容 |
| receipts | 群聊里主人发给角色的旧消息：全部送达、部分送达、全部未送达，原因用警示色，原文不带“未送达” |
| native-notice | 原生会话开着时弹出应用的报错提示，输入框一行和四行各一次：提示在输入框上方并留出间距，不压住输入框和发送按钮，不超出窗口 |

脚本使用桌面检查共用的锁，一次运行一个应用。每种主题启动一个新数据目录，每个界面重新载入同一个测试项目。默认窗口取应用实际打开的尺寸，小窗口核对内容区为 1024×768。当前工作区模式先将最新界面构建到临时目录。测试数据由启动的应用提供，按钮操作只对测试数据生效。

始终保留主人正在运行的会话。只通过脚本新启动的应用实例操作，截图仅取其窗口内容。禁止桌面截图、系统剪贴板读写，以及运行 test:sessions、test:composer、test:workspace、test:editor-terminals、test:gpu-terminal、test:clipboard。

## 读清单

打开终端打印的临时目录中的 `index.html`。按界面、状态、主题和尺寸打开 PNG 原图，查看头像、名字、状态点、提示文字和操作按钮。展开检查项可以看到裁切位置、图标到文字的实际间距、颜色值和点击结果。`results.json` 保存相同证据及实际窗口尺寸。

“通过”表示该状态取得截图且自动检查全部通过。仍需打开原图查看排版。“失败”会保留截图和具体检查项。“未验”表示启动、准备状态或截图未完成，错误截图仅供定位。失败或未验时命令返回非零。提交前按实际结果交接每个问题，写明界面、状态、宽度、主题和截图位置。

## 添加界面

1. 复用 `tests/fixtures/ui-acceptance.mjs` 的独立项目、桌面夹具和应用消息格式。只补充状态所需数据。按钮会停止或启动任务时，让独立实例记录按钮送出的请求。
2. 在 `scripts/ui-acceptance-views.mjs` 实现并登记一个界面名称。通过用户可见入口打开它，等待目标内容载入，把要看的元素滚进视野，给不同状态分配独立的截图名。
3. 调用已有的 `shot`，传入真实容器、必查元素、文字或按钮。只选需要彼此分开的元素，头像上的状态点允许覆盖头像。达标还依赖相邻、颜色、状态或操作时，加上对应检查。动态文字应等到展示目标成员或目标结果后再量。
4. 对新增名称运行一次，打开四组截图。确认用户要看的状态都出现在清单里。发现产品问题时保留证据，交回负责该界面的角色。
