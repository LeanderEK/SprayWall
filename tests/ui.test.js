import { assert, test } from './harness.js';
import { FakeFirebase } from './fakefirebase.js';
import { drag, pinch, tap } from './touch.js';
import { app } from '../site/src/app.js';
import { DEFAULTS, memoryFor } from '../site/src/defaults.js';
import { FirestoreRemote } from '../site/src/data/firestore.js';
import { MemoryStore, Repo } from '../site/src/data/repo.js';
import { SyncService } from '../site/src/data/sync.js';
import { climbToQrBytes, qrBytesToShare } from '../site/src/domain/qrshare.js';
import { makeQr, qrPixels } from '../site/src/domain/qr.js';
import { linkFor, makeShare, packShare, parseShare } from '../site/src/domain/share.js';
import { Viewport } from '../site/src/domain/viewport.js';
import { mountEditor } from '../site/src/ui/editor.js';
import { mountImporter } from '../site/src/ui/importer.js';
import { mountList } from '../site/src/ui/list.js';
import { loadReader, openQrScanner, shareFromScan } from '../site/src/ui/qr.js';
import { openSharingSheet } from '../site/src/ui/sharing.js';
import { askForAccount } from '../site/src/ui/account.js';
import { askForUsername } from '../site/src/ui/username.js';
import { openSyncSheet } from '../site/src/ui/syncsheet.js';
import { mountViewer } from '../site/src/ui/viewer.js';
import { mountWalls } from '../site/src/ui/walls.js';
import { HoldPaths, PAINT, WallView, drawWall, outlinePad } from '../site/src/ui/wallview.js';
import { h, keyboard, openSheet, promptDialog } from '../site/src/ui/dom.js';

// These tests put the real screens on the page and use them the way a person would: tapping, typing, swiping, pinching.
// (Pages that are not being looked at do not get their animation frames, so nothing here waits for one.)

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stage = () => document.getElementById('stage');

/** A 400 x 500 grey wall with a 3 x 3 grid of square holds, numbered 1 to 9 left to right, top to bottom. */
async function testWall() {
  const canvas = document.createElement('canvas');
  canvas.width = 400;
  canvas.height = 500;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, 400, 500);
  const holds = [];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const id = row * 3 + col + 1;
      const x = 0.2 + col * 0.3;
      const y = 0.2 + row * 0.3;
      ctx.fillStyle = '#fff';
      ctx.fillRect(x * 400 - 20, y * 500 - 20, 40, 40);
      const hw = 0.05;
      const hh = 0.04;
      holds.push({ id, x, y, r: 0.05, outline: [[x - hw, y - hh], [x + hw, y - hh], [x + hw, y + hh], [x - hw, y + hh]] });
    }
  }
  const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return { key: 'test-wall', name: 'Test wall', image, imageWidth: 400, imageHeight: 500, holds, angle: null };
}

/** A fresh app with a wall, and a stand-in for navigation that remembers where it was asked to go. */
async function freshApp({ withWall = true } = {}) {
  let clock = 1_000_000; // each save a second later, so "newest first" has an answer
  const repo = new Repo(new MemoryStore(), () => (clock += 1000));
  await repo.setUsername('tester');
  const wall = await testWall();
  if (withWall) await repo.saveWall(wall);
  const visits = [];
  app.repo = repo;
  app.query = { text: '', minGrade: 0, maxGrade: 17, minStars: 0, scope: 'all', sort: 'newest' };
  app.pending = null;
  app.sync = null;
  app.setupHooks = {};
  app.leaveGuard = null;
  app.nav = { go: (path) => visits.push(['go', path]), replace: (path) => visits.push(['replace', path]), back: (path) => visits.push(['back', path]) };
  document.querySelectorAll('.sheet, .dialog, .backdrop, .toast').forEach((el) => el.remove());
  stage().replaceChildren();
  const root = document.createElement('div');
  root.className = 'screen';
  stage().append(root);
  return { repo, wall, root, visits };
}

/** Where on the page a hold sits, given how the wall view is currently zoomed and moved. */
function screenPoint(view, hold) {
  const rect = view.canvas.getBoundingClientRect();
  const vp = new Viewport(view.size.w, view.size.h, view.aspect);
  return [
    rect.left + view.size.w / 2 + view.offset.x + (hold.x * vp.contentW - vp.contentW / 2) * view.zoom,
    rect.top + view.size.h / 2 + view.offset.y + (hold.y * vp.contentH - vp.contentH / 2) * view.zoom,
  ];
}

const climbData = (over = {}) => ({ wallKey: 'test-wall', name: 'First', grade: 4, stars: 3, comment: '', holds: '1:start,5:hand', ...over });
const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
const buttonWith = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const typeInto = (input, value) => {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
};

/** How much of a canvas is painted, and how much of that is not black: a blank or black picture shows up here. */
function look(canvas) {
  const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  let painted = 0;
  let bright = 0;
  let samples = 0;
  for (let i = 0; i < data.length; i += 4 * 61) {
    samples++;
    if (data[i + 3] > 0) painted++;
    if (data[i] + data[i + 1] + data[i + 2] > 150) bright++;
  }
  return { painted: painted / samples, bright: bright / samples };
}

async function wallViewWith(marks = {}, options = {}) {
  const { wall } = await freshApp();
  const stored = await app.repo.getWall('test-wall');
  const picture = await createImageBitmap(stored.image);
  const view = new WallView(options);
  view.el.style.cssText = 'width:375px;height:600px;position:relative';
  stage().append(view.el);
  view.setWall(stored, picture);
  view.setMarks(marks);
  view.setPaint(PAINT.climbBright);
  view.renderNow();
  return { view, wall: stored };
}

// ---- the wall view: drawing and gestures ----

test('wall view: the wall is drawn, not blank or black', async () => {
  const { view } = await wallViewWith();
  const result = look(view.canvas);
  assert.ok(result.painted > 0.5, `painted ${result.painted}`);
  assert.ok(result.bright > 0.3, `bright ${result.bright}`);
});

test('wall view: pinching in zooms and the wall stays visible; pinching out brings it back', async () => {
  const { view } = await wallViewWith();
  const rect = view.canvas.getBoundingClientRect();
  const mid = [rect.left + rect.width / 2, rect.top + rect.height / 2];
  await pinch(view.canvas, mid, 60, 260);
  assert.ok(view.zoom > 2, `zoom ${view.zoom}`);
  view.renderNow();
  const zoomed = look(view.canvas);
  assert.ok(zoomed.painted > 0.5 && zoomed.bright > 0.2, `blank when zoomed in: ${JSON.stringify(zoomed)}`);
  await pinch(view.canvas, mid, 260, 60);
  assert.near(view.zoom, 1, 0.001);
  assert.eq(view.offset, { x: 0, y: 0 });
  view.renderNow();
  assert.ok(look(view.canvas).painted > 0.5);
});

test('wall view: a pinch that ends with one finger still down keeps the wall visible and is not a tap', async () => {
  const taps = [];
  const { view } = await wallViewWith({}, { onTapHold: (hold) => taps.push(hold.id) });
  const rect = view.canvas.getBoundingClientRect();
  const mid = [rect.left + rect.width / 2, rect.top + rect.height / 2];
  await pinch(view.canvas, mid, 60, 220, { lift: false });
  view.canvas.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2, pointerType: 'touch', clientX: mid[0] + 110, clientY: mid[1], bubbles: true }));
  view.canvas.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, pointerType: 'touch', clientX: mid[0] - 110, clientY: mid[1], bubbles: true }));
  view.renderNow();
  assert.ok(look(view.canvas).painted > 0.5);
  assert.eq(taps, []);
  assert.ok(Number.isFinite(view.offset.x) && Number.isFinite(view.offset.y));
});

test('wall view: a one-finger drag pans a zoomed wall and does not page; at zoom 1 it pages', async () => {
  const dragged = [];
  const ended = [];
  const { view } = await wallViewWith({}, { pager: { onDrag: (dx) => dragged.push(dx), onEnd: (dx, v, cancelled) => ended.push([Math.round(dx), cancelled]) } });
  const rect = view.canvas.getBoundingClientRect();
  const mid = [rect.left + rect.width / 2, rect.top + rect.height / 2];
  await drag(view.canvas, [mid[0] + 100, mid[1]], [mid[0] - 100, mid[1]]);
  assert.ok(dragged.length > 0, 'at zoom 1 the drag is reported to the pager');
  assert.eq(ended, [[-200, false]]);
  await pinch(view.canvas, mid, 60, 260);
  dragged.length = 0;
  ended.length = 0;
  const before = { ...view.offset };
  await drag(view.canvas, [mid[0] + 60, mid[1]], [mid[0] - 60, mid[1]]);
  assert.eq([dragged.length, ended.length], [0, 0], 'zoomed in, the drag belongs to the wall');
  assert.ok(view.offset.x < before.x, 'and it moved the wall');
});

test('wall view: tapping a hold reports it; tapping bare wall does not; a drag is not a tap', async () => {
  const taps = [];
  const { view, wall } = await wallViewWith({}, { onTapHold: (hold) => taps.push(hold.id) });
  const five = wall.holds[4];
  const [x, y] = screenPoint(view, five);
  tap(view.canvas, x, y);
  assert.eq(taps, [5]);
  const rect = view.canvas.getBoundingClientRect();
  tap(view.canvas, rect.left + 3, rect.top + 3);
  assert.eq(taps, [5]);
  await drag(view.canvas, [x, y], [x + 30, y + 30], { release: true });
  assert.eq(taps, [5]);
});

test('wall view: a small hold inside a big one is drawn with its own ring', async () => {
  const { view, wall } = await wallViewWith();
  const big = { id: 100, x: 0.5, y: 0.5, r: 0.2, outline: [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]] };
  const small = { id: 99, x: 0.5, y: 0.5, r: 0.02, outline: [[0.48, 0.49], [0.52, 0.49], [0.52, 0.51], [0.48, 0.51]] };
  view.setWall({ ...wall, holds: [small, big] }, await createImageBitmap(wall.image));
  view.setPaint(PAINT.climb);
  view.setMarks({ 99: 'hand', 100: 'foot' });
  view.renderNow();
  // the small hold's blue ring must show on top of the big hold's orange tint
  const c = view.canvas;
  const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let blue = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] < 90 && data[i + 1] > 140 && data[i + 2] > 200) blue++;
  assert.ok(blue > 20, `the small hold's ring was covered (found ${blue} blue pixels)`);
});

// ---- the editor ----

