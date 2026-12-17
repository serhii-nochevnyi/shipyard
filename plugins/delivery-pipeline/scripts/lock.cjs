#!/usr/bin/env node
'use strict';

// Cross-process advisory locking + atomic file replacement.
//
// The conveyor used to have exactly ONE writer: the delivery run itself. The PR
// sentinel (references/pr-sentinel.md) breaks that assumption — it runs
// CONCURRENTLY with the main loop and touches the same two shared resources:
//
//   state  — .planning/graph/delivery-state.json|yaml, delivery-front.json and
//            the append-only journal. Two state-syncs interleaving their
//            writeFileSync calls produce a truncated/half-written snapshot, and
//            the loser silently drops the winner's transitions.
//   git    — `git worktree add` and branch creation write to the SHARED .git
//            (index.lock). The main loop creating a worktree while the sentinel
//            pushes a fix in another one is the documented index-lock race.
//
// So both are taken under a named lock, and every state file is REPLACED via
// rename(2) instead of being written in place: a reader that opens the file
// mid-write must see the old snapshot, never half of the new one.
//
//   const { withLock, writeAtomic, lockDirFor } = require('./lock.cjs');
//   withLock(lockDirFor(root), 'state', () => { ...read, modify, write... });
//
// The lock is a DIRECTORY (mkdir is atomic on every POSIX filesystem, unlike
// "check then create"), holding an owner.json so a stale lock can be identified
// and taken over — a killed session must not wedge the next run forever. The
// directory and its owner.json are two calls, though, so every live acquire
// spends a moment holding a lock that cannot yet name its holder; see
// OWNERLESS_GRACE_MS for how that window is told apart from a death in it.
//
// OWNERSHIP IS PROVEN, NEVER ASSUMED. A TTL is a guess about liveness, and two
// unconditional operations built on that guess handed the section to two writers
// (audit F12, executed): a holder whose own section outran its TTL was taken over
// correctly, and then its `release()` removed its SUCCESSOR's live lock, after
// which a third writer walked in. Both halves are now conditional on identity:
// the owner file carries a random TOKEN and `release()` has to present it (a
// holder that lost the lock removes nothing, and says so), while a takeover first
// claims the HOLDER it is displacing — `mkdir <lock>.stale-<who>` — and only then
// moves that holder's directory out of the way, verifying afterwards that what it
// moved is what it judged. See `takeover` for why the obvious `rm`-then-`mkdir`
// and the almost-obvious rename-aside both hand the lock to two writers.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fork, spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const os = require('node:os');
const { constants: { signals }, hostname } = os;

const DEFAULT_TTL_MS = 120_000;   // a holder older than this is presumed dead
const DEFAULT_WAIT_MS = 60_000;   // how long we queue before giving up
const POLL_MS = 120;

// How long a lock directory that has no owner.json yet is presumed HELD. The
// mkdir and the writeFileSync that follows it are microseconds apart, so two
// seconds cover that window by orders of magnitude while staying 1/60 of the
// TTL — a session killed between the two calls is still taken over, two seconds
// later instead of instantly. It also clears the one-second mtime granularity
// some filesystems still report, which would otherwise make a directory created
// this instant read as nearly a second old.
const OWNERLESS_GRACE_MS = 2_000;

// These scripts are synchronous end to end, so the wait has to be synchronous
// too. A `while (Date.now() < t) {}` spin would burn a core precisely while the
// other process is doing the work we are waiting for.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockDirFor(root) {
  return path.join(root || process.cwd(), '.planning', 'graph', '.locks');
}

function epicProcessLockDir(graphDir, phase) {
  if (!Number.isSafeInteger(phase) || phase < 1) throw gitHold('an authenticated phase is required for the subprocess lock');
  return path.join(graphDir, '.locks', 'epic-' + phase);
}

function ownerFile(lockPath) {
  return path.join(lockPath, 'owner.json');
}

// The owner file as BOTH the parsed record and the exact bytes on disk. The bytes
// matter because they are the holder's IDENTITY: a takeover has to name which
// holder it is displacing, and it has to be able to prove afterwards that the
// directory it moved is the one it judged. A corrupt file yields `owner: null`
// (identical to a missing one, which the grace below relies on) while still
// giving those bytes an identity.
function ownerRecord(lockPath) {
  let raw = null;
  let fd;
  let observed = false;
  let directory;
  const retry = () => ({ raw: null, owner: null, retryable: true });
  const directoryUnchanged = () => {
    const current = fs.lstatSync(lockPath);
    return current.isDirectory() && current.dev === directory.dev && current.ino === directory.ino;
  };
  try {
    directory = fs.lstatSync(lockPath);
    if (!directory.isDirectory())
      throw Object.assign(new Error('lock path must be a directory'), { code: 'LOCK_DIRECTORY_ALIAS' });
    const before = fs.lstatSync(ownerFile(lockPath));
    observed = true;
    const refuseAlias = stat => {
      if (!stat.isFile() || stat.nlink > 1)
        throw Object.assign(new Error('lock owner must be the opened regular file'), { code: 'LOCK_OWNER_ALIAS' });
    };
    if (!directoryUnchanged()) return retry();
    refuseAlias(before);
    fd = fs.openSync(ownerFile(lockPath), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd), entry = fs.lstatSync(ownerFile(lockPath));
    if (!directoryUnchanged()) return retry();
    refuseAlias(stat);
    refuseAlias(entry);
    if (stat.nlink === 0 || before.dev !== stat.dev || before.ino !== stat.ino
        || stat.dev !== entry.dev || stat.ino !== entry.ino) return retry();
    raw = fs.readFileSync(fd, 'utf8');
    const after = fs.fstatSync(fd), current = fs.lstatSync(ownerFile(lockPath));
    if (!directoryUnchanged()) return retry();
    refuseAlias(after);
    refuseAlias(current);
    if (after.nlink === 0 || ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => stat[key] !== after[key])
        || current.dev !== stat.dev || current.ino !== stat.ino)
      return retry();
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (!directory || observed) return retry();
      try {
        return { raw: null, owner: null, retryable: !directoryUnchanged() };
      } catch (missing) {
        if (missing.code === 'ENOENT') return retry();
        throw missing;
      }
    }
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  try { return { raw, owner: JSON.parse(raw) }; } catch { return { raw, owner: null }; }
}

function readOwner(lockPath) {
  return ownerRecord(lockPath).owner;
}

// Which holder we are looking at, as a filename-safe string. It is derived from
// the owner bytes when there are any, and from the directory's own mtime when
// there are not (the owner-less window). Two contenders that saw the SAME holder
// compute the SAME identity — which is what makes the claim below exactly-once.
//
// `null` means NOTHING was observed: the lock directory went away between the
// EEXIST that sent us here and this read. That is not an identity and it must not
// be treated as one. Under the old `rm`-based takeover it was harmless ("removing
// a directory that is already gone is a no-op"), but a takeover that MOVES the
// directory will happily move whatever has appeared at the name since — measured:
// an `ownerless-gone` claim renamed a live holder's fresh lock aside, and the
// six-way race produced two holders again. A caller that observed nothing has
// nothing to displace, so it simply asks again.
function identityOf(raw, lockPath) {
  if (raw !== null) return `owner-${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}`;
  try { return `ownerless-${Math.round(fs.statSync(lockPath).mtimeMs)}`; } catch { return null; }
}

// When the mkdir happened, straight from the filesystem — the age an owner-less
// lock cannot state itself. A lock that vanished while we looked at it reports
// NaN, which the negated comparison below reads as "not held any more"; the
// takeover that follows finds nothing to move and simply reports failure, so the
// retry re-runs the mkdir. (`identityOf` catches the common form of that case
// earlier and more cheaply — this is the residual window between its stat and
// this one.)
function ownerlessAgeMs(lockPath) {
  try { return Date.now() - fs.statSync(lockPath).mtimeMs; } catch { return NaN; }
}

