import { memo, useEffect, useState } from 'react';
import { CaretRight } from '@phosphor-icons/react';
import type { ProjectTerminal, SeatsInfo } from '../../shared/types';
import { currentLanguage, t } from '../../shared/i18n';
import { usageLevel } from '../../shared/usage-level.ts';
import { wakeAt } from '../../shared/useNow.ts';
import { brandIconOf } from './AgentBrandIcon.ts';
import { fullestWindows, modelsInUse, type Fullest, type Installations, type UsageRead } from './ApiUsage';
import { useKept } from './TeamWork';

// The right column's last line: how full each account is, by its fullest window. Where the names have no room (team-work.css) their marks stand for them, and the
// names are still read aloud and in the tooltip. A click opens the settings at the usage.

type FootProps = { accounts: readonly Fullest[]; open: boolean; onOpen: (button: HTMLElement) => void; language: string };
const FootLine = memo(function FootLine({ accounts, open, onOpen }: FootProps) {
  return <button type="button" className="team-foot" aria-haspopup="dialog" aria-expanded={open} title={accounts.flatMap(({ windows }) => windows).join('\n') || undefined}
    onClick={event => onOpen(event.currentTarget)}>
    <span>{t('已用')}</span>
    <span className="team-foot-accounts" data-accounts={accounts.length}>{accounts.length ? accounts.map(({ agent, name, percent }) => {
      const Brand = brandIconOf(agent);
      return <span key={agent}><Brand size={14} /><span className="team-foot-name">{name}</span> <b data-level={usageLevel(percent)}>{percent}%</b></span>;
    }) : t('未知')}</span>
    <CaretRight size={14} aria-hidden="true" /></button>;
});

export function UsageFoot({ read, terminal, terminals, info, installations, open, onOpen }: {
  read: UsageRead; terminal: ProjectTerminal; terminals: readonly ProjectTerminal[]; info: SeatsInfo | null; installations?: Installations | null;
} & Pick<FootProps, 'open' | 'onOpen'>) {
  const { accounts, reset } = fullestWindows({ usage: read.usage, terminal, installations, models: modelsInUse(terminals, info), now: Date.now() });
  // A window that starts over empties without any new reading.
  const [woken, wake] = useState(0);
  useEffect(() => wakeAt(reset, () => wake(count => count + 1)), [reset, woken]);
  return <FootLine accounts={useKept(accounts)} open={open} onOpen={onOpen} language={currentLanguage()} />;
}
