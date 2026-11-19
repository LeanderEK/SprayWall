import { assert, test } from './harness.js';
import { MAX_VERSION, QrTooBigError, byteCapacity, makeQr, makeQrWith, qrPixels } from '../site/src/domain/qr.js';
import { QR_MARK, climbToQrBytes, isQrClimb, qrBytesToShare } from '../site/src/domain/qrshare.js';
import { ShareError } from '../site/src/domain/share.js';
import { MemoryStore, Repo } from '../site/src/data/repo.js';

// jsQR (the reader the app uses) is the judge of whether the codes made here are real QR codes.
async function reader() {
  if (!self.jsQR) await import('../site/vendor/jsQR.js');
  return self.jsQR;
}
const read = (jsQR, qr, scale = 4) => {
  const { pixels, side } = qrPixels(qr, scale);
  return jsQR(pixels, side, side, { inversionAttempts: 'dontInvert' });
};

const NOW = 1_800_000_000_000;
const wall = { key: 'av-wall', name: 'AV wall' };
const climb = (over = {}) => ({
  id: 'b1f3c0de-1111-4222-8333-444455556666',
  name: 'Swoobap',
  grade: 6,
  comment: 'Directional holds. Somewhat powerful.',
  author: 'zeke',
  holds: '122:hand,159:hand,386:start,595:finish,40:foot,41:foot,230:hand,231:hand,500:hand,303:foot,12:foot,540:hand',
  createdAt: NOW - 5000,
  updatedAt: NOW - 1000,
  ...over,
});

// A repeatable run of bytes: the same ones every time the tests run.
function bytesOf(length, seed) {
  let state = seed;
  return Uint8Array.from({ length }, () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state >>> 24;
  });
}

test('qr: the sizes hold what the QR standard says they hold (4 levels of error correction, versions 1 to 10)', () => {
  const standard = [[17, 14, 11, 7], [32, 26, 20, 14], [53, 42, 32, 24], [78, 62, 46, 34], [106, 84, 60, 44], [134, 106, 74, 58], [154, 122, 86, 64], [192, 152, 108, 84], [230, 180, 130, 98], [271, 213, 151, 119]];
  for (let version = 1; version <= MAX_VERSION; version++) assert.eq([0, 1, 2, 3].map((level) => byteCapacity(version, level)), standard[version - 1], `version ${version}`);
});

test('qr: every version at every level makes a code that a real reader reads back byte for byte, full and nearly empty', async () => {
  const jsQR = await reader();
  for (let version = 1; version <= MAX_VERSION; version++) {
    for (let level = 0; level < 4; level++) {
      for (const length of [byteCapacity(version, level), 1]) {
        const bytes = bytesOf(length, version * 10 + level);
        const qr = makeQrWith(bytes, version, level);
        assert.eq([qr.version, qr.size], [version, version * 4 + 17]);
        const found = read(jsQR, qr);
        assert.ok(found, `version ${version} level ${'LMQH'[level]} with ${length} bytes was not read`);
        assert.eq([...found.binaryData], [...bytes], `version ${version} level ${'LMQH'[level]} with ${length} bytes`);
      }
    }
  }
});

test('qr: the smallest size is used, then as much error correction as fits in it without growing', () => {
  const pick = (length) => {
    const qr = makeQr(bytesOf(length, 7));
    return [qr.version, qr.level];
  };
  assert.eq(pick(7), [1, 'H']);
  assert.eq(pick(11), [1, 'Q']);
  assert.eq(pick(14), [1, 'M']);
  assert.eq(pick(17), [1, 'L']);
  assert.eq(pick(18), [2, 'Q']);
  assert.eq(pick(21), [2, 'M']);
  assert.eq(pick(27), [2, 'L']);
  assert.eq(pick(53), [3, 'L']);
  assert.eq(pick(54), [4, 'M']);
  assert.eq(pick(271), [10, 'L']);
  assert.throws(() => makeQr(bytesOf(272, 1)), 'too much');
  assert.ok(new QrTooBigError('x') instanceof Error);
});

test('qr: the same bytes always make the same code', () => {
  const a = makeQr(bytesOf(40, 3));
  const b = makeQr(bytesOf(40, 3));
  assert.eq(a.modules, b.modules);
  assert.ok(JSON.stringify(a.modules) !== JSON.stringify(makeQr(bytesOf(40, 4)).modules));
});

test('qr climb: a climb is a few bytes and comes back as it was, apart from what is left out on purpose', () => {
  const bytes = climbToQrBytes(wall, climb());
  assert.eq(bytes[0], QR_MARK);
  assert.ok(isQrClimb(bytes));
  assert.ok(bytes.length <= 60, `a 12-hold climb is ${bytes.length} bytes`);
  const parsed = qrBytesToShare(bytes, NOW);
  assert.eq([parsed.wallKey, parsed.wallName, parsed.skipped, parsed.contentIds], ['av-wall', 'av-wall', 0, true]);
  const [back] = parsed.climbs;
  assert.eq([back.name, back.grade, back.author, back.comment], ['Swoobap', 6, 'zeke', '']);
  assert.eq(back.holds, '12:foot,40:foot,41:foot,122:hand,159:hand,230:hand,231:hand,303:foot,386:start,500:hand,540:hand,595:finish');
  assert.eq([back.createdAt, back.updatedAt], [NOW, NOW], 'the dates are the time it was scanned');
  assert.ok(/^qr-[0-9a-f]{24}$/.test(back.id), back.id);
});

