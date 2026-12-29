// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "新标志", text: "软件换了新标志：两个相同的半环错开相扣。项目在等你时，托盘图标会多一个珊瑚色圆点。", highlight: true },
  { title: "切换时能发", text: "切换到另一个 CLI 的途中也能发消息。输入框上方会写明发给谁、用什么权限，等待时可以取回。", highlight: true },
  { title: "退回不缺图", text: "没发出的消息退回时，图片和收件人都在，重启软件后也一样。", highlight: true },
  { title: "额度看颜色", text: "额度条不到一半是绿色，到 50% 变黄，到 80% 变红。", highlight: true },
  { title: "图片不丢", text: "回答和成员汇报里提到的图片，没有预览时会留下文字链接，不再直接消失。" },
  { title: "分层图示", text: "讲分层结构时，回答里可以出现能拖动旋转的立体图。" },
  { title: "更省资源", text: "多个项目同时工作时，总览里的小卡片占用的处理器和内存更少。" },
];
