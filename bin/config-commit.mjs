import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fsFacade } from './fs-facade.mjs';

export const COMMIT_RECORD_NAME = '.corvus-ai-commit.json';

const recordTemporary = /^\.corvus-ai-commit\.json\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fields = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const stored = (root, path) => {
  const name = relative(root, path);
  return name && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name) ? name : path;
};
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

/** Unsafe aliases refuse rather than replacing a link or shared inode. */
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
        return { path: absolute, referent: join(physical, ...suffix), kind: 'absent', mode: 0o644 };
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

/** Return regular commit temporaries beside resolved config names, plus inspection failures. */
export function listConfigTemporaries(paths, fs = fsFacade) {
  const files = new Set();
  const failures = [];
  const seen = new Set();
  for (const path of paths) {
    const target = resolveReferent(path, fs);
    if (target.refused) {
      failures.push(failure('resolve', target.path, target.code));
      continue;
    }
    if (seen.has(target.referent)) continue;
    seen.add(target.referent);
    const parent = dirname(target.referent);
    const prefix = `.${basename(target.referent)}.corvus-`;
    let names;
    try { names = fs.readdirSync(parent); } catch (error) {
      if (error.code !== 'ENOENT') failures.push(failure('list', parent, codeOf(error)));
      continue;
    }
    for (const name of names) {
      if (!name.startsWith(prefix) || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/.test(name.slice(prefix.length))) continue;
      const candidate = join(parent, name);
      try { if (fs.lstatSync(candidate).isFile()) files.add(candidate); } catch (error) {
        if (error.code !== 'ENOENT') failures.push(failure('lstat', candidate, codeOf(error)));
      }
    }
  }
  return { files: [...files].sort(), failures };
}

function recordName(path, step) {
  if (typeof path !== 'string' || basename(path) !== COMMIT_RECORD_NAME) fail(step, typeof path === 'string' ? path : '', 'ERECORDNAME');
  return resolve(path);
}

function optionalStat(path, fs, step) {
  try { return fs.lstatSync(path); } catch (error) {
    if (error.code !== 'ENOENT') fail(step, path, codeOf(error));
  }
}

/** Inspect a commit record against supplied config names and return digest-based document states. */
export function inspectCommitRecord(recordPath, { configPaths, fs = fsFacade } = {}) {
  const invalid = reason => ({ present: true, valid: false, state: 'changed', documents: [], reason });
  try {
    const path = recordName(recordPath, 'record-inspect');
    const stat = optionalStat(path, fs, 'record-inspect');
    if (!stat) return { present: false };
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) return invalid('ERECORD');
    let record;
    try { record = JSON.parse(run('record-inspect', path, () => fs.readFileSync(path, 'utf8'))); }
    catch (error) { return invalid(error instanceof SyntaxError ? 'ERECORD' : codeOf(error)); }
    const after = run('record-inspect', path, () => fs.lstatSync(path));
    if (!sameVersion(describe(stat), describe(after))) return invalid('ESTALE');
    if (!fields(record, ['version', 'documents'])) return invalid('ERECORD');
    if (record.version !== 1) return invalid('EVERSION');
    if (!Array.isArray(configPaths) || !Array.isArray(record.documents) || record.documents.length < 2 ||
        record.documents.length > configPaths.length) return invalid('ERECORD');
    const root = run('record-inspect', dirname(path), () => fs.realpathSync(dirname(path)));
    const globals = new Set();
    for (const name of configPaths) {
      if (typeof name !== 'string' || !['opencode.json', 'opencode.jsonc'].includes(basename(name))) return invalid('EREFERENT');
      const target = resolveReferent(name, fs);
      if (!target.refused) globals.add(target.referent);
      else if (target.refused === 'hardlink') {
        const physical = run('record-inspect', name, () => fs.realpathSync(name));
        if (run('record-inspect', physical, () => fs.lstatSync(physical)).isFile()) globals.add(physical);
      }
    }
    const targets = [];
    const seen = new Set();
    for (const document of record.documents) {
      if (!fields(document, ['referent', 'existed', 'originalSha256', 'plannedSha256']) ||
          typeof document.referent !== 'string' || document.referent.length === 0 || document.referent.includes('\0') ||
          typeof document.existed !== 'boolean' || !isDigest(document.plannedSha256) ||
          (document.existed ? !isDigest(document.originalSha256) || document.originalSha256 === document.plannedSha256 :
            document.originalSha256 !== null)) return invalid('ERECORD');
      const target = resolve(root, document.referent);
      if (stored(root, target) !== document.referent || !globals.has(target) || seen.has(target) ||
          target === join(root, COMMIT_RECORD_NAME)) return invalid('EREFERENT');
      seen.add(target);
      targets.push({ ...document, path: target });
    }
    const documents = targets.map(document => {
      const current = optionalStat(document.path, fs, 'record-inspect');
      if (!current) return { path: document.path, state: document.existed ? 'missing' : 'original' };
      if (!current.isFile()) return { path: document.path, state: 'changed' };
      const hash = digest(fs.readFileSync(document.path));
      const latest = fs.lstatSync(document.path);
      const state = !sameVersion(describe(current), describe(latest)) ? 'changed' :
        hash === document.plannedSha256 ? 'planned' : hash === document.originalSha256 ? 'original' : 'changed';
      return { path: document.path, state };
    });
    const state = documents.some(document => ['changed', 'missing'].includes(document.state)) ? 'changed' :
      documents.every(document => document.state === 'planned') ? 'completed' :
        documents.every(document => document.state === 'original') ? 'not-applied' : 'mixed';
    return { present: true, valid: true, state, documents };
  } catch (error) { return invalid(codeOf(error)); }
}