test('editor: choose a type, tap holds, undo, erase, save: the climb is stored with those holds', async () => {
  const { repo, root, visits } = await freshApp();
  const screen = await mountEditor(root, { id: 'new' });
  const view = root.querySelector('.wallview').wallView;
  view.renderNow();
  const holds = view.wall.holds;
  const press = (n) => tap(view.canvas, ...screenPoint(view, holds[n - 1]));
  assert.ok(buttonWith(root, 'Save').disabled, 'cannot save an empty climb');
  press(1); // Start is the type to begin with
  assert.ok(buttonWith(root, 'Save').disabled && root.querySelector('.brush-hint').textContent.includes('Finish hold'), 'a Finish hold is still needed');
  click(buttonWith(root, 'Hand'));
  press(2);
  press(3);
  press(4);
  press(4); // tapping a lit hold of the same type again takes it off
  press(6);
  click(root.querySelector('[aria-label="Undo"]')); // undo the last tap (hold 6)
  click(buttonWith(root, 'Erase'));
  press(2); // erase hold 2
  click(buttonWith(root, 'Foot'));
  press(9);
  assert.ok(buttonWith(root, 'Save').disabled, 'still no Finish hold: it cannot be saved yet');
  click(buttonWith(root, 'Finish'));
  press(7);
  assert.ok(!buttonWith(root, 'Save').disabled, 'with a start and a finish it can be saved');
  click(buttonWith(root, 'Save'));
  const sheet = document.querySelector('.sheet');
  assert.ok(sheet, 'the save sheet opens');
  assert.ok(sheet.querySelector('button.primary').disabled, 'a name is needed');
  typeInto(sheet.querySelector('input[type=text]'), '  Corner crimp  ');
  const slider = sheet.querySelector('input[type=range]');
  typeInto(slider, '7'); // stop 7 is V6
  assert.ok(!sheet.querySelector('.star-btn'), 'there are no stars to set: a rating belongs to each person');
  typeInto(sheet.querySelector('textarea'), 'Stay low');
  click(sheet.querySelector('button.primary'));
  await wait(200);
  const [saved] = await repo.listClimbs('test-wall');
  assert.eq(saved.holds, '1:start,3:hand,7:finish,9:foot');
  assert.eq([saved.name, saved.grade, saved.comment, 'stars' in saved, saved.author, saved.publishedAt], ['Corner crimp', 6, 'Stay low', false, 'tester', undefined]);
  assert.eq(visits.at(-1), ['replace', `/climb/${saved.id}`]);
  assert.ok(!document.querySelector('.sheet'), 'the sheet closes');
  screen.destroy();
});

test('editor: the eye button hides and shows the outlines; Clear all empties the climb', async () => {
  const { root } = await freshApp();
  await mountEditor(root, { id: 'new' });
  const view = root.querySelector('.wallview').wallView;
  assert.eq(view.paint.outlineOthers, false, 'the white outlines are hidden to start with');
  click(root.querySelector('[aria-label="Show hold outlines"]'));
  assert.eq(view.paint.outlineOthers, true);
  click(root.querySelector('[aria-label="Hide hold outlines"]'));
  assert.eq(view.paint.outlineOthers, false);
  view.renderNow();
  tap(view.canvas, ...screenPoint(view, view.wall.holds[0]));
  assert.eq(Object.keys(view.marks).length, 1);
  click(buttonWith(root, 'Clear all'));
  assert.eq(Object.keys(view.marks).length, 0);
});

test('editor: changing an existing climb keeps it one climb and keeps its setter', async () => {
  const { repo, root, visits } = await freshApp();
  await repo.setMeta('author', 'leander');
  const made = await repo.saveClimb(climbData({ holds: '1:start,5:hand,9:finish' }));
  await mountEditor(root, { id: made.id });
  const view = root.querySelector('.wallview').wallView;
  view.renderNow();
  assert.eq(Object.keys(view.marks).length, 3);
  click(buttonWith(root, 'Hand'));
  tap(view.canvas, ...screenPoint(view, view.wall.holds[7]));
  click(buttonWith(root, 'Save'));
  const sheet = document.querySelector('.sheet');
  assert.eq(sheet.querySelector('input[type=text]').value, 'First');
  click(sheet.querySelector('button.primary'));
  await wait(200);
  const all = await repo.listClimbs('test-wall');
  assert.eq(all.length, 1);
  assert.eq(all[0].holds, '1:start,5:hand,8:hand,9:finish');
  assert.eq(all[0].author, 'leander');
  assert.eq(visits.at(-1), ['back', `/climb/${made.id}`]);
});

// ---- the list ----

test('list: shows climbs, searches, sorts, and opens one', async () => {
  const { repo, root, visits } = await freshApp();
  await repo.saveClimb(climbData({ name: 'Alpha', grade: 2, stars: 1 }));
  await repo.saveClimb(climbData({ name: 'Bravo', grade: 6, stars: 5, comment: 'reachy' }));
  await repo.saveClimb(climbData({ name: 'Charlie', grade: null, stars: 3 }));
  const screen = await mountList(root);
  const names = () => [...root.querySelectorAll('.row .row-name')].map((el) => el.textContent);
  assert.eq(names(), ['Charlie', 'Bravo', 'Alpha']);
  assert.eq(root.querySelector('.bar-name').textContent, 'Test wall');
  const search = root.querySelector('input[type=search]');
  typeInto(search, 'reach');
  assert.eq(names(), ['Bravo']);
  typeInto(search, '');
  const sort = root.querySelector('select');
  sort.value = 'hardest';
  sort.dispatchEvent(new Event('change'));
  assert.eq(names(), ['Bravo', 'Alpha', 'Charlie']);
  click(root.querySelectorAll('.row')[1]);
  assert.eq(visits.at(-1)[0], 'go');
  assert.ok(visits.at(-1)[1].startsWith('/climb/'));
  typeInto(search, 'nothing matches this');
  assert.ok(root.querySelector('.empty h2').textContent.includes('Nothing matches'));
  screen.destroy();
});

test('list: with no wall it asks you to set one up; with no climbs it says so', async () => {
  const { root, visits, repo } = await freshApp({ withWall: false });
  const screen = await mountList(root);
  assert.ok(root.querySelector('.empty h2').textContent.includes('No wall yet'));
  assert.ok(root.querySelector('.fab').hidden);
  click(buttonWith(root, 'Set up a wall'));
  assert.eq(visits.at(-1), ['go', '/walls']);
  screen.destroy();
  await repo.saveWall(await testWall());
  root.replaceChildren();
  const screen2 = await mountList(root);
  assert.ok(root.querySelector('.empty h2').textContent.includes('No climbs yet'));
  screen2.destroy();
});

// ---- the viewer ----

test('viewer: shows the climb, and the arrow keys and swipes move through the list in its order', async () => {
  const { repo, root } = await freshApp();
  const a = await repo.saveClimb(climbData({ name: 'Alpha', comment: 'first one' }));
  const b = await repo.saveClimb(climbData({ name: 'Bravo' }));
  const c = await repo.saveClimb(climbData({ name: 'Charlie' }));
  const screen = await mountViewer(root, { id: b.id });
  const title = () => `${root.querySelector('.caption-name').textContent} ${root.querySelector('.bar-count').textContent}`;
  assert.eq(title(), 'Bravo 2 of 3'); // newest first: Charlie, Bravo, Alpha
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
  await wait(600);
  assert.eq(title(), 'Alpha 3 of 3');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
  await wait(600);
  assert.eq(title(), 'Alpha 3 of 3', 'the end of the list stays put');
  const center = root.querySelectorAll('.slide canvas')[1];
  await drag(center, [300, 300], [60, 300]);
  await drag(center, [60, 300], [300, 300]);
  await wait(700);
  assert.eq(title(), 'Bravo 2 of 3');
  screen.destroy();
  assert.ok(a && c);
});

test('viewer: a drag with the list filtered only goes through the filtered climbs', async () => {
  const { repo, root } = await freshApp();
  await repo.saveClimb(climbData({ name: 'Easy', grade: 1 }));
  const hard1 = await repo.saveClimb(climbData({ name: 'Hard one', grade: 7 }));
  await repo.saveClimb(climbData({ name: 'Hard two', grade: 8 }));
  app.query = { ...app.query, minGrade: 7, maxGrade: 17 };
  const screen = await mountViewer(root, { id: hard1.id });
  assert.ok(root.querySelector('.bar-count').textContent.endsWith('of 2'));
  screen.destroy();
});

test('viewer: the name and grade are in a small strip above the wall, and the info button shows the rest and lets you rate', async () => {
  const { repo, root } = await freshApp();
  await repo.setUsername('zeke');
  const made = await repo.saveClimb(climbData({ name: 'Swoobap', grade: 6, comment: 'Directional holds.\nSomewhat powerful.' }));
  const bare = await repo.saveClimb(climbData({ name: 'Bare', grade: null, comment: '' }));
  const screen = await mountViewer(root, { id: made.id });
  const order = [...root.children].map((el) => el.className.split(' ')[0]);
  assert.ok(order.indexOf('caption') > order.indexOf('bar') && order.indexOf('caption') < order.indexOf('pager'), `the strip sits between the bar and the wall (${order})`);
  assert.eq(root.querySelector('.caption-name').textContent, 'Swoobap');
  assert.eq(root.querySelector('.caption-grade').textContent, 'V6');
  assert.ok(!root.querySelector('.info, .info-comment'), 'there is no big panel under the wall any more');
  assert.ok(!document.querySelector('.sheet'), 'the details are hidden until the info button is pressed');

  click(root.querySelector('[aria-label="Climb info"]'));
  const sheet = document.querySelector('.sheet');
  assert.ok(sheet, 'the info button opens a panel');
  assert.eq(sheet.querySelector('h2').textContent, 'Swoobap');
  assert.eq(sheet.querySelector('.detail-grade').textContent, 'V6');
  assert.ok(sheet.querySelector('.detail-by').textContent.includes('by zeke') && sheet.querySelector('.detail-by .tag').textContent === 'Draft');
  assert.eq(sheet.querySelector('.detail-comment').textContent, 'Directional holds.\nSomewhat powerful.');
  assert.eq(sheet.querySelectorAll('.star-on').length, 0, 'you have not rated it yet');
  assert.eq(sheet.querySelectorAll('.star-btn').length, 3, 'there are three stars to give');
  click(sheet.querySelectorAll('.star-btn')[2]); // three stars
  await wait(100);
  assert.eq(await repo.getRating(made.id), 3, 'the rating is saved on this phone');
  assert.eq(sheet.querySelectorAll('.star-on').length, 3);
  click(sheet.querySelectorAll('.star-btn')[2]); // the same star again takes the rating away
  await wait(100);
  assert.eq(await repo.getRating(made.id), 0);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  assert.ok(!document.querySelector('.sheet'), 'Escape closes it');
  screen.destroy();
  root.replaceChildren();

  const second = await mountViewer(root, { id: bare.id });
  assert.eq(root.querySelector('.caption-grade').textContent, '—');
  click(root.querySelector('[aria-label="Climb info"]'));
  assert.eq(document.querySelector('.sheet .detail-comment').textContent, 'No comment.');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  second.destroy();
});

test('viewer: the eye button switches between dimmed and whole wall', async () => {
  const { repo, root } = await freshApp();
  const made = await repo.saveClimb(climbData());
  const screen = await mountViewer(root, { id: made.id });
  const center = root.querySelectorAll('.wallview')[1].wallView;
  assert.eq(center.paint.dim, 0.4);
  click(root.querySelector('[aria-label="Show the whole wall"]'));
  assert.eq(center.paint.dim, 0);
  click(root.querySelector('[aria-label="Dim the wall again"]'));
  assert.eq(center.paint.dim, 0.4);
  screen.destroy();
});

