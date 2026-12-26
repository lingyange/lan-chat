export async function showQR(root, bytes) {
  const { default: encode } = await import('/dm-sdk/qr.mjs');
  const qr = encode(0, 'M');
  qr.addData(String.fromCharCode(...bytes), 'Byte');
  qr.make();
  const canvas = document.createElement('canvas');
  canvas.id = 'dmQR';
  const n = qr.getModuleCount();
  canvas.width = canvas.height = (n + 8) * 6;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'black';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (qr.isDark(y, x)) ctx.fillRect((x + 4) * 6, (y + 4) * 6, 6, 6);
  }
  root.append(canvas);
}

export async function scanQR(root, signal) {
  if (!window.jsQR) await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.onload = resolve;
    script.onerror = reject;
    script.src = '/dm-sdk/jsQR.js';
    document.head.append(script);
  });
  signal.throwIfAborted();
  const video = document.createElement('video');
  video.muted = video.playsInline = true;
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  try {
    signal.throwIfAborted();
    video.srcObject = stream;
    root.append(video);
    await video.play();
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(960, video.videoWidth);
    canvas.height = canvas.width * video.videoHeight / video.videoWidth;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const { width, height } = canvas;
    while (!signal.aborted) {
      ctx.drawImage(video, 0, 0, width, height);
      const qr = window.jsQR(ctx.getImageData(0, 0, width, height).data, width, height);
      if (qr) return Uint8Array.from(qr.binaryData);
      await new Promise(resolve => setTimeout(resolve, 140));
    }
    signal.throwIfAborted();
  } finally {
    for (const track of stream.getTracks()) track.stop();
    video.remove();
  }
}
