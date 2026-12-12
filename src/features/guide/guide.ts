// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "并行分工更快", text: "同一轮分派的多个角色立刻同时开工，共享的背景说明自动复用缓存，多路协作耗时明显缩短。", highlight: true },
  { title: "角色少走弯路", text: "角色开工时自动带上项目概况，有依赖的任务分工和收尾也更顺，减少重复排查。", highlight: true },
  { title: "启动开销更低", text: "Codex 的环境检查结果会被记住，多余的环境变量也不再带进角色，角色启动更快，长命令也不会被误拒。", highlight: true },
  { title: "异常兜底更稳", text: "角色启动失败或重启时被中断，会自动收尾并及时提醒总指挥，不再漏报或重复汇报。", highlight: true },
  { title: "角色只听总指挥", text: "角色之间不再私下商量，统一由总指挥分派、按单执行，不做多余设计；遇到阻塞立刻交总指挥裁决。", highlight: true },
];