// Take a stale lock over, and do it EXACTLY ONCE per holder. Deleting the
// directory in place is what let two writers into the section (audit F12): the
// decision "this holder is dead" is made from a read, and by the time the delete
// runs the directory may have been replaced by a LIVE holder. `rm` then `mkdir` is
// two steps, so two contenders could both delete and both create.
//
// A bare `rename` aside is not enough either, and this was measured rather than
// reasoned: with a unique aside name per attempt, contender B — whose staleness
// read predated A's completed takeover — renamed A's brand-new LIVE lock aside and
// created its own. Two holders, reproduced in six-way races on this machine.
//
// So the claim is a DIRECTORY named after the holder being displaced:
//
//   mkdir <lock>.stale-<identity>      the exclusive step. Everyone who saw this
//                                      holder computes this name, and `mkdir` hands
//                                      it to exactly one of them; the rest are told
//                                      EEXIST and simply ask for the lock again.
//   rename <lock> -> <claim>/dead      moves the dead directory out of the way in
//                                      one step, into a name only the claimant has.
//   verify <claim>/dead                the proof. If the directory we moved is not
//                                      the holder we judged, we moved someone
//                                      LIVE — so it goes straight back and this
//                                      attempt reports failure.
//
// The claim is kept (that is what makes it exactly-once) and swept later, because
// `.planning/graph/` is TRACKED here and claims must not accumulate.
//
// Returns whether the contended name is now free BECAUSE OF THIS CALL. Either way
// the caller re-asks: winning the claim does not by itself confer the lock, and
// losing it does not forbid asking.
function takeover(lockPath, identity, ttlMs) {
  const claim = `${lockPath}.stale-${identity}`;
  sweepClaims(lockPath, ttlMs);
  try {
    fs.mkdirSync(claim);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    // This holder has already been claimed, so whatever sits at the lock now is
    // not ours to move. One exception: a claimant killed between its mkdir and
    // its rename leaves an EMPTY claim, and every later contender would then spin
    // on it — a wedge of exactly the kind the TTL exists to prevent. An empty
    // claim past the grace is therefore swept, and the retry re-attempts it.
    try {
      if (fs.readdirSync(claim).length === 0 &&
          Date.now() - fs.statSync(claim).mtimeMs >= OWNERLESS_GRACE_MS) {
        fs.rmSync(claim, { recursive: true, force: true });
      }
    } catch { /* raced with the claimant */ }
    return false;
  }
  const dead = path.join(claim, 'dead');
  try {
    fs.renameSync(lockPath, dead);
  } catch {
    // ENOENT — the holder released, or another contender's normal acquire has the
    // name. Nothing was moved and nothing needs undoing. The claim is ours and
    // empty, so it goes now rather than waiting for the sweep: this is the common
    // benign outcome of a race, not a takeover that happened.
    try { fs.rmdirSync(claim); } catch { /* the empty-claim rule catches it */ }
    return false;
  }
  const observed = ownerRecord(dead);
  if (observed.retryable || identityOf(observed.raw, dead) !== identity) {
    // We moved a directory that is not the one we judged: the dead holder
    // released and someone acquired normally between our read and our rename. Put
    // it back — an unrestored live lock is two writers in the section, which is
    // the entire defect this function exists to close. (The claim is empty again
    // once it is back, so the empty-claim rule above sweeps it after the grace and
    // a later contender is free to judge whatever is there THEN.)
    try { fs.renameSync(dead, lockPath); } catch { /* a new holder already took the name */ }
    process.stderr.write(
      `lock: stood down from taking over "${path.basename(lockPath)}" — it changed hands while we were reading it.\n`
    );
    return false;
  }
  return true;
}

// Claims from earlier takeovers. Kept for at least the TTL so a straggling
// contender that saw the same holder still collides with the claim instead of
// re-taking a lock somebody else now holds; removed after that, because this
// directory is committed to git and one entry per killed session would pile up.
// Only ever called on the (rare) takeover path.
function sweepClaims(lockPath, ttlMs) {
  const dir = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.stale-`;
  const horizon = Math.max(Number.isFinite(ttlMs) ? ttlMs : DEFAULT_TTL_MS, OWNERLESS_GRACE_MS);
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return; }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(full).mtimeMs < horizon) continue;
    } catch { continue; }
    try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

// Release a lock this handle actually holds — and NOTHING else. Three outcomes,
// and they are deliberately distinct because they mean different things:
//
//   the directory is gone      — someone already swept it; nothing to do, nothing
//                                to say (a release is not a complaint about being
//                                early);
//   it names a DIFFERENT token — this holder's section outran its TTL and a
//                                successor took the lock over. Removing it here is
//                                precisely audit F12, so it is refused;
//   no owner.json at all       — a successor mid-acquire, inside the owner-less
//                                window every holder passes through (T-22-04). The
//                                token cannot match, so this refuses too: an
//                                absent owner is not this holder's owner.
//
// It never throws. `withLock` calls it from a `finally`, so a throw here would
// replace the body's own error — or invent one for a section that succeeded.
//
// One residual window, stated rather than hidden: the read and the `rm` are two
// syscalls, so an expired holder that releases at the exact instant its successor
// finishes its `mkdir` can still remove a fresh directory. It needs the same
// conjunction as `takeover`'s residual — a holder already past the TTL, releasing
// inside a microsecond window — and closing it would mean moving the directory
// aside instead of removing it, which reintroduces a restore race that is strictly
// worse. This is not F12: F12 was unconditional and reproduced on demand.
function releaseOwned(lockPath, owner) {
  if (!fs.existsSync(lockPath)) return;
  let holder;
  try { holder = readOwner(lockPath); } catch { return; }
  if (holder && owner && holder.token && owner.token && holder.token === owner.token) {
    try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch { /* raced with a sweeper */ }
    return;
  }
  const who = holder
    ? `${holder.label || 'an unnamed holder'} (pid ${holder.pid}, since ${holder.at})`
    : 'a successor that has not named itself yet';
  process.stderr.write(
    `lock: refusing to release the "${path.basename(lockPath).replace(/\.lock$/, '')}" lock — ` +
    `it is now held by ${who}, not by this holder (pid ${process.pid}). ` +
    'This section ran past the lock TTL and was taken over while it was still running; ' +
    'whatever it wrote may have interleaved with the new holder.\n'
  );
}

function provenDeadOwner(owner) {
  if (!owner || (owner.host !== undefined && owner.host !== os.hostname())
      || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
      || !/^[a-f0-9]{24}$/.test(owner.token || '') || !Number.isFinite(Date.parse(owner.at))) return false;
  try { process.kill(owner.pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

function writeOwner(lockPath, owner) {
  const file = ownerFile(lockPath);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const stat = fs.fstatSync(fd), entry = fs.lstatSync(file);
    if (!stat.isFile() || !entry.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.nlink !== 1)
      throw Object.assign(new Error('lock owner must be the opened regular file'), { code: 'LOCK_OWNER_ALIAS' });
    fs.writeFileSync(fd, JSON.stringify(owner) + '\n');
  } finally { fs.closeSync(fd); }
}

function publishOwnedLock(dir, lockPath, owner) {
  if (fs.lstatSync(lockPath, { throwIfNoEntry: false }))
    throw Object.assign(new Error('lock is already present'), { code: 'EEXIST' });
  const pending = fs.mkdtempSync(path.join(dir, '.lock-pending-'));
  try {
    writeOwner(pending, owner);
    fs.renameSync(pending, lockPath);
  } finally { fs.rmSync(pending, { recursive: true, force: true }); }
}

// @contract: the lock handle validates ownership and releases only its own token.
function acquire(dir, name, opts = {}) {
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : DEFAULT_TTL_MS;
  const waitMs = Number.isFinite(opts.waitMs) ? opts.waitMs : DEFAULT_WAIT_MS;
  const label = opts.label || path.basename(process.argv[1] || 'shipyard');

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, `${name}.lock`);
  const deadline = Date.now() + waitMs;

  for (;;) {
    try {
      const owner = { pid: process.pid, label, at: new Date().toISOString(), token: crypto.randomBytes(12).toString('hex') };
      if (opts.requireDeadOwner) {
        owner.host = os.hostname();
        publishOwnedLock(dir, lockPath, owner);
      } else {
        fs.mkdirSync(lockPath, { mode: 0o700 });
        writeOwner(lockPath, owner);
      }
      let released = false;
      return {
        path: lockPath,
        owner,
        isOwner() {
          return !released && readOwner(lockPath)?.token === owner.token;
        },
        release() {
          if (released) return;
          released = true;
          releaseOwned(lockPath, owner);
        },
      };
    } catch (e) {
      if (e.code !== 'EEXIST' && (e.code !== 'ENOTEMPTY' || !opts.requireDeadOwner)) throw e;
      // ONE read of the holder, and everything below is derived from it: the
      // staleness verdict and the identity a takeover would displace have to
      // describe the same observation, or the takeover cannot prove afterwards
      // what it moved.
      const { raw, owner: holder, retryable } = ownerRecord(lockPath);
      if (retryable) {
        if (Date.now() >= deadline) return null;
        sleepSync(POLL_MS);
        continue;
      }
      const identity = identityOf(raw, lockPath);
      if (identity === null) {
        // The lock vanished while we were looking at it. There is no holder to
        // judge and nothing to displace — re-ask at once (the deadline is still
        // honoured, so a name that somehow flickers forever cannot trap us).
        if (Date.now() >= deadline) return null;
        continue;
      }
      let stale;
      if (holder && holder.at) {
        // A lock that names its holder is stale once that holder's own
        // timestamp is older than the TTL. An unparseable timestamp is an
        // unknown age and is taken over at once — note the negated comparison,
        // NaN < ttl is false, which is the behaviour we want here.
        stale = !(Date.now() - Date.parse(holder.at) < ttlMs);
      } else {
        // No owner.json. Two states look identical from here: a process that
        // died between the mkdir and the write, and one that is ABOUT to write.
        // The second is the common one — those two calls are microseconds apart
        // in EVERY live acquire — so treating the pair as stale broke live
        // locks out from under their holders, and both processes then believed
        // they held it. The age is not actually unknown: the lock directory's
        // own mtime records when the mkdir happened. Inside the grace the lock
        // is HELD and we queue; past it the takeover is exactly as before, so a
        // killed session still cannot wedge the next run. (A corrupt owner.json,
        // or one that names no time at all, reads the same as a missing one and
        // so waits out the grace too — a takeover delayed by two seconds and
        // nothing more. An owner.json that DOES name a time, unparseably, keeps
        // its instant takeover in the branch above.)
        stale = !(ownerlessAgeMs(lockPath) < OWNERLESS_GRACE_MS);
      }
      // A takeover that FREED the name earns an immediate retry. One that did not
      // — the claim was already taken, or the directory turned out to belong to a
      // live holder — falls through to the queue instead of spinning: every path
      // out of `takeover` used to be a success, and a hot loop over a claim
      // somebody else owns would burn a core until the wait ran out.
      const eligible = !opts.requireDeadOwner || (holder ? provenDeadOwner(holder) : ownerlessAgeMs(lockPath) >= OWNERLESS_GRACE_MS);
      if (stale && eligible && takeover(lockPath, identity, ttlMs)) continue;
      if (Date.now() >= deadline) return null;
      sleepSync(POLL_MS);
    }
  }
}

// Runs fn under the lock, always releasing it. A lock that cannot be taken is an
// ERROR, not a silent bypass: the whole point is that two writers must not
// proceed at once, so the caller has to see it.
function withLock(dir, name, fn, opts = {}) {
  const handle = acquire(dir, name, opts);
  if (!handle) {
    const holder = readOwner(path.join(dir, `${name}.lock`));
    const who = holder ? `${holder.label} (pid ${holder.pid}, since ${holder.at})` : 'an unknown holder';
    throw new Error(
      `could not acquire the "${name}" lock — it is held by ${who}. ` +
      'Another delivery process (the PR sentinel, or a second /shipyard:deliver) is mid-write; ' +
      'wait for it, or remove the lock directory if that process is gone.'
    );
  }
  try {
    return fn();
  } finally {
    handle.release();
  }
}

// Replace a file in one step. A concurrent reader sees either the old content or
// the new one — never a truncated write. The temp file is created in the SAME
// directory so the rename stays within one filesystem.
function writeAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}`);
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw e;
  }
}

