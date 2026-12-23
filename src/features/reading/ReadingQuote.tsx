import { Quotes, X } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { plainExcerpt, type MessageQuote } from './message-quote';
import { markedWords, type TeamName } from './room-mentions.ts';
import { quotedSpeaker } from './quoted-speaker.ts';
import './reading-quote.css';

// The quoted message waiting above the composer, until the next message takes it or it is removed. The marks its words begin with are shown by the
// team's names (lead, members); the quote is sent as it was said.
export function QuoteChip({ quote, onRemove, lead, members }: { quote: MessageQuote; onRemove: () => void; lead?: string | null; members?: readonly TeamName[] }) {
  const line = markedWords(plainExcerpt(quote.excerpt), lead, members);
  return <div className="reading-quote" role="group" aria-label={t('引用的消息')}>
    <Quotes size={14} aria-hidden="true" />
    <b>{quotedSpeaker(quote.who, members, t)}</b>
    <span title={line}>{line}</span>
    <button type="button" className="icon-button" title={t('移除引用')} aria-label={t('移除引用')} onClick={onRemove}><X size={12} weight="bold" /></button>
  </div>;
}
