// The frame of a project in use (workbench.css, files.css: round panels, their edges and lift) is drawn by shaders the overview never needs. Chromium compiles
// them as they are first drawn, again after each start, and that held a frame of the first project's flight for some 70 ms. Once the settings are in and the
// window is idle, the same frame is drawn once, too faint to see, and taken away again.
let warmed = false;
export function warmProjectFrame() {
  if (warmed || typeof requestIdleCallback !== 'function') return;
  warmed = true;
  requestIdleCallback(() => {
    if (document.querySelector('.app-shell.focus-mode')) return;
    const box = (name: string, ...inside: HTMLElement[]) => { const node = document.createElement('div'); node.className = name; node.append(...inside); return node; };
    const frame = box('focus-mode frame-warmup', box('workspace-layout', box('focus-sidebar'), box('main-workspace')));
    frame.setAttribute('aria-hidden', 'true');
    document.body.append(frame);
    // Drawn in the coming frame; the idle moment after the next one finds it done.
    requestAnimationFrame(() => requestAnimationFrame(() => requestIdleCallback(() => frame.remove())));
  });
}
