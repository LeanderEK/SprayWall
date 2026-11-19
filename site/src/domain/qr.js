// Making a QR code, with no library. It does only what SprayWall needs: one block of bytes ("byte mode"), in the smallest square that holds it.
//
// "As simple as possible" here means as FEW SQUARES as possible: the smallest version (size) that fits the bytes, with the
// least error correction, and then as much extra error correction as that same size can hold for nothing. A smaller code
// has bigger squares for the same size on the screen, which is what makes it easy for a camera to read.
//
// Versions 1 to 10 (21 to 57 squares across) are here, which is room for 17 to 271 bytes. The tables below are the ones
// from the QR standard (ISO/IEC 18004); tests check them against the standard's capacities and read every size back.

export const MAX_VERSION = 10;
export const QUIET_ZONE = 4; // empty squares round the code that the standard asks for

/** The four levels of error correction, weakest first. `bits` is how the level is written into the code. */
export const LEVELS = [
  { name: 'L', bits: 1 },
  { name: 'M', bits: 0 },
  { name: 'Q', bits: 3 },
  { name: 'H', bits: 2 },
];

// Per level (L, M, Q, H) and version (1 to 10): error-correction bytes in each block, and how many blocks.
const ECC_PER_BLOCK = [
  [7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  [10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
  [13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
  [17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
];
const BLOCKS = [
  [1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  [1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
  [1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
  [1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
];

export class QrTooBigError extends Error {}

const sizeOf = (version) => version * 4 + 17;

/** How many squares of a version carry data (the rest are the corner marks, timing lines and so on). */
function rawModules(version) {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const aligns = Math.floor(version / 7) + 2;
    result -= (25 * aligns - 10) * aligns - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

const dataBytes = (version, level) => Math.floor(rawModules(version) / 8) - ECC_PER_BLOCK[level][version - 1] * BLOCKS[level][version - 1];

/** The most bytes a code of this version and level (index into LEVELS) can hold. */
export const byteCapacity = (version, level) => Math.floor((dataBytes(version, level) * 8 - 4 - (version < 10 ? 8 : 16)) / 8);

// ---- error correction: Reed-Solomon over GF(256) ----

function multiply(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function divisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = multiply(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = multiply(root, 2);
  }
  return result;
}

function remainder(data, poly) {
  const result = poly.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ result.shift();
    result.push(0);
    poly.forEach((coefficient, i) => {
      result[i] ^= multiply(coefficient, factor);
    });
  }
  return result;
}

/** The data bytes of the code: the bytes, then padding to fill the size, as the standard says. */
function codewords(bytes, version, level) {
  const bits = [];
  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4); // "the data is bytes"
  put(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) put(byte, 8);
  const capacity = dataBytes(version, level) * 8;
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  const result = [];
  for (let i = 0; i < bits.length; i += 8) result.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  return result;
}

/** The data cut into blocks, each with its error-correction bytes, and the blocks woven together byte by byte. */
function withErrorCorrection(data, version, level) {
  const blockCount = BLOCKS[level][version - 1];
  const eccLength = ECC_PER_BLOCK[level][version - 1];
  const total = Math.floor(rawModules(version) / 8);
  const shortBlocks = blockCount - (total % blockCount);
  const shortLength = Math.floor(total / blockCount);
  const poly = divisor(eccLength);
  const blocks = [];
  for (let i = 0, at = 0; i < blockCount; i++) {
    const part = data.slice(at, at + shortLength - eccLength + (i < shortBlocks ? 0 : 1));
    at += part.length;
    const ecc = remainder(part, poly);
    if (i < shortBlocks) part.push(0); // keeps every block the same length while weaving
    blocks.push(part.concat(ecc));
  }
  const result = [];
  for (let i = 0; i < blocks[0].length; i++) {
    blocks.forEach((block, j) => {
      if (i !== shortLength - eccLength || j >= shortBlocks) result.push(block[i]);
    });
  }
  return result;
}

// ---- drawing the squares ----

function alignmentCentres(version) {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const result = [6];
  for (let at = sizeOf(version) - 7; result.length < count; at -= step) result.splice(1, 0, at);
  return result;
}

const bit = (value, index) => ((value >>> index) & 1) !== 0;

/** Where each square goes, as rows of booleans (true = dark). */
function draw(version, level, data) {
  const size = sizeOf(version);
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false)); // squares that are not data
  const set = (x, y, dark) => {
    modules[y][x] = dark;
    fixed[y][x] = true;
  };

  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, distance !== 2 && distance !== 4);
      }
    }
  }
  const centres = alignmentCentres(version);
  centres.forEach((cx, i) => {
    centres.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === centres.length - 1) || (i === centres.length - 1 && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    });
  });
  const formatBits = (mask) => {
    const wanted = (LEVELS[level].bits << 3) | mask;
    let rest = wanted;
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    return ((wanted << 10) | rest) ^ 0x5412;
  };
  const drawFormat = (mask) => {
    const bits = formatBits(mask);
    for (let i = 0; i <= 5; i++) set(8, i, bit(bits, i));
    set(8, 7, bit(bits, 6));
    set(8, 8, bit(bits, 7));
    set(7, 8, bit(bits, 8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(bits, i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(bits, i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(bits, i));
    set(8, size - 8, true);
  };
  drawFormat(0); // only to mark the squares as taken; the real one is drawn once the mask is chosen
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, bit(bits, i));
      set(b, a, bit(bits, i));
    }
  }

  // The data goes in two-column strips from the bottom right, up one strip and down the next.
  let at = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
        if (!fixed[y][x] && at < data.length * 8) {
          modules[y][x] = bit(data[at >>> 3], 7 - (at & 7));
          at++;
        }
      }
    }
  }

  // Eight patterns of flipped squares keep the code from having big blank or striped patches; the one that looks least
  // like a mistake to a reader (the lowest penalty) is used.
  const flips = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];
  const applyMask = (mask) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y][x] && flips[mask](x, y)) modules[y][x] = !modules[y][x];
  };
  let best = 0;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask);
    drawFormat(mask);
    const score = penalty(modules);
    if (score < bestPenalty) {
      best = mask;
      bestPenalty = score;
    }
    applyMask(mask);
  }
  applyMask(best);
  drawFormat(best);
  return { modules, mask: best };
}