// ---- importing ----

const wire = (id, over = {}) => ({ id, name: 'Shared', grade: 4, stars: 3, comment: 'note', author: 'zeke', holds: '1:start,2:hand', createdAt: 5000, updatedAt: 9000, ...over });
const shareOf = (climbs, key = 'test-wall') => parseShare({ format: 'spraywall-climbs', version: 1, wall: { key, name: 'Test wall' }, climbs }, 1_900_000_000_000);

test('import review: shows what is new, and Import saves it', async () => {
  const { repo, root, visits } = await freshApp();
  const mine = await repo.saveClimb(climbData({ name: 'Mine' }));
  app.pending = shareOf([wire('shared-climb-0001'), wire(mine.id, { name: 'Mine', updatedAt: 1 })]);
  const screen = await mountImporter(root, { payload: null });
  const badges = [...root.querySelectorAll('.badge')].map((b) => b.textContent);
  assert.eq(badges, ['New', 'You have a newer version']);
  const button = buttonWith(root, 'Import 1 climb');
  assert.ok(button && !button.disabled);
  click(button);
  await wait(300);
  assert.eq((await repo.listClimbs('test-wall')).map((c) => c.name).sort(), ['Mine', 'Shared']);
  assert.eq(visits.at(-1), ['replace', '/climb/shared-climb-0001']);
  screen.destroy();
});

test('import review: climbs for a wall you do not have cannot be imported, and the page says why', async () => {
  const { root, visits } = await freshApp();
  app.pending = shareOf([wire('shared-climb-0001')], 'other-wall');
  const screen = await mountImporter(root, { payload: null });
  assert.ok(root.querySelector('.banner.warn').textContent.includes('not on this phone yet'));
  assert.ok([...root.querySelectorAll('button')].find((b) => b.textContent.startsWith('Import'))?.disabled);
  click(buttonWith(root, 'Walls'));
  assert.eq(visits.at(-1), ['replace', '/walls']);
  screen.destroy();
});

test('import review: text from a stranger is shown as text, never run as HTML', async () => {
  const { root } = await freshApp();
  app.pending = shareOf([wire('shared-climb-0001', { name: '<img src=x onerror="window.__pwned=1">', comment: '<script>window.__pwned=1</script>', author: '<b>x</b>' })]);
  const screen = await mountImporter(root, { payload: null });
  await wait(50);
  assert.ok(root.querySelector('.row-name').textContent.startsWith('<img'));
  assert.eq(root.querySelector('.row-name img'), null);
  assert.eq(window.__pwned, undefined);
  screen.destroy();
});

test('import review: a damaged link shows a readable message instead of breaking', async () => {
  const { root } = await freshApp();
  const screen = await mountImporter(root, { payload: 'zAAAAAAAAAAAA' });
  assert.ok(root.querySelector('.empty h2').textContent.includes('Nothing to import'));
  assert.ok(root.querySelector('.empty p').textContent.length > 10);
  screen.destroy?.();
});

// ---- walls ----

test('walls: the list shows the wall, rename works from the dialog, and delete asks first', async () => {
  const { repo, root } = await freshApp();
  await repo.saveClimb(climbData());
  const screen = await mountWalls(root);
  assert.eq(root.querySelector('.row-name').textContent, 'Test wall');
  click(root.querySelector('[aria-label="Rename Test wall"]'));
  const dialog = document.querySelector('.dialog');
  typeInto(dialog.querySelector('input'), 'The Spray Wall');
  click(buttonWith(dialog, 'Save'));
  await wait(300);
  assert.eq((await repo.getWall('test-wall')).name, 'The Spray Wall');
  assert.eq(root.querySelector('.row-name').textContent, 'The Spray Wall');
  click(root.querySelector('[aria-label="Delete The Spray Wall"]'));
  await wait(100);
  const confirm = document.querySelector('.dialog');
  assert.ok(confirm.textContent.includes('1 climb'), 'the question says how many climbs go with it');
  click(buttonWith(confirm, 'Cancel'));
  await wait(50);
  assert.ok(await repo.getWall('test-wall'), 'cancel keeps it');
  click(root.querySelector('[aria-label="Delete The Spray Wall"]'));
  await wait(100);
  click(buttonWith(document.querySelector('.dialog'), 'Delete'));
  await wait(300);
  assert.eq(await repo.getWall('test-wall'), undefined);
  assert.eq((await repo.listClimbs('test-wall')).length, 0);
  screen.destroy();
});

// ---- sync ----

/** The app's sync, talking to a stand-in for Firebase. */
async function syncWith(repo, backend = new FakeFirebase()) {
  const tokens = { load: () => repo.getMeta('syncAuth'), save: (auth) => repo.setMetaQuietly('syncAuth', auth) };
  const remote = new FirestoreRemote({ config: { apiKey: backend.apiKey, projectId: backend.projectId }, tokens, fetchImpl: backend.fetch, now: () => backend.clock.now });
  app.sync = new SyncService({ repo, remote, now: () => backend.clock.now });
  await app.sync.signUp('tester', 'tester-password');
  return backend;
}
const topSheet = () => [...document.querySelectorAll('.sheet')].at(-1);

test('sync sheet: with no Firebase project the share sheet does not mention sync, and the panel says so', async () => {
  const { repo } = await freshApp();
  app.sync = new SyncService({ repo, remote: null });
  await openSharingSheet();
  assert.ok(!topSheet().textContent.includes('Sync with friends'));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await openSyncSheet();
  assert.ok(topSheet().textContent.includes('not switched on'));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  app.sync = null;
});

test('sync sheet: starting a board shows its code and how it went, and stopping goes back to the start', async () => {
  const { repo } = await freshApp();
  const backend = await syncWith(repo);
  await repo.saveClimb(climbData({ name: 'Sent along' }));
  await openSharingSheet();
  assert.ok(topSheet().textContent.includes('Sync with friends'));
  click(buttonWith(topSheet(), 'Set up sync'));
  await wait(100);
  assert.eq(topSheet().querySelector('h2').textContent, 'Sync with friends');
  click(buttonWith(topSheet(), 'Start a board'));
  await wait(400);
  const code = topSheet().querySelector('.board-code').textContent;
  assert.ok(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/.test(code), code);
  assert.ok(topSheet().textContent.includes('Synced just now'), topSheet().textContent);
  assert.eq([...backend.docs.keys()].filter((path) => path.includes('/climbs/')).length, 0, 'starting a board uploads nothing by itself');
  assert.eq((await repo.getSyncSetup('test-wall')).code, code.replaceAll('-', ''));
  assert.ok(buttonWith(topSheet(), 'Copy') && buttonWith(topSheet(), 'Share') && buttonWith(topSheet(), 'Check for new climbs'));

  click(buttonWith(topSheet(), 'Stop syncing on this phone'));
  await wait(50);
  click(buttonWith(document.querySelector('.dialog'), 'Stop syncing'));
  await wait(200);
  assert.ok(buttonWith(topSheet(), 'Start a board'), 'back to the start');
  assert.eq(await repo.getSyncSetup('test-wall'), undefined);
  assert.eq((await repo.listClimbs('test-wall')).length, 1, 'the climbs stay');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  app.sync = null;
});

test('sync sheet: with no account the board can be seen, and the sheet says what needs an account', async () => {
  const { repo } = await freshApp();
  await syncWith(repo);
  await app.sync.createBoard('test-wall');
  await app.sync.signOut();
  await openSyncSheet();
  const text = () => topSheet().textContent;
  const tidy = () => !text().includes('[object') && !text().includes('null');
  assert.ok(text().includes('You have no account yet') && buttonWith(topSheet(), 'Make an account to upload') && buttonWith(topSheet(), 'Check for new climbs'), text());
  assert.ok(tidy(), 'nothing is printed as an object or as null: ' + text());

  click(buttonWith(topSheet(), 'Stop syncing on this phone'));
  await wait(50);
  click(buttonWith(document.querySelector('.dialog'), 'Stop syncing'));
  await wait(200);
  assert.ok(buttonWith(topSheet(), 'Make an account to start a board') && !buttonWith(topSheet(), 'Start a board'), 'starting a board asks for an account');
  assert.ok(text().includes('Joining a board does not') && buttonWith(topSheet(), 'Join'), 'but joining is open to everyone: ' + text());
  assert.ok(tidy(), 'and again nothing is printed as an object or as null: ' + text());
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  app.sync = null;
});

test('sync sheet: a wrong code, a code nobody has, and no connection are each explained', async () => {
  const { repo } = await freshApp();
  const backend = await syncWith(repo);
  await openSyncSheet();
  const input = topSheet().querySelector('input[aria-label="Board code"]');
  typeInto(input, 'hello');
  click(buttonWith(topSheet(), 'Join'));
  await wait(200);
  assert.ok(topSheet().textContent.includes('does not look like a board code'), topSheet().textContent);
  typeInto(topSheet().querySelector('input[aria-label="Board code"]'), 'abcd-efgh-jkmn-pqrs');
  click(buttonWith(topSheet(), 'Join'));
  await wait(300);
  assert.ok(topSheet().textContent.includes('no board with that code'), topSheet().textContent);
  backend.offline = true;
  click(buttonWith(topSheet(), 'Start a board'));
  await wait(300);
  assert.ok(topSheet().textContent.includes('no connection'), topSheet().textContent);
  assert.eq(await repo.getSyncSetup('test-wall'), undefined, 'nothing was set up');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  app.sync = null;
});

// ---- usernames, drafts, uploading ----

test('username: asked for until a good one is given, with no way to skip it', async () => {
  const { root } = await freshApp();
  const saved = [];
  const waiting = askForUsername(async (name) => {
    if (name === 'taken') throw new Error('Not that one.');
    saved.push(name);
    return name;
  });
  const dialog = document.querySelector('.dialog');
  assert.ok(dialog.textContent.includes('Choose a username') && dialog.textContent.includes('cannot be changed'));
  assert.ok(!buttonWith(dialog, 'Cancel'), 'there is no way to skip it');
  click(buttonWith(dialog, 'Continue'));
  assert.ok(dialog.querySelector('[role=alert]').textContent.includes('3 to 20'), 'an empty name is refused');
  typeInto(dialog.querySelector('input'), 'x');
  click(buttonWith(dialog, 'Continue'));
  assert.ok(dialog.querySelector('[role=alert]').textContent.includes('3 to 20'), 'a one-letter name is refused');
  typeInto(dialog.querySelector('input'), 'taken');
  click(buttonWith(dialog, 'Continue'));
  await wait(50);
  assert.eq(dialog.querySelector('[role=alert]').textContent, 'Not that one.', 'a reason from saving is shown');
  assert.ok(document.querySelector('.dialog'), 'and it stays');
  typeInto(dialog.querySelector('input'), '  Zeke_B ');
  click(buttonWith(dialog, 'Continue'));
  assert.eq(await waiting, 'zeke_b');
  assert.eq(saved, ['zeke_b']);
  assert.ok(!document.querySelector('.dialog'), 'then it goes');
  root.replaceChildren();
});

