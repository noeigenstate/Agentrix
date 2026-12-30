// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "长对话刷新后还在", text: "一个对话超过约一千条消息后，刷新窗口不再变成空白，会直接显示最新的内容。", highlight: true },
  { title: "撤销只管你在写的", text: "焦点在文件树或按钮上时按 Ctrl+Z，不会再改动编辑器里的文字。" },
  { title: "图片也能还原", text: "在 Git 视图里可以保留、取消暂存或还原图片等二进制文件；新文件还原时进回收站。" },
  { title: "冲突按钮更可靠", text: "合并冲突的一键按钮只在两边分得清时出现；分不清时会说明原因，请手动修改。" },
  { title: "改名后仍可恢复", text: "文件或文件夹改名后，之前保留的版本仍能找到；一次保存最多 4 MB。" },
  { title: "保存不改文件归属", text: "在服务器上保存文件后，文件仍属于原来的用户和组。" },
  { title: "停止就是停止", text: "点停止后，成员的结果会等到你下一条消息再交给总指挥，不会让它自己又开始。" },
  { title: "提示说得更明白", text: "消息或文件操作没成功时，会用日常的话说明原因和下一步。" },
];
