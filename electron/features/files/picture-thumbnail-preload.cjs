const { ipcRenderer } = require('electron');
// The renderer's own, which the main process does not have.
const { createImageBitmap, OffscreenCanvas } = globalThis;

const WIDTH = 640;

// The page's own decoder and canvas: in this sandboxed renderer nativeImage's toJPEG and toPNG crash the process.
async function draw(input) {
  const inline = typeof input === 'string', bytes = inline ? Buffer.from(input.slice(input.indexOf(',') + 1), 'base64') : input;
  const image = await createImageBitmap(new Blob([bytes]));
  try {
    const wide = image.width > WIDTH;
    if (inline && !wide) return null;
    const width = Math.min(WIDTH, image.width), height = Math.max(1, Math.round(image.height * width / image.width));
    const canvas = new OffscreenCanvas(width, height), context = canvas.getContext('2d');
    // JPEG holds no transparency: a picture's clear parts are white paper, not black.
    if (wide) { context.fillStyle = '#fff'; context.fillRect(0, 0, width, height); }
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, width, height);
    const blob = await canvas.convertToBlob(wide ? { type: 'image/jpeg', quality: 0.86 } : { type: 'image/png' });
    return `data:${blob.type};base64,` + Buffer.from(await blob.arrayBuffer()).toString('base64');
  } finally {
    image.close?.();
  }
}

ipcRenderer.on('picture-thumbnail', async ({ ports }, input) => {
  const port = ports?.[0];
  if (!port) return;
  try {
    port.postMessage(await draw(input).catch(() => null));
  } finally {
    port.close?.();
  }
});
