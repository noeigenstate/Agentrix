// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "更新时不再需要批准", text: "软件移到你自己的用户文件夹，之后更新不再弹出 Windows 的管理员确认，没人在电脑前也能装好。C 盘程序文件夹里的旧版本会留着，可以在 Windows 设置里卸载版本号较旧的那一个。", highlight: true },
  { title: "更新失败也会重新打开", text: "安装中断、卡住或失败时，软件会自己重新打开，并接着做没做完的工作。" },
  { title: "失败的更新会再试", text: "没装上的更新会在 1、6 和 24 小时后再试，“更新与关于”里写明下一次的时间；磁盘空间不够时会提前告诉你。" },
];
