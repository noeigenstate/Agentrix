// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "一个房间", text: "对话界面只有一个：总指挥和各个角色都在里面发言，换了总指挥的 CLI，之前的对话仍留在上方。", group: "new", highlight: true },
  { title: "@ 角色", text: "在输入框里输入 @ 选一个角色直接对它说话，它边干活边回答你，总指挥正在回复时也能发。", group: "new" },
  { title: "角色发言", text: "总指挥的派发、角色的提问、交回的结论和角色之间的问答出现在对话里，发言者显示角色名和模型标志。", group: "new" },
  { title: "纯粹对话", text: "回答以引用你那句话的方式出现，提问里的图片直接显示，对话里不再显示工具调用信息。", group: "new" },
  { title: "直接开工", text: "去掉了“选择助手”界面和“终端 / 阅读”切换，打开项目直接进入总指挥的对话，新项目自动信任文件夹。", group: "new" },
  { title: "不再干等", text: "总指挥派完任务就结束这一轮，角色结束或卡住时由 Agentrix 叫醒它，你的消息显示已送达而不是排队。", group: "new" },
  { title: "角色定义", text: "新建角色按使命与上下游、职责红线、执行步骤、输出契约、工具权限、完工与上报来写，可复制模板交给 AI 生成再粘贴回来。", group: "new" },
  { title: "角色阵容", text: "默认团队精简为 7 个角色，新增游戏开发团队：游戏策划、玩法程序、引擎工具、游戏测试等。", group: "new" },
  { title: "记录补全", text: "待写的项目记录不再卡住，同一原因的提示只出现一次。", group: "new" },
  { title: "CLI 检查更新", text: "打开 Agentrix 后会在后台查看 Claude Code 和 Codex 有没有新版本，有就在设置页和活动面板提醒你，点一下即可更新；该 CLI 正被会话或角色使用时会先等它们结束，Antigravity 则给出官方更新命令供你复制。" },
  { title: "快速换总指挥", text: "保存路由时新 CLI 就开始准备，这一轮一结束便直接接手，想找回原来的对话可点「打开原对话」在新分屏里查看。" },
  { title: "记录库稳写", text: "打开项目不再弹出看不懂的报错，记录库一时被占用时新记录会排队按顺序补上，此时点验收也能完整保存结果。" },
  { title: "额度分因提示", text: "读不到 Antigravity 额度时，会说清是版本太旧、没有登录、等待超时还是服务出错。" },
  { title: "完整交接", text: "Agentrix 自己整理交接，把在跑的角色、任务板、仓库现状和你最近的原话交给新总指挥；旧总指挥派出的角色由新总指挥接着等待和回答，不会重复派发。" },
  { title: "不再错切", text: "总指挥属于别的 CLI 时，正在跑的会话不再被切到自己的默认模型。" },
  { title: "记录合一", text: "旧的开发记录文件在确认全部进入项目记录库后会被清除，项目记录只剩一份。" },
  { title: "角色启动", text: "同时启动多个角色时不再偶尔有一个失败，SSH 远端的角色开工时也会带上桌面整理的项目背景。" },
];
