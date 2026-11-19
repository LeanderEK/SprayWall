import { MAX_GRADE } from './climbs.js';
import { formatMarks, parseMarks } from './holds.js';
import { FORMAT, MAX_AUTHOR, MAX_NAME, ShareError, VERSION, cleanText, parseShare } from './share.js';

// A climb as the few bytes that go inside a QR code. Fewer bytes means a smaller code with bigger squares, which a camera reads
// more easily, so only what makes the climb itself is here: the wall, the name, the grade, who set it and the holds. The comment,
// the dates and the climb's own id are left out (the id is made from the bytes instead, see below).
//
//   FE                       marks the bytes as a SprayWall climb, format 1 (no text starts with FE, so other codes are never mistaken for one)
//   wall key                 length, then the letters (the key of the wall, like "av-wall")
//   grade                    0 for no grade, or 1 + the V number
//   name                     length, then the UTF-8 text
//   author                   the same, empty if nobody's name is on the climb
//   holds                    how many, then for each one number * 4 + role (0 start, 1 hand, 2 finish, 3 foot)
//
// Every number is a "varint": seven bits at a time, low part first, with the top bit set on every byte except the last.
// Never reorder ROLE_CODES: the position of a role is what goes into the code.

export const QR_MARK = 0xfe;
const ROLE_CODES = ['start', 'hand', 'finish', 'foot'];
const MAX_HOLD_NUMBER = 99_999;
const MAX_HOLDS = 400;

const encoder = new TextEncoder();

function varint(value) {
  const bytes = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return bytes;
}

const text = (value) => {
  const bytes = encoder.encode(value);
  return [...varint(bytes.length), ...bytes];
};

/** The bytes for a QR code that carry one climb of a wall. */
export function climbToQrBytes(wall, climb) {
  const marks = parseMarks(climb.holds);
  const ids = Object.keys(marks).map(Number).sort((a, b) => a - b);
  const bytes = [QR_MARK, ...text(wall.key), ...varint(climb.grade === null || climb.grade === undefined ? 0 : climb.grade + 1), ...text(cleanText(climb.name, MAX_NAME)), ...text(cleanText(climb.author, MAX_AUTHOR)), ...varint(ids.length)];
  for (const id of ids) bytes.push(...varint(id * 4 + ROLE_CODES.indexOf(marks[id])));
  return Uint8Array.from(bytes);
}

/** Does this look like the bytes of a SprayWall climb? (Cheap: it only looks at the first byte.) */
export const isQrClimb = (bytes) => bytes?.length > 1 && bytes[0] === QR_MARK;

const damaged = () => new ShareError('That QR code is damaged or only partly read. Try again.');

/** A climb's id made from the bytes themselves, so the same code always gives the same id (and scanning it twice finds the first copy). */
function idFor(bytes) {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (const byte of bytes) {
    a = Math.imul(a ^ byte, 2654435761);
    b = Math.imul(b ^ byte, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  const hex = (n) => (n >>> 0).toString(16).padStart(8, '0');
  return `qr-${hex(a)}${hex(b)}${hex(a ^ bytes.length)}`;
}

/**
 * Reads the bytes of a QR code made by climbToQrBytes, as parseShare would give them: { wallKey, wallName, climbs, skipped },
 * checked and cleaned like anything else that arrives from someone else. `contentIds` is added: it says each climb's id was
 * made from what is in it, so a climb you already have under that id is the same climb. Throws ShareError if it is not one.
 */
export function qrBytesToShare(bytes, now = Date.now()) {
  if (!isQrClimb(bytes)) throw new ShareError('That is not a SprayWall climb.');
  let at = 1;
  const next = () => {
    if (at >= bytes.length) throw damaged();
    return bytes[at++];
  };
  const number = () => {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = next();
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw damaged();
  };
  const string = () => {
    const length = number();
    if (length > 400 || at + length > bytes.length) throw damaged();
    const value = new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(bytes.slice(at, at + length)));
    at += length;
    return value;
  };

  const key = string();
  const gradeCode = number();
  const name = string();
  const author = string();
  const count = number();
  if (count < 1 || count > MAX_HOLDS) throw damaged();
  const marks = {};
  for (let i = 0; i < count; i++) {
    const value = number();
    const id = Math.floor(value / 4);
    if (id > MAX_HOLD_NUMBER) throw damaged();
    marks[id] = ROLE_CODES[value % 4];
  }
  if (at !== bytes.length) throw damaged();
  if (gradeCode > MAX_GRADE + 1) throw damaged();

  let parsed;
  try {
    parsed = parseShare({
      format: FORMAT,
      version: VERSION,
      wall: { key, name: key },
      climbs: [{ id: idFor(bytes), name, grade: gradeCode === 0 ? null : gradeCode - 1, comment: '', author, holds: formatMarks(marks), createdAt: now, updatedAt: now }],
    }, now);
  } catch (error) {
    throw error instanceof ShareError ? new ShareError(error.message.replace(/\bfile\b/g, 'QR code')) : error;
  }
  return { ...parsed, contentIds: true };
}
