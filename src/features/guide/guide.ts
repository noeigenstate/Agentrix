// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "对话都能接回", text: "重新打开后接回 Antigravity 的旧对话时，只要它还在加载就一直等下去，不会再因为等了 8 秒就判定接不上、只能开新对话。", highlight: true },
  { title: "失败不再卡死", text: "助手没能启动或接回对话时，窗格回到可以直接打字的对话界面，用一句话说明原因并可以重试，不再锁住输入框。" },
];
