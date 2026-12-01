// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "对话更自然", text: "支持直接 @总指挥（单发或与其他角色同发），气泡按输入原样内联显示「@角色 内容」，不再另起「→ 角色」一行；角色的交回摘要、提问和角色之间的问答按 Markdown 排版显示标题、列表和代码。", group: "new", highlight: true },
  { title: "严格按时序", text: "总指挥忙碌时排队的发送消息按实际发出时间留在原位，不再被挤到后来 @ 角色的对话下方。", group: "new" },
  { title: "官方彩标", text: "Antigravity 图标恢复官方彩色渐变版本，深浅主题一致清晰。", group: "new" },
  { title: "右栏精简", text: "右侧活动栏的「模型路由」改为纯状态一览，去掉多余箭头与重复入口，配置统一在左下角「团队与模型」打开。", group: "new" },
  { title: "群成员目录", text: "展开项目后的左边栏改成聊天软件式的群成员目录：顶部置顶项目群聊，下方常驻总指挥和全部团队成员，一眼看清谁在等你确认、谁在干活、谁待命可聊。" },
  { title: "顶栏精简", text: "去掉闲置的决策页，顶栏改为「总览 / 工作台」，左栏去掉多余的返回和收起栏，直接以「Project: 项目名」加文件夹按钮开头；本地直开文件管理器，SSH 弹出类 SFTP 远程浏览与下载窗口。" },
  { title: "干净对话", text: "屏蔽内部自查和系统唤醒消息不再冒充你发言，@ 角色气泡稳定保留目标标记，@ 下拉框只列群成员，回复引用精简为「我：原话」，子角色生图也能在房间直接显示。" },
  { title: "后台盯 CI", text: "盯远端 GitHub CI 改为后台静默守望，跑完后只唤醒总指挥汇报一次，不再每隔几分钟自查刷屏。" },
  { title: "界面去噪", text: "去掉输入框上方的长回合提示、右上角切换成功提示以及 Antigravity 的本轮和本次对话用量行，只保留真正需要关注的信息。" },
  { title: "稳定修复", text: "修好 Antigravity 写角色编辑已有文件被误拒的问题，补齐旧版占位任务交回并按真实原因提示记录保存状态。" },
  { title: "一个房间", text: "对话界面只有一个：总指挥和各个角色都在里面发言，换了总指挥的 CLI，之前的对话仍留在上方。" },
  { title: "@ 角色", text: "在输入框里输入 @ 选一个角色直接对它说话，它边干活边回答你，总指挥正在回复时也能发。" },
  { title: "角色发言", text: "总指挥的派发、角色的提问、交回的结论和角色之间的问答出现在对话里，发言者显示角色名和模型标志。" },
  { title: "纯粹对话", text: "回答以引用你那句话的方式出现，提问里的图片直接显示，对话里不再显示工具调用信息。" },
  { title: "直接开工", text: "去掉了“选择助手”界面和“终端 / 阅读”切换，打开项目直接进入总指挥的对话，新项目自动信任文件夹。" },
  { title: "不再干等", text: "总指挥派完任务就结束这一轮，角色结束或卡住时由 Agentrix 叫醒它，你的消息显示已送达而不是排队。" },
  { title: "角色定义", text: "新建角色按使命与上下游、职责红线、执行步骤、输出契约、工具权限、完工与上报来写，可复制模板交给 AI 生成再粘贴回来。" },
  { title: "角色阵容", text: "默认团队精简为 7 个角色，新增游戏开发团队：游戏策划、玩法程序、引擎工具、游戏测试等。" },
  { title: "记录补全", text: "待写的项目记录不再卡住，同一原因的提示只出现一次。" },
  { title: "CLI 检查更新", text: "打开 Agentrix 后会在后台查看 Claude Code 和 Codex 有没有新版本，有就在设置页和活动面板提醒你，点一下即可更新；该 CLI 正被会话或角色使用时会先等它们结束，Antigravity 则给出官方更新命令供你复制。" },
  { title: "快速换总指挥", text: "保存路由时新 CLI 就开始准备，这一轮一结束便直接接手，想找回原来的对话可点「打开原对话」在新分屏里查看。" },
  { title: "记录库稳写", text: "打开项目不再弹出看不懂的报错，记录库一时被占用时新记录会排队按顺序补上，此时点验收也能完整保存结果。" },
  { title: "额度分因提示", text: "读不到 Antigravity 额度时，会说清是版本太旧、没有登录、等待超时还是服务出错。" },
  { title: "完整交接", text: "Agentrix 自己整理交接，把在跑的角色、任务板、仓库现状和你最近的原话交给新总指挥；旧总指挥派出的角色由新总指挥接着等待和回答，不会重复派发。" },
  { title: "不再错切", text: "总指挥属于别的 CLI 时，正在跑的会话不再被切到自己的默认模型。" },
  { title: "记录合一", text: "旧的开发记录文件在确认全部进入项目记录库后会被清除，项目记录只剩一份。" },
  { title: "角色启动", text: "同时启动多个角色时不再偶尔有一个失败，SSH 远端的角色开工时也会带上桌面整理的项目背景。" },
];
