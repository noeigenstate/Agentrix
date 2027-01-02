// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "圆桌讨论", text: "研究员一起讨论时，圆桌会自己打开：谁答完了、最新说了什么，一眼看到。打字不受影响，随时可以收起。", highlight: true },
  { title: "退出后点一下接着做", text: "正常退出后，没做完的工作不会自己开始；下次打开点「接着做」就继续。", highlight: true },
  { title: "意外中断全都接着做", text: "软件意外中断或自动更新后，当时在工作的每个对话都会接着做，不只是最后一个。", highlight: true },
  { title: "停止就是停止", text: "按了停止，重启后也不会自己继续，到点的定时任务也会等你发话。", highlight: true },
  { title: "定时任务由软件保管", text: "让总指挥定时做事，重启或更新后也不会丢；错过的会告诉它。" },
  { title: "问题只出现一次", text: "左栏显示问题和待批准的命令时，对话里只留一行指过去；左栏没显示时，按钮就在对话里。" },
  { title: "暂停的任务可以继续", text: "停止后，每个暂停的任务都有「继续」，可以只继续其中一个。" },
  { title: "团队工作更省电脑", text: "团队工作时，窗口和后台程序占用的处理器时间明显减少，锤子照样在动。" },
];