const GIT_HOLD = 75;
const GIT_PROTOCOL = 'shipyard.git-guard.v1';
const LEGACY_COMPATIBILITY = 'shipyard.git-legacy-supervision.v1';
const GIT_OVERRIDES = ['maintenance.auto=false', 'gc.auto=0'];
const FETCH_OVERRIDES = ['fetch.bundleURI=', 'fetch.writeCommitGraph=false'];
const LOCAL_UPLOAD_PACK = '--upload-pack=git -c maintenance.auto=false -c gc.auto=0 upload-pack';
const LOCAL_RECEIVE_PACK = '--receive-pack=git -c maintenance.auto=false -c gc.auto=0 -c receive.autogc=false receive-pack';
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PREFLIGHT_LOCK_HOLD = 'legacy preflight Git lock has only a UUID and no process-group custody. Exact repository intake and quiescence evidence is required';
const nonce = () => crypto.randomBytes(24).toString('hex');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const gitHold = (message, code) => Object.assign(new Error(message), { status: GIT_HOLD, code });
const CONTROL_HOST = hash(hostname()).slice(0, 24);
const CONTROL_OWNER = new RegExp(`^${CONTROL_HOST}-([1-9][0-9]*)-[0-9a-f]{48}$`);
const REPAIR_OWNER_PROTOCOL = 'shipyard.git-repair-supervision.v1';
const statusForSignal = signal => 128 + (signals[signal] || 0);