test('list: drafts are marked, your own stars show, and the Show filter finds your climbs and your drafts', async () => {
  const { repo, root } = await freshApp();
  const draft = await repo.saveClimb(climbData({ name: 'My draft' }));
  await repo.markPublished((await repo.saveClimb(climbData({ name: 'My uploaded' }))).id);
  await repo.applyPublished('test-wall', [{ id: 'friends-climb1', name: 'Friend climb', grade: 3, comment: '', author: 'zeke', holds: '1:hand', createdAt: 5, updatedAt: 5, serverTime: 's' }]);
  await repo.setRating(draft.id, 3);
  const screen = await mountList(root);
  const rowFor = (name) => [...root.querySelectorAll('.row')].find((row) => row.querySelector('.row-name').textContent === name);
  const names = () => [...root.querySelectorAll('.row .row-name')].map((el) => el.textContent).sort();
  assert.eq(names(), ['Friend climb', 'My draft', 'My uploaded']);
  assert.eq(rowFor('My draft').querySelectorAll('.star-on').length, 3, 'the stars shown are your own rating');
  assert.eq(rowFor('Friend climb').querySelectorAll('.star-on').length, 0);
  assert.ok(rowFor('My draft').querySelector('.badge').textContent === 'Draft');
  assert.ok(!rowFor('My uploaded').querySelector('.badge') && !rowFor('Friend climb').querySelector('.badge'), 'only drafts are marked');
  assert.ok(rowFor('Friend climb').textContent.includes('by zeke'));

  const filtersButton = () => [...root.querySelectorAll('button.chip')].find((button) => button.textContent.includes('Filters') || button.textContent.includes('My ') || button.textContent.includes('All'));
  click(filtersButton());
  const sheet = document.querySelector('.sheet');
  click(buttonWith(sheet, 'My climbs'));
  assert.eq(names(), ['My draft', 'My uploaded']);
  click(buttonWith(sheet, 'My drafts'));
  assert.eq(names(), ['My draft']);
  assert.ok(filtersButton().textContent.includes('My drafts'), 'the filter button says what is on');
  click(buttonWith(sheet, 'All climbs'));
  assert.eq(names().length, 3);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  screen.destroy();
});

test('viewer: a draft of yours can be uploaded after a warning, and then it can no longer be edited or deleted', async () => {
  const { repo, root } = await freshApp();
  const backend = await syncWith(repo);
  const made = await repo.saveClimb(climbData({ name: 'Mine' }));
  await app.sync.createBoard('test-wall');
  const screen = await mountViewer(root, { id: made.id });
  const edit = root.querySelector('[aria-label="Edit climb"]');
  const remove = root.querySelector('[aria-label="Delete climb"]');
  assert.ok(!edit.hidden && !remove.hidden, 'a draft can be edited and deleted');
  assert.ok(buttonWith(root, 'Upload') && !root.querySelector('.caption .tag'));

  click(buttonWith(root, 'Upload'));
  await wait(100);
  const ask = document.querySelector('.dialog');
  assert.ok(ask.textContent.includes('nobody can edit or delete it'), ask.textContent);
  click(buttonWith(ask, 'Cancel'));
  await wait(50);
  assert.ok(!(await repo.getClimb(made.id)).publishedAt, 'cancel uploads nothing');

  click(buttonWith(root, 'Upload'));
  await wait(100);
  click(buttonWith(document.querySelector('.dialog'), 'Upload'));
  await wait(400);
  assert.ok((await repo.getClimb(made.id)).publishedAt, 'it is uploaded');
  assert.eq([...backend.docs.keys()].filter((path) => path.endsWith(`/climbs/${made.id}`)).length, 1);
  assert.eq(root.querySelector('.caption .tag').textContent, 'Uploaded');
  assert.ok(!buttonWith(root, 'Upload'), 'no second upload');
  assert.ok(edit.hidden && remove.hidden, 'Edit and Delete are gone');
  assert.ok(document.querySelector('.toast').textContent.includes('Uploaded'));
  screen.destroy();
  app.sync = null;
});

test('viewer: a friend\'s climb has no Upload, Edit or Delete; with no board yet, Upload leads to the board panel', async () => {
  const { repo, root } = await freshApp();
  await syncWith(repo);
  await repo.applyPublished('test-wall', [{ id: 'friends-climb1', name: 'Friend climb', grade: 3, comment: '', author: 'zeke', holds: '1:hand', createdAt: 5, updatedAt: 5, serverTime: 's' }]);
  const screen = await mountViewer(root, { id: 'friends-climb1' });
  assert.ok(!buttonWith(root, 'Upload'));
  assert.ok(root.querySelector('[aria-label="Edit climb"]').hidden && root.querySelector('[aria-label="Delete climb"]').hidden);
  assert.eq(root.querySelector('.caption .tag').textContent, 'Uploaded');
  screen.destroy();
  root.replaceChildren();

  const draft = await repo.saveClimb(climbData({ name: 'No board yet' }));
  const second = await mountViewer(root, { id: draft.id });
  click(buttonWith(root, 'Upload'));
  await wait(200);
  assert.eq(document.querySelector('.sheet h2').textContent, 'Sync with friends', 'it opens the board panel');
  assert.ok(buttonWith(document.querySelector('.sheet'), 'Start a board'));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  second.destroy();
  app.sync = null;
});

test('editor: an uploaded climb cannot be opened for editing, even by its address', async () => {
  const { repo, root } = await freshApp();
  const made = await repo.markPublished((await repo.saveClimb(climbData({ name: 'Final' }))).id);
  const screen = await mountEditor(root, { id: made.id });
  assert.ok(root.querySelector('.empty h2').textContent.includes('uploaded'));
  assert.ok(!root.querySelector('.wallview'), 'there is no editor');
  screen.destroy?.();
});

test('share sheet: shows your username, which can be changed until you upload, then is locked', async () => {
  const { repo } = await freshApp();
  await openSharingSheet();
  assert.eq(topSheet().querySelector('.username').textContent, 'tester');
  click(buttonWith(topSheet(), 'Change'));
  await wait(50);
  typeInto(document.querySelector('.dialog input'), 'Tester-Two');
  click(buttonWith(document.querySelector('.dialog'), 'Save'));
  await wait(200);
  assert.eq(await repo.authorName(), 'tester-two');
  const made = await repo.saveClimb(climbData());
  await repo.markPublished(made.id);
  await openSharingSheet();
  assert.ok(!buttonWith(topSheet(), 'Change') && topSheet().textContent.includes('Locked'));
  assert.ok(topSheet().textContent.includes('can no longer be changed'));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
});

// ---- accounts, and marking climbs as sent ----

/** The app with a Firebase stand-in but nobody signed in. */
function appWithoutAccount(repo, backend = new FakeFirebase()) {
  const tokens = { load: () => repo.getMeta('syncAuth'), save: (auth) => repo.setMetaQuietly('syncAuth', auth) };
  const remote = new FirestoreRemote({ config: { apiKey: backend.apiKey, projectId: backend.projectId }, tokens, fetchImpl: backend.fetch, now: () => backend.clock.now });
  app.sync = new SyncService({ repo, remote, now: () => backend.clock.now });
  return backend;
}
const fill = (dialog, label, value) => typeInto(dialog.querySelector(`input[aria-label="${label}"]`), value);

test('account: the dialog creates an account, explains problems in plain words, and can sign in to an existing one', async () => {
  const { repo } = await freshApp();
  const backend = appWithoutAccount(repo);
  await app.sync.remote.signUp('taken-name', 'whatever-123'); // somebody else's account, made elsewhere
  await app.sync.remote.signOut();
  const waiting = askForAccount({ sync: app.sync });
  const dialog = document.querySelector('.dialog');
  assert.ok(dialog.textContent.includes('Create your account') && dialog.textContent.includes('no way to reset'), 'it says there is no reset');
  assert.ok(!buttonWith(dialog, 'Cancel'), 'with no way out offered there is none');
  const problem = () => dialog.querySelector('[role=alert]').textContent;
  assert.ok(dialog.textContent.includes('Username: 3 to 20 letters, digits, dashes') && dialog.textContent.includes('Password: at least 8 characters'), 'the rules are written in the dialog before anything is typed');
  click(buttonWith(dialog, 'Create account'));
  assert.ok(problem().includes('3 to 20'), problem());
  assert.eq(dialog.querySelector('input[aria-label="Username"]').getAttribute('aria-invalid'), 'true', 'the box that is wrong is marked');
  fill(dialog, 'Username', 'bad name!');
  assert.ok(dialog.querySelector('.field-hint').textContent.includes('cannot contain a space or \u201c!\u201d'), 'typing an illegal character is pointed out at once: ' + dialog.querySelector('.field-hint').textContent);
  assert.ok(!dialog.querySelector('input[aria-label="Username"]').hasAttribute('aria-invalid'), 'and typing clears the mark');
  click(buttonWith(dialog, 'Create account'));
  assert.ok(problem().includes('cannot contain a space or \u201c!\u201d'), problem());
  fill(dialog, 'Username', 'ab');
  assert.eq(dialog.querySelector('.field-hint').textContent, '', 'a name that is only short so far is not scolded while typing');
  click(buttonWith(dialog, 'Create account'));
  assert.ok(problem().includes('too short'), problem());
  fill(dialog, 'Username', 'Alex');
  assert.eq(dialog.querySelector('.field-hint').textContent, '', 'capitals are fine');
  fill(dialog, 'Password', 'short');
  click(buttonWith(dialog, 'Create account'));
  assert.ok(problem().includes('you typed 5') && problem().includes('at least 8'), problem());
  assert.eq(dialog.querySelector('input[aria-label="Password"]').getAttribute('aria-invalid'), 'true');
  fill(dialog, 'Password', 'a-good-password');
  fill(dialog, 'Password again', 'a-different-one');
  click(buttonWith(dialog, 'Create account'));
  assert.ok(problem().includes('not the same'), problem());
  fill(dialog, 'Username', 'taken-name');
  fill(dialog, 'Password again', 'a-good-password');
  click(buttonWith(dialog, 'Create account'));
  await wait(200);
  assert.ok(problem().includes('username is taken'), problem());
  assert.ok(document.querySelector('.dialog'), 'and it stays');

  click(buttonWith(dialog, 'I already have an account'));
  assert.ok(dialog.querySelector('h2').textContent === 'Sign in' && dialog.querySelector('input[aria-label="Password again"]').hidden);
  assert.ok(dialog.querySelector('.rules').hidden, 'the rules for a new account are not shown when signing in');
  fill(dialog, 'Password', 'wrong-password');
  click(buttonWith(dialog, 'Sign in'));
  await wait(200);
  assert.ok(problem().includes('Wrong username or password'), problem());
  backend.offline = true;
  click(buttonWith(dialog, 'Sign in'));
  await wait(200);
  assert.ok(problem().includes('no connection'), problem());
  backend.offline = false;
  fill(dialog, 'Password', 'whatever-123');
  click(buttonWith(dialog, 'Sign in'));
  assert.eq(await waiting, 'taken-name');
  assert.eq(await repo.authorName(), 'taken-name', 'the username on this phone is the account\'s');
  assert.eq(await app.sync.account(), { username: 'taken-name' });
  assert.ok(!document.querySelector('.dialog'));
  app.sync = null;
});

