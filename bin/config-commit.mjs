import { basename, dirname, join, resolve } from 'node:path';
import { fsFacade } from './fs-facade.mjs';

const codeOf = error => typeof error?.code === 'string' && /^E[A-Z0-9_]+$/.test(error.code) ? error.code : 'EIO';
const failure = (step, path, code) => ({ step, path, code });
const fail = (step, path, code) => { throw failure(step, path, code); };
const run = (step, path, action) => {
  try { return action(); } catch (error) { throw failure(step, path, codeOf(error)); }
};
const asFailure = (error, step, path) => error?.step ? error : failure(step, path, codeOf(error));
const equalBytes = (left, right) => left === null || right === null ? left === right : left.equals(right);
const backupOf = referent => join(dirname(referent), `${basename(referent)}.corvus-backup`);
const idOf = stat => `${stat.dev}:${stat.ino}`;
const asInspected = (now, seen) => now.referent === seen.referent && now.kind === seen.kind &&
  (now.kind === 'absent' || (now.dev === seen.dev && now.ino === seen.ino && now.mode === seen.mode));

function resolutionFailure(path, leaf, error, fs, directory = false) {
  if (leaf.isSymbolicLink()) {
    if (error.code === 'ENOENT') return { refused: 'dangling', code: codeOf(error) };
    if (error.code !== 'ELOOP') {
      try {
        const target = fs.statSync(path);
        if (directory ? !target.isDirectory() : !target.isFile()) {
          return { refused: 'non-regular', code: directory ? 'ENOTDIR' : 'EINVAL' };
        }
        if (!directory && target.nlink > 1) return { refused: 'hardlink', code: 'EMLINK' };
      } catch (targetError) {
        if (targetError.code === 'ENOENT') return { refused: 'dangling', code: codeOf(targetError) };
        if (targetError.code === 'ENOTDIR') return { refused: 'non-regular', code: codeOf(targetError) };
      }
    }
  }
  return { refused: 'unresolvable', code: codeOf(error) };
}

