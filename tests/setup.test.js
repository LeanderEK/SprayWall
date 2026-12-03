import { assert, test } from './harness.js';
import { FakeFirebase } from './fakefirebase.js';
import { FirestoreRemote } from '../site/src/data/firestore.js';
import { MemoryStore, Repo } from '../site/src/data/repo.js';
import { SyncService } from '../site/src/data/sync.js';
import { DEFAULTS, FIRST_MEMORY, memoryFor } from '../site/src/defaults.js';
import { parseBoardCode } from '../site/src/domain/sync.js';
import { isFirstAvWall } from '../site/src/domain/wallpack.js';
import { downloadPack, ensureDefaults, ensureIdentity, installDefaultWall, refreshDefaultWall } from '../site/src/setup.js';

// What happens when the app opens: who you are, and the default wall and board.

const WALL = { key: 'av-wall', name: 'AV wall', image: null, imageWidth: 10, imageHeight: 10, holds: [{ id: 1, x: 0.5, y: 0.5, r: 0.02, outline: null }], angle: null };
const tick = (backend, seconds = 5) => { backend.clock.now += seconds * 1000; };

/** A phone with nothing on it yet, and the app's sync pointing at `backend` (or with no Firebase at all). */
function freshPhone(backend) {
  const clock = backend?.clock ?? { now: 1_800_000_000_000 };
  const repo = new Repo(new MemoryStore(), () => clock.now);
  let remote = null;
  if (backend) {
    const tokens = { load: () => repo.getMeta('syncAuth'), save: (auth) => repo.setMetaQuietly('syncAuth', auth) };
    remote = new FirestoreRemote({ config: { apiKey: backend.apiKey, projectId: backend.projectId }, tokens, fetchImpl: backend.fetch, now: () => clock.now });
  }
  const sync = new SyncService({ repo, remote, now: () => clock.now, delays: { first: 10_000, afterChange: 10_000, whileOpen: 100_000 } });
  return { repo, sync, clock };
}

/** Stand-ins for downloading and importing the wall pack, with a log of what was asked. */
function stubs(log = []) {
  return {
    log,
    fetchPack: async (url) => {
      log.push(`download ${url}`);
      return new Blob(['a zip']);
    },
    importPack: async (blob, repo) => {
      log.push('import');
      return repo.saveWall(WALL);
    },
  };
}

/** A board for the AV wall with one uploaded climb, made by somebody else. Returns its code. */
async function boardWithOneClimb(backend) {
  const other = freshPhone(backend);
  await other.repo.saveWall(WALL);
  await other.sync.signUp('alex', 'alex-password');
  const code = await other.sync.createBoard('av-wall');
  const climb = await other.repo.saveClimb({ wallKey: 'av-wall', name: 'On the board', grade: 4, comment: '', holds: '1:start' });
  await other.sync.upload(climb.id);
  tick(backend);
  return code;
}

const config = (code) => ({ wall: { key: 'av-wall', pack: 'wall/av-wall.zip' }, board: { wallKey: 'av-wall', code } });

test('defaults: the app is set up for the new AV wall, as a wall of its own after the first one', () => {
  assert.eq([DEFAULTS.wall.key, DEFAULTS.wall.pack, DEFAULTS.wall.version, DEFAULTS.wall.after], ['av-wall-2', 'wall/av-wall-2.zip', 1, 'av-wall']);
  if (DEFAULTS.board) {
    assert.eq(DEFAULTS.board.wallKey, 'av-wall-2');
    assert.ok(parseBoardCode(DEFAULTS.board.code), 'the board code is a valid code');
    assert.ok(parseBoardCode(DEFAULTS.board.code) !== 'mh6gp7rt2aajh5jp', 'not the board of the first wall');
  }
});

// ---- who you are ----

test('start-up: a signed-in account is used as it is, without asking anything', async () => {
  const backend = new FakeFirebase();
  const a = freshPhone(backend);
  await a.sync.signUp('alex', 'alex-password');
  const b = freshPhone(backend);
  await b.sync.signIn('alex', 'alex-password');
  const asked = [];
  const outcome = await ensureIdentity({ repo: b.repo, sync: b.sync, askForUsername: async () => asked.push('name') });
  assert.eq([outcome, await b.repo.authorName(), asked.length], ['account', 'alex', 0]);
});

test('start-up: with a Firebase project nobody is asked for an account, and having none is fine', async () => {
  const backend = new FakeFirebase();
  const { repo, sync } = freshPhone(backend);
  const outcome = await ensureIdentity({ repo, sync, askForUsername: async () => assert.ok(false, 'no name box when there are accounts') });
  assert.eq(outcome, 'none');
  assert.eq(await repo.authorName(), '', 'no name until there is an account');
  assert.eq(await sync.account(), null);
});

