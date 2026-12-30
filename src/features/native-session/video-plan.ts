// What a video's contact sheets hold and how they are laid out: pure rules, tested without a video.
const MAX_SHEETS = 4, FEW = 4, SHEET_SIDE = 1536, GAP = 6;
export const PER_SHEET = 9, STRIP = 28;
// Four sheets of four hold a short clip, in larger cells; more frames go nine to a sheet.
export const perSheet = (total: number) => total > MAX_SHEETS * FEW ? PER_SHEET : FEW;
// The least width of a cell, so the time above a very narrow clip is still written whole.
const MIN_CELL = 84;
// A change of one cell of the 64 × 64 glance this large (of 255) is one the eye would see; codec noise averages out below it.
const SEEN = 20;

// About one a second, each in the middle of its share of the clip; a longer clip spreads what the sheets hold.
export function frameTimes(seconds: number) {
  const count = Math.min(MAX_SHEETS * PER_SHEET, Math.max(1, Math.round(seconds)));
  return Array.from({ length: count }, (_, at) => (at + .5) * seconds / count);
}

export function timeLabel(seconds: number) {
  const whole = Math.floor(seconds), two = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(whole / 3600), minutes = Math.floor(whole / 60) % 60;
  return hours ? `${hours}:${two(minutes)}:${two(whole % 60)}` : `${minutes}:${two(whole % 60)}`;
}

// Whether two glances (the same few pixels of each frame) show a difference.
export const differs = (one: ArrayLike<number>, other: ArrayLike<number>) => {
  for (let at = 0; at < one.length; at++) if (Math.abs(one[at] - other[at]) > SEEN) return true;
  return false;
};

type Size = { width: number; height: number };
const scaled = ({ width, height }: Size, scale: number) => ({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
const fit = ({ width, height }: Size, across: number, down: number) =>
  Math.min((SHEET_SIDE / across - GAP) / width, (SHEET_SIDE / down - GAP - STRIP) / height);

// The columns and rows of a sheet: a square where the frames fill one, else what draws them largest (up to `most` times their size)
// with at most a fifth of the sheet empty.
function arrange(frame: Size, count: number, most: number) {
  const side = Math.sqrt(count);
  return Array.from({ length: count }, (_, at) => ({ across: at + 1, down: Math.ceil(count / (at + 1)) }))
    .filter(({ across, down }) => Number.isInteger(side) ? across === side : count / (across * down) >= .8)
    .map(({ across, down }) => ({ across, down, scale: Math.min(most, fit(frame, across, down)) }))
    .reduce((best, way) => way.scale > best.scale ? way : best);
}

// The size the frames of a clip with `total` of them are drawn at, so that a full sheet's longer side is SHEET_SIDE whichever way the clip stands.
// One or two have the sheet to themselves, enlarged no further than a cell of four would.
export function frameSize(width: number, height: number, total = MAX_SHEETS * PER_SHEET) {
  const clip = { width, height }, side = Math.sqrt(perSheet(total)), cell = fit(clip, side, side);
  return scaled(clip, total > 2 ? cell : arrange(clip, total, Math.max(1, cell)).scale);
}

// A sheet cut to the frames it holds, the size they have in it, where each goes, and where in the strip above it its time is written.
export function sheetLayout(size: Size, count: number) {
  const { across, down, scale } = arrange(size, count, 1), frame = scaled(size, scale);
  const wide = Math.max(MIN_CELL, frame.width + GAP), high = frame.height + STRIP + GAP;
  return { width: across * wide, height: down * high, frame,
    places: Array.from({ length: count }, (_, at) => ({
      x: at % across * wide + Math.floor((wide - frame.width) / 2), y: Math.floor(at / across) * high + STRIP,
      label: at % across * wide + GAP })) };
}
