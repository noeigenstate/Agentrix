import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Project } from '../../shared/types';
import { shortcut } from '../shortcuts/shortcuts';
import { t } from '../../shared/i18n';
import { isMac } from '../../shared/platform';
import { observeBounds, type Bounds } from '../../shared/observeBounds';
import { cliNames } from '../../shared/cli-names';
type Step = {
  id: string; title: string; body: string[];
  // The part of the window this step is about; everything else is dimmed and cannot be used.
  target: () => Element | null;
  // The list the target has open above it, usable with it.
  list?: () => HTMLElement | null;
  // Whether the target itself can be used (type in the conversation, click the button) or is only pointed at.
  interactive: boolean;
  // The step moves on by itself once the user has done what it asks.
  done?: () => boolean;
};

const visible = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].find(element => element.getClientRects().length) || null;

// The / or @ list, by the message box's own word for the one it has open: another card's draft may have one too.
function openList() {
  const id = visible('.project-panel .reading-composer textarea')?.getAttribute('aria-controls');
  return id ? document.getElementById(id) : null;
}
// Where a list begins: as laid out, whatever its entrance animation draws, and inside the pane, which clips a list taller than itself.
// A list with no such parent or outside a pane (either can go while the list closes) begins where it is drawn.
function listTop(list: HTMLElement, pad: number) {
  const parent = list.offsetParent, pane = list.closest('.terminal-split-body');
  if (!parent || !pane) return list.getBoundingClientRect().top;
  return Math.max(parent.getBoundingClientRect().top + parent.clientTop + list.offsetTop, pane.getBoundingClientRect().top + pad);
}

// What the last step says about the app menu: the logo menu on Windows and Linux; on macOS the menu bar, with the page buttons after the traffic lights.
// The native buttons read 总览 / 工作台, as the page's own nav does.
function settingsText() {
  const agents = cliNames('and');
  if (!isMac) return t('标志和标题是应用菜单：新建项目、返回项目、全屏、数据看板，以及设置（外观、快捷键、{agents} 的安装与更新，还能再看一遍这个教程）。', { agents });
  return t('功能在屏幕顶部的菜单栏：Kapelo 菜单里有新建项目、数据看板和设置（外观、快捷键、{agents} 的安装与更新，还能再看一遍这个教程）；总览和工作台在窗口左上角红绿灯之后，全屏时把鼠标移到屏幕顶端，它们随系统标题条出现。', { agents });
}