test('start-up: a phone that already has a name keeps it while it has no account', async () => {
  const backend = new FakeFirebase();
  const { repo, sync } = freshPhone(backend);
  await repo.saveWall(WALL);
  await repo.setUsername('leander');
  assert.eq(await ensureIdentity({ repo, sync, askForUsername: async () => {} }), 'none');
  assert.eq(await repo.authorName(), 'leander');
});

test('start-up: with no Firebase project a name is asked for once and that is all', async () => {
  const { repo, sync } = freshPhone(null);
  let asks = 0;
  const askForUsername = async (save) => {
    asks++;
    return save('typed-name');
  };
  assert.eq(await ensureIdentity({ repo, sync, askForUsername }), 'local');
  assert.eq([asks, await repo.authorName()], [1, 'typed-name']);
  await ensureIdentity({ repo, sync, askForUsername });
  assert.eq(asks, 1);
});

// ---- the default wall and board ----

test('defaults: a new phone gets the wall and the shared board at once, with no account', async () => {
  const backend = new FakeFirebase();
  const code = await boardWithOneClimb(backend);
  const { repo, sync } = freshPhone(backend);
  const { log, fetchPack, importPack } = stubs();
  const steps = [];
  const progress = (text) => steps.push(text);

  assert.eq(await sync.account(), null, 'nobody has an account');
  let result = await ensureDefaults({ repo, sync, config: config(code), fetchPack, importPack, progress });
  assert.eq([result.wall, result.board, result.problem], ['imported', 'joined', '']);
  assert.eq(log, ['download wall/av-wall.zip', 'import']);
  assert.eq(steps, ['Downloading the AV wall…', 'Adding the AV wall…', 'Joining the AV board…']);
  assert.eq((await repo.activeWall()).key, 'av-wall');
  assert.eq((await repo.getSyncSetup('av-wall')).code, parseBoardCode(code), 'the board is joined with no account');
  assert.eq((await repo.listClimbs('av-wall')).map((c) => c.name), ['On the board'], 'the shared climbs arrived');

  await sync.signUp('bea', 'bea-password'); // she makes an account later, to upload
  result = await ensureDefaults({ repo, sync, config: config(code), fetchPack, importPack, progress });
  assert.eq([result.wall, result.board], ['had', 'had'], 'nothing is done twice');
  assert.eq(log.length, 2, 'the wall was not downloaded again');
});

test('defaults: with an account already, the wall and the board come in one go', async () => {
  const backend = new FakeFirebase();
  const code = await boardWithOneClimb(backend);
  const { repo, sync } = freshPhone(backend);
  await sync.signUp('bea', 'bea-password');
  const { fetchPack, importPack } = stubs();
  const result = await ensureDefaults({ repo, sync, config: config(code), fetchPack, importPack });
  assert.eq([result.wall, result.board], ['imported', 'joined']);
  assert.eq((await repo.listClimbs('av-wall')).length, 1);
});

test('defaults: a wall you deleted does not come back, and a board you left is not joined again', async () => {
  const backend = new FakeFirebase();
  const code = await boardWithOneClimb(backend);
  const { repo, sync } = freshPhone(backend);
  await sync.signUp('bea', 'bea-password');
  const { log, fetchPack, importPack } = stubs();
  await ensureDefaults({ repo, sync, config: config(code), fetchPack, importPack });

  await sync.stop('av-wall');
  let result = await ensureDefaults({ repo, sync, config: config(code), fetchPack, importPack });
  assert.eq(result.board, 'stopped', 'leaving the board is final');
  assert.eq(await repo.getSyncSetup('av-wall'), undefined);

  await repo.deleteWall('av-wall');
  result = await ensureDefaults({ repo, sync, config: config(code), fetchPack, importPack });
  assert.eq([result.wall, result.board, log.length], ['skipped', 'skipped', 2], 'nothing is added again');
  assert.eq(await repo.getWall('av-wall'), undefined);

  const manual = await installDefaultWall({ repo, config: config(code), fetchPack, importPack });
  assert.eq(manual.key, 'av-wall', 'but it can always be fetched by hand (Walls, Get the AV wall)');
});

