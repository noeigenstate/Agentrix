// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "改动列得全", text: "用两个岗位时，点开做完的任务，也能看到工程经理自己改的文件，包括用命令改的和已经提交的。", highlight: true },
  { title: "不全会说明", text: "如果有改动可能没列出来，任务里会写明“这份清单可能不全”。" },
  { title: "一次两个任务", text: "工程经理一次处理两个任务时，改过的文件在两个任务里都能找到。" },
];
