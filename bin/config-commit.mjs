import { basename, dirname, join, resolve } from 'node:path';
import { fsFacade } from './fs-facade.mjs';
import { capture } from './ownership-gate.mjs';

const codeOf = error => typeof error?.code === 'string' && /^E[A-Z0-9_]+$/.test(error.code) ? error.code : 'EIO';
const failure = (step, path, code) => ({ step, path, code });
const fail = (step, path, code) => { throw failure(step, path, code); };
const run = (step, path, action) => {
  try { return action(); } catch (error) { throw failure(step, path, codeOf(error)); }
};
const identity = stat => ({ dev: stat.dev, ino: stat.ino, mode: stat.mode & 0o7777 });
const sameIdentity = (left, right) => left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
const sameVersion = (left, right) => sameIdentity(left, right) && left.size === right.size &&
  left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs && left.nlink === right.nlink;
const describe = stat => ({ ...identity(stat), size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, nlink: stat.nlink });
const equalBytes = (left, right) => left === null || right === null ? left === right : left.equals(right);
const refusalCodes = { stale: 'ESTALE', protected: 'EPROTECTED', doubt: 'EPROTECTED', 'not-empty': 'ENOTEMPTY' };
const refused = (step, outcome) => failure(step, outcome.path, outcome.cause ?? refusalCodes[outcome.code] ?? 'EINVAL');
const asFailure = (error, step, path) => error?.step ? error : failure(step, path, codeOf(error));
const backupOf = referent => join(dirname(referent), `${basename(referent)}.corvus-backup`);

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

/** Resolve a config name to its physical file; a hard-linked, dangling, non-regular or unresolvable name is refused. */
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
      return { path: absolute, referent, kind: 'regular', ...describe(stat) };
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

/** Find a file named as the backup of each config's physical file, or of the file an absent config would become.
 * Reads only, and never through a link at the backup name; identical is null unless both are regular files. */
export function findConfigBackups(paths, fs = fsFacade) {
  const found = [];
  const seen = new Set();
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
    found.push({ path: target.path, referent, backup, config, identical });
  }
  return found;
}

function check(group, fs, step) {
  const target = group.referent;
  for (const path of group.paths) {
    const current = resolved(path, fs, step);
    if (current.referent !== target || current.kind !== group.kind ||
        (current.kind === 'regular' && !sameVersion(current, group))) fail(step, path, 'ESTALE');
  }
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) {
    if (error.code !== 'ENOENT') fail(step, target, codeOf(error));
  }
  if (group.kind === 'absent') {
    if (stat) fail(step, target, 'EEXIST');
    return;
  }
  if (!stat?.isFile() || stat.nlink !== 1 || !sameVersion(describe(stat), group)) fail(step, target, 'ESTALE');
  const bytes = run(step, target, () => fs.readFileSync(target));
  const after = run(step, target, () => fs.lstatSync(target));
  if (!bytes.equals(group.expected) || !sameVersion(describe(stat), describe(after))) fail(step, target, 'ESTALE');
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
    directories.push({ path, ...run('mkdir', path, () => capture(path, { fs })) });
  }
}

function create(made, bytes, mode, fs, step, target) {
  const fd = run(step, target, () => fs.openSync(made.path, 'wx', mode));
  made.exists = true;
  let cause;
  try {
    const stat = run(step, target, () => fs.fstatSync(fd));
    Object.assign(made, { dev: stat.dev, ino: stat.ino });
    for (let offset = 0; offset < bytes.length;) {
      const written = run(step, target, () => fs.writeSync(fd, bytes, offset, bytes.length - offset, offset));
      if (written <= 0) fail(step, target, 'EIO');
      offset += written;
    }
    run(step, target, () => fs.fsyncSync(fd));
  } catch (error) { cause = error; }
  try { fs.closeSync(fd); } catch (error) { cause ??= failure(step, target, codeOf(error)); }
  if (cause) throw cause;
  if (!run(step, target, () => fs.readFileSync(made.path)).equals(bytes)) fail(step, target, 'EIO');
}