test('account: a new account takes the climbs made on this phone before it; Cancel leaves things as they were', async () => {
  const { repo } = await freshApp();
  appWithoutAccount(repo);
  const draft = await repo.saveClimb(climbData({ name: 'Made as tester' }));
  const waiting = askForAccount({ sync: app.sync, suggest: 'tester', canSkip: true });
  const dialog = document.querySelector('.dialog');
  assert.eq(dialog.querySelector('input[aria-label="Username"]').value, 'tester', 'the name already on the phone is suggested');
  fill(dialog, 'Password', 'a-good-password');
  fill(dialog, 'Password again', 'a-good-password');
  fill(dialog, 'Username', 'new-name');
  click(buttonWith(dialog, 'Create account'));
  assert.eq(await waiting, 'new-name');
  assert.eq((await repo.getClimb(draft.id)).author, 'new-name', 'the draft became the new username\'s');
  app.sync = null;

  const cancelled = askForAccount({ sync: appWithoutAccount(repo) && app.sync, canSkip: true });
  const first = document.querySelector('.dialog.account');
  assert.ok(!buttonWith(first, 'Later') && !buttonWith(first, 'Start offline'), 'there is no vague Later button, and no offline choice any more');
  click(buttonWith(first, 'Cancel'));
  assert.eq(await cancelled, null);
  assert.ok(!document.querySelector('.dialog'));
  app.sync = null;
});

test('share sheet: signed in it shows who you are and can sign out; signed out it offers to sign in', async () => {
  const { repo } = await freshApp();
  await syncWith(repo);
  await openSharingSheet();
  assert.eq(topSheet().querySelector('.username').textContent, 'tester');
  assert.ok(topSheet().textContent.includes('Signed in as'));
  assert.ok(!buttonWith(topSheet(), 'Change'), 'the username belongs to the account, so there is no Change');
  click(buttonWith(topSheet(), 'Sign out'));
  await wait(50);
  assert.ok(document.querySelector('.dialog').textContent.includes('Your climbs stay on this phone'));
  click(buttonWith(document.querySelector('.dialog'), 'Sign out'));
  await wait(200);
  assert.eq(await app.sync.account(), null);
  assert.eq(await repo.authorName(), 'tester', 'the name stays on the phone');
  await openSharingSheet();
  assert.ok(topSheet().textContent.includes('Not signed in'));
  assert.ok(!topSheet().querySelector('.username') && !topSheet().textContent.includes('tester'), 'signed out, the old name is not shown as if it were still signed in');
  click(buttonWith(topSheet(), 'Sign in or create account'));
  await wait(100);
  const dialog = document.querySelector('.dialog');
  assert.ok(dialog && dialog.textContent.includes('Create your account') && buttonWith(dialog, 'Cancel'), 'from here it is a plain Cancel');
  click(buttonWith(dialog, 'Cancel'));
  await wait(50);
  app.sync = null;
});

test('viewer: uploading while signed out asks you to sign in first', async () => {
  const { repo, root } = await freshApp();
  appWithoutAccount(repo);
  const draft = await repo.saveClimb(climbData({ name: 'Needs an account' }));
  const screen = await mountViewer(root, { id: draft.id });
  click(buttonWith(root, 'Upload'));
  await wait(150);
  const dialog = document.querySelector('.dialog');
  assert.ok(dialog && dialog.querySelector('h2').textContent === 'Create your account' && buttonWith(dialog, 'I already have an account'), 'it asks for an account: make one, or sign in');
  click(buttonWith(dialog, 'Cancel'));
  await wait(100);
  assert.ok(!(await repo.getClimb(draft.id)).publishedAt, 'nothing was uploaded');
  screen.destroy();
  app.sync = null;
});

test('sent: the button marks a climb as sent and shows it, in the viewer and the list, and only on this phone', async () => {
  const { repo, root } = await freshApp();
  const made = await repo.saveClimb(climbData({ name: 'Worked it' }));
  await repo.saveClimb(climbData({ name: 'Not yet' }));
  const screen = await mountViewer(root, { id: made.id });
  const button = () => root.querySelector('.caption .pill-btn[aria-pressed]');
  assert.eq([button().textContent, button().getAttribute('aria-pressed')], ['Mark sent', 'false']);
  click(button());
  await wait(100);
  assert.eq([button().textContent, button().getAttribute('aria-pressed')], ['✓ Sent', 'true']);
  assert.ok(button().classList.contains('on'));
  assert.ok((await repo.getSentAt(made.id)) > 0, 'it is saved on this phone');
  assert.ok(document.querySelector('.toast').textContent.includes('sent'));
  click(root.querySelector('[aria-label="Climb info"]'));
  assert.ok(topSheet().textContent.includes('You sent it on'), topSheet().textContent);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  screen.destroy();
  root.replaceChildren();

  const list = await mountList(root);
  const rowFor = (name) => [...root.querySelectorAll('.row')].find((row) => row.querySelector('.row-name').textContent === name);
  const names = () => [...root.querySelectorAll('.row .row-name')].map((el) => el.textContent).sort();
  assert.eq(rowFor('Worked it').querySelector('.badge.ok').textContent, '✓ Sent');
  assert.ok(!rowFor('Not yet').querySelector('.badge.ok'));
  click([...root.querySelectorAll('button.chip')].find((b) => b.textContent.includes('Filters')));
  const sheet = document.querySelector('.sheet');
  click(buttonWith(sheet, 'Sent'));
  assert.eq(names(), ['Worked it']);
  click(buttonWith(sheet, 'Not sent yet'));
  assert.eq(names(), ['Not yet']);
  assert.ok([...root.querySelectorAll('button.chip')].some((b) => b.textContent.includes('Not sent yet')), 'the filter button says what is on');
  click([...sheet.querySelectorAll('button')].filter((b) => b.textContent === 'Any').at(-2)); // the one before the last "Any" is the one for sent (the last is for likes)
  assert.eq(names().length, 2);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  list.destroy();
  root.replaceChildren();

  const again = await mountViewer(root, { id: made.id });
  click(root.querySelector('.caption .pill-btn[aria-pressed]')); // a second press takes it back
  await wait(100);
  assert.eq(await repo.getSentAt(made.id), 0);
  assert.eq(root.querySelector('.caption .pill-btn[aria-pressed]').textContent, 'Mark sent');
  again.destroy();
});

test('sent: climbs from friends and uploaded climbs can be marked sent too', async () => {
  const { repo, root } = await freshApp();
  await repo.applyPublished('test-wall', [{ id: 'friends-climb1', name: 'Friend climb', grade: 3, comment: '', author: 'zeke', holds: '1:hand', createdAt: 5, updatedAt: 5, serverTime: 's' }]);
  const screen = await mountViewer(root, { id: 'friends-climb1' });
  click(root.querySelector('.caption .pill-btn[aria-pressed]'));
  await wait(100);
  assert.ok((await repo.getSentAt('friends-climb1')) > 0);
  assert.eq(root.querySelector('.caption .tag').textContent, 'Uploaded');
  screen.destroy();
});

test('walls: Get the AV wall downloads and adds it, then the button goes away', async () => {
  const { repo, root } = await freshApp({ withWall: false });
  const asked = [];
  app.setupHooks = {
    fetchPack: async (url) => { asked.push(url); return new Blob(['a zip']); },
    importPack: async (blob, theRepo) => theRepo.saveWall({ ...(await testWall()), key: DEFAULTS.wall.key, name: 'AV wall (Dec 2026)' }),
  };
  const screen = await mountWalls(root);
  const button = buttonWith(root, 'Get the AV wall');
  assert.ok(button && !button.hidden, 'with no AV wall on the phone the button is there');
  click(button);
  await wait(500);
  assert.eq(asked, [DEFAULTS.wall.pack]);
  assert.eq((await repo.getWall(DEFAULTS.wall.key)).name, 'AV wall (Dec 2026)');
  assert.ok(buttonWith(root, 'Get the AV wall').hidden, 'and once it is there the button goes');
  assert.ok(document.querySelector('.toast').textContent.includes('Added AV wall'), document.querySelector('.toast').textContent);
  assert.ok(await repo.getMeta(memoryFor(DEFAULTS.wall.key).wall), 'it is remembered, so a deleted wall is not added again by itself');
  screen.destroy();
  app.setupHooks = {};
});

// ---- a long wall: several faces side by side ----

/** A 1400 x 400 wall of three faces side by side (Left wall, Overhang, Right panel), four holds on each, numbered 1 to 12 from the left. */
async function longWall() {
  const canvas = document.createElement('canvas');
  canvas.width = 1400;
  canvas.height = 400;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, 1400, 400);
  const sections = [{ name: 'Left wall', angle: 90, x0: 0, x1: 0.3 }, { name: 'Overhang', angle: 35, x0: 0.3, x1: 0.7 }, { name: 'Right panel', angle: null, x0: 0.7, x1: 1 }];
  const holds = [];
  sections.forEach((face, f) => {
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 2; col++) {
        const id = f * 4 + row * 2 + col + 1;
        const x = face.x0 + (face.x1 - face.x0) * (0.3 + 0.4 * col);
        const y = 0.3 + 0.4 * row;
        ctx.fillStyle = '#fff';
        ctx.fillRect(x * 1400 - 12, y * 400 - 12, 24, 24);
        holds.push({ id, x, y, r: 0.01, outline: [[x - 0.01, y - 0.04], [x + 0.01, y - 0.04], [x + 0.01, y + 0.04], [x - 0.01, y + 0.04]] });
      }
    }
  });
  const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return { key: 'long-wall', name: 'Long wall', image, imageWidth: 1400, imageHeight: 400, holds, angle: null, sections };
}

/** A fresh app whose only wall is the long one, with two climbs: "Left one" (holds 1, 4) then "Right one" (holds 9, 12), the newest. */
async function freshLongApp() {
  const made = await freshApp({ withWall: false });
  await made.repo.saveWall(await longWall());
  const left = await made.repo.saveClimb(climbData({ wallKey: 'long-wall', name: 'Left one', holds: '1:start,4:hand' }));
  const right = await made.repo.saveClimb(climbData({ wallKey: 'long-wall', name: 'Right one', holds: '9:start,12:hand' }));
  return { ...made, left, right };
}

const middleOf = (rect) => (rect.x0 + rect.x1) / 2;

