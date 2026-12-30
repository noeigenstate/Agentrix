// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "额度按你的套餐显示", text: "右侧只列出你的套餐真正有的额度：没有 5 小时额度就不再显示，单个模型的额度写在它的名字下。某个模型的额度用完，只暂停用它的角色。", highlight: true },
  { title: "更新说明自动收起", text: "更新后的说明窗口在 30 秒没有操作时自动开始使用，下方有倒计时；动一下鼠标或键盘就重新计时。" },
  { title: "可以停止单个成员", text: "成员窗口顶部和右键菜单里多了“停止”，确认后只停它的任务，其他成员照常工作。" },
  { title: "大文件冲突能选了", text: "文件在别处被改过时，未保存的内容不超过 4 MB 都能选择保留哪一份，之前超过 1 MB 会失败。" },
  { title: "键盘操作更顺手", text: "对话里用方向键在消息间移动；终端里按 Ctrl+C 复制后会取消选中，再按一次就能中断命令。" },
  { title: "多选文件夹不中断", text: "一次添加多个文件夹时，打不开的那个不再挡住其他的，并会写明是哪一个、为什么。" },
];