function discard(made, kind, gate, fs, bytes) {
  const step = made.type === 'dir' ? 'rmdir' : 'unlink';
  try {
    let now;
    try { now = capture(made.path, { fs }); } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (now.dev !== made.dev || now.ino !== made.ino) fail(step, made.path, 'ESTALE');
    const held = bytes && fs.readFileSync(made.path);
    if (held && !bytes.subarray(0, held.length).equals(held)) fail(step, made.path, 'ESTALE');
    const outcome = gate.remove(made.path, { kind, identity: now, ...(held ? { bytes: held } : {}) });
    if (!outcome.ok && outcome.code !== 'absent') throw refused(step, outcome);
  } catch (error) { throw asFailure(error, step, made.path); }
}

function overwrite(group, from, to, gate, fs, step) {
  const proof = { kind: 'document', identity: { type: 'file', dev: group.dev, ino: group.ino }, bytes: from };
  let outcome;
  try { outcome = gate.overwrite(group.referent, to, proof); } catch (error) {
    group.touched = true;
    throw failure(step, group.referent, codeOf(error));
  }
  if (!outcome.ok) throw refused(step, outcome);
  group.touched ||= !outcome.unchanged;
  if (!run(step, group.referent, () => fs.readFileSync(group.referent)).equals(to)) fail(step, group.referent, 'EIO');
  return !outcome.unchanged;
}

/** The only writer of config files. Each request names a config path, the bytes it held when read (null when absent) and its new bytes.
 * An existing file is rewritten in place behind a verified backup beside it, a new one is created exclusively; a failure before the last
 * verified write puts every file back, and a backup that cannot be removed afterwards is returned in backups with committed still true. */
export function commitReplacements(requests, { fs = fsFacade, gate } = {}) {
  const groups = new Map();
  const directories = [];
  const restored = [];
  const restoreFailures = [];
  const cleanupFailures = [];
  const drop = (made, kind) => {
    try { discard(made, kind, gate, fs); return true; } catch (error) { cleanupFailures.push(error); return false; }
  };
  const touched = () => [...groups.values()].filter(group => group.touched || group.created?.exists);
  const outcome = (committed, remaining, cause) => {
    for (const group of groups.values()) {
      if (group.backup?.exists && !remaining.includes(group.referent) && drop(group.backup, 'own')) group.backup.exists = false;
    }
    return { committed, changed: committed ? touched().length > 0 : remaining.length > 0, written: touched().map(group => group.referent), restored, remaining,
      backups: [...groups.values()].filter(group => group.backup?.exists).map(group => group.backup.path),
      ...(cause ? { failure: cause } : {}), restoreFailures, cleanupFailures };
  };
  try {
    if (!Array.isArray(requests) || !['overwrite', 'remove'].every(name => typeof gate?.[name] === 'function')) fail('validate', '', 'EINVAL');
    for (const request of requests) {
      const { path, expected, next } = request;
      if (typeof path !== 'string' || (!Buffer.isBuffer(expected) && expected !== null) || !Buffer.isBuffer(next)) {
        fail('validate', typeof path === 'string' ? path : '', 'EINVAL');
      }
      const target = resolved(path, fs, 'resolve');
      const group = groups.get(target.referent);
      if (group) {
        if (!equalBytes(group.expected, expected) || !group.next.equals(next)) fail('aliases', path, 'EALIAS');
        group.paths.push(path);
      } else {
        groups.set(target.referent, { ...target, paths: [path], expected: expected === null ? null : Buffer.from(expected), next: Buffer.from(next) });
      }
    }
    for (const group of groups.values()) {
      if ((group.kind === 'absent') !== (group.expected === null)) fail('read', group.referent, 'ESTALE');
      check(group, fs, 'read');
    }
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
      if (group.expected !== null) overwrite(group, group.expected, group.next, gate, fs, 'write');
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
        if (group.created) discard(group.created, 'rollback', gate, fs, group.next);
        else if (overwrite(group, group.next, group.expected, gate, fs, 'restore')) restored.push(group.referent);
      } catch (restoreError) {
        restoreFailures.push(asFailure(restoreError, 'restore', group.referent));
        unsettled.push(group.referent);
      }
    }
    unsettled.push(...[...directories].reverse().filter(directory => !drop(directory, 'rollback')).map(directory => directory.path));
    return outcome(false, unsettled, asFailure(error, 'validate', ''));
  }
  return outcome(true, []);
}
