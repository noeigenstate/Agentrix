// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "自动更新不用再等你停手", text: "新版本下载好后，只要没有任务在跑、没有未保存的内容，等 30 秒就弹出 10 秒倒计时，然后自动重启安装。动鼠标、打字都不会打断它。", highlight: true },
  { title: "可以取消或推迟更新", text: "倒计时里可以取消，也可以推迟 1、2、6 或 12 小时。“更新与关于”里会写明更新在等什么，推迟也能在那里撤销。" },
  { title: "安装前先盖住窗口", text: "倒计时结束后，窗口会先盖住并再检查一遍，确认没有正在做的事才开始安装，避免丢掉刚输入的内容。" },
  { title: "两侧更宽松，图标有了颜色", text: "左右两栏的内容离边缘更远，看起来更舒展；左上角换成了彩色图标。" },
];
