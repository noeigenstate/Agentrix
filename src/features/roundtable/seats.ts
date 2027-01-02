// Where the seats stand around the table: the angle of each, clockwise from the upper left, and on which side of its mark its words go, away from the table.
// The sheet turns the angle into a place (roundtable.css), so a window that changes its size moves them with no script.
export const MOST_SEATS = 12;
export type Place = { angle: number; side: 'left' | 'right' | 'top' | 'bottom' };
export function seatPlaces(count: number): Place[] {
  const step = 360 / count, first = -90 - (count < 7 ? step / 2 : step);
  return Array.from({ length: count }, (_, index) => {
    const angle = first + index * step, across = Math.cos(angle * Math.PI / 180);
    return { angle, side: Math.abs(across) >= .7 ? across < 0 ? 'left' : 'right' : Math.sin(angle * Math.PI / 180) < 0 ? 'top' : 'bottom' };
  });
}
