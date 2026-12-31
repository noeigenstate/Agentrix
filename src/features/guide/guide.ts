// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "问题逐条列出来", text: "点标题栏的“问题”，所有项目里等你回答的问题和要你批准的命令会逐条列出，可以直接在那里回答。", highlight: true },
  { title: "答完一条少一条", text: "回答后只有这一条离开列表，其余的留着；重开软件也还在。" },
  { title: "一键回到原话", text: "每条问题都能跳回对话里提问的位置；不想回答的，点“不用回答”。" },
];
