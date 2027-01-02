// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "草稿不会误发", text: "消息写到一半去删除或重命名文件，键盘会留在文件列表，按 Enter 不会再把草稿发出去。", highlight: true },
  { title: "停止后马上能输入", text: "换总指挥时也能停止等待。停止后输入框立刻可用，没发出的消息都还在，并写明原本发给谁。", highlight: true },
  { title: "成员步骤不丢失", text: "项目记录被占用时，成员的步骤和结果会先保留，稍后补上。" },
  { title: "关闭前看清修改", text: "多个项目有未保存的团队修改时，关闭前会列出全部项目名。" },
  { title: "窄窗口更好用", text: "文件名不再消失，其他项目的待批准也一直看得到；团队设置不再挡住发送按钮。" },
  { title: "标题保留原样", text: "user_id、2*3*4 这样的内容在任务标题里不再缺符号。" },
];
