import { cleanUsername } from './domain/climbs.js';
import { DEFAULTS, FIRST_MEMORY, memoryFor } from './defaults.js';
import { importWallPack } from './data/wallimport.js';

// What happens when the app opens: working out who you are, then putting the default wall and board in place (defaults.js).

/**
 * Who you are when the app opens. With a Firebase project nobody is asked anything: an account (a unique username, the same on
 * every phone) is only needed to upload a climb or start a board, and the app asks for it then; until then the shared climbs can be
 * read without one. Without a Firebase project a name on this phone is all there is, and it is asked for once.
 * Returns 'account' (signed in), 'none' (no account yet) or 'local' (no Firebase project).
 */
export async function ensureIdentity({ repo, sync, askForUsername }) {
  const account = await sync.account();
  if (account) {
    await repo.setUsername(account.username, { force: true, renameDrafts: false });
    return 'account';
  }
  const local = cleanUsername(await repo.authorName());
  if (!sync.available) {
    if (local) await repo.setUsername(local); // climbs from before usernames (no name on them) are the owner's, so they take it
    else await askForUsername((name) => repo.setUsername(name));
    return 'local';
  }
  if (local) await repo.setUsername(local);
  return 'none';
}

/** Downloads a file that is part of the site (a minute at most), as a Blob. */
export async function downloadPack(url, { fetchImpl = (...args) => globalThis.fetch(...args), base = globalThis.location?.href } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetchImpl(new URL(url, base), { signal: controller.signal });
    if (!response.ok) throw new Error(`the download failed (${response.status})`);
    return await response.blob();
  } finally {
    clearTimeout(timer);
  }
}

const problemOf = (error) => (error?.name === 'AbortError' ? 'the download took too long' : error?.message || 'something went wrong');

/** Downloads the default wall and saves it, whether or not it was added before. Returns the wall. Throws with a readable message. */
export async function installDefaultWall({ repo, config = DEFAULTS, fetchPack = downloadPack, importPack = importWallPack, progress = () => {} }) {
  progress('Downloading the AV wall…');
  let pack;
  try {
    pack = await fetchPack(config.wall.pack);
  } catch (error) {
    throw new Error(`Could not download the wall: ${problemOf(error)}.`);
  }
  progress('Adding the AV wall…');
  const { wall } = await importPack(pack, repo);
  const memory = memoryFor(config.wall.key);
  await repo.setMetaQuietly(memory.wall, true);
  if (config.wall.version) await repo.setMetaQuietly(memory.wallVersion, config.wall.version);
  return wall;
}

/**
 * Brings the AV wall on this phone up to date with the pack published next to the app, once per new version of the pack: the pack is
 * fetched and imported over the wall (which keeps its name and every climb), and the wall you are climbing on stays the current one.
 * It only touches a wall this app put there: one recorded as an earlier version, or, for phones set up before there were versions,
 * one that is exactly the first published wall (`config.wall.replaces`). A wall you deleted stays deleted, and a wall of your own
 * under the same key is left alone. If the download fails nothing changes and it is tried again next time.
 * Returns 'updated', 'current' or 'failed'.
 */
export async function refreshDefaultWall({ repo, config = DEFAULTS, fetchPack = downloadPack, importPack = importWallPack }) {
  const version = config.wall.version;
  if (!version) return 'current';
  const wall = await repo.getWall(config.wall.key);
  if (!wall) return 'current';
  const memory = memoryFor(config.wall.key);
  const had = await repo.getMeta(memory.wallVersion);
  if (had >= version) return 'current';
  if (!(had < version) && !config.wall.replaces?.(wall)) return 'current';
  const before = await repo.activeWall();
  try {
    await importPack(await fetchPack(config.wall.pack), repo);
  } catch {
    return 'failed';
  }
  if (before && before.key !== config.wall.key) await repo.setActiveWall(before.key);
  await repo.setMetaQuietly(memory.wallVersion, version);
  return 'updated';
}

/**
 * Puts the default wall and board in place, once. It is safe to call whenever something changes (it is called when the app opens
 * and again after signing in), because each step only happens if it has not been done:
 *   - the wall is downloaded and imported unless this phone has it, or has had it (so a wall you deleted does not come back);
 *     a phone that deleted the default wall before this one (`config.wall.after`) is not given this one either;
 *   - the board is joined once there is a wall (no account is needed to read it), unless this phone already has a board for it,
 *     or you stopped using one (so leaving the board is final, also the board of the default wall before this one).
 * Returns { wall, board, problem }: wall is 'had', 'imported', 'failed' or 'skipped'; board is 'had', 'joined', 'stopped',
 * 'failed' or 'skipped'.
 */
export async function ensureDefaults({ repo, sync, config = DEFAULTS, fetchPack, importPack, progress = () => {} }) {
  const result = { wall: 'skipped', board: 'skipped', problem: '' };
  const memory = memoryFor(config.wall.key);
  const before = config.wall.after;
  let wall = await repo.getWall(config.wall.key);
  if (wall) {
    await repo.setMetaQuietly(memory.wall, true);
    result.wall = 'had';
  } else if (before && (await repo.getMeta(FIRST_MEMORY.wall)) && !(await repo.getWall(before))) {
    await repo.setMetaQuietly(memory.wall, true); // they removed the earlier default wall, so this one is not forced on them
  } else if (!(await repo.getMeta(memory.wall))) {
    try {
      wall = await installDefaultWall({ repo, config, fetchPack, importPack, progress });
      result.wall = 'imported';
    } catch (error) {
      result.wall = 'failed';
      result.problem = error.message;
      return result;
    }
  }
  if (!wall || !config.board || !sync?.available) return result;
  const joined = await repo.getMeta(memory.board);
  if (joined) {
    result.board = joined === 'stopped' ? 'stopped' : 'had';
    return result;
  }
  if (await repo.getSyncSetup(wall.key)) {
    await repo.setMetaQuietly(memory.board, 'done');
    result.board = 'had';
    return result;
  }
  if (before && (await repo.getMeta(FIRST_MEMORY.board)) === 'stopped' && !(await repo.getSyncSetup(before))) {
    await repo.setMetaQuietly(memory.board, 'stopped'); // they left the earlier board
    result.board = 'stopped';
    return result;
  }
  progress('Joining the AV board…');
  try {
    await sync.joinBoard(wall.key, config.board.code);
    await repo.setMetaQuietly(memory.board, 'done');
    result.board = 'joined';
  } catch (error) {
    result.board = 'failed';
    result.problem = error.message;
  }
  return result;
}
