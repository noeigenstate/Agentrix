// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "附加视频和文件", text: "输入框里的回形针、拖放和粘贴现在都能添加图片、一个视频和最多 10 个任意类型的文件，文件夹可以拖进来。视频会变成带时间的画面，装了语音模型时还会附上里面说的话。", highlight: true },
  { title: "意外关闭后自动打开", text: "如果 Kapelo 被意外结束，它会自己重新打开，没发出的内容还在，对话接着做。正常退出、安装或卸载后不会这样。" },
  { title: "安装只关自己的程序", text: "更新时，安装程序只会关闭所替换文件夹里的程序，不会再碰到别处同名的程序。" },
];
