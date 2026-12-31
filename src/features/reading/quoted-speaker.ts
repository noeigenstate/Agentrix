import english from '../../../electron/locales/en.json' with { type: 'json' };
import { shippedLabel, type TeamName } from './room-mentions.ts';

// The speakers the window names by itself, each word with main's own name for it: in Chinese that name, in English its entry of the dictionary.
const ROLE_KEY = '席位 · ', OWN_WORDS = ['你', '总指挥', '主模型', '角色', '研究员', '工程经理'] as const;
const SHIPPED = new Map(Object.entries(english).filter(([key]) => key.startsWith(ROLE_KEY)).map(([key, shown]) => [key.slice(ROLE_KEY.length), shown])
  .concat(OWN_WORDS.map(name => [name, english[name]])).flatMap(([name, shown]) => [[name, name], [shown, name]]));
// Whose words a quote carries, in the owner's language now: a quote keeps the name as it was shown when it was taken. A role of the project, which the
// team (members) shows by its own word, and a model keep theirs.
export function quotedSpeaker(who: string, members: readonly TeamName[] = [], t: (key: string) => string) {
  // The app's own messages, quoted before it was renamed.
  if (who === 'Agentrix' && !members.includes(who)) return 'Kapelo';
  const [number = ''] = / #[2-9]$/.exec(who) ?? [], word = who.slice(0, who.length - number.length), name = SHIPPED.get(word);
  return !name || members.includes(word) ? who : shippedLabel(name + number, t);
}
