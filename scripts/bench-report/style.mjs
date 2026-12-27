// The report's look: the app's dark tokens and type, one column, a phone layout under 900px where tables become stacked rows.
export const STYLE = `
:root { color-scheme: dark; --app: #101010; --panel: #181818; --line: #2b2b2b; --text: #f2f2f2; --soft: #b5b5b5; --faint: #999; --warning: #d8ae67; --success: #70bfa4;
  --font: 'Segoe UI Variable Text', 'Segoe UI', -apple-system, 'Microsoft YaHei UI', 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans CJK SC', sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--app); color: var(--soft); font: 400 14px/1.7 var(--font); font-variant-numeric: tabular-nums; }
main { max-width: 1168px; margin: 0 auto; padding: 48px 24px 80px; }
h1, h2, h3, p, ul, dl, dd, figure { margin: 0; }
h1, h2, h3 { color: var(--text); font-weight: 600; line-height: 1.35; text-wrap: balance; }
h1 { font-size: 30px; } h2 { font-size: 22px; } h3 { font-size: 16px; }
header p { margin-top: 8px; }
section { display: flow-root; margin-top: 56px; }
section > h2 ~ h2 { margin-top: 48px; }
section > p { max-width: 72ch; margin-top: 8px; }
section > h3 { margin-top: 32px; }
.lead { color: var(--text); font-size: 20px; line-height: 1.6; max-width: 46em; margin-top: 16px; }
.points { margin-top: 12px; padding-left: 20px; max-width: 72ch; } .points li { margin-top: 4px; }
.caution { color: var(--warning); } .clean { color: var(--success); } .none { color: var(--faint); } .small { font-size: 13px; color: var(--faint); }
.sample { display: inline-block; padding: 4px 12px; border-radius: 12px; background: #33291a; color: var(--warning); }
dl { margin-top: 16px; } dl div { display: grid; grid-template-columns: 136px 1fr; gap: 16px; padding: 8px 0; border-top: 1px solid var(--line); } dt { color: var(--faint); } dd { color: var(--text); overflow-wrap: anywhere; }
figure { margin-top: 24px; padding: 24px; border-radius: 16px; background: var(--panel); }
figure svg { display: block; width: 100%; height: auto; margin-top: 16px; font-family: var(--font); }
figcaption { margin-top: 16px; max-width: 76ch; }
.phone { display: none; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 8px; padding: 0; list-style: none; font-size: 13px; }
.legend li { display: flex; align-items: center; gap: 6px; } .legend i { width: 10px; height: 10px; border-radius: 3px; }
table { width: 100%; margin-top: 16px; border-collapse: collapse; font-size: 13px; }
th, td { padding: 8px 16px 8px 0; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { color: var(--faint); font-weight: 400; } td { color: var(--text); }
@media (max-width: 900px) {
  main { padding: 24px 16px 48px; } h1 { font-size: 24px; } h2 { font-size: 20px; } section { margin-top: 40px; } .lead { font-size: 17px; }
  figure { padding: 16px; } .wide { display: none; } .phone { display: block; max-width: 520px; }
  dl div { grid-template-columns: 1fr; gap: 0; }
  table, tbody, tr, td { display: block; } thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  tr { padding: 8px 0; border-bottom: 1px solid var(--line); } td { display: grid; grid-template-columns: 9em 1fr; gap: 12px; padding: 2px 0; border: 0; } td::before { content: attr(data-label); color: var(--faint); }
}
`;
