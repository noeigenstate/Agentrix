// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "找回以前的对话", text: "新开对话之后，也能从列表里打开这个项目以前的对话，接着往下说。Claude、Codex 和 Antigravity 都支持。", highlight: true },
  { title: "长对话不再缺一截", text: "Claude 和 Codex 的对话重启后往上翻，能一直看到第一条消息；很长的消息也会完整保留，复制不会少内容。" },
  { title: "从头读起", text: "还没读过的长回答会停在第一行；自动更新后，对话里会有一行说明已更新并接着做。" },
  { title: "Git 更可靠", text: "改名的文件显示为一项更改；路径很长、更改很多时也能查看；旧位置被占用时，还原会先停下，不会丢文件。" },
  { title: "文件更放心", text: "改名或删除没成功时，没保存的文字会回到编辑框；保存后，隐藏属性和访问权限保持不变。" },
  { title: "批量设置更准", text: "撤销批量修改不会再动你后来选的模型；保存会停下总指挥现在的回复时，窗口会先提醒。" },
];
