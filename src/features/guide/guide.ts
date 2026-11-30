// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "换总指挥", text: "把总指挥改成另一个 CLI 的模型后，正在进行的对话会在空闲后自动换到那个 CLI 上，不用再手动新开会话。", highlight: true },
  { title: "完整交接", text: "换之前旧总指挥会写一份交接说明，连同在跑的角色、任务板、仓库现状和你最近的原话一起交给新总指挥。" },
  { title: "角色接管", text: "旧总指挥派出的角色由新总指挥继续等待、读结果和回答提问，不会重复派发。" },
  { title: "不再错切", text: "总指挥属于别的 CLI 时，正在跑的会话不再被切到自己的默认模型。" },
  { title: "记录合一", text: "旧的开发记录文件在确认全部进入项目记录库后会被清除，项目记录只剩一份。" },
  { title: "远端背景", text: "SSH 远端的角色开工时会带上桌面整理的项目背景。" },
  { title: "并行启动", text: "同时启动多个角色时，不再偶尔有一个启动失败。" },
];
