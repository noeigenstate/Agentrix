// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "CLI 检查更新", text: "打开 Agentrix 后会在后台查看 Claude Code 和 Codex 有没有新版本，有就在设置页和活动面板提醒你，点一下即可更新；该 CLI 正被会话或角色使用时会先等它们结束，Antigravity 则给出官方更新命令供你复制。", group: "new", highlight: true },
  { title: "快速换总指挥", text: "保存路由时新 CLI 就开始准备，这一轮一结束便直接接手，想找回原来的对话可点「打开原对话」在新分屏里查看。", group: "new", highlight: true },
  { title: "记录库稳写", text: "打开项目不再弹出看不懂的报错，记录库一时被占用时新记录会排队按顺序补上，此时点验收也能完整保存结果。", group: "new" },
  { title: "额度分因提示", text: "读不到 Antigravity 额度时，会说清是版本太旧、没有登录、等待超时还是服务出错。", group: "new" },
  { title: "完整交接", text: "Agentrix 自己整理交接，把在跑的角色、任务板、仓库现状和你最近的原话交给新总指挥；旧总指挥派出的角色由新总指挥接着等待和回答，不会重复派发。" },
  { title: "不再错切", text: "总指挥属于别的 CLI 时，正在跑的会话不再被切到自己的默认模型。" },
  { title: "记录合一", text: "旧的开发记录文件在确认全部进入项目记录库后会被清除，项目记录只剩一份。" },
  { title: "角色启动", text: "同时启动多个角色时不再偶尔有一个失败，SSH 远端的角色开工时也会带上桌面整理的项目背景。" },
];
