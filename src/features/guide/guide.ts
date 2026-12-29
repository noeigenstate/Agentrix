// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "文件被改动也能放心保存", text: "编辑时文件在别处被修改或删除，会先问你保留哪一份。没选的那一份保留 30 天，可以在文件上方的列表里找回。", highlight: true },
  { title: "关闭前提醒未发送内容", text: "关闭对话或移除项目时，草稿、退回的和还在等待的消息会先列出来；什么都没有就直接关闭。" },
  { title: "直接解决合并冲突", text: "可以把文件标为已解决，或确认删除；还留有冲突标记时会先问你。子模块也有清楚的说明。" },
  { title: "终端里的文字不再错位", text: "长路径下改变窗口大小后，输入的内容不会再跑到路径中间；表情符号和印地语、泰语等文字也按正确宽度显示。" },
  { title: "看过的回复不再算未读", text: "对话就在眼前时，回复完成即算看过；窗口最小化或在别处时仍会提醒。" },
  { title: "对话里的四处修正", text: "连续提问的顺序不再错乱；按 ↑ 找回的消息会发给原来的成员；跨消息复制得到的就是选中的文字；一次可以粘贴多张图片。" },
  { title: "团队窗口更稳当", text: "恢复默认团队后可以撤销；导入的团队里有用不了的模型时会指出来，并可以换掉。" },
];
