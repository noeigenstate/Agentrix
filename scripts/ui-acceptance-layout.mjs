// Runs in the tested renderer. Compare painted text ranges and element rectangles in CSS pixels.
export function measureLayout(container, spec) {
  const checks = [], tolerance = 1;
  const add = (name, pass, detail) => checks.push({ name, pass, detail });
  const rect = el => el.getBoundingClientRect();
  const fits = (b, outer, x = true, y = true) => (!x || b.left >= outer.left - tolerance && b.right <= outer.right + tolerance)
    && (!y || b.top >= outer.top - tolerance && b.bottom <= outer.bottom + tolerance);
  const clippedBy = (el, b) => {
    if (!fits(b, { left: 0, top: 0, right: innerWidth, bottom: innerHeight })) return '窗口边缘';
    for (let p = el; p; p = p.parentElement) {
      const style = getComputedStyle(p), x = style.overflowX !== 'visible', y = style.overflowY !== 'visible';
      if (!x && !y) continue;
      const box = rect(p), left = box.left + p.clientLeft, top = box.top + p.clientTop;
      if (!fits(b, { left, top, right: left + p.clientWidth, bottom: top + p.clientHeight }, x, y)) return p.className || p.tagName;
    }
    return '';
  };
  const elements = [], viewport = rect(container);
  for (const field of spec.fields) {
    const el = field.selector ? container.querySelector(field.selector) : container;
    const b = el && rect(el);
    if (!b || !b.width || !b.height || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
      add(field.name + '可见', false, '元素缺失或不可见');
      continue;
    }
    elements.push({ ...field, el, b });
    const cut = clippedBy(el.parentElement, b);
    add(field.name + '完整可见', !cut && fits(b, viewport), cut ? '裁切处 ' + cut : fits(b, viewport) ? '' : '超出指定容器');
    if (field.text) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), range = document.createRange(), problems = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.textContent.trim()) continue;
        range.selectNodeContents(node);
        for (const fragment of range.getClientRects()) {
          const cut = clippedBy(node.parentElement, fragment);
          if (cut || !fits(fragment, b)) problems.push(node.textContent.trim() + ' / ' + (cut || '超出文字框'));
        }
      }
      add(field.name + '文字完整', problems.length === 0, [...new Set(problems)].join('、'));
    }
    if (field.button) {
      const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      add(field.name + '可点击', !el.matches(':disabled,[aria-disabled="true"]') && el.contains(top), el.textContent.trim());
    }
  }
  for (const [i, a] of elements.entries()) for (const b of elements.slice(i + 1)) {
    if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
    const w = Math.min(a.b.right, b.b.right) - Math.max(a.b.left, b.b.left);
    const h = Math.min(a.b.bottom, b.b.bottom) - Math.max(a.b.top, b.b.top);
    add(a.name + '与' + b.name + '互不重叠', w <= tolerance || h <= tolerance, w > tolerance && h > tolerance ? '重叠 ' + w.toFixed(1) + ' × ' + h.toFixed(1) : '');
  }
  if (spec.adjacent) {
    const icon = container.querySelector(spec.adjacent[0]), label = container.querySelector(spec.adjacent[1]);
    const range = document.createRange();
    if (label) range.selectNodeContents(label);
    const gap = icon && label ? range.getBoundingClientRect().left - rect(icon).right : Infinity;
    add('名字紧挨图标', gap >= -tolerance && gap <= 16, Number.isFinite(gap) ? '间距 ' + gap.toFixed(1) + ' 像素' : '缺少图标或名字');
  }
  return checks;
}
