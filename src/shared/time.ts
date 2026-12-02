import { currentLanguage, t } from './i18n';

const DAY = 86_400_000;

// A moment a record or main gave, when it is one: a missing time, 0 or a negative number means none, never 1970.
export const knownTime = (at: number | null | undefined) => typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : null;

// How long ago something happened, the way the cards say it: nothing for no time, a date from the second day on.
export function relativeTime(timestamp: number | null | undefined, now: number) {
  const at = knownTime(timestamp);
  if (at === null) return '';
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 10) return t('刚刚');
  if (seconds < 60) return t('{n} 秒前', { n: seconds });
  if (seconds < 3600) return t('{n} 分钟前', { n: Math.floor(seconds / 60) });
  if (seconds < 86400) return t('{n} 小时前', { n: Math.floor(seconds / 3600) });
  if (seconds < 2 * 86400) return t('{n} 天前', { n: 1 });
  return new Date(at).toLocaleDateString(currentLanguage() === 'en' ? 'en-US' : 'zh-CN');
}

// How long until relativeTime's words for this timestamp next change (the seconds go in fives); null for no time and once it is a date.
export function relativeTimeChange(timestamp: number | null | undefined, now: number) {
  const at = knownTime(timestamp);
  if (at === null) return null;
  const age = Math.max(0, now - at);
  if (age < 10_000) return 10_000 - age;
  if (age < 60_000) return 5_000 - age % 5_000;
  if (age < 3_600_000) return 60_000 - age % 60_000;
  if (age < DAY) return 3_600_000 - age % 3_600_000;
  return age < 2 * DAY ? 2 * DAY - age : null;
}
