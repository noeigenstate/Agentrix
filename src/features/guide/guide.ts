// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "指定找谁", text: "同一个角色有几个成员同时在做事时，输入 @ 可以选发给哪一个，消息只会到选中的那一个。", highlight: true },
  { title: "不抢文件", text: "两个成员不会同时改同一个文件：后来的要等前一个做完，或换别的文件。", highlight: true },
  { title: "小卡片看结果", text: "成员的回答直接显示在小卡片上，没做成的成员会标出来，等你确认的一步也会写明。", highlight: true },
  { title: "检查自动算数", text: "测试角色查过的改动自动算已检查，不再重复提醒，“新实例”设置因此去掉。" },
  { title: "模型列表可滚动", text: "模型路由里模型多到放不下时，侧边列表可以用滚轮上下滑动。" },
  { title: "重启不误报", text: "重启后不再误说团队有变动；更新后第一次打开旧对话，会有一条普通的团队说明。" },
  { title: "能看改动历史", text: "只读成员现在可以查看 git 的历史、标签和暂存列表，不会再因此被判未完成。" },
];
