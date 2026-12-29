type Shape = { grid: number; corner: number; x: number; y: number; outer: number; inner: number };

// The app's mark, two equal half rings, the left one the right one turned half a circle: the same numbers as the icon files (scripts/icons.mjs says what each is;
// tests/brand-mark.test.cjs holds them together). 128 is the drawing, 18 and 24 are laid on whole pixels.
export const MARKS: Record<128 | 24 | 18, Shape> = {
  128: { grid: 128, corner: 29, x: 70, y: 56, outer: 40, inner: 16 },
  24: { grid: 24, corner: 5.5, x: 13, y: 10.5, outer: 7.5, inner: 2.5 },
  18: { grid: 18, corner: 4, x: 10, y: 8, outer: 6, inner: 2 },
};

// The right half: from the hole's top out along the 45° cut, round the outside to the flat side, and back round the hole.
function halfPath({ x, y, outer, inner }: Shape) {
  const cut = (Math.sqrt(2 * outer ** 2 - inner ** 2) - inner) / 2;
  return `M${x} ${y - inner}l${cut} ${-cut}A${outer} ${outer} 0 0 1 ${x} ${y + outer}V${y + inner}A${inner} ${inner} 0 0 0 ${x} ${y - inner}Z`;
}

function Halves({ shape }: { shape: Shape }) {
  const path = halfPath(shape), middle = shape.grid / 2;
  return <><path d={path} /><path d={path} transform={`rotate(180 ${middle} ${middle})`} /></>;
}

// The mark alone, 16 pixels in the colour of the text beside it. Two drawings, each without its tile's rim: styles.css shows the one that falls on whole pixels
// at the window's scale.
export function BrandMark() {
  return <span className="brand-mark" aria-hidden="true">
    <svg viewBox="1 1 16 16"><Halves shape={MARKS[18]} /></svg>
    <svg className="is-125" viewBox="2 2 20 20"><Halves shape={MARKS[24]} /></svg>
  </span>;
}

// The app icon: the mark on its coloured tile, as large as `className` makes it.
export function BrandTile({ className }: { className: string }) {
  const { grid, corner } = MARKS[128];
  return <svg className={className} viewBox={`0 0 ${grid} ${grid}`} aria-hidden="true">
    <rect width={grid} height={grid} rx={corner} fill="var(--brand-tile)" /><g fill="var(--brand-mark)"><Halves shape={MARKS[128]} /></g></svg>;
}