test('defaults: with no connection nothing is lost: it says so and tries again next time', async () => {
  const backend = new FakeFirebase();
  const code = await boardWithOneClimb(backend);
  const { repo, sync } = freshPhone(backend);
  await sync.signUp('bea', 'bea-password');
  const failing = async () => { throw new TypeError('Failed to fetch'); };
  const good = stubs();
  let result = await ensureDefaults({ repo, sync, config: config(code), fetchPack: failing, importPack: good.importPack });
  assert.eq(result.wall, 'failed');
  assert.ok(result.problem.includes('Could not download the wall'), result.problem);
  assert.eq(await repo.getMeta(memoryFor('av-wall').wall), undefined, 'not marked as done');
  result = await ensureDefaults({ repo, sync, config: config(code), ...good });
  assert.eq([result.wall, result.board], ['imported', 'joined']);

  // a board that cannot be joined yet (here: no such board) is tried again next time too
  const second = freshPhone(backend);
  await second.sync.signUp('cyrus', 'cyrus-password');
  result = await ensureDefaults({ repo: second.repo, sync: second.sync, config: config('abcd-efgh-jkmn-pqrs'), ...good });
  assert.eq([result.wall, result.board], ['imported', 'failed']);
  assert.ok(result.problem.includes('no board with that code'), result.problem);
  assert.eq(await second.repo.getMeta(memoryFor('av-wall').board), undefined);
  result = await ensureDefaults({ repo: second.repo, sync: second.sync, config: config(code), ...good });
  assert.eq(result.board, 'joined');
});

test('defaults: a phone that already has the wall and a board is left exactly as it is', async () => {
  const backend = new FakeFirebase();
  const { repo, sync } = freshPhone(backend);
  await sync.signUp('alex', 'alex-password');
  await repo.saveWall(WALL);
  const mine = await sync.createBoard('av-wall'); // the owner's own board, made before there were defaults
  const { log, fetchPack, importPack } = stubs();
  const result = await ensureDefaults({ repo, sync, config: config('mh6g-p7rt-2aaj-h5jp'), fetchPack, importPack });
  assert.eq([result.wall, result.board, log.length], ['had', 'had', 0]);
  assert.eq((await repo.getSyncSetup('av-wall')).code, mine, 'it keeps its own board');
});

test('defaults: with no Firebase the wall is still set up, and there is no board to join', async () => {
  const { repo, sync } = freshPhone(null);
  const { fetchPack, importPack } = stubs();
  const result = await ensureDefaults({ repo, sync, config: config('mh6g-p7rt-2aaj-h5jp'), fetchPack, importPack });
  assert.eq([result.wall, result.board], ['imported', 'skipped']);
});

test('defaults: the real default wall pack downloads from the site and imports with its 453 holds', async () => {
  const { repo, sync } = freshPhone(null);
  const result = await ensureDefaults({ repo, sync, config: { wall: DEFAULTS.wall, board: null }, fetchPack: () => downloadPack('/' + DEFAULTS.wall.pack) });
  assert.eq([result.wall, result.problem], ['imported', '']);
  const wall = await repo.getWall('av-wall-2');
  assert.eq([wall.name, wall.holds.length, wall.imageWidth > 1000], ['AV wall (Dec 2026)', 453, true]);
  assert.ok(Math.min(...wall.holds.map((hold) => hold.id)) > 1000, 'no hold number of the first wall is used again');
  await assert.rejects(downloadPack('/wall/no-such-pack.zip'), 'the download failed (404)');
});

// ---- a reset wall is a new wall: phones keep the first one and get the new one as well ----

const NEXT_WALL = { key: 'av-wall-2', name: 'AV wall (Dec 2026)', image: null, imageWidth: 10, imageHeight: 10, holds: [{ id: 1002, x: 0.5, y: 0.5, r: 0.02, outline: null }], angle: null };
const nextConfig = (code) => ({ wall: { key: 'av-wall-2', pack: 'wall/av-wall-2.zip', version: 1, after: 'av-wall' }, board: code ? { wallKey: 'av-wall-2', code } : null });
const nextStubs = (log = []) => ({
  log,
  fetchPack: async (url) => { log.push(`download ${url}`); return new Blob(['a zip']); },
  importPack: async (blob, repo) => { log.push('import'); return repo.saveWall(NEXT_WALL); },
});

/** The first wall's board and a board for the new wall, each with a climb made by somebody else. */
async function twoBoards(backend) {
  const first = await boardWithOneClimb(backend);
  const other = freshPhone(backend);
  await other.repo.saveWall(NEXT_WALL);
  await other.sync.signUp('nina', 'nina-password');
  const second = await other.sync.createBoard('av-wall-2');
  const climb = await other.repo.saveClimb({ wallKey: 'av-wall-2', name: 'On the new board', grade: 2, comment: '', holds: '1002:start' });
  await other.sync.upload(climb.id);
  tick(backend);
  return { first, second };
}

