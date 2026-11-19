import { QUIET_ZONE, QrTooBigError, makeQr, qrPixels } from '../domain/qr.js';
import { climbToQrBytes, isQrClimb, qrBytesToShare } from '../domain/qrshare.js';
import { ShareError, unpackShare } from '../domain/share.js';
import { filePickerButton, h, openSheet, toast } from './dom.js';

// QR codes for climbs: showing one, and reading one with the camera (or from a photo of one).

/** Draws a code on a canvas, with whole pixels for every square so the edges stay sharp, at most `cssWidth` wide. */
export function drawQr(canvas, qr, cssWidth) {
  const ratio = window.devicePixelRatio || 1;
  const scale = Math.max(1, Math.floor((cssWidth * ratio) / (qr.size + QUIET_ZONE * 2)));
  const { pixels, side } = qrPixels(qr, scale);
  canvas.width = canvas.height = side;
  canvas.style.width = canvas.style.height = `${side / ratio}px`;
  canvas.getContext('2d').putImageData(new ImageData(pixels, side, side), 0, 0);
}

/** Shows the QR code of a climb in a panel, big and black on white so that a camera can read it. */
export function showClimbQr(climb, wall) {
  let qr;
  try {
    qr = makeQr(climbToQrBytes(wall, climb));
  } catch (error) {
    if (!(error instanceof QrTooBigError)) throw error;
    toast('This climb has too much in it for a QR code. Share it as a link or a file instead.');
    return null;
  }
  const canvas = h('canvas', { class: 'qr-canvas', role: 'img', 'aria-label': `QR code for ${climb.name}` });
  const sheet = openSheet(
    `QR code for “${climb.name}”`,
    h(
      'div',
      { class: 'sheet-body qr-body' },
      h('div', { class: 'qr-card' }, canvas),
      h('p', { class: 'note' }, 'Hold this up to a friend’s phone. They tap Share and import, then Scan a QR code, and point the camera at it. They need this wall (the same wall pack) in their app first.'),
      h('p', { class: 'note' }, 'To keep the code small and easy to read it holds the name, grade, holds and who set the climb, but not the comment.'),
    ),
  );
  drawQr(canvas, qr, Math.min(window.innerWidth - 56, 400)); // the sheet's sides and the white card's padding take 56
  return sheet;
}

/** Loads the QR reader (only when it is first needed: it is the biggest file in the app). */
export async function loadReader() {
  if (!self.jsQR) await import('../../vendor/jsQR.js');
  if (typeof self.jsQR !== 'function') throw new Error('The QR reader did not load.');
  return self.jsQR;
}

/**
 * What a scanned code says, as parseShare gives it: a SprayWall climb, or a SprayWall link that somebody made into a code.
 * Null if it is neither. Throws a ShareError if it is a SprayWall code that cannot be read.
 */
export async function shareFromScan(found) {
  if (isQrClimb(found.binaryData)) return qrBytesToShare(found.binaryData);
  if (typeof found.data === 'string' && found.data.includes('#/import/')) return unpackShare(found.data);
  return null;
}

/**
 * Opens the camera full screen and reads QR codes until it finds a SprayWall climb, then calls `onFound` with it (as
 * parseShare gives it). A photo of a code can be chosen instead, for when the camera cannot be used.
 */
export async function openQrScanner({ onFound }) {
  let alive = true;
  let stream = null;
  let timer = 0;
  let busy = false;
  const status = h('p', { class: 'scan-status', role: 'status' }, 'Starting the camera…');
  const say = (text) => {
    if (status.textContent !== text) status.textContent = text;
  };
  const video = h('video', { class: 'scan-video', playsinline: '', autoplay: '' });
  video.muted = true; // the page may only play a video on its own if it is silent
  const frame = h('div', { class: 'scan-frame', hidden: true }); // the square to aim at, shown once there is a picture
  const close = () => {
    alive = false;
    clearTimeout(timer);
    stream?.getTracks().forEach((track) => track.stop());
    document.removeEventListener('keydown', onKey);
    layer.remove();
  };
  const onKey = (event) => event.key === 'Escape' && close();
  const photo = filePickerButton('Choose a photo', { accept: 'image/*', onFiles: ([file]) => fromPhoto(file) });
  const layer = h(
    'div',
    { class: 'scanner', role: 'dialog', 'aria-label': 'Scan a QR code' },
    h('div', { class: 'scan-top' }, h('h2', {}, 'Scan a QR code'), h('button', { type: 'button', class: 'text-btn', onclick: close }, 'Cancel')),
    h('div', { class: 'scan-view' }, video, frame),
    h('div', { class: 'scan-bottom' }, status, h('div', { class: 'row-buttons' }, photo)),
  );
  document.addEventListener('keydown', onKey);
  document.body.append(layer);

  let read;
  try {
    read = await loadReader();
  } catch {
    say('The QR reader could not be loaded. Connect to the internet once and try again.');
    return { close };
  }

  async function heard(found) {
    if (busy || !alive) return;
    busy = true;
    try {
      const parsed = await shareFromScan(found);
      if (parsed) {
        close();
        onFound(parsed);
        return;
      }
      say('That QR code is not a SprayWall climb.');
    } catch (error) {
      say(error instanceof ShareError ? error.message : 'Could not read that QR code.');
    }
    busy = false;
  }

  async function fromPhoto(file) {
    say('Reading the photo…');
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.fillStyle = '#fff'; // a see-through picture would otherwise be read as black
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close?.();
      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      const found = read(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' });
      if (!found) return say('No QR code was found in that photo. Try again with the code filling most of the picture.');
      await heard(found);
    } catch {
      say('Could not read that photo.');
    }
  }

  if (!navigator.mediaDevices?.getUserMedia) {
    say('The camera cannot be used here. Choose a photo of the QR code instead.');
    return { close };
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (error) {
    say(error?.name === 'NotAllowedError' ? 'The camera is not allowed. Allow it for SprayWall in your phone’s settings, or choose a photo of the QR code.' : 'No camera could be started. Choose a photo of the QR code instead.');
    return { close };
  }
  if (!alive) {
    stream.getTracks().forEach((track) => track.stop());
    return { close };
  }
  video.srcObject = stream;
  try {
    await video.play();
  } catch {
    /* it starts by itself once there is a picture */
  }
  frame.hidden = false;
  say('Point the camera at the QR code.');

  const grab = document.createElement('canvas');
  const context = grab.getContext('2d', { willReadFrequently: true });
  const look = () => {
    if (!alive) return;
    timer = setTimeout(look, 150);
    if (document.hidden || busy || video.readyState < 2 || !video.videoWidth) return;
    const scale = Math.min(1, 800 / video.videoWidth); // a smaller picture is read faster, and 800 across is plenty
    const width = Math.round(video.videoWidth * scale);
    const height = Math.round(video.videoHeight * scale);
    if (grab.width !== width || grab.height !== height) {
      grab.width = width;
      grab.height = height;
    }
    context.drawImage(video, 0, 0, width, height);
    const image = context.getImageData(0, 0, width, height);
    const found = read(image.data, width, height, { inversionAttempts: 'dontInvert' });
    if (found) heard(found);
  };
  look();
  return { close };
}
