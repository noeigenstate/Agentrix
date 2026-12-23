import { useEffect, useLayoutEffect } from 'react';
import type { Workspace } from '../../shared/types';
import { setUserAvatar } from '../../shared/UserAvatar';
import { applyMotion } from '../../shared/motion';
import { applyTheme } from '../../shared/themes';
import { setTerminalRenderer, warmGpuRenderer } from '../terminal/terminal-renderer';
import { terminalFontFamily } from '../terminal/terminal-font';
import { warmProjectFrame } from './frame-warmup.ts';
import { followWindowSize, holdTurns } from '../../shared/held-turns.ts';

// Apply the workspace's appearance to the shared stylesheet and terminal defaults.
export function useWorkspaceAppearance(workspace: Workspace | null) {
  const settings = workspace?.settings, loaded = !!settings;
  useLayoutEffect(() => { setUserAvatar(settings?.userAvatar ?? ''); }, [settings?.userAvatar]);
  // The activity pane shown or hidden gives the conversation another width: as the setting changes, only the turns in sight are laid out in that frame, the
  // others a few in each one after it.
  useLayoutEffect(() => () => {
    const shell = document.querySelector<HTMLElement>('.app-shell');
    if (shell) holdTurns(shell)();
  }, [settings?.activityPane]);
  // The shell shows once the settings are in.
  useLayoutEffect(() => {
    const shell = loaded && document.querySelector<HTMLElement>('.app-shell');
    if (shell) return followWindowSize(shell);
  }, [loaded]);
  useEffect(() => { applyMotion(settings?.focusAnimation || 'smooth'); }, [settings?.focusAnimation]);
  useEffect(() => { applyTheme(settings?.theme); }, [settings?.theme]);
  // The reading view's moving diagrams stay still with the compatible renderer: they read this attribute.
  useEffect(() => { setTerminalRenderer(settings?.terminalRenderer || 'gpu'); document.documentElement.dataset.renderer = settings?.terminalRenderer || 'gpu'; }, [settings?.terminalRenderer]);
  useEffect(() => { document.documentElement.dataset.terminalWeight = String(settings?.terminalFontWeight || 400); }, [settings?.terminalFontWeight]);
  useEffect(() => {
    document.documentElement.dataset.terminalFontFamily = terminalFontFamily(settings?.terminalFontFamily, settings?.terminalCjkFontFamily);
  }, [settings?.terminalFontFamily, settings?.terminalCjkFontFamily]);
  // With the settings in, the one-time starts while the window is idle: the GPU renderer's (terminal-renderer.ts) and the drawing of a project's frame.
  useEffect(() => { if (loaded) { warmGpuRenderer(); warmProjectFrame(); } }, [loaded]);
}