/** Resolve a config name to its physical file, with that file's device, inode and mode; a hard-linked, dangling, non-regular or unresolvable name is refused. */
export function resolveReferent(path, fs = fsFacade) {
  const absolute = resolve(path);
  try {
    let leaf;
    try { leaf = fs.lstatSync(absolute); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (leaf) {
      if (!leaf.isSymbolicLink() && !leaf.isFile()) return { refused: 'non-regular', path: absolute, code: 'EINVAL' };
      let referent;
      try { referent = fs.realpathSync(absolute); } catch (error) {
        return { path: absolute, ...resolutionFailure(absolute, leaf, error, fs) };
      }
      const stat = fs.lstatSync(referent);
      if (!stat.isFile()) return { refused: 'non-regular', path: absolute, code: 'EINVAL' };
      if (stat.nlink > 1) return { refused: 'hardlink', path: absolute, code: 'EMLINK' };
      return { path: absolute, referent, kind: 'regular', dev: stat.dev, ino: stat.ino, mode: stat.mode & 0o7777 };
    }
    const suffix = [basename(absolute)];
    let parent = dirname(absolute);
    for (;;) {
      let stat;
      try { stat = fs.lstatSync(parent); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (stat) {
        if (!stat.isSymbolicLink() && !stat.isDirectory()) return { refused: 'non-regular', path: absolute, code: 'ENOTDIR' };
        let physical;
        try { physical = fs.realpathSync(parent); } catch (error) {
          return { path: absolute, ...resolutionFailure(parent, stat, error, fs, true) };
        }
        if (!fs.statSync(physical).isDirectory()) return { refused: 'non-regular', path: absolute, code: 'ENOTDIR' };
        return { path: absolute, referent: join(physical, ...suffix), kind: 'absent' };
      }
      suffix.unshift(basename(parent));
      parent = dirname(parent);
    }
  } catch (error) {
    return { refused: error.code === 'ENOTDIR' ? 'non-regular' : 'unresolvable', path: absolute, code: codeOf(error) };
  }
}

const resolved = (path, fs, step) => {
  const result = resolveReferent(path, fs);
  if (result.refused) throw { ...failure(step, path, result.code), refused: result.refused };
  return result;
};

function observe(path, fs) {
  let stat;
  try { stat = fs.lstatSync(path); } catch (error) {
    return error.code === 'ENOENT' ? undefined : { path, kind: 'unreadable', code: codeOf(error) };
  }
  return { path, kind: stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other',
    nlink: stat.nlink, size: stat.size, mtimeMs: stat.mtimeMs };
}

function chainOf(path, fs) {
  const chain = [];
  for (let current = path, hops = 0; hops < 40; hops++) {
    try {
      chain.push(idOf(fs.lstatSync(current)));
      current = resolve(fs.realpathSync(dirname(current)), fs.readlinkSync(current));
    } catch { break; }
  }
  return chain;
}

/** Find a file named as the backup of each config's physical file, or of the file an absent config would become.
 * Reads only, and never through a link at the backup name; identical is null unless both are regular files, and usedBy
 * names the config when the backup name is that config's own file or a link it resolves through. */
export function findConfigBackups(paths, fs = fsFacade) {
  const found = [];
  const seen = new Set();
  let chains;
  for (const path of paths) {
    const target = resolveReferent(path, fs);
    let referent = target.referent;
    if (target.refused) {
      try { referent = fs.realpathSync(target.path); } catch { continue; }
    }
    if (seen.has(referent)) continue;
    seen.add(referent);
    const backup = observe(backupOf(referent), fs);
    if (!backup) continue;
    const config = observe(referent, fs) ?? { path: referent, kind: 'absent' };
    let identical = null;
    if (backup.kind === 'file' && config.kind === 'file') {
      try { identical = backup.size === config.size && fs.readFileSync(backup.path).equals(fs.readFileSync(referent)); } catch {}
    }
    let usedBy;
    try {
      const id = idOf(fs.lstatSync(backup.path));
      chains ??= paths.map(path => resolve(path)).map(path => ({ path, chain: chainOf(path, fs) }));
      usedBy = chains.find(({ chain }) => chain.includes(id))?.path;
    } catch {}
    found.push({ path: target.path, referent, backup, config, identical, ...(usedBy ? { usedBy } : {}) });
  }
  return found;
}

function check(group, fs, step) {
  for (const { path, inspected } of group.names) {
    if (!asInspected(resolved(path, fs, step), inspected)) fail('check', path, 'ESTALE');
  }
  if ((group.kind === 'absent') !== (group.expected === null)) fail('check', group.referent, 'ESTALE');
  if (group.expected !== null && !run(step, group.referent, () => fs.readFileSync(group.referent)).equals(group.expected)) fail('check', group.referent, 'ESTALE');
}

function makeParents(target, fs, directories) {
  const missing = [];
  let parent = dirname(target);
  for (;;) {
    let stat;
    try { stat = fs.lstatSync(parent); } catch (error) {
      if (error.code !== 'ENOENT') fail('mkdir', parent, codeOf(error));
    }
    if (stat) {
      if (!stat.isDirectory()) fail('mkdir', parent, 'ENOTDIR');
      break;
    }
    missing.unshift(parent);
    parent = dirname(parent);
  }
  for (const path of missing) {
    run('mkdir', path, () => fs.mkdirSync(path, { mode: 0o755 }));
    const made = { path, directory: true };
    directories.push(made);
    try {
      const stat = fs.lstatSync(path);
      Object.assign(made, { dev: stat.dev, ino: stat.ino });
    } catch (error) {
      made.code = codeOf(error);
      fail('mkdir', path, made.code);
    }
  }
}

function withFile(path, flags, mode, fs, action) {
  const fd = fs.openSync(path, flags, mode);
  let result;
  let cause;
  try { result = action(fd); } catch (error) { cause = { error }; }
  try { fs.closeSync(fd); } catch (error) { cause ??= { error }; }
  if (cause) throw cause.error;
  return result;
}

function writeAll(fd, bytes, fs) {
  for (let offset = 0; offset < bytes.length;) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
    if (written <= 0) throw Object.assign(new Error('write made no progress'), { code: 'EIO' });
    offset += written;
  }
}

function create(made, bytes, mode, fs, step, target) {
  run(step, target, () => withFile(made.path, 'wx', mode, fs, fd => {
    made.exists = true;
    const stat = fs.fstatSync(fd);
    Object.assign(made, { dev: stat.dev, ino: stat.ino });
    writeAll(fd, bytes, fs);
    fs.fsyncSync(fd);
  }));
  if (!run(step, target, () => fs.readFileSync(made.path)).equals(bytes)) fail(step, target, 'EIO');
}

// Removes only the object this call created: same device and inode, a config still holding nothing but this call's bytes, a directory only while empty.
function discard(made, fs, bytes) {
  const step = made.directory ? 'rmdir' : 'unlink';
  try {
    let stat;
    try { stat = fs.lstatSync(made.path); } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (stat.dev !== made.dev || stat.ino !== made.ino) fail(step, made.path, made.code ?? 'ESTALE');
    if (bytes) {
      const held = fs.readFileSync(made.path);
      if (!bytes.subarray(0, held.length).equals(held)) fail(step, made.path, 'ESTALE');
    }
    if (made.directory) fs.rmdirSync(made.path);
    else fs.unlinkSync(made.path);
  } catch (error) { throw asFailure(error, step, made.path); }
}

function midway(held, old, fresh) {
  let shared = 0;
  while (shared < held.length && shared < fresh.length && held[shared] === fresh[shared]) shared++;
  return held.subarray(shared).equals(old.subarray(shared));
}

// Checks on the open descriptor, before the first byte changes: a write needs the inspected file (device, inode, single link, mode)
// holding the inspected bytes; a restore needs that file holding bytes this call's own write left. False when it already holds the new bytes.
function rewrite(group, from, to, fs, step) {
  const target = group.referent;
  let state;
  try {
    state = withFile(target, 'r+', undefined, fs, fd => {
      const stat = fs.fstatSync(fd);
      const held = fs.readFileSync(fd);
      if (!stat.isFile() || stat.dev !== group.dev || stat.ino !== group.ino) return 'stale';
      if (held.equals(to)) return 'kept';
      if (step === 'write' ? stat.nlink !== 1 || (stat.mode & 0o7777) !== group.mode || !held.equals(from)
        : !held.equals(from) && !midway(held, to, from)) return 'stale';
      group.dirty = true;
      writeAll(fd, to, fs);
      fs.ftruncateSync(fd, to.length);
      fs.fsyncSync(fd);
    });
  } catch (error) {
    group.touched = true;
    throw failure(step, target, codeOf(error));
  }
  if (state === 'stale') fail(step, target, 'ESTALE');
  if (state === 'kept') return false;
  group.touched = true;
  if (!run(step, target, () => fs.readFileSync(target)).equals(to)) fail(step, target, 'EIO');
  return true;
}

/** The only writer of config files. Each request names a config path, what inspection saw there (inspected: its resolveReferent result; expected: its bytes, null when absent)
 * and its new bytes (next; null keeps it absent). A file that is no longer what was inspected is refused; an existing file is rewritten in place behind a verified backup beside it,
 * a new one is created exclusively; a failure before the last verified write puts every file back, and a backup that cannot be removed is returned in backups with committed still true. */
export function commitReplacements(requests, { fs = fsFacade } = {}) {
  const groups = new Map();
  const directories = [];
  const restored = [];
  const restoreFailures = [];
  const cleanupFailures = [];
  const drop = made => {
    try { discard(made, fs); return true; } catch (error) { cleanupFailures.push(error); return false; }
  };
  const touched = () => [...groups.values()].filter(group => group.touched || group.created?.exists);
  const outcome = (committed, remaining, cause) => {
    for (const group of groups.values()) {
      if (group.backup?.exists && !remaining.includes(group.referent) && drop(group.backup)) group.backup.exists = false;
    }
    return { committed, changed: committed ? touched().length > 0 : remaining.length > 0, written: touched().map(group => group.referent), restored, remaining,
      backups: [...groups.values()].filter(group => group.backup?.exists).map(group => group.backup.path),
      ...(cause ? { failure: cause } : {}), restoreFailures, cleanupFailures };
  };
  try {
    if (!Array.isArray(requests)) fail('validate', '', 'EINVAL');
    for (const request of requests) {
      const { path, inspected, expected, next } = request;
      if (typeof path !== 'string' || typeof inspected?.referent !== 'string' || (!Buffer.isBuffer(expected) && expected !== null) ||
          (!Buffer.isBuffer(next) && (next !== null || expected !== null))) {
        fail('validate', typeof path === 'string' ? path : '', 'EINVAL');
      }
      const target = resolved(path, fs, 'resolve');
      const group = groups.get(target.referent);
      if (group) {
        if (!equalBytes(group.expected, expected) || !equalBytes(group.next, next)) fail('aliases', path, 'EALIAS');
        group.names.push({ path, inspected });
      } else {
        groups.set(target.referent, { ...target, names: [{ path, inspected }], expected: expected && Buffer.from(expected), next: next && Buffer.from(next) });
      }
    }
    for (const group of groups.values()) check(group, fs, 'read');
    const pending = [...groups.values()].filter(group => !equalBytes(group.expected, group.next));
    for (const group of pending) {
      if (observe(backupOf(group.referent), fs)) fail('backup', group.referent, 'EEXIST');
    }
    for (const group of pending.filter(group => group.expected !== null)) {
      group.backup = { path: backupOf(group.referent) };
      create(group.backup, group.expected, 0o600, fs, 'backup', group.referent);
    }
    for (const group of pending) {
      check(group, fs, 'check');
      if (group.expected !== null) rewrite(group, group.expected, group.next, fs, 'write');
      else {
        makeParents(group.referent, fs, directories);
        group.created = { path: group.referent };
        create(group.created, group.next, undefined, fs, 'create', group.referent);
      }
    }
  } catch (error) {
    const unsettled = [];
    for (const group of touched().reverse()) {
      try {
        if (group.created) discard(group.created, fs, group.next);
        else if (group.dirty && rewrite(group, group.next, group.expected, fs, 'restore')) restored.push(group.referent);
      } catch (restoreError) {
        restoreFailures.push(asFailure(restoreError, 'restore', group.referent));
        unsettled.push(group.referent);
      }
    }
    unsettled.push(...[...directories].reverse().filter(directory => !drop(directory)).map(directory => directory.path));
    return outcome(false, unsettled, asFailure(error, 'validate', ''));
  }
  return outcome(true, []);
}
