import { useEffect, useId, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Minus, Square, X } from '@phosphor-icons/react';
import { BrandTile } from '../../shared/BrandMark';
import { IconButton } from '../../shared/IconButton';
import { t } from '../../shared/i18n';
import { quickDictation, useVoice } from '../voice/voice-input';
import { guardPage } from './cover-guard.ts';
import { useTopWindow } from './top-window.ts';
import './update-cover.css';

// A typed draft goes to main once typing has paused this long, and after one more pause when a key came meanwhile (PAUSE in native-session/draft-keep.ts).
const DRAFT_PAUSE = 400;

// A manual popover lies over everything. It is no dialog: main takes an open one for something the owner still has to answer.
export function Shade() {
  const root = useRef<HTMLDivElement>(null), words = useId();
  useLayoutEffect(() => { root.current!.showPopover(); return guardPage(root.current!); }, []);
  return <div ref={root} popover="manual" tabIndex={-1} className="update-cover" role="region" aria-labelledby={words}>
    <div className="window-actions">
      <IconButton label={t('最小化')} onClick={() => window.agentrix.minimize()}><Minus size={16} /></IconButton>
      <IconButton label={t('最大化或还原')} onClick={() => window.agentrix.maximize()}><Square size={12} /></IconButton>
      <IconButton label={t('关闭窗口')} className="window-close" onClick={() => window.agentrix.close()}><X size={16} /></IconButton>
    </div>
    <BrandTile className="update-cover-icon" />
    <p id={words}>{t('正在安装更新，完成后 Kapelo 会自动重新打开。')}</p>
  </div>;
}

// Stands from main's word that the app restarts until it takes it back, one for each time. Main hears once that nothing more comes from the page: the cover
// has the focus, dictation has ended with its words in their box, and the drafts are with main.
export function UpdateCover() {
  const place = useTopWindow(), confirmed = useRef(false);
  const recording = useVoice(voice => voice.recording), speaking = useVoice(voice => !!(voice.recording || voice.busy));
  useEffect(() => { if (recording) void quickDictation(() => {}); }, [recording]);
  useEffect(() => {
    if (speaking || confirmed.current) return;
    // Two waits, as a draft's: each began after the draft's own, so it also ends after it in a window whose timers run slow.
    const confirm = () => { confirmed.current = true; void window.agentrix.confirmRestartCover().catch(() => {}); };
    let timer = setTimeout(() => { timer = setTimeout(confirm, DRAFT_PAUSE); }, DRAFT_PAUSE);
    return () => clearTimeout(timer);
  }, [speaking]);
  return createPortal(<Shade />, place);
}