/** Clear a named commit record and return removed paths and cleanup failures. */
export function clearCommitRecord(recordPath, { fs = fsFacade } = {}) {
  const removed = [];
  const remaining = [];
  const failures = [];
  try {
    const path = recordName(recordPath, 'record-clear');
    const stat = optionalStat(path, fs, 'record-clear');
    if (stat && (!stat.isFile() || stat.nlink !== 1)) fail('record-clear', path, 'ERECORD');
    let names;
    try { names = fs.readdirSync(dirname(path)); } catch (error) {
      if (error.code !== 'ENOENT') fail('record-clear', dirname(path), codeOf(error));
      names = [];
    }
    const candidates = names.filter(name => recordTemporary.test(name)).sort().map(name => join(dirname(path), name));
    if (stat) candidates.push(path);
    for (const candidate of candidates) {
      const current = optionalStat(candidate, fs, 'record-clear');
      if (current && (!current.isFile() || current.nlink !== 1)) fail('record-clear', candidate, 'ERECORD');
    }
    for (const candidate of candidates) {
      try { fs.unlinkSync(candidate); removed.push(candidate); } catch (error) {
        if (error.code !== 'ENOENT') {
          remaining.push(candidate);
          failures.push(failure('record-clear', candidate, codeOf(error)));
        }
      }
    }
  } catch (error) {
    failures.push(error?.step ? error : failure('record-clear', typeof recordPath === 'string' ? recordPath : '', codeOf(error)));
    remaining.push(failures.at(-1).path);
  }
  return { cleared: failures.length === 0, removed, remaining, failures };
}

function check(group, fs, step, placed) {
  const target = group.referent;
  const expected = placed ?? group.snapshot;
  if (!placed) {
    for (const path of group.paths) {
      const current = resolved(path, fs, step);
      if (current.referent !== target || current.kind !== expected.kind ||
          (current.kind === 'regular' && !sameVersion(current, expected))) fail(step, path, 'ESTALE');
    }
  }
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) {
    if (error.code !== 'ENOENT') fail(step, target, codeOf(error));
  }
  if (expected.kind === 'absent') {
    if (stat) fail(step, target, 'EEXIST');
    return;
  }
  if (!stat?.isFile() || stat.nlink !== 1 || !sameIdentity(identity(stat), expected) ||
      (!placed && !sameVersion(describe(stat), expected))) fail(step, target, 'ESTALE');
  const bytes = run(step, target, () => fs.readFileSync(target));
  const after = run(step, target, () => fs.lstatSync(target));
  if (!bytes.equals(expected.bytes) || !sameVersion(describe(stat), describe(after))) fail(step, target, 'ESTALE');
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
    directories.push(path);
  }
}

function replace(group, bytes, mode, fs, temporaries, beforePlace, onPlace, absent, temporaryPath) {
  const target = group.referent;
  const temp = { path: temporaryPath ?? join(dirname(target), `.${basename(target)}.corvus-${randomUUID()}.tmp`), fd: null };
  temp.fd = run('temp', target, () => fs.openSync(temp.path, 'wx', 0o600));
  temporaries.add(temp);
  let offset = 0;
  while (offset < bytes.length) {
    const written = run('write', target, () => fs.writeSync(temp.fd, bytes, offset, bytes.length - offset));
    if (written <= 0) fail('write', target, 'EIO');
    offset += written;
  }
  run('mode', target, () => fs.fchmodSync(temp.fd, mode));
  run('sync', target, () => fs.fsyncSync(temp.fd));
  const stat = run('stat', target, () => fs.fstatSync(temp.fd));
  run('close', target, () => fs.closeSync(temp.fd));
  temp.fd = null;
  beforePlace();
  if (absent) {
    run('link', target, () => fs.linkSync(temp.path, target));
    onPlace({ kind: 'regular', ...identity(stat), bytes });
    run('unlink', temp.path, () => fs.unlinkSync(temp.path));
  } else {
    run('rename', target, () => fs.renameSync(temp.path, target));
    onPlace({ kind: 'regular', ...identity(stat), bytes });
  }
  temporaries.delete(temp);
}

