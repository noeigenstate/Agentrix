const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
/** A size in the largest unit it fills, with one decimal above bytes. */
export function fileSize(bytes: number) {
  const unit = Math.min(UNITS.length - 1, Math.max(0, Math.floor(Math.log2(Math.max(1, bytes)) / 10)));
  return `${(bytes / 1024 ** unit).toFixed(unit ? 1 : 0)} ${UNITS[unit]}`;
}
