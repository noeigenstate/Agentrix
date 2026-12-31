import { Check, Info, X } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';
import { IconButton } from '../../shared/IconButton';
import { t } from '../../shared/i18n';
import type { FastMode } from '../../shared/types';
import './native-panel.css';

// The gentle note for a session that runs a slower tier than it asked for (the model's routingNotice), by the tier it runs: ultrafast that runs
// fast, or fast or ultrafast that runs normal. It is information, not an error.
export const fastFallbackText = (running: FastMode) => running === true
  ? t('当前模型或账号不支持极速模式，已自动按快速模式运行') : t('当前模型或账号不支持快速模式，已自动按普通模式运行');

// A notice above the composer: a short one lies over the conversation's end; one that stands until it is closed (standing) is a line of its own under it,
// so it covers no button. A sentence of main's comes as the source has it and is put into words here.
export function NativeToast({ text: given, standing = false, onDismiss, onShown }: { text: string; standing?: boolean; onDismiss?: () => void; onShown?: () => void }) {
  const node = useRef<HTMLDivElement>(null), text = t(given);
  useEffect(() => {
    if (!onShown || !node.current) return;
    let intersecting = false, reported = false;
    const reportShown = () => {
      if (reported || !intersecting || document.visibilityState !== 'visible') return;
      reported = true;
      onShown();
    };
    const observer = new IntersectionObserver(entries => {
      intersecting = (entries.at(-1)?.intersectionRatio ?? 0) > 0;
      reportShown();
    });
    observer.observe(node.current);
    document.addEventListener('visibilitychange', reportShown);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', reportShown);
    };
  }, [onShown]);
  if (standing) return <div ref={node} className="reading-attachments native-note" role="status"><Info size={16} /><span>{text}</span>
    {onDismiss && <IconButton label={t('关闭提示')} onClick={onDismiss}><X size={16} /></IconButton>}</div>;
  return <div ref={node} className={onDismiss ? 'native-toast native-toast-dismissible' : 'native-toast'} role="status">
    {onDismiss ? <Info size={16} /> : <Check size={16} weight="bold" />}{text}
    {onDismiss && <IconButton label={t('关闭提示')} onClick={onDismiss}><X size={16} /></IconButton>}
  </div>;
}