/** How badly a pattern of squares could confuse a reader (the standard's four rules; lower is better). */
function penalty(modules) {
  const size = modules.length;
  let score = 0;
  const lines = [];
  for (let i = 0; i < size; i++) {
    lines.push(modules[i]);
    lines.push(modules.map((row) => row[i]));
  }
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) run++;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    for (let i = 0; i + 11 <= size; i++) {
      const text = line.slice(i, i + 11).map(Number).join('');
      if (text === '10111010000' || text === '00001011101') score += 40;
    }
  }
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const dark = modules[y][x];
      if (dark === modules[y][x + 1] && dark === modules[y + 1][x] && dark === modules[y + 1][x + 1]) score += 3;
    }
  }
  const darkCount = modules.reduce((sum, row) => sum + row.filter(Boolean).length, 0);
  const total = size * size;
  score += (Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1) * 10;
  return score;
}

/**
 * The QR code for some bytes: { version, size, level, mask, modules }. It uses the smallest size that holds them, with the
 * least error correction there, and then the most error correction that still fits in that same size. Throws QrTooBigError
 * if even the biggest size here cannot hold them.
 */
export function makeQr(bytes) {
  let version = 1;
  while (version <= MAX_VERSION && bytes.length > byteCapacity(version, 0)) version++;
  if (version > MAX_VERSION) throw new QrTooBigError('That is too much for a QR code.');
  let level = 0;
  for (const better of [1, 2, 3]) if (bytes.length <= byteCapacity(version, better)) level = better;
  return makeQrWith(bytes, version, level);
}

/** The code for some bytes at a chosen version (1 to MAX_VERSION) and level (an index into LEVELS). The bytes must fit. */
export function makeQrWith(bytes, version, level) {
  if (bytes.length > byteCapacity(version, level)) throw new QrTooBigError('That does not fit in that size of code.');
  const woven = withErrorCorrection(codewords(bytes, version, level), version, level);
  const { modules, mask } = draw(version, level, woven);
  return { version, size: sizeOf(version), level: LEVELS[level].name, mask, modules };
}

/** The code as picture bytes (RGBA, black on white) with each square `scale` pixels across and the quiet zone round it. */
export function qrPixels(qr, scale, quiet = QUIET_ZONE) {
  const side = (qr.size + quiet * 2) * scale;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.modules[y][x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const at = (((y + quiet) * scale + dy) * side + (x + quiet) * scale + dx) * 4;
          pixels[at] = pixels[at + 1] = pixels[at + 2] = 0;
        }
      }
    }
  }
  return { pixels, side };
}