function gitResult(repo, args, { env = process.env, fetch = false } = {}) {
  const config = fetch ? [...GIT_OVERRIDES, ...FETCH_OVERRIDES] : GIT_OVERRIDES;
  const result = spawnSync('git', ['-C', repo, ...config.flatMap(value => ['-c', value]), ...args], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  return result;
}

function gitValue(repo, args, options) {
  const result = gitResult(repo, args, options);
  if (result.status !== 0) throw gitHold(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function commonGitDirectory(repo) {
  return fs.realpathSync(gitValue(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
}

function gitPaths(repo) {
  const common = commonGitDirectory(repo);
  return {
    common,
    lock: path.join(common, 'shipyard-git.lock'),
    latch: path.join(common, 'shipyard-git.control'),
    latchOwner: path.join(common, 'shipyard-git.control.owner-v1'),
    generation: path.join(common, 'shipyard-git.generation.json'),
  };
}

function waitMs() {
  const value = Number(process.env.SHIPYARD_LOCK_WAIT_MS);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, DEFAULT_WAIT_MS) : DEFAULT_WAIT_MS;
}

function controlBusy() {
  return gitHold('Git guard control is busy or its last transaction is unproven', 'GIT_CONTROL_BUSY');
}

function readControlOwner(directory) {
  try {
    if (!fs.lstatSync(directory).isDirectory()) throw controlBusy();
    const [token, ...extra] = fs.readdirSync(directory);
    const pid = Number(CONTROL_OWNER.exec(token ?? '')?.[1]);
    if (extra.length || !Number.isSafeInteger(pid) || pid <= 1
        || !fs.lstatSync(path.join(directory, token)).isFile()) throw controlBusy();
    return { token, pid };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function retiredControlOwner(paths, token) {
  return `${paths.latchOwner}.retired-${token}`;
}

function claimGitControl(paths, staged) {
  const previous = readControlOwner(paths.latchOwner);
  if (previous) {
    if (!processAbsent(previous.pid) || readControlOwner(paths.latchOwner)?.token !== previous.token) throw controlBusy();
    try {
      // @invariant: the nonempty tombstone prevents a delayed reclaimer from moving a successor.
      fs.renameSync(paths.latchOwner, retiredControlOwner(paths, previous.token));
    } catch (error) {
      if (['EEXIST', 'ENOTEMPTY', 'ENOENT'].includes(error.code)) throw controlBusy();
      throw error;
    }
  }
  try { fs.renameSync(staged, paths.latchOwner); }
  catch (error) {
    if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw controlBusy();
    throw error;
  }
}

function claimLegacyControl(paths, token) {
  const prefix = path.basename(paths.latchOwner) + '/';
  let target;
  try { target = fs.readlinkSync(paths.latch); }
  catch (error) {
    if (error.code === 'EINVAL') throw controlBusy();
    if (error.code !== 'ENOENT') throw error;
  }
  if (target !== undefined) {
    const priorToken = target.slice(prefix.length);
    if (!target.startsWith(prefix) || !CONTROL_OWNER.test(priorToken)) throw controlBusy();
    const retired = readControlOwner(retiredControlOwner(paths, priorToken));
    if (retired?.token !== priorToken || !processAbsent(retired.pid)) throw controlBusy();
    fs.unlinkSync(paths.latch);
  }
  try { fs.symlinkSync(prefix + token, paths.latch); }
  catch (error) {
    if (error.code === 'EEXIST') throw controlBusy();
    throw error;
  }
  return prefix + token;
}

function withGitLatch(paths, callback) {
  const token = `${CONTROL_HOST}-${process.pid}-${nonce()}`;
  const staged = fs.mkdtempSync(`${paths.latchOwner}.prepare-`);
  let acquired = false;
  let legacy;
  try {
    fs.writeFileSync(path.join(staged, token), '', { flag: 'wx', mode: 0o600 });
    claimGitControl(paths, staged);
    acquired = true;
    legacy = claimLegacyControl(paths, token);
    return callback();
  } finally {
    if (acquired) {
      try {
        if (legacy && fs.readlinkSync(paths.latch) === legacy) fs.unlinkSync(paths.latch);
      } finally { fs.renameSync(paths.latchOwner, staged); }
    }
    fs.rmSync(staged, { recursive: true, force: true });
  }
}

function readGitGeneration(paths) {
  let marker;
  try {
    const stat = fs.lstatSync(paths.generation);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) throw gitHold('Git guard generation is ambiguous');
    marker = JSON.parse(fs.readFileSync(paths.generation, { encoding: 'utf8', flag: fs.constants.O_NOFOLLOW }));
  } catch (error) {
    if (error.code === 'ENOENT') return { mode: 'legacy', generation: null };
    throw gitHold('Git guard generation is unreadable or ambiguous');
  }
  if (marker.protocol !== GIT_PROTOCOL || marker.common !== paths.common
      || !/^[0-9a-f]{48}$/.test(marker.generation || '')
      || !['active', 'migrating'].includes(marker.mode)
      || (marker.mode === 'active' && !/^[0-9a-f]{64}$/.test(marker.verification || ''))) {
    throw gitHold('Git guard generation is ambiguous');
  }
  return marker;
}

function supervisedGitOwner(owner) {
  return owner?.protocol === GIT_PROTOCOL || owner?.protocol === LEGACY_COMPATIBILITY;
}

function gitLockSnapshot(paths) {
  let stat;
  try { stat = fs.lstatSync(paths.lock); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const record = ownerRecord(paths.lock);
  if (record.retryable) throw gitHold('Git lock changed while reading its owner');
  return {
    identity: hash(JSON.stringify([stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, record.raw])),
    owner: record.owner,
  };
}

function removeGitOwner(paths) {
  const retired = path.join(paths.common, `shipyard-git.retired-${nonce()}`);
  fs.renameSync(paths.lock, retired);
  fs.rmSync(retired, { recursive: true });
}

function legacyPreflightOwner(owner) {
  return supervisedGitOwner(owner) && owner.quiescent === false
    && UUID.test(owner.token || '') && owner.group === undefined;
}

function ownerMatchesGeneration(owner, generation) {
  const active = generation.mode === 'active';
  return owner?.protocol === (active ? GIT_PROTOCOL : LEGACY_COMPATIBILITY)
    && owner.generation === (active ? generation.generation : null);
}

function legacyRepairGitOwner(owner) {
  return owner.repair_protocol === undefined && owner.repair_supervisor === true
    && /^[0-9a-f]{48}$/.test(owner.token || '')
    && Object.keys(owner).every(key => ['protocol', 'generation', 'operation', 'token', 'pid',
      'repair_supervisor', 'quiescent', 'group'].includes(key))
    && typeof owner.operation === 'string'
    && (/^(?:base-repair-|legacy-publish-|reachability-merge-)[0-9a-f]{64}$|^legacy-repair-T-\d{2}-\d{2}$/.test(owner.operation)
      || (owner.operation.startsWith('duty-') && UUID.test(owner.operation.slice(5)))
      || (owner.operation.startsWith('publish-successor-') && UUID.test(owner.operation.slice(18))));
}

function gitGroupAbsent(group, ownerPid) {
  return Number.isSafeInteger(group) && group > 1 && group !== ownerPid
    && processAbsent(group) && processAbsent(-group);
}

function abandonedGitOwner(lock, generation) {
  const owner = lock?.owner;
  if (!ownerMatchesGeneration(owner, generation) || owner.quiescent !== false
      || !Number.isSafeInteger(owner.pid) || owner.pid <= 1) return false;
  const repair = owner.repair_supervisor === true;
  if (!processAbsent(owner.pid) && !(!repair && owner.operation === 'preflight' && owner.abandoned === true)) return false;
  if (repair) {
    if (owner.repair_protocol === REPAIR_OWNER_PROTOCOL && /^[0-9a-f]{64}$/.test(owner.token || ''))
      return owner.group === null || gitGroupAbsent(owner.group, owner.pid);
    return legacyRepairGitOwner(owner) && (owner.group === undefined || gitGroupAbsent(owner.group, owner.pid));
  }
  if (!/^[0-9a-f]{64}$/.test(owner.token || '')) return false;
  if (owner.operation === 'preflight') {
    // @invariant: the worker cannot start Git before this exact owner records group custody.
    if (owner.group === null && owner.deadline === null) return true;
    if (!Number.isSafeInteger(owner.deadline) || owner.deadline <= 0) return false;
  }
  return gitGroupAbsent(owner.group, owner.pid);
}

// @invariant: the control latch serializes the final lock identity check with acquisition and release.
function retireGitLock(paths, lock) {
  if (gitLockSnapshot(paths)?.identity !== lock.identity) return false;
  removeGitOwner(paths);
  return true;
}

function processAbsent(id) {
  if (!Number.isSafeInteger(id) || id === 0 || id === -1) return false;
  try { process.kill(id, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

function gitGuardStatus(repo, { recoverAbandoned = false, expectedLock, verifyInventory } = {}) {
  const paths = gitPaths(repo);
  return withGitLatch(paths, () => {
    const generation = readGitGeneration(paths);
    let lock = gitLockSnapshot(paths);
    if (recoverAbandoned && generation.mode !== 'migrating'
        && (expectedLock === undefined || lock?.identity === expectedLock)) {
      let recover = abandonedGitOwner(lock, generation);
      if (generation.mode === 'active' && expectedLock === lock?.identity && typeof verifyInventory === 'function'
          && legacyPreflightOwner(lock?.owner) && ownerMatchesGeneration(lock.owner, generation)) {
        try { verifiedGitInventory(paths, generation.generation, lock, verifyInventory); }
        catch (error) { throw gitHold(error.message, 'GIT_GUARD_HELD'); }
        recover = true;
      }
      if (recover) {
        if (retireGitLock(paths, lock)) lock = null;
        else throw gitHold('the Git lock changed during recovery');
      }
    }
    if (legacyPreflightOwner(lock?.owner)) lock.reason = PREFLIGHT_LOCK_HOLD;
    return { common: paths.common, ...generation, lock };
  });
}

function verifiedGitInventory(paths, generation, lock, verify) {
  let observed;
  try {
    observed = typeof verify === 'function'
      ? verify(Object.freeze({ common: paths.common, generation, legacyLock: lock?.identity ?? null }))
      : null;
  } catch {
    throw gitHold('repository-wide intake or legacy quiescence verification failed');
  }
  if (observed?.common !== paths.common || observed?.generation !== generation || observed?.intakeClosed !== true
      || observed?.inventoryComplete !== true || observed?.legacyLock !== (lock?.identity ?? null)
      || !Array.isArray(observed?.processes)) {
    throw gitHold('repository-wide intake fence or legacy inventory is unverified');
  }
  if (!observed.processes.every(entry => Number.isSafeInteger(entry?.pid) && entry.pid > 1
      && Number.isSafeInteger(entry?.pgid) && entry.pgid > 1
      && processAbsent(entry.pid) && processAbsent(-entry.pgid))) {
    throw gitHold('a legacy writer or descendant may still act');
  }
  if (legacyPreflightOwner(lock?.owner) && !observed.processes.some(entry => entry.pid === lock.owner.pid)) {
    throw gitHold(PREFLIGHT_LOCK_HOLD);
  }
  return observed;
}

function transitionGitGuard(repo, verify) {
  const paths = gitPaths(repo);
  return withGitLatch(paths, () => {
    const current = readGitGeneration(paths);
    if (current.mode === 'active') {
      const lock = gitLockSnapshot(paths);
      let recover = abandonedGitOwner(lock, current);
      if (legacyPreflightOwner(lock?.owner) && ownerMatchesGeneration(lock.owner, current) && typeof verify === 'function') {
        verifiedGitInventory(paths, current.generation, lock, verify);
        recover = true;
      }
      if (recover && !retireGitLock(paths, lock)) {
        throw gitHold('the Git lock changed during recovery');
      }
      return current;
    }
    const generation = current.generation || nonce();
    const marker = { protocol: GIT_PROTOCOL, common: paths.common, generation, mode: 'migrating' };
    writeAtomic(paths.generation, JSON.stringify(marker));
    const lock = gitLockSnapshot(paths);
    const hold = reason => {
      const held = { ...marker, reason };
      writeAtomic(paths.generation, JSON.stringify(held));
      return held;
    };
    if (supervisedGitOwner(lock?.owner) && !legacyPreflightOwner(lock.owner)
        && lock.owner.quiescent !== true && !abandonedGitOwner(lock, current)) {
      return hold('a guarded command has no quiescence receipt');
    }
    let observed;
    try {
      observed = verifiedGitInventory(paths, generation, lock, verify);
    } catch (error) {
      if (legacyPreflightOwner(lock?.owner) && error.message !== PREFLIGHT_LOCK_HOLD) {
        return hold(`${PREFLIGHT_LOCK_HOLD}. ${error.message}`);
      }
      return hold(error.message);
    }
    if (lock?.owner && !supervisedGitOwner(lock.owner)
        && (!Number.isSafeInteger(lock.owner.pid) || !processAbsent(lock.owner.pid))) {
      return hold('a legacy writer or descendant may still act');
    }
    if (legacyPreflightOwner(lock?.owner) && !ownerMatchesGeneration(lock.owner, current)) {
      return hold(PREFLIGHT_LOCK_HOLD);
    }
    if (lock ? !retireGitLock(paths, lock) : gitLockSnapshot(paths)) {
      return hold('the legacy lock changed during verification');
    }
    const verification = hash(JSON.stringify({
      lock: observed.legacyLock, processes: observed.processes.map(({ pid, pgid }) => ({ pid, pgid })),
    }));
    const active = { ...marker, mode: 'active', verification };
    writeAtomic(paths.generation, JSON.stringify(active));
    return active;
  });
}

function tryAcquireGitOwner(paths, owner) {
  const generation = readGitGeneration(paths);
  if (generation.mode === 'migrating') {
    throw gitHold(generation.reason || 'Git guard cutover is on hold', 'GIT_GUARD_HELD');
  }
  if (owner.reservation && generation.mode !== 'active') {
    throw gitHold('an authenticated Git effect requires the active repository guard generation');
  }
  const current = gitLockSnapshot(paths);
  if (current) {
    if (legacyPreflightOwner(current.owner)) throw gitHold(PREFLIGHT_LOCK_HOLD, 'GIT_GUARD_HELD');
    const receipted = generation.mode === 'active' && current.owner?.protocol === GIT_PROTOCOL
      && current.owner.quiescent === true && current.owner.generation === generation.generation;
    const repair = current.owner?.repair_supervisor === true;
    const exactRepair = owner.repair_supervisor === true && current.owner?.operation === owner.operation;
    if ((!receipted && ((!exactRepair && repair) || !abandonedGitOwner(current, generation)))
        || !retireGitLock(paths, current)) return false;
  }
  owner.protocol = generation.mode === 'active' ? GIT_PROTOCOL : LEGACY_COMPATIBILITY;
  owner.generation = generation.generation;
  if (generation.mode === 'active') {
    const staged = fs.mkdtempSync(`${paths.lock}.prepare-`);
    try {
      fs.writeFileSync(ownerFile(staged), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
      fs.renameSync(staged, paths.lock);
    } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  } else {
    fs.mkdirSync(paths.lock, { mode: 0o700 });
    writeAtomic(ownerFile(paths.lock), JSON.stringify(owner));
  }
  return true;
}

// @invariant: only the supervisor observing process exit, closed output and an empty group may record quiescence.
async function acquireGitOwner(paths, owner, cancelled) {
  const deadline = Date.now() + waitMs();
  do {
    if (cancelled()) return false;
    try {
      const acquired = withGitLatch(paths, () => tryAcquireGitOwner(paths, owner));
      if (acquired) return true;
    } catch (error) {
      if (error.code !== 'GIT_CONTROL_BUSY') throw error;
    }
    await delay(35);
  } while (Date.now() < deadline);
  throw gitHold('shared Git lock is held or its owner has no quiescence receipt');
}

async function updateGitOwner(paths, owner, release = false) {
  const end = Date.now() + waitMs();
  for (;;) {
    try {
      return withGitLatch(paths, () => {
        const current = gitLockSnapshot(paths)?.owner;
        if (current?.protocol !== owner.protocol || current.token !== owner.token || current.generation !== owner.generation) {
          throw gitHold('Git guard ownership changed before updating the lifetime record');
        }
        writeAtomic(ownerFile(paths.lock), JSON.stringify(owner));
        if (release) removeGitOwner(paths);
      });
    } catch (error) {
      if (error.code !== 'GIT_CONTROL_BUSY' || Date.now() >= end) throw error;
      await delay(35);
    }
  }
}

async function withRepairGitLock(repo, common, operation, action) {
  const paths = gitPaths(repo);
  if (paths.common !== common || typeof operation !== 'string' || !operation
      || operation.length > 256 || /[\s\x00-\x1f]/.test(operation)) {
    throw gitHold('Git repair ownership scope is invalid', 'GIT_GUARD_HELD');
  }
  const owner = { token: hash(nonce()), pid: process.pid, operation, group: null,
    repair_supervisor: true, repair_protocol: REPAIR_OWNER_PROTOCOL, quiescent: false };
  if (!withGitLatch(paths, () => tryAcquireGitOwner(paths, owner)))
    throw gitHold('Git lifetime guard is held or prior descendants are live', 'GIT_GUARD_HELD');
  const assertCurrent = () => {
    const current = gitLockSnapshot(paths)?.owner;
    if (JSON.stringify(current) !== JSON.stringify(owner))
      throw gitHold('Git lifetime ownership changed', 'GIT_GUARD_HELD');
  };
  try {
    return await action(group => withGitLatch(paths, () => {
      assertCurrent();
      const generation = readGitGeneration(paths);
      if (generation.mode === 'migrating' || !ownerMatchesGeneration(owner, generation)
          || !Number.isSafeInteger(group) || group <= 1 || group === owner.pid
          || owner.group !== null && !gitGroupAbsent(owner.group, owner.pid)) {
        throw gitHold('Git repair group cannot be registered', 'GIT_GUARD_HELD');
      }
      const next = { ...owner, group };
      writeAtomic(ownerFile(paths.lock), JSON.stringify(next));
      Object.assign(owner, next);
    }));
  } finally {
    withGitLatch(paths, () => {
      assertCurrent();
      if (owner.group === null || gitGroupAbsent(owner.group, owner.pid)) removeGitOwner(paths);
    });
  }
}

function currentPreflightOwner(paths, expected) {
  const owner = gitLockSnapshot(paths)?.owner;
  if (owner?.operation !== 'preflight' || owner.token !== expected.token || owner.pid !== expected.pid
      || owner.protocol !== expected.protocol || owner.generation !== expected.generation
      || owner.quiescent !== false || owner.abandoned) {
    throw gitHold('preflight Git lock ownership changed', 'GIT_GUARD_HELD');
  }
  return owner;
}

function withPreflightGitLock(repo, common, action) {
  const paths = gitPaths(repo);
  const owner = { token: hash(nonce()), pid: process.pid, operation: 'preflight', group: null,
    deadline: null, quiescent: false };
  try {
    if (paths.common !== common || !withGitLatch(paths, () => tryAcquireGitOwner(paths, owner))) {
      throw gitHold('shared Git lifetime guard is held or unavailable', 'GIT_GUARD_HELD');
    }
  } catch (error) {
    if (error.code === 'GIT_CONTROL_BUSY') error.code = 'GIT_GUARD_HELD';
    throw error;
  }
  let uncertain = false;
  try {
    return action((args, { env, timeoutMs, maxBuffer }) => {
      const deadline = Date.now() + timeoutMs;
      const request = JSON.stringify({ common, owner, deadline });
      const result = spawnSync(process.execPath, [__filename, 'git-preflight', repo, request, ...args],
        { env, detached: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer, timeout: timeoutMs + 1500, killSignal: 'SIGKILL' });
      let report;
      try {
        if (result.status === 0 && !result.error) report = JSON.parse(result.stdout);
      } catch {}
      if (report?.ok === true) return report.stdout;
      uncertain ||= report?.quiescent !== true || !Number.isInteger(report.status) || report.status === 0;
      throw Object.assign(new Error(report?.error || 'preflight Git supervisor did not return a result'),
        { code: report?.code || result.error?.code, uncertainGit: uncertain });
    });
  } finally {
    withGitLatch(paths, () => {
      const current = currentPreflightOwner(paths, owner);
      if (uncertain) writeAtomic(ownerFile(paths.lock), JSON.stringify({ ...current, abandoned: true }));
      else removeGitOwner(paths);
    });
  }
}

async function supervisePreflightGit(repo, { common, owner, deadline }, args) {
  const paths = gitPaths(repo);
  if (paths.common !== common) throw gitHold('preflight repository changed before Git registration');
  try {
    const stdout = await require('./run-controller.cjs').runEffectCommand('git', args, {
      cwd: repo, deadline,
      authorize: group => withGitLatch(paths, () => {
        const current = currentPreflightOwner(paths, owner);
        const generation = readGitGeneration(paths);
        if (generation.mode === 'migrating' || !ownerMatchesGeneration(current, generation)
            || processAbsent(current.pid) || Date.now() >= deadline
            || current.group !== null && (!processAbsent(current.group) || !processAbsent(-current.group))) {
          throw gitHold('preflight Git group cannot be registered');
        }
        writeAtomic(ownerFile(paths.lock), JSON.stringify({ ...current, group, deadline }));
      }),
    });
    process.stdout.write(JSON.stringify({ ok: true, stdout }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, code: error.code, status: error.status, quiescent: error.quiescent,
      error: error.code === 'ETIMEDOUT' ? 'preflight Git command timed out' : error.stderr?.trim() || error.message }));
  }
}

function readGitOwner(repo, shellPid) {
  const paths = gitPaths(repo);
  const owner = ownerRecord(paths.lock).owner;
  const key = process.env.SHIPYARD_GIT_GUARD_KEY;
  const generation = readGitGeneration(paths);
  const legacyDraining = generation.mode === 'migrating' && owner?.protocol === LEGACY_COMPATIBILITY;
  if (!key || !supervisedGitOwner(owner) || owner.token !== hash(key) || owner.quiescent
      || owner.group !== Number(shellPid) || (!legacyDraining && owner.generation !== generation.generation)) {
    throw gitHold('Git effect is outside its supervised command');
  }
  return owner;
}

function environmentForGit(parentEnv) {
  const env = { ...parentEnv, GIT_OPTIONAL_LOCKS: '0' };
  const indirect = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH',
    'GIT_CONFIG', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE'];
  if (indirect.some(key => env[key])) throw gitHold('Git environment redirects repository metadata');
  const controls = [...GIT_OVERRIDES, ...FETCH_OVERRIDES, 'submodule.recurse=false', 'rerere.enabled=false', 'core.fsmonitor=false'];
  env.GIT_NO_REPLACE_OBJECTS = '1';
  env.GIT_CONFIG_PARAMETERS = [env.GIT_CONFIG_PARAMETERS, ...controls.map(value => `'${value}'`)]
    .filter(Boolean).join(' ');
  delete env.SHIPYARD_GIT_GUARD_KEY;
  return env;
}

function assertGitControls(repo, env) {
  const version = gitValue(repo, ['version'], { env });
  const match = /^git version 2\.(\d+)\./.exec(version);
  const supported = match && Number(match[1]) >= 43;
  const settings = [['fetch.bundleURI', ''], ['fetch.writeCommitGraph', 'false', '--bool'],
    ['maintenance.auto', 'false', '--bool'], ['gc.auto', '0', '--int']];
  const verified = supported && settings.every(([name, expected, type]) => {
    const result = gitResult(repo, ['config', '--null', ...(type ? [type] : []), '--get', name], { env, fetch: true });
    return result.status === 0 && result.stdout === expected + '\0';
  });
  if (!verified) {
    throw gitHold('cannot verify Git maintenance, bundle or commit-graph suppression. Inspect git config --show-origin --get-all fetch.bundleURI and fetch.writeCommitGraph, then retry with supported Git through the guarded entrypoint');
  }
}

// @contract: Require a fresh grant or the exact linked cleanup receipt under the current writer and lifetime guard.
async function runReservedGit(repo, script, args, {
  controller, owner, intentId, restartCleanup, resumeCleanup, env = process.env, stdout = process.stdout,
}) {
  validateGitCommand(script, args);
  if (args[0] === 'create' && ((!args.includes('--graph') && !args.includes('--graph-dir'))
      || !args.includes('--base-ref') || !args.includes('--base-oid'))) {
    throw gitHold('host-authorized create requires the graph, base ref and base OID');
  }
  let reservation;
  const cleanup = script === 'ticket-worktree' && args[0] === 'cleanup';
  const resumeRef = cleanup && args.length === 5 && args[4] === '--resume-ref';
  if (resumeCleanup && (!cleanup || args.length !== 4 || restartCleanup)) {
    throw gitHold('only the current cleanup writer can resume a registered worktree');
  }
  if (resumeRef || resumeCleanup) {
    const { claim, local } = controller.readEffect(owner, intentId);
    const { createRepositoryEffectStore, digest } = require('./run-store.cjs');
    if (claim?.status !== 'linked' || local?.status !== 'linked' || digest(claim) !== digest(local)) {
      throw gitHold('cleanup recovery needs its matching retained reservation');
    }
    reservation = currentGitClaim(createRepositoryEffectStore().read(), claim, 'cleanup', process.pid, repo, restartCleanup);
  } else {
    if (restartCleanup) throw gitHold('restart cleanup can only finish the missing ref step');
    const grant = controller.linkEffect(owner, intentId);
    if (!grant.granted) throw gitHold('the Git effect needs a fresh authenticated reservation');
    reservation = grant.claim;
  }
  const state = {};
  const onInt = () => { state.signal ||= 'SIGINT'; };
  const onTerm = () => { state.signal ||= 'SIGTERM'; };
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  try {
    return await superviseGit({ repo, script, args, reservation, restartCleanup, env, stdout }, state);
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

function launchGitSupervisor(repo, script, args) {
  validateGitCommand(script, args);
  return new Promise((resolve, reject) => {
    const child = fork(__filename, ['git-supervise'], { detached: true, cwd: repo, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const forward = signal => { if (child.connected) child.send({ signal }, () => {}); };
    const onInt = () => forward('SIGINT');
    const onTerm = () => forward('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      resolve(code ?? statusForSignal(signal));
    });
    child.send({ repo, script, args }, error => { if (error) reject(error); });
  });
}

function validateGitCommand(script, args) {
  const commands = { 'ticket-worktree': ['create', 'remove', 'cleanup', 'gc'], 'epic-branch': ['ensure', 'refresh'] };
  if (!Object.hasOwn(commands, script) || !Array.isArray(args) || !commands[script].includes(args[0])) {
    throw gitHold('invalid guarded Git command');
  }
}

async function superviseGit({
  repo, script, args, reservation, restartCleanup, env: parentEnv = process.env, stdout = process.stdout,
}, state) {
  validateGitCommand(script, args);
  const env = environmentForGit(parentEnv);
  const paths = gitPaths(repo);
  const secret = nonce();
  const owner = { token: hash(secret), pid: process.pid,
    requester: process.ppid, group: null, operation: args[0], reservation, restartCleanup, quiescent: false };
  const acquired = await acquireGitOwner(paths, owner, () => state.signal);
  if (!acquired) return statusForSignal(state.signal);
  let worker;
  let exited = false;
  let closed = false;
  let result = GIT_HOLD;
  let provedQuiescent = false;
  let deadline = Infinity;
  const ignoreBrokenPipe = () => {};
  const outputStreams = new Set([stdout, process.stderr]);
  try {
    assertGitControls(repo, env);
    if (state.signal) return statusForSignal(state.signal);
    worker = spawn('bash', ['-c', 'IFS= read -r SHIPYARD_GIT_GUARD_KEY || exit 75; export SHIPYARD_GIT_GUARD_KEY; exec bash "$@"',
      'shipyard-git', path.join(__dirname, `${script}.sh`), ...args],
    { cwd: repo, detached: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    worker.stdin.on('error', () => {});
    for (const stream of outputStreams) stream.on('error', ignoreBrokenPipe);
    worker.stdout.pipe(stdout, { end: false });
    worker.stderr.pipe(process.stderr, { end: false });
    worker.once('error', () => { exited = true; });
    worker.once('exit', (code, signal) => {
      exited = true;
      result = code ?? statusForSignal(signal);
    });
    worker.once('close', () => { closed = true; });
    owner.group = worker.pid;
    if (!owner.group) throw gitHold('could not register the guarded process group');
    await updateGitOwner(paths, owner);
    worker.stdin.end(secret + '\n');

    let forwarded = false;
    for (;;) {
      if (exited && closed && processAbsent(-owner.group)) {
        provedQuiescent = true;
        return state.signal ? statusForSignal(state.signal) : result;
      }
      if ((state.signal || exited) && deadline === Infinity) deadline = Date.now() + DEFAULT_WAIT_MS;
      if (state.signal && !exited && !forwarded) {
        worker.kill(state.signal);
        forwarded = true;
      }
      if (Date.now() >= deadline) {
        throw gitHold('guarded process group or inherited output is still live; retaining the Git lock');
      }
      await delay(25);
    }
  } finally {
    for (const stream of outputStreams) stream.off('error', ignoreBrokenPipe);
    if (!worker || provedQuiescent) {
      owner.quiescent = true;
      await updateGitOwner(paths, owner, true);
    } else {
      worker.stdin.destroy();
      worker.stdout.destroy();
      worker.stderr.destroy();
      worker.unref();
    }
  }
}

function startGitSupervisor() {
  const state = {};
  if (!process.connected) throw gitHold('Git supervisor requires a parent channel');
  process.on('SIGINT', () => { state.signal ||= 'SIGINT'; });
  process.on('SIGTERM', () => { state.signal ||= 'SIGTERM'; });
  process.once('message', ({ repo, script, args }) => {
    process.on('message', ({ signal }) => {
      if (signal === 'SIGINT' || signal === 'SIGTERM') state.signal ||= signal;
    });
    superviseGit({ repo, script, args, reservation: null }, state).then(
      status => { process.exitCode = status; },
      error => { process.exitCode = gitFailure(error); },
    ).finally(() => { if (process.connected) process.disconnect(); });
  });
}

// ── CLI: the shell scripts take the same locks (git worktree/branch surgery) ──
//   lock.cjs run <dir> <name> -- <command> [args...]
function originalCli() {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf('--');
  if (argv[0] !== 'run' || sep === -1 || sep < 3) {
    process.stderr.write('usage: lock.cjs run <lock-dir> <name> -- <command> [args...]\n');
    process.exit(2);
  }
  const [, dir, name] = argv;
  const cmd = argv.slice(sep + 1);
  // SHIPYARD_LOCK_WAIT_MS shortens the queue wait — a caller that would rather
  // retry itself (a script loop, a test) should not sit in the default minute.
  const envWait = Number(process.env.SHIPYARD_LOCK_WAIT_MS);
  let status = 0;
  try {
    withLock(dir, name, () => {
      const r = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit' });
      status = r.status === null ? 1 : r.status;
    }, { label: `lock.cjs run ${cmd[0]}`, waitMs: Number.isFinite(envWait) && envWait > 0 ? envWait : undefined });
  } catch (e) {
    process.stderr.write(`lock: ${e.message}\n`);
    process.exit(75); // EX_TEMPFAIL — the caller may retry
  }
  process.exit(status);
}
function gitBranch(repo, value) {
  if (!value || value.startsWith('-') || !/^[A-Za-z0-9._/-]+$/.test(value) || value.startsWith('refs/')
      || gitResult(repo, ['check-ref-format', `refs/heads/${value}`]).status !== 0) {
    throw gitHold('an exact Git branch name is required');
  }
  return value;
}

function originIdentity(repo, url) {
  const { normalizeOrigin } = require('./repo-resolve.cjs');
  const slug = normalizeOrigin(url);
  if (slug) return `github:${slug.toLowerCase()}`;
  if (url.startsWith('file://') || url && !url.includes(':')) {
    const { fileURLToPath } = require('node:url');
    const remote = url.startsWith('file://') ? fileURLToPath(url) : path.resolve(repo, url);
    return `git:${commonGitDirectory(remote)}`;
  }
  throw gitHold('origin repository is unsupported or ambiguous');
}

function origin(repo) {
  const args = ['remote', 'get-url', '--all', 'origin'];
  const pushArgs = ['remote', 'get-url', '--push', '--all', 'origin'];
  const env = { ...process.env };
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG_COUNT;
  const fetchUrl = gitValue(repo, args);
  const pushUrl = gitValue(repo, pushArgs);
  const declared = gitValue(repo, ['config', '--local', '--get-all', 'remote.origin.url'], { env });
  if (['remotes.origin', 'remote.origin.vcs'].some(key => gitResult(repo, ['config', '--get-all', key]).status !== 1)) {
    throw gitHold('origin can resolve through an alternate remote group or helper');
  }
  if ([fetchUrl, pushUrl, declared].some(url => !url || url.includes('\n') || url.startsWith('-'))
      || fetchUrl !== gitValue(repo, args, { env }) || pushUrl !== gitValue(repo, pushArgs, { env })) {
    throw gitHold('origin URL is ambiguous or overridden by command configuration');
  }
  const repository = originIdentity(repo, declared);
  if (originIdentity(repo, fetchUrl) !== repository || originIdentity(repo, pushUrl) !== repository) {
    throw gitHold('declared, fetch and push origins resolve to different repositories');
  }
  return { repository, pushUrl };
}

function currentGitClaim(shared, reservation, operation, supervisorPid, repo, restartCleanup) {
  const { createGraphRunStore, digest, epicKey, intentKey } = require('./run-store.cjs');
  const key = intentKey(reservation.identity, reservation.intent_id);
  const epic = epicKey(reservation.identity);
  const claim = shared.intents[key];
  const marker = shared.protections[epic];
  const record = createGraphRunStore(reservation.identity.graph_dir).read().epics[epic];
  const local = record?.checkpoint.intents[key];
  if (restartCleanup) {
    const writer = record?.coordinator_writer;
    const restart = record?.restart;
    const previous = restart?.prior_owner;
    if (operation !== 'cleanup' || claim?.operation.action !== 'cleanup' || !claim.operation.details.cleanup
        || claim.status !== 'linked' || local?.status !== 'linked' || digest(claim) !== digest(local)
        || digest(claim) !== digest(reservation) || claim.epoch !== previous?.epoch
        || claim.lease_id !== previous?.lease_id || claim.owner_id !== previous?.owner_id
        || claim.epoch >= record.owner.epoch || restart.stage !== 'reconciling'
        || restart.id !== restartCleanup.transition || restart.quiescence?.transition !== restart.id
        || writer?.id !== restartCleanup.stamp || writer.action !== 'restart-cleanup' || writer.transition !== restart.id
        || writer.intent_id !== claim.intent_id || writer.receipt !== digest(claim) || writer.pid !== supervisorPid
        || record.owner.pid !== writer.coordinator_pid || record.owner.expires_at <= Date.now()
        || marker?.epoch !== record.owner.epoch || marker.lease_id !== record.owner.lease_id
        || marker.mode !== record.mode || !['draining', 'rollback'].includes(marker.mode)
        || claim.operation.details.checkout !== fs.realpathSync(repo) || readGitGeneration(gitPaths(repo)).mode !== 'active') {
      throw gitHold('restart cleanup is missing its exact original reservation or current restart writer');
    }
    return claim;
  }
  const legacy = record?.mode === 'legacy' && record.restart?.stage === 'complete' && marker?.legacy_targets
    && (['ensure', 'refresh'].includes(operation) || operation === 'cleanup' && claim?.operation.details.cleanup)
    && record.coordinator_writer?.action === operation;
  if (claim?.status !== 'linked' || digest(claim) !== digest(reservation) || local?.status !== 'linked'
      || local.fingerprint !== claim.fingerprint || local.epoch !== claim.epoch || local.lease_id !== claim.lease_id
      || local.owner_id !== claim.owner_id || marker?.mode !== 'active'
      || (legacy ? reservation.operation.details.checkout !== fs.realpathSync(repo)
          || readGitGeneration(gitPaths(repo)).mode !== 'active'
        : record?.mode !== 'active' || marker.legacy_targets)
      || record.requested_mode || record.restart && record.restart.stage !== 'complete'
      || marker?.epoch !== claim.epoch || marker.lease_id !== claim.lease_id
      || record.owner.epoch !== claim.epoch || record.owner.lease_id !== claim.lease_id
      || record.owner.owner_id !== claim.owner_id || record.owner.pid !== supervisorPid || record.owner.expires_at <= Date.now()
      || claim.operation.action !== operation) {
    throw gitHold('the Git effect reservation is missing, stale or not bound to this action');
  }
  return claim;
}

function authorizeGitTarget(repo, owner, branch, ticket = null, worktree = null) {
  const { createRepositoryEffectStore, epicKey } = require('./run-store.cjs');
  const repository = origin(repo).repository;
  const shared = createRepositoryEffectStore().read();
  const matches = resource => resource.repository === repository && (
    resource.kind === 'ref' && branch && resource.value === `refs/heads/${branch}`
    || resource.kind === 'ticket' && ticket && resource.value === ticket
    || resource.kind === 'worktree' && worktree && resource.value === worktree
  );
  const protections = Object.values(shared.protections).filter(entry =>
    (['ensure', 'refresh', 'cleanup'].includes(owner.operation) ? entry.legacy_targets || entry.targets : entry.targets).some(matches));
  const pending = Object.values(shared.intents).filter(entry => entry.status !== 'settled' && entry.resources.some(matches));
  if (!protections.length && !pending.length) return;
  if (!owner.reservation || protections.length !== 1) throw gitHold('Git target requires an authenticated reservation');
  const claim = currentGitClaim(shared, owner.reservation, owner.operation, owner.pid, repo, owner.restartCleanup);
  const covers = (kind, value) => claim.resources.some(resource =>
    resource.repository === repository && resource.kind === kind && resource.value === value);
  if (epicKey(claim.identity) !== epicKey(protections[0].identity)
      || pending.some(entry => entry.intent_id !== claim.intent_id || epicKey(entry.identity) !== epicKey(claim.identity))
      || branch && !covers('ref', `refs/heads/${branch}`) || ticket && !covers('ticket', ticket)
      || worktree && (fs.existsSync(worktree) || owner.operation === 'cleanup') && !covers('worktree', worktree)) {
    throw gitHold('the authenticated reservation does not cover the actual Git target');
  }
  if (branch && !ticket && claim.operation.branch !== `refs/heads/${branch}`
      && claim.operation.canonical_branch !== `refs/heads/${branch}`) {
    throw gitHold('the reservation has a different Git branch');
  }
}

function boundGraph(repo, graph, ticket, branch) {
  if (!path.isAbsolute(graph)) throw gitHold('an absolute planning graph path is required');
  graph = fs.realpathSync(graph);
  require('./plan-delivery.cjs').assertCanonicalGraph({ graphDir: graph, source: 'flag' });
  const file = path.join(graph, 'tickets.json');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) throw gitHold('planning graph must be a bounded regular file');
  const { tickets } = JSON.parse(fs.readFileSync(file, { encoding: 'utf8', flag: fs.constants.O_NOFOLLOW }));
  const row = tickets && Object.hasOwn(tickets, ticket) ? tickets[ticket] : null;
  if (!row || row.branch !== branch) throw gitHold('the selected graph does not bind the exact ticket and branch');
  const expected = row.repo == null ? origin(gitValue(graph, ['rev-parse', '--show-toplevel'])).repository
    : `github:${String(row.repo).toLowerCase()}`;
  if (origin(repo).repository !== expected) throw gitHold('the execution repository differs from the bound ticket repository');
  return graph;
}

function canonicalWorktreePath(target) {
  const absolute = path.resolve(target);
  try { return fs.realpathSync(absolute); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(canonicalWorktreePath(path.dirname(absolute)), path.basename(absolute));
  }
}

function worktreeRows(repo) {
  return gitValue(repo, ['worktree', 'list', '--porcelain', '-z']).split('\0\0').map(row => row.split('\0'));
}

function registeredGitWorktree(repo, target) {
  const absolute = path.resolve(target);
  const parent = fs.realpathSync(path.dirname(absolute));
  const canonical = path.join(parent, path.basename(absolute));
  const rows = worktreeRows(repo);
  const entry = rows.find(row => row[0] === `worktree ${canonical}`);
  if (!entry || entry === rows[0] || entry.includes('bare')) throw gitHold('target is not a registered linked worktree');
  const branch = entry.find(line => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length);
  if (!branch) throw gitHold('registered worktree has no verifiable branch');
  if (fs.existsSync(canonical) && (fs.realpathSync(absolute) !== canonical || commonGitDirectory(canonical) !== commonGitDirectory(repo)
      || gitValue(canonical, ['rev-parse', '--show-toplevel']) !== canonical
      || gitValue(canonical, ['symbolic-ref', 'HEAD']) !== `refs/heads/${branch}`)) {
    throw gitHold('worktree path, live branch or repository changed');
  }
  return { branch, path: canonical };
}

function checkoutHolding(repo, owner, branch) {
  gitBranch(repo, branch);
  const rows = worktreeRows(repo).filter(row => row.includes(`branch refs/heads/${branch}`));
  if (rows.length === 0) return '';
  if (rows.length !== 1) throw gitHold('more than one worktree claims the affected branch');
  const checkout = rows[0][0].slice('worktree '.length);
  if (fs.realpathSync(checkout) !== checkout || commonGitDirectory(checkout) !== commonGitDirectory(repo)
      || gitValue(checkout, ['symbolic-ref', 'HEAD']) !== `refs/heads/${branch}`) {
    throw gitHold('checkout holding the affected branch is ambiguous');
  }
  authorizeGitTarget(repo, owner, branch, null, checkout);
  return checkout;
}

function remoteBranch(repo, branch) {
  gitBranch(repo, branch);
  const { repository } = origin(repo);
  const localTransport = repository.startsWith('git:') ? [LOCAL_UPLOAD_PACK] : [];
  const ref = `refs/heads/${branch}`;
  const result = gitResult(repo, ['ls-remote', '--exit-code', '--refs', ...localTransport, 'origin', ref]);
  if (result.status === 2 && !result.stdout && !result.stderr) return null;
  const [oid, observed] = result.stdout.trimEnd().split('\t');
  if (result.status !== 0 || !OID.test(oid) || observed !== ref) {
    throw gitHold(`could not verify origin/${branch}: ${result.stderr.trim()}`);
  }
  return oid;
}

function fetchGitBranch(repo, owner, branch) {
  gitBranch(repo, branch);
  authorizeGitTarget(repo, owner, branch);
  const oid = remoteBranch(repo, branch);
  if (!oid) return 3;
  const destination = `refs/remotes/origin/${branch}`;
  const localTransport = origin(repo).repository.startsWith('git:') ? [LOCAL_UPLOAD_PACK] : [];
  const result = gitResult(repo, ['fetch', '--no-auto-maintenance', '--refmap=', '--no-prune', '--no-prune-tags',
    '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', ...localTransport, 'origin', `refs/heads/${branch}:${destination}`],
  { fetch: true });
  process.stderr.write(result.stdout + result.stderr);
  if (result.status !== 0 || gitValue(repo, ['rev-parse', '--verify', `${destination}^{commit}`]) !== oid) {
    throw gitHold(`origin/${branch} changed or could not be fetched; retry the guarded operation`);
  }
  process.stdout.write(oid + '\n');
  return 0;
}

function pushGitBranch(repo, owner, branch, oid, previous) {
  gitBranch(repo, branch);
  if (!OID.test(oid) || (previous !== '' && !OID.test(previous))) throw gitHold('push requires pinned Git object IDs');
  authorizeGitTarget(repo, owner, branch);
  if (previous) {
    gitValue(repo, ['merge-base', '--is-ancestor', previous, oid]);
    if (remoteBranch(repo, branch) !== previous) throw gitHold('the epic moved after its guarded fetch');
  }
  const { repository, pushUrl } = origin(repo);
  const localTransport = repository.startsWith('git:') ? [LOCAL_RECEIVE_PACK] : [];
  const url = pushUrl.includes(':') ? pushUrl : path.resolve(repo, pushUrl);
  const ref = `refs/heads/${branch}`;
  const creation = previous ? [] : [`--force-with-lease=${ref}:`];
  const result = gitResult(repo, ['push', '--no-follow-tags', '--recurse-submodules=no',
    ...creation, ...localTransport, '--', url, `${oid}:${ref}`]);
  process.stderr.write(result.stdout + result.stderr);
  if (result.status !== 0) return 1;
  gitValue(repo, ['update-ref', `refs/remotes/origin/${branch}`, oid]);
  return 0;
}

function verifyCleanup(repo, owner, observed, ticket, head, { removed = false } = {}) {
  const { operation } = owner.reservation;
  const { repository } = origin(repo);
  const { cleanup } = operation.details;
  const slug = repository.startsWith('github:') ? repository.slice(7) : null;
  if (!slug || !Number.isSafeInteger(cleanup?.pr) || cleanup.pr < 1 || cleanup.ticket !== ticket
      || cleanup.worktree !== observed.path || !OID.test(head) || operation.head !== head
      || operation.branch !== `refs/heads/${observed.branch}`
      || !owner.reservation.resources.some(item => item.repository === repository && item.kind === 'pr' && item.value === cleanup.pr)) {
    throw gitHold('cleanup does not identify a reserved GitHub pull request and registered worktree');
  }
  const graph = owner.reservation.identity.graph_dir;
  const { readPublished, matchesPublicationHead } = require('./wait-events.cjs');
  const anchor = require('./run-store.cjs').createGraphRunStore(graph).readPublicationHead();
  const published = readPublished({ graphDir: graph });
  const row = published.state?.[ticket];
  if (!published.ok || !matchesPublicationHead(graph, anchor) || row?.status !== 'merged' || row.reapable !== true
      || row.branch !== observed.branch || row.pr !== cleanup.pr || row.pr_binding?.number !== cleanup.pr
      || row.pr_binding?.branch !== cleanup.branch
      || row.pr_binding?.repo?.toLowerCase() !== slug || row.head_sha !== head) {
    throw gitHold('the anchored publication does not establish reapability for the reserved branch');
  }
  const env = { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' };
  delete env.GH_REPO;
  const gh = args => {
    const result = spawnSync('gh', ['api', '--hostname', 'github.com', ...args], {
      cwd: repo, env, encoding: 'utf8', timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
    });
    if (result.status !== 0 || result.error) throw gitHold('the live cleanup target could not be verified');
    return JSON.parse(result.stdout);
  };
  const live = gh([`repos/${slug}/pulls/${cleanup.pr}`]);
  const open = gh(['--paginate', '--slurp', `repos/${slug}/pulls?state=open&per_page=100`]);
  const branches = new Set([observed.branch, cleanup.branch]);
  if (live.merged !== true || live.number !== cleanup.pr || live.head?.sha !== head || live.head.ref !== cleanup.branch
      || live.head.repo?.full_name?.toLowerCase() !== slug
      || removed && (live.state !== 'closed' || live.base?.repo?.full_name?.toLowerCase() !== slug)
      || !Array.isArray(open) || !open.length
      || open.some(page => !Array.isArray(page) || page.some(pr =>
        !pr.head?.ref || !pr.base?.ref || branches.has(pr.head.ref) || branches.has(pr.base.ref)))) {
    throw gitHold('cleanup needs the exact merged head and no open child');
  }
  const rows = worktreeRows(repo);
  const registrations = rows.filter(row => row.includes(`branch refs/heads/${observed.branch}`));
  if (removed ? registrations.length !== 0 || rows.some(row => row[0] === `worktree ${observed.path}`)
      || fs.lstatSync(observed.path, { throwIfNoEntry: false }) : registrations.length !== 1) {
    throw gitHold('the worktree registration state does not match the reserved cleanup');
  }
}

function guardedGitStep(command, repo, pid, args) {
  const owner = readGitOwner(repo, pid);
  if (owner.restartCleanup && !['git-enter', 'git-cleanup-ref'].includes(command)) {
    throw gitHold('restart cleanup can only verify and finish the remaining ref');
  }
  const [branch, ticket, target] = args;
  switch (command) {
    case 'git-enter': {
      if (owner.reservation) currentGitClaim(require('./run-store.cjs').createRepositoryEffectStore().read(),
        owner.reservation, owner.operation, owner.pid, repo, owner.restartCleanup);
      if (owner.operation === 'cleanup' && !owner.reservation) throw gitHold('explicit cleanup requires an authenticated reservation');
      return 0;
    }
    case 'git-branch': gitBranch(repo, branch); return 0;
    case 'git-target': {
      gitBranch(repo, branch);
      if (target && fs.existsSync(target)) {
        const observed = registeredGitWorktree(repo, target);
        if (observed.branch !== branch) throw gitHold('registered branch differs from the requested target');
        authorizeGitTarget(repo, owner, branch, ticket || null, observed.path);
      } else {
        authorizeGitTarget(repo, owner, branch, ticket || null, target ? canonicalWorktreePath(target) : null);
      }
      return 0;
    }
    case 'git-worktree': {
      if (owner.operation === 'cleanup' && owner.reservation.operation.head !== args[3]) {
        throw gitHold('cleanup head differs from the authenticated reservation');
      }
      const observed = registeredGitWorktree(repo, target);
      if (owner.operation === 'cleanup' && owner.reservation.operation.details.cleanup) {
        authorizeGitTarget(repo, owner, observed.branch, ticket || null, observed.path);
        verifyCleanup(repo, owner, observed, ticket, args[3]);
      }
      authorizeGitTarget(repo, owner, observed.branch, ticket || null, observed.path);
      process.stdout.write(observed.branch + '\n');
      return 0;
    }
    case 'git-cleanup-ref': {
      if (owner.operation !== 'cleanup' || !owner.reservation) throw gitHold('cleanup recovery requires a retained reservation');
      gitBranch(repo, branch);
      const observed = { branch, path: canonicalWorktreePath(target) };
      authorizeGitTarget(repo, owner, branch, ticket, observed.path);
      verifyCleanup(repo, owner, observed, ticket, args[3], { removed: true });
      const ref = `refs/heads/${branch}`;
      const absent = () => {
        const symbolic = gitResult(repo, ['symbolic-ref', '--quiet', ref]);
        if (symbolic.status !== 1 || symbolic.stderr) throw gitHold('cleanup cannot follow a symbolic branch ref');
        const result = gitResult(repo, ['show-ref', '--verify', '--quiet', ref]);
        if (![0, 1].includes(result.status) || result.stderr) throw gitHold('the remaining branch is unreadable');
        return result.status === 1;
      };
      if (absent()) return 0;
      if (gitValue(repo, ['rev-parse', '--verify', ref]) !== args[3]) {
        throw gitHold('the remaining branch no longer matches the reserved cleanup head');
      }
      const result = gitResult(repo, ['update-ref', '--no-deref', '-d', ref, args[3]]);
      if (result.status !== 0 || !absent()) throw gitHold('the remaining branch could not be deleted with its reserved head');
      return 0;
    }
    case 'git-graph': {
      const graph = boundGraph(repo, ...args);
      if (owner.reservation && owner.reservation.identity.graph_dir !== graph) {
        throw gitHold('planning graph differs from the authenticated reservation');
      }
      process.stdout.write(graph + '\n');
      return 0;
    }
    case 'git-fetch': return fetchGitBranch(repo, owner, branch);
    case 'git-probe': {
      const observed = registeredGitWorktree(repo, target);
      if (observed.branch !== branch) throw gitHold('registered branch changed before the remote probe');
      const graph = JSON.parse(fs.readFileSync(path.join(repo, '.planning', 'graph', 'tickets.json'), 'utf8'));
      const entry = graph.tickets?.[ticket];
      const legacyBranch = `ticket/${ticket}`;
      const legacyAttribution = owner.protocol === LEGACY_COMPATIBILITY && entry && !Object.hasOwn(entry, 'branch')
        && path.basename(observed.path) === ticket
        && (branch === legacyBranch || (branch.startsWith(legacyBranch + '-') && branch.length > legacyBranch.length + 1));
      if (!/^T-[0-9]+-[0-9]+$/.test(ticket) || (entry?.branch !== branch && !legacyAttribution)) {
        throw gitHold('worktree branch is not attributed to this ticket');
      }
      authorizeGitTarget(repo, owner, branch, ticket, observed.path);
      return remoteBranch(repo, branch) ? 0 : 3;
    }
    case 'git-checkout': process.stdout.write(checkoutHolding(repo, owner, branch) + '\n'); return 0;
    case 'git-push': return pushGitBranch(repo, owner, ...args);
    default: throw gitHold('unknown Git guard operation');
  }
}

function gitFailure(error) {
  process.stderr.write(`lock: ${error.message}\n`);
  return error.status || GIT_HOLD;
}

module.exports = {
  withLock, acquire, writeAtomic, lockDirFor, sleepSync, DEFAULT_TTL_MS, OWNERLESS_GRACE_MS,
  gitGuardStatus, transitionGitGuard, runReservedGit, epicProcessLockDir, withPreflightGitLock, withRepairGitLock,
};

if (require.main === module) {
  const [command, repo, argument, ...args] = process.argv.slice(2);
  if (!command?.startsWith('git-')) originalCli();
  else {
    try {
      if (command === 'git-supervise') startGitSupervisor();
      else if (command === 'git-preflight') {
        supervisePreflightGit(repo, JSON.parse(argument), args).catch(error => { process.exitCode = gitFailure(error); });
      }
      else if (command === 'git-run') {
        launchGitSupervisor(repo, argument, args).then(
          status => { process.exitCode = status; },
          error => { process.exitCode = gitFailure(error); },
        );
      } else if (command === 'git-status') {
        process.stdout.write(JSON.stringify(gitGuardStatus(repo)) + '\n');
      } else {
        process.exitCode = guardedGitStep(command, repo, argument, args);
      }
    } catch (error) {
      process.exitCode = gitFailure(error);
    }
  }
}
