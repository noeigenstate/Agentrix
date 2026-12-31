// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "多人讨论", text: "请研究员找几个人一起回答同一个问题，比如「找五个人讨论，其中两个用 Opus」。每人单独作答，最后给你一份总结：哪些一致、哪些有分歧、建议怎么做。人数和模型说一声就行，也可以在「团队与模型」里设好。", highlight: true },
  { title: "停止对谁都有效", text: "研究员派出的成员现在也能停止、能收到消息。以前会显示已结束，其实还在运行。" },
  { title: "没有 Git 的项目", text: "成员窗口现在会显示每一步，运行记录也放进了项目自己的私有文件夹。" },
  { title: "提示跟着语言走", text: "切换语言后，已经显示的提示和消息状态也会跟着换。" },
];
