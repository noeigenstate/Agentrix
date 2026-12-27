// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "退出不留尾巴", text: "在 Windows 上退出 Agentrix 后，它启动的命令、成员和后台服务会一起结束，软件意外关闭时也一样。", highlight: true },
  { title: "退出前先问你", text: "还有成员在工作、从终端打开的窗口程序没关，或正在安装命令行工具时，退出和更新前会列出来，由你决定。", highlight: true },
  { title: "中断会写明", text: "成员不再在退出后继续运行，重新打开时，没做完的任务会标明是退出时中断的。" },
];
