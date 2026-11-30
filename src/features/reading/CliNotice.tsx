import { Plus, TerminalWindow } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';

// What only the command line can settle, in one plain sentence over the conversation, with the ways to it: this
// conversation's live terminal in its popup, and a terminal of the owner's own beside it. Nothing is typed for the owner.
export function CliNotice({ text, onOpenTerminal, onNewTerminal }: { text: string; onOpenTerminal?: () => void; onNewTerminal?: () => void }) {
  return <div className="reading-cli-notice" role="status">
    <span>{text}</span>
    <div className="reading-notice-actions">
      {onOpenTerminal && <button type="button" className="button small" onClick={onOpenTerminal}><TerminalWindow size={14} />{t('打开终端小窗')}</button>}
      {onNewTerminal && <button type="button" className="button small" onClick={onNewTerminal}><Plus size={14} />{t('新建终端')}</button>}
    </div>
  </div>;
}

type NoticeFacts = { live: boolean; unsupported: boolean; signingIn: boolean; atShell: boolean };
// The sentence for a CLI that needs the command line: a version whose screen cannot be read, a sign-in, or a CLI that
// has gone back to the shell. null while the reading view can do the work itself.
export function cliNoticeText(agent: string, { live, unsupported, signingIn, atShell }: NoticeFacts) {
  if (live && unsupported) return t('Agentrix 读不懂这个版本的 {agent} 的屏幕（可能版本过低），这里的消息框暂时不能用。请在终端小窗里直接操作，或新建一个终端；升级 {agent} 后会恢复。', { agent });
  if (live && signingIn) return t('{agent} 需要先登录，这里的消息框暂时不能用。请在终端小窗里按提示完成登录，或新建一个终端去登录。', { agent });
  if (!live && atShell) return t('{agent} 已经退出，这个终端回到了命令行。可以在终端小窗里重新启动它，或新建一个终端。', { agent });
  return null;
}