/** A phone as the app left it while the first wall was the default: the wall, its board, and what it remembered. */
async function phoneWithFirstWall(backend, code) {
  const phone = freshPhone(backend);
  await phone.repo.saveWall(WALL);
  if (code) await phone.sync.joinBoard('av-wall', code);
  await phone.repo.setMetaQuietly(FIRST_MEMORY.wall, true);
  if (code) await phone.repo.setMetaQuietly(FIRST_MEMORY.board, 'done');
  return phone;
}

test('new wall: a phone with the first wall keeps it, its climbs and its board, and gets the new wall and board as well, once', async () => {
  const backend = new FakeFirebase();
  const codes = await twoBoards(backend);
  const { repo, sync } = await phoneWithFirstWall(backend, codes.first);
  await repo.saveClimb({ wallKey: 'av-wall', name: 'My old draft', grade: 2, comment: '', holds: '1:start' });
  const { log, fetchPack, importPack } = nextStubs();
  const result = await ensureDefaults({ repo, sync, config: nextConfig(codes.second), fetchPack, importPack });
  assert.eq([result.wall, result.board, result.problem], ['imported', 'joined', '']);
  assert.eq((await repo.activeWall()).key, 'av-wall-2', 'the new wall is the one shown');
  assert.eq((await repo.listWalls()).map((wall) => wall.key).sort(), ['av-wall', 'av-wall-2']);
  assert.eq((await repo.listClimbs('av-wall')).map((climb) => climb.name).sort(), ['My old draft', 'On the board'], 'the first wall keeps its climbs');
  assert.eq((await repo.getSyncSetup('av-wall')).code, parseBoardCode(codes.first), 'and stays on its board');
  assert.eq((await repo.listClimbs('av-wall-2')).map((climb) => climb.name), ['On the new board'], 'the new wall has the new board\'s climbs only');
  const again = await ensureDefaults({ repo, sync, config: nextConfig(codes.second), fetchPack, importPack });
  assert.eq([again.wall, again.board, log.length], ['had', 'had', 2]);
});

test('new wall: a phone that deleted the first wall, or left its board, is not given the new wall or board behind its back', async () => {
  const backend = new FakeFirebase();
  const codes = await twoBoards(backend);

  const deleted = freshPhone(backend);
  await deleted.repo.setMetaQuietly(FIRST_MEMORY.wall, true); // it had the first wall once, and removed it
  const quiet = nextStubs();
  let result = await ensureDefaults({ repo: deleted.repo, sync: deleted.sync, config: nextConfig(codes.second), ...quiet });
  assert.eq([result.wall, result.board, quiet.log.length], ['skipped', 'skipped', 0]);
  await installDefaultWall({ repo: deleted.repo, config: nextConfig(codes.second), ...quiet });
  result = await ensureDefaults({ repo: deleted.repo, sync: deleted.sync, config: nextConfig(codes.second), ...quiet });
  assert.eq([result.wall, result.board], ['had', 'joined'], 'fetched by hand (Get the AV wall) it works as usual');

  const left = await phoneWithFirstWall(backend, codes.first);
  await left.sync.stop('av-wall');
  await left.repo.setMetaQuietly(FIRST_MEMORY.board, 'stopped');
  result = await ensureDefaults({ repo: left.repo, sync: left.sync, config: nextConfig(codes.second), ...nextStubs() });
  assert.eq([result.wall, result.board], ['imported', 'stopped'], 'the wall comes, the board it left behind does not follow');
  assert.eq(await left.repo.getSyncSetup('av-wall-2'), undefined);

  const stillOn = await phoneWithFirstWall(backend, codes.first);
  await stillOn.repo.setMetaQuietly(FIRST_MEMORY.board, 'stopped'); // it once left some other board, but is still on the first wall's
  result = await ensureDefaults({ repo: stillOn.repo, sync: stillOn.sync, config: nextConfig(codes.second), ...nextStubs() });
  assert.eq([result.wall, result.board], ['imported', 'joined']);
});

// ---- an updated wall pack reaches phones that already have the wall ----

/** The AV wall as first published (524 holds, numbers up to 602, adding up to 161422: all of 1 to 602 but 78 left out). */
const firstWall = () => {
  const left = new Set([215]);
  for (let id = 220; id <= 296; id++) left.add(id);
  const holds = [];
  for (let id = 1; id <= 602; id++) if (!left.has(id)) holds.push({ id, x: 0.5, y: 0.5, r: 0.02, outline: null });
  return { ...WALL, holds };
};
const versioned = (version = 2) => ({ wall: { key: 'av-wall', pack: 'wall/av-wall.zip', version, replaces: isFirstAvWall }, board: null });