// What Tab reaches in the target: its controls in sight. A conversation's links scrolled out of it are passed over, as in a small card (card-tab.ts).
const STOPS = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex], [contenteditable="true"]';
function tabStops(area: Element) {
  const view = area.getBoundingClientRect();
  return [...area.matches(STOPS) ? [area as HTMLElement] : [], ...area.querySelectorAll<HTMLElement>(STOPS)].filter(item => {
    const box = item.getBoundingClientRect();
    return item.tabIndex >= 0 && item.checkVisibility({ visibilityProperty: true }) && box.bottom > view.top && box.top < view.bottom;
  });
}
// Tab goes round the bubble's buttons and the target's controls; from anywhere else it comes back to the main button.
// False leaves the key to the page: between two controls of the target, in a terminal, and in a message box whose list takes Tab.
function moveTab(event: KeyboardEvent, bubble: HTMLElement, main: HTMLElement, area: Element | null) {
  const from = document.activeElement as HTMLElement | null;
  if (event.isComposing || area?.contains(from) && from?.closest('.xterm, textarea[aria-controls]')) return false;
  const inside = area ? tabStops(area) : [], stops = [...bubble.querySelectorAll<HTMLElement>('button'), ...inside];
  const at = from ? stops.indexOf(from) : -1;
  const to = at < 0 ? main : stops[(at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length];
  if (from && inside.includes(from) && inside.includes(to)) return false;
  to.focus();
  return true;
}

// The lead runs in a terminal (Claude Code by subscription) or without one (Codex, Antigravity, Claude by API).
const leadStarted = (project?: Project) => !!project && (project.cliActive || project.terminals.some(item => !!item.nativeRuntimeSessionId));

// The tutorial happens in the window itself: one step at a time, a bubble points at the place to act,
// that place stays usable and the rest of the window is blocked until the step is done or skipped.
// withAdd: the tutorial began with an empty workspace, so it starts by adding a project (and keeps that
// step in its count after a project exists).
export function GuideTour({ projects, focusedId, withAdd, onClose }: { projects: Project[]; focusedId: string | null; withAdd: boolean; onClose: () => void }) {
  const project = projects.find(item => item.id === focusedId) || projects[0];
  const [hasTarget, setHasTarget] = useState(false);
  const steps: Step[] = [
    ...(withAdd ? [{
      id: 'add', title: t('添加项目'), interactive: true,
      body: [t('点击这里，选择你的项目文件夹（可以多选）。每个文件夹是一张项目卡片，打开就进入这个项目的群聊。'), t('之后按 {key} 可以继续添加，也支持 SSH 远程项目。', { key: shortcut('addProject') })],
      target: () => visible('.empty-workspace .button.primary'), done: () => projects.length > 0,
    }] : []),
    {
      id: 'start', title: t('启动总指挥'), interactive: true,
      body: [t('在输入框发出第一条消息，总指挥就会启动，用的是「团队与模型」里为它选定的 CLI 和模型（{agents} 都可以）；这个文件夹有对话时接着上次继续。', { agents: cliNames() }),
        t('还没有安装？稍后可在设置的「编码助手」里查看和安装。')],
      target: () => visible('.project-panel .panel-terminal-area'), done: () => leadStarted(project),
    },
    {
      id: 'prompt', title: t('下达指令'), interactive: true,
      body: [t('直接写下要做的事，按回车发送；按 {key} 可以用说的。', { key: shortcut('voice') }), t('全部做完后，卡片亮起呼吸光，你不必盯着。')],
      // The message box alone, so the bubble stands by it; a pane with no box (the owner's shell) is pointed at without the activity pane beside it.
      target: () => visible('.project-panel .reading-composer') || visible('.project-panel .panel-terminal-area'), list: openList,
      done: () => leadStarted(project) && project?.codexActivity === 'working',
    },
    {
      id: 'expand', title: t('展开项目'), interactive: true,
      body: [t('点击标题栏展开这个项目：中间是项目群聊，你、总指挥和团队成员都在这里说话；在消息里输入 @ 选成员，就能把活直接派给它。'),
        t('左栏的 Agent 页签列出总指挥和成员在做什么，文件和 Git 页签可以预览文件、逐块保留或还原改动。'), t('按 {key} 返回总览。', { key: shortcut('overview') })],
      target: () => visible('.project-panel .panel-header'), done: () => !!focusedId,
    },
    {
      id: 'team', title: t('团队与模型'), interactive: false,
      // The button is there only while a project is open on its Agent tab.
      body: [hasTarget ? t('在这里给总指挥和每个角色选 CLI 和模型，{agents} 可以混用。', { agents: cliNames('and') })
        : t('打开一个项目后，在左栏 Agent 页签里点「团队与模型」，为总指挥和每个角色选 CLI 和模型，{agents} 可以混用。', { agents: cliNames('and') }),
        t('打开「指挥家模式」后，总指挥只做规划，把任务派给团队里的角色；关闭时它自己完成所有任务。')],
      target: () => visible('.team-config'),
    },
    {
      id: 'settings', title: t('设置与更多'), interactive: false,
      body: [settingsText(), t('按 {key} 添加更多项目。', { key: shortcut('addProject') })],
      target: () => isMac ? null : visible('.titlebar-brand'),
    },
  ];
  const [index, setIndex] = useState(0);
  const step = steps[Math.min(index, steps.length - 1)], last = index >= steps.length - 1;
  const [paused, setPaused] = useState(false);
  const bubble = useRef<HTMLDivElement>(null), ring = useRef<HTMLDivElement>(null), main = useRef<HTMLButtonElement>(null);
  const shades = useRef<(HTMLDivElement | null)[]>([]);
  const next = () => { if (last) onClose(); else setIndex(value => value + 1); };

  // Follow a moving target at display refresh without rendering or remeasuring the text on each frame.
  // A dialog the step opened (the folder picker, SSH sign-in) takes over until it closes.
  const stepRef = useRef(step); stepRef.current = step;
  useLayoutEffect(() => {
    const node = bubble.current;
    if (!node) return;
    let rect: Bounds | null = null, bubbleHeight = node.offsetHeight;
    let wasPaused: boolean | undefined, hadTarget: boolean | undefined;
    const position = () => {
      const width = window.innerWidth, height = window.innerHeight, pad = 6, bubbleWidth = 340;
      const hole = rect && {
        top: Math.max(0, Math.round(rect.top) - pad), left: Math.max(0, Math.round(rect.left) - pad),
        right: Math.min(width, Math.round(rect.left) + Math.round(rect.width) + pad),
        bottom: Math.min(height, Math.round(rect.top) + Math.round(rect.height) + pad),
      };
      let top = height / 2 - bubbleHeight / 2, left = width / 2 - bubbleWidth / 2, arrow = '';
      if (hole) {
        // Large targets keep the bubble inside their upper right corner; small targets point from below/above.
        const large = hole.bottom - hole.top > height * .45, list = stepRef.current.list?.();
        if (list) hole.top = Math.min(hole.top, Math.round(listTop(list, pad)) - pad);
        left = Math.min(Math.max(12, large ? hole.right - bubbleWidth - 18 : (hole.left + hole.right) / 2 - bubbleWidth / 2), width - bubbleWidth - 12);
        if (large) top = Math.min(hole.top + 62, height - bubbleHeight - 12);
        else if (hole.bottom + 14 + bubbleHeight <= height) { top = hole.bottom + 14; arrow = 'tour-arrow-up'; }
        else { top = Math.max(12, hole.top - 14 - bubbleHeight); arrow = 'tour-arrow-down'; }
        const boxes = [[0, 0, width, hole.top], [0, hole.top, hole.left, hole.bottom - hole.top],
          [hole.right, hole.top, width - hole.right, hole.bottom - hole.top], [0, hole.bottom, width, height - hole.bottom],
          [hole.left, hole.top, hole.right - hole.left, hole.bottom - hole.top]];
        // Each box is laid out at its real size. A 1px box stretched to it is first rounded to whole screen pixels: at 150% it shaded a third too much.
        for (const [index, element] of [...shades.current, ring.current].entries()) {
          const [left, top, width, height] = boxes[index].map(value => `${value}px`);
          if (element) Object.assign(element.style, { left, top, width, height });
        }
      }
      node.style.transform = `translate3d(${left}px, ${top}px, 0)`;
      node.style.setProperty('--tour-arrow', `${hole ? Math.min(Math.max(20, (hole.left + hole.right) / 2 - left), bubbleWidth - 20) : 0}px`);
      node.classList.toggle('tour-arrow-up', arrow === 'tour-arrow-up'); node.classList.toggle('tour-arrow-down', arrow === 'tour-arrow-down');
    };
    const stop = observeBounds(() => {
      const nowPaused = !!document.querySelector('dialog[open]');
      if (wasPaused !== nowPaused) { wasPaused = nowPaused; setPaused(nowPaused); }
      return stepRef.current.target();
    }, box => {
      rect = box; position();
      if (hadTarget !== !!box) { hadTarget = !!box; setHasTarget(!!box); }
    });
    const stopList = stepRef.current.list && observeBounds(stepRef.current.list, position);
    const resize = new ResizeObserver(() => { bubbleHeight = node.offsetHeight; position(); });
    resize.observe(node);
    return () => { stop(); stopList?.(); resize.disconnect(); };
  }, [index]);
  // What the step asks for has happened: move on.
  const done = step.done?.() === true;
  useEffect(() => { if (done) { const timer = setTimeout(next, 500); return () => clearTimeout(timer); } }, [done, index]);
  // Leaving hands the focus back to where it was, unless it has gone on to something in the window.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    return () => { if (document.activeElement === document.body) opener?.focus({ preventScroll: true }); };
  }, []);
  // Each step begins on its main button. One that came by itself while the user is in its target (typing in the message box) leaves them there.
  useEffect(() => {
    if (paused || index && stepRef.current.interactive && stepRef.current.target()?.contains(document.activeElement)) return;
    main.current?.focus({ preventScroll: true });
  }, [index, paused]);
  // Keys reach only the step's target and the bubble; Escape leaves the tutorial.
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
      const target = event.target as Node | null, area = stepRef.current.interactive ? stepRef.current.target() : null;
      if (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey && bubble.current && main.current && moveTab(event, bubble.current, main.current, area)) {
        event.preventDefault(); event.stopPropagation(); return;
      }
      if (bubble.current?.contains(target) || area?.contains(target) || area?.closest('.project-panel')?.contains(target) && stepRef.current.id !== 'add') return;
      event.preventDefault(); event.stopPropagation();
    };
    window.addEventListener('keydown', keys, true);
    return () => window.removeEventListener('keydown', keys, true);
  }, [onClose]);

  return <div className="tour-layer" aria-live="polite" style={{ visibility: paused ? 'hidden' : undefined }}>
    {Array.from({ length: 4 }, (_, index) => <div key={index} ref={node => { shades.current[index] = node; }} className={hasTarget ? 'tour-shade' : undefined}
      style={{ display: hasTarget ? undefined : 'none' }} />)}
    <div ref={ring} className={`tour-ring ${step.interactive ? '' : 'tour-blocked'}`} style={{ display: hasTarget ? undefined : 'none' }} />
    {!hasTarget && <div className="tour-shade" style={{ inset: 0 }} />}
    <div className="tour-bubble" ref={bubble} role="dialog" aria-label={t('操作教程')} style={{ top: 0, left: 0, width: 340 }}>
      <span className="eyebrow">{t('操作教程')} · {Math.min(index, steps.length - 1) + 1} / {steps.length}</span>
      <h3>{step.title}</h3>
      {step.body.map(line => <p key={line}>{line}</p>)}
      <div className="tour-actions">
        <button type="button" className="text-button" onClick={onClose}>{t('跳过教程')}</button>
        <button type="button" className="button primary small" ref={main} onClick={next}>{last ? t('完成') : t('下一步')}</button>
      </div>
    </div>
  </div>;
}
