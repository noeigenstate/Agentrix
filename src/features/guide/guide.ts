// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "还原只动这一处", text: "在 Git 视图里保留、取消或还原一处改动，现在只会动你点的那一处。以前遇到两段一样的内容，可能改到另一段；有些文件整份的换行也会被改写。", highlight: true },
  { title: "找回整条消息", text: "按 ↑ 取回以前的消息时，引用、文件、图片和视频也一起回来。你正在写的内容会完整留着。" },
  { title: "两个岗位更好找", text: "「团队与模型」里一直能看到「两个岗位」开关，打开时会一并打开指挥家模式。新项目第一次打开它，不再白白用掉一轮对话。" },
  { title: "成员在做什么", text: "研究员单独派出的成员，现在在对话里有一行状态。成员有一步等确认时也会直说，不再显示已完成。" },
  { title: "窄窗口和键盘", text: "窄窗口里项目菜单不再消失，按 Esc 或点旁边就能收起右栏。在编辑框里先按 Esc 再按 Tab 可以离开。" },
];
