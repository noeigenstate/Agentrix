import { useEffect, useLayoutEffect } from 'react';
import type { Workspace } from '../../shared/types';
import { setUserAvatar } from '../../shared/UserAvatar';
import { applyMotion } from '../../shared/motion';
import { applyTheme } from '../../shared/themes';
import { setTerminalRenderer } from '../terminal/terminal-renderer';
import { terminalFontFamily } from '../terminal/terminal-font';

// Apply the workspace's appearance to the shared stylesheet and terminal defaults.
export function useWorkspaceAppearance(workspace: Workspace | null) {
  const settings = workspace?.settings, desktopGlass = workspace?.desktopGlass;
  useLayoutEffect(() => { setUserAvatar(settings?.userAvatar ?? ''); }, [settings?.userAvatar]);
  useEffect(() => { applyMotion(settings?.focusAnimation || 'smooth'); }, [settings?.focusAnimation]);
  useEffect(() => { applyTheme(settings?.theme); }, [settings?.theme]);
  // The page is opaque in every theme (themes.css); there is no glass or transparency setting. Main may still open a Windows 10
  // transparent window for an older saved desktop-glass choice, and that window needs the opaque colour cursors (styles.css).
  useEffect(() => {
    document.documentElement.dataset.desktopGlassCompatibility = String(!!desktopGlass?.compatibility && (!!desktopGlass?.active || !!desktopGlass?.failed));
  }, [desktopGlass?.compatibility, desktopGlass?.active, desktopGlass?.failed]);
  useEffect(() => { setTerminalRenderer(settings?.terminalRenderer || 'gpu'); }, [settings?.terminalRenderer]);
  useEffect(() => { document.documentElement.dataset.terminalWeight = String(settings?.terminalFontWeight || 400); }, [settings?.terminalFontWeight]);
  useEffect(() => {
    document.documentElement.dataset.terminalFontFamily = terminalFontFamily(settings?.terminalFontFamily, settings?.terminalCjkFontFamily);
  }, [settings?.terminalFontFamily, settings?.terminalCjkFontFamily]);
}