test('qr climb: no grade, no author, and names with accents and emoji survive', () => {
  const plain = qrBytesToShare(climbToQrBytes(wall, climb({ grade: null, author: '', name: 'Crème brûlée ☕', holds: '5:start,9:finish' })), NOW).climbs[0];
  assert.eq([plain.grade, plain.author, plain.name, plain.holds], [null, '', 'Crème brûlée ☕', '5:start,9:finish']);
  const v0 = qrBytesToShare(climbToQrBytes(wall, climb({ grade: 0 })), NOW).climbs[0];
  assert.eq(v0.grade, 0, 'V0 is a grade, not "no grade"');
  const hard = qrBytesToShare(climbToQrBytes(wall, climb({ grade: 17 })), NOW).climbs[0];
  assert.eq(hard.grade, 17);
});

test('qr climb: the id comes from the bytes, so the same code is the same climb and different climbs differ', () => {
  const idOf = (over) => qrBytesToShare(climbToQrBytes(wall, climb(over)), NOW).climbs[0].id;
  assert.eq(idOf({}), idOf({ comment: 'something else', updatedAt: 1, id: 'another-id-entirely-1' }), 'what is not in the code does not matter');
  assert.ok(idOf({}) !== idOf({ name: 'Swoobap 2' }));
  assert.ok(idOf({}) !== idOf({ grade: 7 }));
  assert.ok(idOf({}) !== idOf({ holds: '122:hand,386:start,595:finish' }));
  assert.eq(qrBytesToShare(climbToQrBytes(wall, climb()), NOW).climbs[0].id, qrBytesToShare(climbToQrBytes(wall, climb()), NOW + 99999).climbs[0].id, 'and not the time either');
});

test('qr climb: anything that is not a whole SprayWall climb is refused with a readable message', () => {
  const good = [...climbToQrBytes(wall, climb())];
  const refuse = (bytes, part) => assert.throws(() => qrBytesToShare(Uint8Array.from(bytes), NOW), part);
  refuse([...new TextEncoder().encode('https://example.com')], 'not a SprayWall climb');
  refuse([], 'not a SprayWall climb');
  refuse(good.slice(0, 20), 'damaged');
  refuse([...good, 0], 'damaged');
  refuse([QR_MARK, 3, 0x61, 0x62, 0x63, 0, 0, 0, 0, 0], 'damaged'); // no holds at all
  refuse([QR_MARK, 5, 0x62, 0x61, 0x64, 0x20, 0x21, 0, 3, 0x61, 0x62, 0x63, 0, 1, 4], 'wall');
  refuse([QR_MARK, 3, 0x61, 0x62, 0x63, 90, 3, 0x61, 0x62, 0x63, 0, 1, 4], 'damaged'); // a grade that does not exist
  for (const cut of [2, 3, 5, 9, 15]) assert.throws(() => qrBytesToShare(Uint8Array.from(good.slice(0, cut)), NOW), 'damaged');
});

test('qr climb: a typical climb is a small code, and the biggest sensible one still fits', () => {
  assert.eq(makeQr(climbToQrBytes(wall, climb())).version <= 4, true, 'a 12-hold climb is at most 33 squares across');
  const few = makeQr(climbToQrBytes(wall, climb({ author: '', holds: '5:start,9:hand,12:finish' })));
  assert.eq(few.version <= 3, true, `a short climb is at most 29 squares across (version ${few.version})`);
  const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [100 + i * 5, i === 0 ? 'start' : i === 79 ? 'finish' : 'hand']));
  const big = climb({ holds: Object.entries(many).map(([id, role]) => `${id}:${role}`).join(',') });
  assert.ok(makeQr(climbToQrBytes(wall, big)).version <= MAX_VERSION, 'an 80-hold climb still fits');
});

test('qr climb: a made code is read back by a real reader and gives the same climb', async () => {
  const jsQR = await reader();
  for (const over of [{}, { grade: null, author: '' }, { name: 'Crème brûlée ☕', holds: '1:start,2:finish' }]) {
    const bytes = climbToQrBytes(wall, climb(over));
    const found = read(jsQR, makeQr(bytes), 3);
    assert.ok(found, 'the reader found the code');
    assert.eq(qrBytesToShare(found.binaryData, NOW), qrBytesToShare(bytes, NOW));
  }
});

test('qr climb: scanning a code twice finds the first copy; a deleted climb comes back; a climb of the same name is not confused', async () => {
  let time = 1_900_000_000_000;
  const repo = new Repo(new MemoryStore(), () => (time += 1000));
  await repo.saveWall({ key: 'av-wall', name: 'AV wall', image: new Blob(['x']), imageWidth: 100, imageHeight: 200, holds: [{ id: 1, x: 0.5, y: 0.5, r: 0.02, outline: null }], angle: null });
  const scan = (over) => qrBytesToShare(climbToQrBytes(wall, climb(over)), time);

  const first = await repo.planImport(scan({}));
  assert.eq(first.items.map((item) => item.status), ['new']);
  assert.eq(await repo.applyImport(first), { added: 1, updated: 0 });
  const id = first.items[0].climb.id;
  await repo.saveClimb({ ...(await repo.getClimb(id)), comment: 'my own note' }); // edited afterwards: the code must not undo it

  time += 60_000;
  const again = await repo.planImport(scan({}));
  assert.eq(again.items.map((item) => item.status), ['same'], 'the second scan says you already have it');
  assert.eq(await repo.applyImport(again), { added: 0, updated: 0 });
  assert.eq((await repo.getClimb(id)).comment, 'my own note');

  const other = await repo.planImport(scan({ name: 'Swoobap' , grade: 7 }));
  assert.eq(other.items.map((item) => item.status), ['new'], 'a different climb is a new one');

  await repo.deleteClimb(id);
  time += 60_000;
  assert.eq((await repo.planImport(scan({}))).items.map((item) => item.status), ['new'], 'a climb you deleted can be scanned back in');
});
