import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const katexFont = /[/\\]katex[/\\]dist[/\\]fonts[/\\][^/\\]+\.woff2$/;
const katexStyles = /[/\\]katex[/\\]dist[/\\]katex\.min\.css$/;
const legacyFontSources = /(url\([^)]*\.woff2\)\s*format\("woff2"\))(?:,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\("[^"]*"\))+/g;
// Each Phosphor icon holds six drawings, one a weight, and all are built as the page starts. The app draws none in these two
// (tests/res-idle.test.cjs), which are over a third of the icons' code.
const iconDrawings = /@phosphor-icons[/\\]react[/\\]dist[/\\]defs[/\\]/;
const unusedWeights = /\n  \[\n    "(?:duotone|thin)",[\s\S]*?\n  \],?/g;

export default defineConfig(({ command }) => ({
  plugins: [react(), {
    name: 'local-dev-csp',
    transformIndexHtml: {
      order: 'pre',
      handler(html) { return command === 'serve' ? html.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'") : html; },
    },
  }, {
    name: 'katex-woff2-only',
    enforce: 'pre',
    transform(css, id) {
      if (katexStyles.test(id)) return css.replace(legacyFontSources, '$1');
    },
  }, {
    name: 'icon-weights',
    enforce: 'pre',
    transform(code, id) {
      if (iconDrawings.test(id)) return { code: code.replace(unusedWeights, ''), map: null };
    },
  }],
  base: './',
  // The dependency scan would otherwise glob every .html under the project, including test profiles in
  // .test-output and the promo video's compositions, and dev startup slowed as those folders grew.
  optimizeDeps: { entries: ['index.html', 'dashboard.html', 'lab.html'] },
  server: { host: '127.0.0.1', port: 5178, strictPort: true, watch: { ignored: ['**/.test-output/**', '**/release/**', '**/promo-video/**'] } },
  // Three pages: the app, the dashboard window (agentrix://app/dashboard.html) and the Virtual Lab window (agentrix://app/lab.html); they share the chunks they have in common.
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 750,
    assetsInlineLimit(filePath) { if (katexFont.test(filePath)) return false; },
    rollupOptions: {
      input: { main: 'index.html', dashboard: 'dashboard.html', lab: 'lab.html' },
      // KaTeX's fonts in a sheet of their own: a window that crosses a width of the app's @media rules rebuilds the sheet that holds them, and a rebuilt
      // sheet with @font-face rules lays out every text of the page again (70 to 110 ms with one long conversation).
      output: { manualChunks: id => katexStyles.test(id) ? 'katex-styles' : undefined },
    },
  },
}));