test('wall update: a phone with the wall as first published gets the new pack once, keeps its climbs and the wall it was on', async () => {
  const { repo } = freshPhone(null);
  await repo.saveWall(firstWall());
  assert.ok(isFirstAvWall(await repo.getWall('av-wall')));
  await repo.setUsername('lee');
  const climb = await repo.saveClimb({ wallKey: 'av-wall', name: 'Mine', grade: 3, comment: '', holds: '1:start,2:finish' });
  await repo.saveWall({ ...WALL, key: 'other', name: 'Other', holds: [{ id: 1, x: 0.5, y: 0.5, r: 0.02, outline: null }] });
  assert.eq((await repo.activeWall()).key, 'other');
  const { log, fetchPack, importPack } = stubs();
  assert.eq(await refreshDefaultWall({ repo, config: versioned(), fetchPack, importPack }), 'updated');
  assert.eq(log, ['download wall/av-wall.zip', 'import']);
  assert.eq((await repo.getWall('av-wall')).holds.length, 1, 'the new pack is in');
  assert.eq((await repo.getClimb(climb.id)).name, 'Mine', 'its climbs are still there');
  assert.eq((await repo.activeWall()).key, 'other', 'the wall it was on stays the current one');
  assert.eq(await repo.getMeta(memoryFor('av-wall').wallVersion), 2);
  assert.eq(await refreshDefaultWall({ repo, config: versioned(), fetchPack, importPack }), 'current');
  assert.eq(log.length, 2, 'and it is not fetched again');
});

test('wall update: a phone recorded as having version 1 is updated, one with the current version is not, and a new install records the version', async () => {
  const { repo } = freshPhone(null);
  await repo.saveWall({ ...WALL, holds: [{ id: 1, x: 0.5, y: 0.5, r: 0.02, outline: null }, { id: 2, x: 0.2, y: 0.2, r: 0.02, outline: null }] });
  await repo.setMetaQuietly(memoryFor('av-wall').wallVersion, 1);
  const { log, fetchPack, importPack } = stubs();
  assert.eq(await refreshDefaultWall({ repo, config: versioned(2), fetchPack, importPack }), 'updated');
  assert.eq(await refreshDefaultWall({ repo, config: versioned(2), fetchPack, importPack }), 'current');
  assert.eq(await refreshDefaultWall({ repo, config: versioned(3), fetchPack, importPack }), 'updated', 'the next version reaches it too');
  assert.eq(log.length, 4);

  const fresh = freshPhone(null);
  const result = await ensureDefaults({ repo: fresh.repo, sync: fresh.sync, config: versioned(2), fetchPack, importPack });
  assert.eq(result.wall, 'imported');
  assert.eq(await fresh.repo.getMeta(memoryFor('av-wall').wallVersion), 2, 'a new install is already on the current version');
  assert.eq(await refreshDefaultWall({ repo: fresh.repo, config: versioned(2), fetchPack, importPack }), 'current');
});

test('wall update: a wall of your own under the same key is left alone, and a wall you deleted stays deleted', async () => {
  const { repo } = freshPhone(null);
  const { log, fetchPack, importPack } = stubs();
  assert.eq(await refreshDefaultWall({ repo, config: versioned(), fetchPack, importPack }), 'current', 'no wall, nothing to update');
  await repo.saveWall({ ...WALL, holds: [{ id: 7, x: 0.1, y: 0.1, r: 0.02, outline: null }, { id: 8, x: 0.2, y: 0.2, r: 0.02, outline: null }] });
  assert.eq(await refreshDefaultWall({ repo, config: versioned(), fetchPack, importPack }), 'current', 'not the wall this app published, and never given a version');
  assert.eq(await refreshDefaultWall({ repo, config: { wall: { key: 'av-wall', pack: 'wall/av-wall.zip' }, board: null }, fetchPack, importPack }), 'current', 'a copy of the app with no versions never updates');
  assert.eq(log, []);
});

test('wall update: with no connection the wall is untouched and it is tried again next time', async () => {
  const { repo } = freshPhone(null);
  await repo.saveWall(firstWall());
  const offline = async () => { throw new Error('offline'); };
  const { log, fetchPack, importPack } = stubs();
  assert.eq(await refreshDefaultWall({ repo, config: versioned(), fetchPack: offline, importPack }), 'failed');
  assert.eq((await repo.getWall('av-wall')).holds.length, 524, 'nothing changed');
  assert.eq(await repo.getMeta(memoryFor('av-wall').wallVersion), undefined);
  assert.eq(await refreshDefaultWall({ repo, config: versioned(), fetchPack, importPack }), 'updated');
  assert.eq(log.length, 2);
});
