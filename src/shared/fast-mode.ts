import { resolveSeatFast } from '../../electron/features/routing/seat-rules.mjs';
import type { FastMode, SeatModel } from './types';

type Words = (text: string) => string;

// Fast or ultrafast: the model runs one of its faster tiers.
export const isFast = (fast: FastMode | null | undefined) => fast === true || fast === 'ultrafast';
// One form for a fast setting, so true and 'ultrafast' never compare equal and undefined reads as off.
export const fastValue = (fast: FastMode | null | undefined): FastMode => fast === 'ultrafast' ? 'ultrafast' : fast === true;
// The word a fast mark shows: 极速 for ultrafast, 快速 for fast, and `off` (empty where off is not shown) otherwise.
export const fastWord = (fast: FastMode | null | undefined, t: Words, off = '') =>
  fast === 'ultrafast' ? t('极速') : fast === true ? t('快速') : off;
const EFFORT_WORDS: Record<string, string> = {
  default: '默认', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: '极限', adaptive: '自适应',
};
// A thinking level in words, the same everywhere it is shown; one not listed here is shown as given.
export const effortWord = <E extends string | null | undefined>(effort: E, t: Words) =>
  effort && Object.hasOwn(EFFORT_WORDS, effort) ? t(EFFORT_WORDS[effort]) : effort;
const TIERS: FastMode[] = [false, true, 'ultrafast'];
// The choices a seat shows for a model's list row, in order: the settings the row keeps under main's own rule (resolveSeatFast), so a choice
// shown is one main runs as chosen. A model with no row offers off only.
export const fastTiers = (row: Pick<SeatModel, 'fast' | 'ultrafast'> | undefined): FastMode[] =>
  row ? TIERS.filter(fast => resolveSeatFast(fast, row) === fast) : [false];