function cleanupTemps(temporaries, fs, failures) {
  for (const temp of temporaries) {
    for (let attempt = 0; attempt < 2 && temp.fd !== null; attempt++) {
      try { fs.closeSync(temp.fd); temp.fd = null; } catch (error) {
        failures.push(failure('close', temp.path, codeOf(error)));
      }
    }
    let removed = false;
    for (let attempt = 0; attempt < 2 && !removed; attempt++) {
      try { fs.unlinkSync(temp.path); removed = true; } catch (error) {
        if (error.code === 'ENOENT') removed = true;
        else failures.push(failure('unlink', temp.path, codeOf(error)));
      }
    }
    if (removed && temp.fd === null) temporaries.delete(temp);
  }
}

/** Commit byte replacements with optional multi-document records and return commit/rollback status. */
export function commitReplacements(requests, { fs = fsFacade, record } = {}) {
  const groups = new Map();
  const applied = [];
  const temporaries = new Set();
  const directories = [];
  const restoreFailures = [];
  const cleanupFailures = [];
  let recordState;
  let recordIdentity;
  const response = value => recordState ? { ...value, record: { ...recordState } } : value;
  const removeRecord = () => {
    try {
      const current = optionalStat(recordState.path, fs, 'record-remove');
      if (current) {
        if (!current.isFile() || current.nlink !== 1 || !sameIdentity(identity(current), recordIdentity)) {
          fail('record-remove', recordState.path, 'ESTALE');
        }
        run('record-remove', recordState.path, () => fs.unlinkSync(recordState.path));
      }
      recordState.present = false;
    } catch (error) { cleanupFailures.push(error); }
  };
  try {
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
      group.snapshot = { ...group, bytes: group.expected };
      check(group, fs, 'read');
    }
    const changes = [...groups.values()].filter(group => !equalBytes(group.expected, group.next));
    if (record !== undefined && changes.length > 1) {
      recordState = { path: typeof record === 'string' ? resolve(record) : '', present: false, created: false };
      try {
        const named = recordName(record, 'record');
        if (optionalStat(named, fs, 'record')) {
          recordState.present = true;
          fail('record', named, 'EEXIST');
        }
        const target = resolved(named, fs, 'record');
        recordState.path = target.referent;
        if (groups.has(target.referent)) fail('record', named, 'EALIAS');
        const bytes = Buffer.from(JSON.stringify({ version: 1, documents: changes.map(group => ({
          referent: stored(dirname(target.referent), group.referent), existed: group.expected !== null,
          originalSha256: group.expected === null ? null : digest(group.expected), plannedSha256: digest(group.next),
        })) }));
        makeParents(target.referent, fs, directories);
        replace(target, bytes, 0o600, fs, temporaries, () => {
          if (optionalStat(target.referent, fs, 'record')) fail('record', target.referent, 'EEXIST');
        }, placed => {
          recordIdentity = placed;
          recordState.created = true;
          recordState.present = true;
        }, false, join(dirname(target.referent), `${COMMIT_RECORD_NAME}.${randomUUID()}.tmp`));
      } catch (error) { fail('record', recordState.path, codeOf(error)); }
    }
    for (const group of groups.values()) {
      if (equalBytes(group.expected, group.next)) continue;
      makeParents(group.referent, fs, directories);
      replace(group, group.next, group.mode, fs, temporaries, () => check(group, fs, 'check'), placed => {
        group.placed = placed;
        applied.push(group);
      }, group.kind === 'absent');
    }
    if (recordState?.created) removeRecord();
    return response({ committed: true, changed: applied.length > 0, written: applied.map(group => group.referent), remaining: [], restoreFailures, cleanupFailures });
  } catch (error) {
    const cause = error?.step ? error : failure('validate', '', codeOf(error));
    cleanupTemps(temporaries, fs, cleanupFailures);
    for (const group of [...applied].reverse()) {
      for (let attempt = 0; attempt < 2 && !group.restored; attempt++) {
        try {
          if (group.kind === 'absent') {
            check(group, fs, 'check', group.placed);
            run('unlink', group.referent, () => fs.unlinkSync(group.referent));
          } else {
            replace(group, group.expected, group.mode, fs, temporaries, () => check(group, fs, 'check', group.placed), () => {}, false);
          }
          group.restored = true;
        } catch (restoreError) {
          restoreFailures.push(restoreError);
          cleanupTemps(temporaries, fs, cleanupFailures);
        }
      }
    }
    if (recordState?.created && applied.every(group => group.restored) && temporaries.size === 0) removeRecord();
    for (const path of [...directories].reverse()) {
      let removed = false;
      for (let attempt = 0; attempt < 2 && !removed; attempt++) {
        try { fs.rmdirSync(path); removed = true; } catch (directoryError) {
          if (directoryError.code === 'ENOENT') removed = true;
          else cleanupFailures.push(failure('rmdir', path, codeOf(directoryError)));
        }
      }
      if (removed) directories.splice(directories.indexOf(path), 1);
    }
    const remaining = [...applied.filter(group => !group.restored).map(group => group.referent), ...directories, ...[...temporaries].map(temp => temp.path)];
    if (recordState?.created && recordState.present) remaining.push(recordState.path);
    return response({ committed: false, changed: remaining.length > 0, written: applied.map(group => group.referent), remaining, failure: cause, restoreFailures, cleanupFailures });
  }
}
