// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "成员窗口", text: "点左侧的团队成员，或点对话里的角色名和正在运行的那一行，会弹出一个窗口，直接看到它在做的任务、进行到哪一步、几项关键数字和实时步骤；原来右侧分出来的子 agent 窗格去掉了。", group: "new", highlight: true },
  { title: "汇报进对话", text: "角色做完后会以自己的名义在对话里发一条汇报，也能被引用；运行中只留一行简单的状态，翻看旧对话不再变慢。", group: "new" },
  { title: "终端不离底部", text: "终端被对话页盖住、变矮后不会再被滚离最底部，重新打开时能直接看到最新输出和输入框。", group: "new" },
  { title: "派活更稳", text: "给角色派的活涉及的范围很宽时，不再把所有说明都塞进任务书导致塞爆；角色还没开工就退出时，会带回真正的原因。", group: "new" },
  { title: "对话都能接回", text: "重新打开后接回 Antigravity 或 Codex 的旧对话时，只要它还在加载就一直等下去，不会再因为等了 8 秒就判定接不上、只能开新对话。", highlight: true },
  { title: "失败不再卡死", text: "助手没能启动或接回对话时，窗格回到可以直接打字的对话界面，用一句话说明原因并可以重试，不再锁住输入框。" },
  { title: "通知只来一次", text: "角色做完的通知只送给总指挥一次，并显示为系统通知，不再显示成你发的消息，也不再反复出现。" },
  { title: "被拒不等于失败", text: "角色读取项目外的文件不再被拦；正常做完的任务不会因为中途一次被拒而显示成失败，真的没做完才说明原因。" },
  { title: "更新前先问一句", text: "有角色在做任务或助手正在回答时点「重启并安装更新」，会先说明会打断什么，由你决定现在更新还是稍后。" },
  { title: "角色的话可以引用", text: "角色的汇报、提问和回答可以像总指挥的回答一样引用，引用里写着是谁说的。" },
  { title: "成员状态跟得上", text: "成员列表显示这位成员最要紧的那个任务，计时从派出那一刻连续走；没有可信的时间时不再显示离谱的数字。" },
  { title: "少做无用的重画", text: "打字、接收回答和展开收起项目时只重画变化的部分，被对话遮住的终端不再绘制。" },
];
