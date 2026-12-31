import en from '../../electron/locales/en.json' with { type: 'json' };

type Translate = (text: string, values?: Record<string, string | number>) => string;
export const fill = (template: string, values: Record<string, string | number>) => template.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
// The template with the most fixed text is tried first, so a long sentence is not taken by a short template such as "{role} {title}，{state}".
const fixedLength = (key: string) => key.replace(/\{\w+\}/g, '').length;
// What finds the sentence with names in it that a finished one was made from: each template with its counterpart in the other language.
export const templatePatterns = (entries: readonly (readonly [string, string])[]) => entries.filter(([key]) => /\{\w+\}/.test(key))
  .sort(([a], [b]) => fixedLength(b) - fixedLength(a)).map(([key, template]) => {
    const names: string[] = [];
    const source = key.split(/(\{\w+\})/).map(part => {
      const name = /^\{(\w+)\}$/.exec(part)?.[1];
      if (!name) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      names.push(name); return '([\\s\\S]*?)';
    }).join('');
    return { regex: new RegExp(`^${source}$`), names, template };
  });

// A sentence kept while the app was in English, as the source has it, so it can be put into the language of the moment; any other stays as it is. One with
// names in it is found by the words around them, of which there must be enough to tell it from words that are not the app's.
const FIXED_LETTERS = 10;
const letters = (template: string) => template.replace(/\{\w+\}|\P{L}/gu, '').length;
let sources: Map<string, string> | undefined, templates: ReturnType<typeof templatePatterns> | undefined;
export function sourceSentence(sentence: string): string {
  if (Object.hasOwn(en, sentence)) return sentence;
  sources ??= new Map(Object.entries(en).map(([source, english]) => [english, source]));
  const source = sources.get(sentence);
  if (source !== undefined) return source;
  templates ??= templatePatterns([...sources].filter(([english]) => letters(english) >= FIXED_LETTERS));
  for (const { regex, names, template } of templates) {
    const match = regex.exec(sentence);
    if (match) return fill(template, Object.fromEntries(names.map((name, index) => [name, sourceSentence(match[index + 1])])));
  }
  return sentence;
}

/** Saved words of the app, a sentence a line, in the language of the moment. */
export const savedWords = (words: string, t: Translate) => words.split('\n').map(line => t(sourceSentence(line))).join('\n');
