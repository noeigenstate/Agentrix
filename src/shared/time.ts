import { currentLanguage, t } from './i18n';

const DAY = 86_400_000;
const dayStart = (at: number) => new Date(at).setHours(0, 0, 0, 0);
// The midnight after which the day of a moment is no longer yesterday, by the calendar.
const yesterdayEnds = (at: number) => { const day = new Date(at); return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 2).getTime(); };

// A moment a record or main gave, when it is one: a missing time, 0 or a negative number means none, never 1970.
export const knownTime = (at: number | null | undefined) => typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : null;

// How long ago something happened, the way the cards say it: nothing for no time, 昨天 a day later while its day was yesterday, then the date.
export function relativeTime(timestamp: number | null | undefined, now: number) {
  const at = knownTime(timestamp);
  if (at === null) return '';
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 10) return t('刚刚');
  if (seconds < 60) return t('{n} 秒前', { n: seconds });
  if (seconds < 3600) return t('{n} 分钟前', { n: Math.floor(seconds / 60) });
  if (seconds < 86400) return t('{n} 小时前', { n: Math.floor(seconds / 3600) });
  if (now < yesterdayEnds(at)) return t('昨天');
  return new Date(at).toLocaleDateString(currentLanguage() === 'en' ? 'en-US' : 'zh-CN');
}

// A moment as a clock on the wall reads it: the time alone today, 明天 before it tomorrow, and the date in the interface language before it on any
// other day, so a time a day away never reads as minutes away.
export function dayClock(at: number, now: number) {
  const locale = currentLanguage() === 'en' ? 'en-US' : 'zh-CN', date = new Date(at);
  const time = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const days = Math.round((dayStart(at) - dayStart(now)) / DAY);
  if (days === 0) return time;
  if (days === 1) return t('明天 {time}', { time });
  return `${date.toLocaleDateString(locale, { month: 'short', day: 'numeric' })} ${time}`;
}

// How long until relativeTime's words for this timestamp next change (the seconds go in fives, 昨天 ends at midnight); null for no time and once it is a date.
export function relativeTimeChange(timestamp: number | null | undefined, now: number) {
  const at = knownTime(timestamp);
  if (at === null) return null;
  const age = Math.max(0, now - at);
  if (age < 10_000) return 10_000 - age;
  if (age < 60_000) return 5_000 - age % 5_000;
  if (age < 3_600_000) return 60_000 - age % 60_000;
  if (age < DAY) return 3_600_000 - age % 3_600_000;
  return now < yesterdayEnds(at) ? yesterdayEnds(at) - now : null;
}
