// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "新名字", text: "软件改名为 Kapelo，原名 Agentrix。项目、对话和设置都会保留，终端里的 agentrix 命令照常使用。", highlight: true },
  { title: "删得干净", text: "移除项目时，它的 Antigravity 对话会一起永久删除，不再留在电脑上占空间。", highlight: true },
  { title: "重开更清爽", text: "重新打开后，成员不再显示以前的出错；关软件时被打断的任务显示为“已中断”，长命令保持收起。", highlight: true },
  { title: "移除实验室", text: "虚拟实验室已移除。以前的实验结果留在数据文件夹的 lab 子文件夹里，不需要时可以自己删除。" },
];
