// What every new install starts with, so that opening the app is all anybody has to do:
//
//   - the wall: the app downloads this wall pack (it is published next to the app, in the repository's `wall` folder) and
//     imports it the first time it opens;
//   - the board: the app joins this shared board for that wall, so the climbs other people uploaded appear. Reading a board needs
//     no account; the person makes one (a username and a password) when they want to upload their own.
//
// The board code is the password to the board. Putting it here, in a public repository, makes the board open to everyone
// who installs the app (anyone can read it, and anyone can make an account and upload climbs to it), which is what an open
// community board is. A
// private board for friends is still possible: Sync with friends -> Start a board gives a new code. Set `board` to null to
// have no automatic board, or change `wall` and `board` to make another wall the default in your own copy.
//
// When every hold on a wall is changed, give the new setup a new key (and a new board) instead of replacing the old pack: phones
// keep the old wall with its climbs, and get the new one as well. `after` names the wall that was the default before: a phone
// that deleted that one, or left its board, is not given the new wall or board by itself.

// What the app remembers (in its own database) about having set up a default wall, so that a wall you deleted or a board you
// left does not come back by itself. `wallVersion` is which version of the wall pack this phone has been given.
export const memoryFor = (wallKey) => ({ wall: `defaults:wall:${wallKey}`, board: `defaults:board:${wallKey}`, wallVersion: `defaults:wallVersion:${wallKey}` });

// What phones remembered while the first AV wall ('av-wall', until December 2026) was the default.
export const FIRST_MEMORY = { wall: 'defaults:wall', board: 'defaults:board' };

// `version` goes up whenever the pack in the `wall` folder is replaced (a hold added, removed or outlined again). A phone that has
// the wall from an earlier version fetches the new pack once, when the app opens, and updates the wall in place: the climbs stay,
// because hold numbers do not change.
export const DEFAULTS = {
  wall: { key: 'av-wall-2', pack: 'wall/av-wall-2.zip', version: 1, after: 'av-wall' },
  board: { wallKey: 'av-wall-2', code: '7e3c-9h2a-gsvc-bsuk' },
};