test('long wall: the viewer opens zoomed in on the climb, with a map, a chip for each face and previous and next buttons', async () => {
  const { root, right } = await freshLongApp();
  const screen = await mountViewer(root, { id: right.id });
  const bar = root.querySelector('.facebar');
  assert.ok(bar, 'a long wall gets the face bar');
  const order = [...root.children].map((el) => el.className.split(' ')[0]);
  assert.ok(order.indexOf('facebar') > order.indexOf('caption') && order.indexOf('facebar') < order.indexOf('pager'), `the face bar sits between the strip and the wall (${order})`);
  const chips = [...bar.querySelectorAll('.face-chip')];
  assert.eq(chips.map((chip) => chip.textContent), ['Left wall 90°', 'Overhang 35°', 'Right panel']);
  const center = root.querySelectorAll('.wallview')[1].wallView;
  center.renderNow();
  assert.eq(center.pager, null, 'there is no swiping: a drag moves about on the wall');
  assert.ok(center.zoom > 3, `it opens zoomed in on the climb (zoom ${center.zoom})`);
  const seen = center.visibleRect();
  assert.ok(seen.x0 <= 0.78 && seen.x1 >= 0.92 && seen.x0 > 0.5, `the climb is in view ${JSON.stringify(seen)}`);
  assert.eq(bar.dataset.face, '2');
  assert.ok(chips[2].classList.contains('selected') && !chips[0].classList.contains('selected'));
  const prev = root.querySelector('[aria-label="Previous climb"]');
  const next = root.querySelector('[aria-label="Next climb"]');
  assert.ok(prev.disabled && !next.disabled, 'this is the newest climb: nothing before it');
  assert.eq(root.querySelector('.bar-count').textContent, '1 of 2');

  click(next);
  await wait(600);
  assert.eq(root.querySelector('.caption-name').textContent, 'Left one');
  assert.ok(next.disabled && !prev.disabled);
  const moved = center.visibleRect();
  assert.ok(moved.x0 <= 0.08 && moved.x1 >= 0.22 && moved.x1 < 0.5, `it moved to the other climb ${JSON.stringify(moved)}`);
  assert.eq(bar.dataset.face, '0');
  click(prev);
  await wait(600);
  assert.eq(root.querySelector('.caption-name').textContent, 'Right one');
  assert.eq(bar.dataset.face, '2');
  screen.destroy();
});

test('long wall: a drag moves about on the wall without changing the climb', async () => {
  const { root, right } = await freshLongApp();
  const screen = await mountViewer(root, { id: right.id });
  const center = root.querySelectorAll('.wallview')[1].wallView;
  center.renderNow();
  const before = middleOf(center.visibleRect());
  const track = root.querySelector('.track').style.transform;
  await drag(center.canvas, [100, 300], [300, 300]); // dragging right shows what is to the left
  center.renderNow();
  assert.ok(middleOf(center.visibleRect()) < before - 0.02, 'the wall moved');
  assert.eq(root.querySelector('.track').style.transform, track, 'the climbs did not slide');
  assert.eq(root.querySelector('.caption-name').textContent, 'Right one');
  screen.destroy();
});

test('long wall: a chip goes to its face, and tapping or dragging on the map goes to that spot', async () => {
  const { root, right } = await freshLongApp();
  const screen = await mountViewer(root, { id: right.id });
  const bar = root.querySelector('.facebar');
  const center = root.querySelectorAll('.wallview')[1].wallView;
  center.renderNow();
  const chips = [...bar.querySelectorAll('.face-chip')];
  click(chips[1]);
  center.renderNow();
  assert.near(middleOf(center.visibleRect()), 0.5, 0.01);
  assert.eq(bar.dataset.face, '1');
  assert.ok(chips[1].classList.contains('selected') && !chips[2].classList.contains('selected'));
  const zoomedTo = center.zoom;

  bar.faceBar.layout(); // (a page nobody is looking at gets no resize events)
  const map = bar.querySelector('.minimap');
  const rect = map.getBoundingClientRect();
  assert.ok(rect.width > 100 && Math.abs(rect.width / rect.height - 3.5) < 0.05, `the map has the shape of the wall (${rect.width} x ${rect.height})`);
  assert.ok(look(bar.querySelector('.minimap-canvas')).painted > 0.5, 'the map is drawn');
  const y = rect.top + rect.height / 2;
  tap(map, rect.left + rect.width * 0.75, y);
  center.renderNow();
  assert.near(middleOf(center.visibleRect()), 0.75, 0.02);
  assert.eq(bar.dataset.face, '2');
  assert.near(center.zoom, zoomedTo, 1e-9, 'moving about on the map keeps how far in you are');
  const frame = bar.querySelector('.minimap-view').getBoundingClientRect();
  assert.ok(Math.abs((frame.left + frame.right) / 2 - (rect.left + rect.width * 0.75)) < 3, 'the frame on the map shows where you are');

  await drag(map, [rect.left + rect.width * 0.75, y], [rect.left + rect.width * 0.05, y]);
  center.renderNow();
  assert.ok(middleOf(center.visibleRect()) < 0.3, 'dragging along the map slides the wall with it');
  assert.eq(bar.dataset.face, '0');
  screen.destroy();
});

test('long wall: showing the whole wall keeps where you are looking', async () => {
  const { root, right } = await freshLongApp();
  const screen = await mountViewer(root, { id: right.id });
  const center = root.querySelectorAll('.wallview')[1].wallView;
  center.renderNow();
  const zoom = center.zoom;
  const spot = middleOf(center.visibleRect());
  click(root.querySelector('[aria-label="Show the whole wall"]'));
  center.renderNow();
  assert.eq(center.paint.dim, 0);
  assert.near(center.zoom, zoom, 1e-9);
  assert.near(middleOf(center.visibleRect()), spot, 1e-9);
  screen.destroy();
});

test('long wall: the editor opens on the first face for a new climb and on the climb for an existing one', async () => {
  const { repo, root, right } = await freshLongApp();
  await repo.setActiveWall('long-wall');
  const screen = await mountEditor(root, { id: 'new' });
  const view = root.querySelector('.wallview').wallView;
  view.renderNow();
  const bar = root.querySelector('.facebar');
  assert.ok(bar && !root.querySelector('[aria-label="Next climb"]'), 'the face bar is there, without climb buttons');
  assert.ok(view.zoom > 2 && view.visibleRect().x0 === 0 && view.visibleRect().x1 < 0.5, `it opens on the first face ${JSON.stringify(view.visibleRect())}`);
  assert.eq(bar.dataset.face, '0');
  const holds = view.wall.holds;
  tap(view.canvas, ...screenPoint(view, holds[0]));
  assert.eq(Object.keys(view.marks).length, 1, 'a hold on the zoomed-in face can be tapped');
  click([...bar.querySelectorAll('.face-chip')][2]);
  view.renderNow();
  assert.eq(bar.dataset.face, '2');
  tap(view.canvas, ...screenPoint(view, holds[8]));
  assert.eq(Object.keys(view.marks).length, 2, 'and so can one on another face, after going there with its chip');
  bar.faceBar.layout();
  assert.ok(look(bar.querySelector('.minimap-canvas')).painted > 0.5);
  screen.destroy();
  root.replaceChildren();

  const second = await mountEditor(root, { id: right.id });
  const again = root.querySelector('.wallview').wallView;
  again.renderNow();
  const seen = again.visibleRect();
  assert.ok(again.zoom > 3 && seen.x0 <= 0.78 && seen.x1 >= 0.92, `an existing climb opens on its holds ${JSON.stringify(seen)}`);
  second.destroy();
});

test('long wall: the list shows a portrait thumbnail round each climb, and the Walls screen counts the faces', async () => {
  const { root } = await freshLongApp();
  const list = await mountList(root);
  const thumbs = [...root.querySelectorAll('.row canvas.thumb')];
  assert.eq(thumbs.length, 2);
  assert.eq([thumbs[0].style.width, thumbs[0].style.height], ['77px', '96px']);
  list.destroy();
  root.replaceChildren();
  const walls = await mountWalls(root);
  assert.ok(root.querySelector('.row-comment').textContent.includes('12 holds · 3 faces'), root.querySelector('.row-comment').textContent);
  walls.destroy();
});

test('a wall without faces is exactly as before: no face bar, swiping, opens whole', async () => {
  const { repo, root } = await freshApp();
  const made = await repo.saveClimb(climbData());
  await repo.saveClimb(climbData({ name: 'Other' }));
  const screen = await mountViewer(root, { id: made.id });
  assert.ok(!root.querySelector('.facebar') && !root.querySelector('.minimap') && !root.querySelector('[aria-label="Next climb"]'));
  const center = root.querySelectorAll('.wallview')[1].wallView;
  center.renderNow();
  assert.ok(center.pager, 'swiping still pages');
  assert.eq([center.zoom, center.zoomMax], [1, 6]);
  screen.destroy();
  root.replaceChildren();
  const editor = await mountEditor(root, { id: 'new' });
  const view = root.querySelector('.wallview').wallView;
  view.renderNow();
  assert.ok(!root.querySelector('.facebar'));
  assert.eq(view.zoom, 1);
  editor.destroy();
  root.replaceChildren();
  const list = await mountList(root);
  const thumb = root.querySelector('.row canvas.thumb');
  assert.eq([thumb.style.width, thumb.style.height], ['77px', '96px'], 'the 400 x 500 test wall keeps its own thumbnail shape');
  list.destroy();
});

test('long wall: the view fits the climb again when the page changes size, until you zoom or move it yourself', async () => {
  const { root } = await freshLongApp();
  const screen = await mountEditor(root, { id: 'new' });
  const view = root.querySelector('.wallview').wallView;
  view.renderNow();
  const stageBox = root.querySelector('.stage');
  const first = view.zoom;
  stageBox.style.flex = 'none';
  stageBox.style.height = '200px'; // the layout settles to something smaller
  view.renderNow();
  assert.ok(view.zoom < first - 0.5, `it fits the smaller space (zoom ${first} then ${view.zoom})`);
  assert.ok(view.visibleRect().x0 === 0, 'and still shows the first face');
  const fitted = view.zoom;
  await drag(view.canvas, [200, 100], [120, 100]);
  stageBox.style.height = '320px';
  view.renderNow();
  assert.near(view.zoom, fitted, 1e-9, 'once you have moved it yourself it stays as you left it');
  screen.destroy();
});

test('hold rings: an ordinary wall keeps the ring size it always had; a long wall gets a much smaller fixed pad, so its rings hug its small holds', () => {
  const plain = { sections: [] };
  const long = { sections: [{ name: 'A', x0: 0, x1: 1 }] };
  assert.eq([outlinePad(plain, 450), outlinePad(plain, 380), outlinePad(undefined, 450)], [1.5, 1.5, 1.5]);
  assert.ok(outlinePad(long, 400) > 0 && outlinePad(long, 400) < 0.3, `long wall pad ${outlinePad(long, 400)}`);
  const hold = { id: 1, x: 0.501, y: 0.502, r: 0.001, outline: [[0.5, 0.5], [0.52, 0.5], [0.52, 0.52], [0.5, 0.52]] }; // 8 x 8 pixels on a 400 x 400 picture, a small hold of a long wall
  const reach = (pad) => {
    const paths = new HoldPaths(400, 400, pad);
    const path = paths.get(hold);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 400;
    const ctx = canvas.getContext('2d');
    ctx.lineWidth = 1;
    let left = 400;
    for (let x = 150; x <= 210; x += 0.25) if (ctx.isPointInStroke(path, x, 205) || ctx.isPointInPath(path, x, 205)) { left = x; break; }
    return 200 - left; // how far the ring reaches out beyond the hold's left edge at x = 200
  };
  assert.ok(reach(1.5) > reach(outlinePad(long, 400)) + 1, `a ${reach(1.5).toFixed(1)} px reach with the old pad against ${reach(outlinePad(long, 400)).toFixed(1)}`);
});

