const { ipcRenderer, nativeImage } = require('electron');

ipcRenderer.on('picture-thumbnail', ({ ports }, input) => {
  let thumbnail = null;
  try {
    const inline = typeof input === 'string';
    const image = inline ? nativeImage.createFromDataURL(input) : nativeImage.createFromBuffer(Buffer.from(input));
    if (!image.isEmpty()) {
      if (image.getSize().width > 640) {
        thumbnail = 'data:image/jpeg;base64,' + Buffer.from(image.resize({ width: 640, quality: 'good' }).toJPEG(86)).toString('base64');
      } else if (!inline) thumbnail = image.toDataURL();
    }
  } catch { thumbnail = null; }
  ports[0].postMessage(thumbnail);
});
