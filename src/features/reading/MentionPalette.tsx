import { Clock, File, Folder, X } from '@phosphor-icons/react';
import { mentionHighlights } from './mention-tokens';
import { memberLabel } from './room-mentions.ts';
import type { MentionItem, useMentions } from './useMentions';
import type { RoomMember } from '../../shared/room-types.ts';
import { MARK_WORDS, memberMark, offlineWords } from '../../shared/member-state.ts';
import { resourceWords } from '../../shared/project-state.ts';
import { AgentMark } from './Timeline';
import { t } from '../../shared/i18n';
import './room-mentions.css';

// The team (each member marked and named the way it speaks in the conversation, with the one status mark the member list shows at its mark's
// corner: src/shared/member-state.ts); a project without a team lists its
// files instead, with a line while they are searched or when none matches.
export function MentionPalette({ mentions }: { mentions: ReturnType<typeof useMentions> }) {
  if (!mentions.open) return null;
  const status = mentions.searchesFiles && !mentions.files.length;
  return <div className="dropdown reading-commands" id={mentions.listId} role="listbox" aria-label={t('提及团队成员或文件')}>
    {mentions.items.map((item, index) => <MentionOption key={item.kind === 'file' ? item.file.path : `@${item.member.seat}`} item={item} index={index} mentions={mentions} />)}
    {status && <div className="reading-command reading-file" role="status"><span>{mentions.loading ? t('正在搜索文件…') : t('没有匹配的文件')}</span></div>}
  </div>;
}

function MentionOption({ item, index, mentions }: { item: MentionItem; index: number; mentions: ReturnType<typeof useMentions> }) {
  const option = { id: mentions.optionId(index), role: 'option', 'aria-selected': mentions.selection === index,
    onMouseDown: (event: { preventDefault(): void }) => event.preventDefault(), onClick: () => mentions.complete(item) };
  if (item.kind === 'member') {
    // Main names the wait only while every run of the member is held for memory or CPU: it is not at work then.
    const { member } = item, held = !member.awaiting && !member.stuck && member.waitingFor;
    const mark = memberMark({ awaiting: member.awaiting, stuck: !!member.stuck, working: !held && member.running.length > 0, presence: member.presence });
    const word = held ? resourceWords(held, t) : mark === 'offline' && member.presence ? offlineWords(member.presence, t) : t(MARK_WORDS[mark]);
    // The mark is a div, not a span: the list's label rule (`.reading-command > span`, reading.css) grows and clips every span in the row.
    // data-state: the same words, drawn grey at the row's right end (room-mentions.css); a screen reader hears them once, as the mark's label.
    // One of several copies at work has its task on a second line.
    return <div {...option} data-state={word} className={`reading-command reading-member is-${held ? 'resources' : mark}${member.copy ? ' is-copy' : ''}`}>
      <div className="reading-member-mark" role="img" aria-label={word} title={word}><AgentMark agent={member.agent} model={member.model} />
        {mark === 'offline' ? <Clock className="reading-member-clock" size={9} weight="bold" /> : <i className="reading-member-dot" />}</div>
      <span>{memberLabel(member, t)}{member.copy?.title && <span className="reading-member-task" title={member.copy.title}>{member.copy.title}</span>}</span>
    </div>;
  }
  const { file } = item, matched = new Set(mentionHighlights(file.path, mentions.query)), Icon = file.kind === 'dir' ? Folder : File;
  let offset = 0;
  const letters = Array.from(file.path, letter => { const at = offset; offset += letter.length; return matched.has(at) ? <b key={at}>{letter}</b> : letter; });
  return <div {...option} className="reading-command reading-file">
    <Icon size={16} aria-hidden="true" /><span title={file.path}>{letters}{file.kind === 'dir' ? '/' : ''}</span>
  </div>;
}

// The members a message will go to, as marks at the start of the box: each one's model logo and name (no "@"), and a button that takes it away.
export function MentionTargets({ targets, onRemove }: { targets: readonly RoomMember[]; onRemove: (seat: string) => void }) {
  return <span className="reading-mention-targets" role="group" aria-label={t('发给')}>
    {targets.map(member => ({ member, name: memberLabel(member, t) })).map(({ member, name }) => <span key={member.seat} className="reading-mention-target">
    <AgentMark agent={member.agent} model={member.model} /><span>{name}</span>
    <button type="button" title={t('不发给 {name}', { name })} aria-label={t('不发给 {name}', { name })}
      onMouseDown={event => event.preventDefault()} onClick={() => onRemove(member.seat)}><X size={12} weight="bold" /></button>
  </span>)}</span>;
}