test('long wall: on the Walls screen its row fits the screen, with the name and the numbers readable, and the controls together', async () => {
  const { root } = await freshLongApp();
  const walls = await mountWalls(root);
  await wait(150);
  const row = root.querySelector('.wall-row');
  assert.ok(row && row.classList.contains('long'));
  assert.eq(row.querySelectorAll('.wall-controls input[type=radio], .wall-controls .icon-btn').length, 3);
  assert.ok(row.scrollWidth <= row.clientWidth + 1, `the row does not spill out (${row.scrollWidth} in ${row.clientWidth})`);
  assert.eq(row.querySelector('.row-name').textContent, 'Long wall');
  const name = row.querySelector('.row-name');
  assert.ok(name.scrollWidth <= name.clientWidth + 1, 'the whole name shows, not cut short');
  assert.ok(row.querySelector('canvas.thumb').getBoundingClientRect().width <= 100, 'the thumbnail is small');
  walls.destroy();
});

test('an ordinary wall on the Walls screen keeps its row exactly as before (no long-wall layout)', async () => {
  const { root } = await freshApp();
  const walls = await mountWalls(root);
  await wait(150);
  const row = root.querySelector('.wall-row');
  assert.ok(row && !row.classList.contains('long') && !row.querySelector('.wall-controls'));
  assert.eq(row.querySelector('canvas.thumb').style.height, '72px');
  walls.destroy();
});

// ---- a start and a finish, the keyboard, ticks, likes, offline ----

test('editor: a climb needs a Start hold and a Finish hold, and the hint says which is missing', async () => {
  const { root } = await freshApp();
  const screen = await mountEditor(root, { id: 'new' });
  const view = root.querySelector('.wallview').wallView;
  view.renderNow();
  const holds = view.wall.holds;
  const hint = () => root.querySelector('.brush-hint').textContent;
  tap(view.canvas, ...screenPoint(view, holds[0])); // a Start hold
  assert.ok(hint().includes('a Finish hold') && !hint().includes('a Start hold'), hint());
  click(buttonWith(root, 'Finish'));
  tap(view.canvas, ...screenPoint(view, holds[4]));
  assert.ok(!buttonWith(root, 'Save').disabled, 'start and finish: it can be saved');
  click(buttonWith(root, 'Erase'));
  tap(view.canvas, ...screenPoint(view, holds[0])); // the Start hold goes
  assert.ok(buttonWith(root, 'Save').disabled && hint().includes('a Start hold'), hint());
  click(buttonWith(root, 'Hand'));
  tap(view.canvas, ...screenPoint(view, holds[1]));
  assert.ok(buttonWith(root, 'Save').disabled, 'holds of other types do not make up for it');
  screen.destroy();
});

/** A pretend visual viewport, which is the part of the screen the keyboard leaves free. */
class PretendViewport extends EventTarget {
  constructor(height) {
    super();
    this.height = height;
    this.offsetTop = 0;
  }

  move(height, offsetTop = 0) {
    this.height = height;
    this.offsetTop = offsetTop;
    this.dispatchEvent(new Event('resize'));
  }
}

test('keyboard: a sheet and a dialog move up out of the keyboard\'s way, and go back when it closes', async () => {
  const page = window.innerHeight;
  const viewport = new PretendViewport(page);
  const normal = keyboard.viewport;
  keyboard.viewport = () => viewport;
  try {
    const sheet = openSheet('Typing', h('div', {}, h('input', { class: 'field', type: 'text', 'aria-label': 'Name' })));
    assert.eq(sheet.panel.style.bottom, '', 'no keyboard: it sits at the bottom as always');
    viewport.move(page - 320); // the keyboard opens
    await wait(300); // (the sheet slides up when it opens)
    assert.eq(sheet.panel.style.bottom, '320px', 'it sits on top of the keyboard');
    assert.ok(sheet.panel.getBoundingClientRect().bottom <= page - 320 + 1, 'so none of it is behind the keyboard');
    assert.ok(parseFloat(sheet.panel.style.maxHeight) <= page - 320, 'and it is never taller than what is left');
    viewport.move(page);
    assert.eq([sheet.panel.style.bottom, sheet.panel.style.maxHeight], ['', ''], 'the keyboard closes: back to normal');
    sheet.close();

    const asked = promptDialog({ title: 'Name', label: 'Name', value: 'x' });
    const dialog = document.querySelector('.dialog');
    viewport.move(page - 320);
    const middle = parseFloat(dialog.style.top);
    assert.ok(Math.abs(middle - (page - 320) / 2) < 1, `a question is centred in what is left (${middle})`);
    click(buttonWith(dialog, 'Cancel'));
    assert.eq(await asked, null);
    viewport.move(page);
    assert.ok(!document.querySelector('.dialog'));
  } finally {
    keyboard.viewport = normal;
  }
});

test('keyboard: while the save sheet is open and the keyboard is up, the name and notes are on screen', async () => {
  const { root } = await freshApp();
  const screen = await mountEditor(root, { id: 'new' });
  const view = root.querySelector('.wallview').wallView;
  view.renderNow();
  const holds = view.wall.holds;
  tap(view.canvas, ...screenPoint(view, holds[0]));
  click(buttonWith(root, 'Finish'));
  tap(view.canvas, ...screenPoint(view, holds[4]));
  const page = window.innerHeight;
  const viewport = new PretendViewport(page);
  const normal = keyboard.viewport;
  keyboard.viewport = () => viewport;
  try {
    click(buttonWith(root, 'Save'));
    const sheet = document.querySelector('.sheet');
    viewport.move(page - 340); // the keyboard opens for the name
    await wait(300); // (the sheet slides up when it opens)
    const free = page - 340;
    assert.ok(sheet.getBoundingClientRect().bottom <= free + 1 && sheet.getBoundingClientRect().top >= -1, 'the sheet is inside the free part of the screen');
    for (const field of [sheet.querySelector('input[type=text]'), sheet.querySelector('textarea')]) {
      field.focus();
      field.scrollIntoView({ block: 'center' });
      const box = field.getBoundingClientRect();
      assert.ok(box.top >= 0 && box.bottom <= free + 1, `${field.tagName} is not behind the keyboard (${Math.round(box.top)}-${Math.round(box.bottom)} of ${free})`);
    }
  } finally {
    keyboard.viewport = normal;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    screen.destroy();
  }
});

test('ticks: the grade slider has a tick for every grade, with no numbers, lined up with its thumb', async () => {
  const { root } = await freshApp();
  const screen = await mountEditor(root, { id: 'new' });
  const view = root.querySelector('.wallview').wallView;
  view.renderNow();
  tap(view.canvas, ...screenPoint(view, view.wall.holds[0]));
  click(buttonWith(root, 'Finish'));
  tap(view.canvas, ...screenPoint(view, view.wall.holds[4]));
  click(buttonWith(root, 'Save'));
  const sheet = document.querySelector('.sheet');
  const ticks = [...sheet.querySelectorAll('.slider-ticks .tick')];
  assert.eq(ticks.length, 19, 'no grade, then V0 to V17');
  assert.eq(sheet.querySelectorAll('.tick-label').length, 0, 'just ticks, no numbers');
  const slider = sheet.querySelector('.slider input[type=range]').getBoundingClientRect();
  const centre = (el) => el.getBoundingClientRect().left;
  assert.near(centre(ticks[0]), slider.left + 13, 1.5, 'the first tick is under the thumb at its far left');
  assert.near(centre(ticks.at(-1)), slider.right - 13, 1.5, 'the last under the thumb at its far right');
  assert.ok(ticks.every((tick, i) => i === 0 || centre(tick) > centre(ticks[i - 1])), 'in order, evenly');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  screen.destroy();
});

test('ticks: both grade sliders in the filters have them too, and there are three stars to filter on', async () => {
  const { repo, root } = await freshApp();
  await repo.saveClimb(climbData());
  const screen = await mountList(root);
  click([...root.querySelectorAll('button.chip')].find((b) => b.textContent.includes('Filters')));
  const sheet = document.querySelector('.sheet');
  assert.eq(sheet.querySelectorAll('.slider').length, 2);
  assert.eq([...sheet.querySelectorAll('.slider')[0].querySelectorAll('.tick')].length, 18, 'V0 to V17');
  assert.eq(sheet.querySelectorAll('.tick-label').length, 0, 'just ticks, no numbers');
  assert.eq([...sheet.querySelectorAll('.chip')].filter((chip) => /★\+$/.test(chip.textContent)).map((chip) => chip.textContent), ['1★+', '2★+', '3★+']);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  screen.destroy();
});

test('likes: a like on a climb is yours alone, shows in the list, and the Liked filter finds the climbs that have one', async () => {
  const { repo, root } = await freshApp();
  const loved = await repo.saveClimb(climbData({ name: 'Loved' }));
  await repo.saveClimb(climbData({ name: 'Plain' }));
  const screen = await mountViewer(root, { id: loved.id });
  const heart = () => root.querySelector('.caption .like-btn');
  assert.eq([heart().getAttribute('aria-pressed'), heart().classList.contains('on')], ['false', false]);
  click(heart());
  await wait(100);
  assert.eq([heart().getAttribute('aria-pressed'), heart().classList.contains('on')], ['true', true]);
  assert.ok(await repo.isLiked(loved.id), 'it is saved on this phone');
  screen.destroy();
  root.replaceChildren();

  const list = await mountList(root);
  const rowFor = (name) => [...root.querySelectorAll('.row')].find((row) => row.querySelector('.row-name').textContent === name);
  const names = () => [...root.querySelectorAll('.row .row-name')].map((el) => el.textContent).sort();
  assert.ok(rowFor('Loved').querySelector('.badge.like') && !rowFor('Plain').querySelector('.badge.like'));
  click([...root.querySelectorAll('button.chip')].find((b) => b.textContent.includes('Filters')));
  const sheet = document.querySelector('.sheet');
  click(buttonWith(sheet, 'Liked'));
  assert.eq(names(), ['Loved']);
  assert.ok([...root.querySelectorAll('button.chip')].some((b) => b.textContent.includes('Liked')), 'the filter button says what is on');
  click(buttonWith(sheet, 'Reset'));
  assert.eq(names(), ['Loved', 'Plain']);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  list.destroy();
  root.replaceChildren();

  const again = await mountViewer(root, { id: loved.id });
  click(root.querySelector('.caption .like-btn')); // a second press takes it back
  await wait(100);
  assert.ok(!(await repo.isLiked(loved.id)));
  again.destroy();
});

