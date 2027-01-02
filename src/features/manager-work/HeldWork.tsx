// The one line of a project whose work waits for the owner: a quit cut it off, or it could not go on by itself in time (Project.heldWork). Its button asks main to let it go on,
// and the line goes only with main's word. It stands over the manager's tasks, in the Agent tab of one lead, and on the small card.
import { useSyncExternalStore } from 'react';
import { t } from '../../shared/i18n';
import type { Project } from '../../shared/types';
import './manager-work.css';

type Held = NonNullable<Project['heldWork']>;
const WORDS: Record<Held['reason'], string> = { quit: '上次退出时停在这里', late: '这次没能自动接着做' };

// What became of a press, by project and stop. Kept outside the line, which the owner sees in another place once the card is expanded: a press that still runs there is the same one here.
type Press = { busy: boolean; error?: string };
const presses = new Map<string, Press>(), followers = new Set<() => void>(), REST: Press = { busy: false };
const follow = (told: () => void) => { followers.add(told); return () => { followers.delete(told); }; };
function put(key: string, press: Press) {
  if (press === REST) presses.delete(key); else presses.set(key, press);
  for (const told of followers) told();
}

async function goOn(projectId: string, key: string) {
  if (presses.get(key)?.busy) return;
  put(key, { busy: true });
  try {
    const answer = await window.agentrix.goOn(projectId);
    put(key, answer.ok ? REST : { busy: false, error: answer.error });
  } catch (error) { put(key, { busy: false, error: error instanceof Error ? error.message : String(error) }); }
}

function HeldLine({ id, held, card }: { id: string; held: Held; card: boolean }) {
  const key = `${id} ${held.at}`, { busy, error } = useSyncExternalStore(follow, () => presses.get(key) ?? REST, () => REST), words = `held-work-${card ? 'card-' : ''}${id}`;
  return <div className={`held-work${card ? ' is-card' : ''}`}><p id={words}>{t(WORDS[held.reason])}</p>
    <button type="button" className="button small" aria-describedby={words} aria-busy={busy} aria-disabled={busy} onClick={() => void goOn(id, key)}>{t('接着做')}</button>
    {error && <p className="held-work-error" role="alert">{error}</p>}</div>;
}

export const HeldWork = ({ project: { id, heldWork }, card = false }: { project: Pick<Project, 'id' | 'heldWork'>; card?: boolean }) =>
  heldWork ? <HeldLine id={id} held={heldWork} card={card} /> : null;
