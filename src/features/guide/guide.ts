// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "没发出写原因", text: "消息没发出去时会直接写明原因和下一步，比如没有登录、服务超时或额度用完；成员启动失败也一样。", highlight: true },
  { title: "消息少退回", text: "Codex 刚答完、密钥正在更换或电脑正忙时，消息会先等一下再自动发出，不再退回给你。", highlight: true },
  { title: "退回的还在", text: "退回的消息在重启软件或开始新对话后还在，可以一条条取回。", highlight: true },
  { title: "停止不卡住", text: "在 Claude Code 两轮回答之间按停止，后面的消息不会再一直排着发不出去。" },
];