test('share sheet: it says what a SprayWall link is', async () => {
  await freshApp();
  await openSharingSheet();
  const note = [...topSheet().querySelectorAll('.note')].find((el) => el.textContent.includes('SprayWall link'));
  assert.ok(note && note.textContent.includes('Share a link') && note.textContent.includes('adds that climb'), 'it explains where a link comes from and what it does');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
});

test('viewing or setting a climb: the inside of a lit hold is not washed with its colour, the ring is; the thumbnails keep the wash', async () => {
  const photo = document.createElement('canvas');
  photo.width = photo.height = 200;
  const pctx = photo.getContext('2d');
  pctx.fillStyle = '#808080';
  pctx.fillRect(0, 0, 200, 200);
  const hold = { id: 1, x: 0.5, y: 0.5, r: 0.1, outline: [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]] };
  const centre = (paint) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 200;
    const ctx = canvas.getContext('2d');
    drawWall(ctx, 200, 200, photo, [hold], { 1: 'start' }, paint, 1, new HoldPaths(200, 200, 1.5));
    return [...ctx.getImageData(100, 100, 1, 1).data.slice(0, 3)];
  };
  assert.eq(centre(PAINT.climb), [128, 128, 128], 'no wash inside the hold');
  assert.eq(centre(PAINT.climbBright), [128, 128, 128]);
  assert.eq(centre(PAINT.editor)[1], centre(PAINT.editorClean)[1], 'the editor, with or without its outlines, is the same inside the hold');
  assert.ok(Math.abs(centre(PAINT.editorClean)[1] - centre(PAINT.editorClean)[0]) < 2, `no Start green wash in the editor either (${centre(PAINT.editorClean)})`);
  assert.ok(centre(PAINT.thumb)[1] > 128, 'the thumbnails still have it');
  const ring = (paint) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 200;
    const ctx = canvas.getContext('2d');
    drawWall(ctx, 200, 200, photo, [hold], { 1: 'start' }, paint, 1, new HoldPaths(200, 200, 1.5));
    const data = ctx.getImageData(0, 0, 200, 200).data;
    let green = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 1] > 180 && data[i] < 100 && data[i + 2] < 120) green++;
    return green;
  };
  assert.ok(ring(PAINT.climb) > 100, 'the ring is still drawn');
  const back = { ...PAINT.climb, tint: 0.16 };
  assert.ok(centre(back)[1] > centre(PAINT.climb)[1] + 3, 'the wash comes back with tint 0.16');
});

// ---- QR codes ----

/** A QR code as a picture file, the way a photo of one would arrive. */
async function qrPhoto(bytes, scale = 6) {
  const { pixels, side } = qrPixels(makeQr(bytes), scale);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = side;
  canvas.getContext('2d').putImageData(new ImageData(pixels, side, side), 0, 0);
  return new File([await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))], 'photo.png', { type: 'image/png' });
}

/** Pretends the phone has no usable camera (or one that was refused), so a scanner can only be given photos. */
function withoutCamera(name = 'NotAllowedError') {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => { throw Object.assign(new Error('refused'), { name }); } } });
  return () => delete navigator.mediaDevices;
}

const give = (file) => {
  const input = document.querySelector('.scanner input[type=file]');
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
};

test('qr: a climb\'s share panel offers a QR code, big on white, that a real reader turns back into the climb', async () => {
  const { repo, root } = await freshApp();
  await repo.setUsername('zeke');
  const made = await repo.saveClimb(climbData({ name: 'Swoobap', grade: 6, holds: '1:start,5:hand,9:finish' }));
  const screen = await mountViewer(root, { id: made.id });
  click(root.querySelector('[aria-label="Share this climb"]'));
  assert.ok(buttonWith(topSheet(), 'Show a QR code'), 'the share panel has a QR code button');
  click(buttonWith(topSheet(), 'Show a QR code'));
  await wait(100);
  assert.eq(document.querySelectorAll('.sheet').length, 1, 'the share panel made way for the code');
  const sheet = topSheet();
  assert.ok(sheet.querySelector('h2').textContent.includes('Swoobap'));
  const canvas = sheet.querySelector('canvas.qr-canvas');
  assert.ok(canvas && canvas.width === canvas.height && canvas.width > 100, 'there is a square picture');
  const shown = canvas.getBoundingClientRect().width;
  assert.ok(shown >= 200 && shown <= 400, `it is big (${shown}px)`);
  const squares = shown / (25 + 8);
  assert.ok(squares >= 6, `each square is at least 6px across (${squares.toFixed(1)}px)`);
  const image = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  assert.eq([...image.data.slice(0, 4)], [255, 255, 255, 255], 'white round it');
  const found = (await loadReader())(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' });
  assert.ok(found, 'a reader finds the code on the screen');
  const parsed = qrBytesToShare(found.binaryData);
  const [climb] = parsed.climbs;
  assert.eq([parsed.wallKey, climb.name, climb.grade, climb.author, climb.holds], ['test-wall', 'Swoobap', 6, 'zeke', '1:start,5:hand,9:finish']);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  screen.destroy();
});

test('qr: a climb with too much in it for a code says so and points to a link or a file', async () => {
  const { repo, root } = await freshApp();
  const holds = Array.from({ length: 150 }, (_, i) => `${1000 + i * 7}:${i === 0 ? 'start' : i === 149 ? 'finish' : 'hand'}`).join(',');
  const made = await repo.saveClimb(climbData({ name: 'Everything', holds }));
  const screen = await mountViewer(root, { id: made.id });
  click(root.querySelector('[aria-label="Share this climb"]'));
  click(buttonWith(topSheet(), 'Show a QR code'));
  await wait(100);
  assert.ok(!document.querySelector('.sheet'), 'no code panel');
  assert.ok(document.querySelector('.toast').textContent.includes('too much in it for a QR code'), document.querySelector('.toast')?.textContent);
  screen.destroy();
});

test('qr: Share and import has Scan a QR code; with the camera refused it says how to allow it and still takes a photo', async () => {
  await freshApp();
  const restore = withoutCamera('NotAllowedError');
  await openSharingSheet();
  assert.ok(buttonWith(topSheet(), 'From a file') || topSheet().textContent.includes('From a file'));
  click(buttonWith(topSheet(), 'Scan a QR code'));
  await wait(400);
  const scanner = document.querySelector('.scanner');
  assert.ok(scanner && !document.querySelector('.sheet'), 'the camera screen replaced the panel');
  assert.ok(scanner.querySelector('.scan-status').textContent.includes('camera is not allowed'), scanner.querySelector('.scan-status').textContent);
  assert.ok(buttonWith(scanner, 'Choose a photo') && buttonWith(scanner, 'Cancel'));
  assert.ok(scanner.querySelector('.scan-frame').hidden, 'no square to aim at when there is no picture');
  click(buttonWith(scanner, 'Cancel'));
  assert.ok(!document.querySelector('.scanner'), 'Cancel closes it');
  restore();
  const noCamera = withoutCamera('NotFoundError');
  const second = await openQrScanner({ onFound: () => {} });
  assert.ok(document.querySelector('.scan-status').textContent.includes('No camera could be started'));
  second.close();
  noCamera();
});

test('qr: a photo of a code is read and handed on; a photo with no code, and a code that is not a climb, are explained', async () => {
  const { repo } = await freshApp();
  const restore = withoutCamera();
  const found = [];
  const scanner = await openQrScanner({ onFound: (parsed) => found.push(parsed) });
  const status = () => document.querySelector('.scan-status').textContent;

  const blank = document.createElement('canvas');
  blank.width = blank.height = 200;
  const white = blank.getContext('2d');
  white.fillStyle = '#fff';
  white.fillRect(0, 0, 200, 200);
  give(new File([await new Promise((resolve) => blank.toBlob(resolve, 'image/png'))], 'blank.png', { type: 'image/png' }));
  await wait(400);
  assert.ok(status().includes('No QR code was found'), status());

  give(await qrPhoto(new TextEncoder().encode('https://example.com/hello')));
  await wait(400);
  assert.ok(status().includes('not a SprayWall climb'), status());
  assert.ok(document.querySelector('.scanner') && found.length === 0, 'it keeps looking');

  give(await qrPhoto(climbToQrBytes({ key: 'test-wall', name: 'Test wall' }, { name: 'From a photo', grade: 3, author: 'bea', holds: '1:start,2:hand,9:finish' })));
  await wait(400);
  assert.ok(!document.querySelector('.scanner'), 'a SprayWall code closes the camera screen');
  assert.eq(found.length, 1);
  assert.eq([found[0].wallKey, found[0].climbs[0].name, found[0].climbs[0].author], ['test-wall', 'From a photo', 'bea']);
  scanner.close();
  restore();
  assert.ok(repo);
});

test('qr: a link that somebody turned into a QR code is accepted too, and anything else is passed over', async () => {
  const wall = { key: 'test-wall', name: 'Test wall' };
  const climb = { id: 'b1f3c0de-1111-4222-8333-444455556666', name: 'By link', grade: 2, comment: 'c', author: 'zeke', holds: '1:start,9:finish', createdAt: 1000, updatedAt: 2000 };
  const link = linkFor('https://example.com/SprayWall/', await packShare(makeShare(wall, [climb])));
  const parsed = await shareFromScan({ data: link, binaryData: [...new TextEncoder().encode(link)] });
  assert.eq([parsed.climbs[0].name, parsed.climbs[0].comment], ['By link', 'c'], 'a link keeps its comment');
  assert.eq(await shareFromScan({ data: 'https://example.com', binaryData: [...new TextEncoder().encode('https://example.com')] }), null);
});

test('qr: a scanned climb goes through the review screen, is imported once, and scanning it again says you have it', async () => {
  const { repo, root, visits } = await freshApp();
  app.pending = qrBytesToShare(climbToQrBytes({ key: 'test-wall', name: 'Test wall' }, { name: 'Scanned', grade: 5, author: 'zeke', holds: '1:start,5:hand,9:finish' }));
  const screen = await mountImporter(root, { payload: null });
  assert.ok(root.textContent.includes('Scanned') && root.textContent.includes('by zeke') && root.textContent.includes('New'), root.textContent);
  const importButton = buttonWith(root, 'Import 1 climb');
  assert.ok(importButton && !importButton.disabled);
  click(importButton);
  await wait(200);
  const [climb] = await repo.listClimbs('test-wall');
  assert.eq([climb.name, climb.grade, climb.author, climb.holds, climb.comment], ['Scanned', 5, 'zeke', '1:start,5:hand,9:finish', '']);
  assert.ok(visits.some(([kind, path]) => kind === 'replace' && path === `/climb/${climb.id}`), 'it opens the new climb');
  screen.destroy();
  root.replaceChildren();

  app.pending = qrBytesToShare(climbToQrBytes({ key: 'test-wall', name: 'Test wall' }, { name: 'Scanned', grade: 5, author: 'zeke', holds: '1:start,5:hand,9:finish' }));
  const again = await mountImporter(root, { payload: null });
  assert.ok(root.textContent.includes('You already have this'), root.textContent);
  assert.ok(buttonWith(root, 'Nothing new to import').disabled);
  again.destroy();
});
