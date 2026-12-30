// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "第一条消息就能带附件", text: "对话还没开始时，也能在输入框里添加图片、视频和文件，小卡片里也可以。对话开始后，它们会和第一条消息一起发出。", highlight: true },
  { title: "第一条消息不会丢", text: "对话正在启动时，如果软件更新、退出或重新加载，第一条消息会留在“未发送的消息”里，由你决定要不要再发。" },
  { title: "可能已送达会一直提醒", text: "可能已经送达的消息，退出软件后仍会保留，并继续提醒你，免得重复发送。" },
];
