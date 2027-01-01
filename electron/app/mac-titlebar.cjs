// macOS draws its window buttons, 14pt tall, over the page's title bar, which is 40 CSS px high (styles.css) and follows the interface zoom.
const BAR_HEIGHT = 40, BUTTON_HEIGHT = 14, INSET = 16;

// Keeps the window buttons on the title bar's middle line; called whenever the zoom may have changed.
function placeWindowButtons({ window, windowZoom, process = globalThis.process }) {
  if (process.platform !== 'darwin' || !windowZoom || !window || window.isDestroyed()) return;
  const y = Math.round((BAR_HEIGHT * windowZoom.percent / 100 - BUTTON_HEIGHT) / 2);
  if (window.getWindowButtonPosition()?.y !== y) window.setWindowButtonPosition({ x: INSET, y });
}

module.exports = { placeWindowButtons };
