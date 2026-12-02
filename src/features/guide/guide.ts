// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "成员窗口", text: "点左侧的团队成员，或点对话里的角色名和正在运行的那一行，会弹出一个窗口，直接看到它在做的任务、进行到哪一步和实时步骤；成员列表的计时从派出那一刻连续走，不再显示离谱的数字。", highlight: true },
  { title: "汇报进对话", text: "角色做完后以自己的名义在对话里发一条更精简的汇报并 @总指挥，它的汇报、提问和回答都能引用；运行中只留一行状态，翻看旧对话不再变慢。" },
  { title: "先说话再派活", text: "对话里先显示总指挥的回答，派给角色的任务跟在后面，前后顺序一眼就清楚。" },
  { title: "快速模式省心", text: "Codex 的快速模式按所选模型能不能用自动开关，中途改开关马上生效，模型或账号不支持时会自动换回普通模式并提醒你。" },
  { title: "对话都能接回", text: "重新打开后接回 Antigravity 或 Codex 的旧对话时会一直等它加载完，不再很快判定接不上；真的启动或接回失败时，窗格回到能直接打字的对话界面，说明原因并可以重试。", highlight: true },
  { title: "终端不离底部", text: "终端被对话页盖住、变矮后不会再被滚离最底部，重新打开时能直接看到最新输出和输入框。" },
  { title: "派活更稳", text: "给角色派的活涉及的范围很宽时，不再把所有说明都塞进任务书导致塞爆；角色还没开工就退出时，会带回真正的原因。" },
  { title: "被拒不算失败", text: "角色读取项目外的文件不再被拦；正常做完的任务不会因为中途一次被拒而显示成失败，真的没做完才说明原因。" },
  { title: "通知只来一次", text: "角色做完的通知只送给总指挥一次，并显示为系统通知，不再显示成你发的消息，也不再反复出现。" },
  { title: "更新前先问", text: "有角色在做任务或助手正在回答时点「重启并安装更新」，会先说明会打断什么，由你决定现在更新还是稍后。" },
  { title: "界面更顺滑", text: "打字、接收回答和展开收起项目时只重画变化的部分，被对话遮住的终端不再绘制。" },
];
