import { createElement, useId, useSyncExternalStore } from 'react';
import { currentTheme, subscribeTheme } from '../../shared/themes.ts';
import marks from '../../../assets/brands/official-marks.json' with { type: 'json' };
import colour from '../../assets/brands/antigravity-colour.json' with { type: 'json' };
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import { modelBrand } from '../../shared/speaker.ts';

// Official SVG paths, copied without redrawing. OpenAI, Claude and Antigravity source attribution lives with the assets.
// Keep this JSX-free so the source-only reading UI tests can import it through Node's TypeScript support.
type BrandIconProps = { size?: number };

export function CodexLogo({ size = 16 }: BrandIconProps = {}) {
  const theme = useSyncExternalStore(subscribeTheme, currentTheme, currentTheme);
  return createElement('svg', {
    className: 'agent-brand-icon agent-brand-codex', width: size, height: size,
    viewBox: marks.openai.viewBox, preserveAspectRatio: 'xMidYMid meet',
    // The reading node inherits secondary ink; retain the original white mark in mono.
    color: theme === 'light' ? '#24272d' : '#ffffff', fill: 'none', 'aria-hidden': true, focusable: false,
  }, createElement('path', { d: marks.openai.path, fill: 'currentColor' }));
}

export function ClaudeLogo({ size = 16 }: BrandIconProps = {}) {
  return createElement('svg', {
    className: 'agent-brand-icon agent-brand-claude', width: size, height: size,
    viewBox: marks.claude.viewBox, preserveAspectRatio: 'xMidYMid meet',
    fill: 'none', 'aria-hidden': true, focusable: false,
  }, createElement('path', { d: marks.claude.path, fill: marks.claude.fill }));
}

// Google Antigravity: the official colour icon (antigravity.google favicon), the same in every theme. Its outline is the
// press-asset path at 112/180 scale. Google Antigravity and its logo are trademarks of Google.
const agy = marks.antigravity;
// Its ten colour layers, each blurred by the favicon's own filter, rendered once to a bitmap over the mask's region
// (src/assets/brands/antigravity-colour.json). Drawn live, the blurs cost the GPU 160-180 ms the first time any of these icons showed.
const [colourX, colourY, colourWidth, colourHeight] = colour.region;

export function AntigravityLogo({ size = 16 }: BrandIconProps = {}) {
  // Ids per icon: with one shared id, the other icons' colours vanish when the icon that defines it unmounts or hides.
  const id = `agy${useId().replace(/[^\w-]/g, '')}`, mask = `${id}-mask`, [x, y, width, height] = agy.mask;
  return createElement('svg', {
    className: 'agent-brand-icon agent-brand-agy', width: size, height: size,
    viewBox: agy.viewBox, preserveAspectRatio: 'xMidYMid meet', fill: 'none', 'aria-hidden': true, focusable: false,
  },
  createElement('path', { d: agy.path, fill: agy.fill }),
  createElement('mask', { id: mask, style: { maskType: 'alpha' }, maskUnits: 'userSpaceOnUse', x, y, width, height },
    createElement('path', { d: agy.path, fill: 'black' })),
  createElement('image', { href: colour.href, x: colourX, y: colourY, width: colourWidth, height: colourHeight, preserveAspectRatio: 'none', mask: `url(#${mask})` }));
}

export const roleBrandIcons: Partial<Record<string, typeof AntigravityLogo>> = { agy: AntigravityLogo };
const marksByBrand = { anthropic: ClaudeLogo, openai: CodexLogo, antigravity: AntigravityLogo };
export const brandIconOf = (agent: string) => marksByBrand[adapterOf(agent)?.manifest.brand ?? 'openai'];
// A speaker's mark: the maker of the model that spoke (src/shared/speaker.ts), else the mark of the CLI that runs it.
export const speakerIconOf = (model: string | null | undefined, agent: string) => { const brand = modelBrand(model); return brand ? marksByBrand[brand] : brandIconOf(agent); };
