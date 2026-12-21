import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { commitReplacements, resolveReferent } from './config-commit.mjs';
import { fsFacade } from './fs-facade.mjs';

const directoryName = '.corvus-ai-migration';
const locations = new Set(['agent', 'agents', 'command', 'commands', 'skill', 'skills']);
const recordTemporary = /^\.manifest-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/;
const fingerprintKeys = ['dev', 'ino', 'size', 'mtimeMs', 'nlink'];
const codeOf = error => typeof error?.code === 'string' && /^E[A-Z0-9_]+$/.test(error.code) ? error.code : 'EIO';
const failure = (step, path, code) => ({ step, path, code });
const fail = (step, path, code) => { throw failure(step, path, code); };
const run = (step, path, action) => {
  try { return action(); } catch (error) { throw failure(step, path, codeOf(error)); }
};
const inside = (root, path) => {
  const name = relative(root, path);
  return name !== '' && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name);
};
const kind = stat => stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'special';
const optionalStat = (path, fs, step) => {
  try { return fs.lstatSync(path); } catch (error) {
    if (error.code !== 'ENOENT') fail(step, path, codeOf(error));
  }
};
const pathOf = (root, path) => isAbsolute(path) ? path : join(root, path);
const context = (configDir, fs) => ({ root: resolve(configDir), staging: join(resolve(configDir), directoryName), fs, removedParents: new Set() });
const manifestPath = ctx => join(ctx.staging, 'manifest.json');
const blank = () => ({ moved: [], retained: [], leftovers: [], emptiedParents: [], entries: [], remaining: [] });
const result = (ctx, outcome, cause, details = {}) => ({ outcome, ...(cause ? { failure: cause } : {}), ...blank(), ...details });
const scanPath = name => typeof name === 'string' && !isAbsolute(name) && name.split(sep).length <= 2 &&
  name.split(sep).every(part => part !== '' && part !== '.' && part !== '..') && locations.has(name.split(sep)[0]);

function globalReferents(ctx) {
  const referents = new Set();
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const named = join(ctx.root, name);
    const target = resolveReferent(named, ctx.fs);
    if (!target.refused) referents.add(target.referent);
    else if (target.refused === 'hardlink') {
      const physical = run('manifest', named, () => ctx.fs.realpathSync(named));
      if (run('manifest', physical, () => ctx.fs.lstatSync(physical)).isFile()) referents.add(physical);
    }
  }
  return referents;
}

function checkRoot(ctx) {
  const stat = run('validate', ctx.root, () => ctx.fs.lstatSync(ctx.root));
  if (!stat.isDirectory() || run('validate', ctx.root, () => ctx.fs.realpathSync(ctx.root)) !== ctx.root) {
    fail('validate', ctx.root, 'EINVAL');
  }
}

function checkParent(ctx, path, step, allowMissing = false) {
  if (!inside(ctx.root, path) || path === ctx.staging || inside(ctx.staging, path)) fail(step, path, 'EINVAL');
  let parent = dirname(path);
  while (parent !== ctx.root) {
    const stat = optionalStat(parent, ctx.fs, step);
    if ((!stat && !allowMissing) || (stat && !stat.isDirectory())) fail(step, parent, 'ENOTDIR');
    parent = dirname(parent);
  }
  parent = dirname(path);
  if (allowMissing) while (parent !== ctx.root && !optionalStat(parent, ctx.fs, step)) parent = dirname(parent);
  if (parent === ctx.root) return;
  const physical = run(step, parent, () => ctx.fs.realpathSync(parent));
  if (physical !== ctx.root && !inside(ctx.root, physical)) fail(step, path, 'EINVAL');
}

function writePrivate(ctx, path, bytes, step) {
  let fd;
  try {
    fd = run(step, path, () => ctx.fs.openSync(path, 'wx', 0o600));
    let offset = 0;
    while (offset < bytes.length) {
      const count = run(step, path, () => ctx.fs.writeSync(fd, bytes, offset, bytes.length - offset));
      if (count <= 0) fail(step, path, 'EIO');
      offset += count;
    }
    run(step, path, () => ctx.fs.fsyncSync(fd));
    run(step, path, () => ctx.fs.closeSync(fd));
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try { ctx.fs.closeSync(fd); break; } catch {}
      }
    }
    throw error;
  }
}

function save(ctx, record, step) {
  const temp = join(ctx.staging, `.manifest-${randomUUID()}.tmp`);
  try {
    writePrivate(ctx, temp, Buffer.from(JSON.stringify(record)), step);
    run(step, manifestPath(ctx), () => ctx.fs.renameSync(temp, manifestPath(ctx)));
  } finally {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { ctx.fs.unlinkSync(temp); break; } catch (error) { if (error.code === 'ENOENT') break; }
    }
  }
}

function plan(ctx, items, replacements) {
  checkRoot(ctx);
  if (!Array.isArray(items) || !Array.isArray(replacements)) fail('validate', ctx.root, 'EINVAL');
  const paths = new Set();
  const entries = items.map((item, index) => {
    if (!item || typeof item.path !== 'string' || !isAbsolute(item.path) || !['link', 'file', 'dir'].includes(item.type) ||
        !item.fingerprint || !fingerprintKeys.every(key => Number.isFinite(item.fingerprint[key]))) fail('validate', ctx.root, 'EINVAL');
    const original = resolve(item.path);
    if (!scanPath(relative(ctx.root, original))) fail('validate', original, 'EENTRY');
    checkParent(ctx, original, 'validate');
    if (paths.has(original)) fail('validate', original, 'EEXIST');
    for (const previous of paths) {
      if (inside(previous, original) || inside(original, previous)) fail('validate', original, 'EINVAL');
    }
    paths.add(original);
    return { original: relative(ctx.root, original), staged: join(directoryName, `item-${index}`), type: item.type, state: 'pending' };
  });
  const requests = new Map();
  for (const replacement of replacements) {
    if (!replacement || typeof replacement.path !== 'string' || (!Buffer.isBuffer(replacement.expected) && replacement.expected !== null) ||
        !Buffer.isBuffer(replacement.next)) fail('validate', ctx.root, 'EINVAL');
    const resolved = resolveReferent(replacement.path, ctx.fs);
    if (resolved.refused) fail('validate', replacement.path, resolved.code);
    const referent = resolved.referent;
    const parent = run('validate', dirname(referent), () => ctx.fs.lstatSync(dirname(referent)));
    if (!parent.isDirectory()) fail('validate', dirname(referent), 'ENOTDIR');
    if (!globalReferents(ctx).has(referent)) fail('validate', referent, 'EREFERENT');
    if (referent === ctx.staging || inside(ctx.staging, referent)) fail('validate', referent, 'EINVAL');
    for (const path of paths) {
      if (path === referent || inside(path, referent) || inside(referent, path)) fail('validate', path, 'EINVAL');
    }
    const previous = requests.get(referent);
    if (previous) {
      const equal = previous.expected === null || replacement.expected === null ? previous.expected === replacement.expected : previous.expected.equals(replacement.expected);
      if (!equal || !previous.next.equals(replacement.next)) fail('validate', referent, 'EALIAS');
      continue;
    }
    const expected = replacement.expected === null ? null : Buffer.from(replacement.expected);
    const next = Buffer.from(replacement.next);
    requests.set(referent, { expected, next });
    const current = optionalStat(referent, ctx.fs, 'validate');
    if ((expected === null) !== !current || (current && (!current.isFile() || current.nlink !== 1 ||
        !run('validate', referent, () => ctx.fs.readFileSync(referent)).equals(expected)))) fail('validate', referent, 'ESTALE');
  }
  return { version: 1, phase: 'staging', entries, emptiedParents: [] };
}

function remaining(ctx) {
  try {
    const paths = ctx.fs.readdirSync(ctx.staging).sort().map(name => join(ctx.staging, name));
    return paths.length ? paths : [ctx.staging];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    try { return ctx.fs.lstatSync(ctx.staging) ? [ctx.staging] : []; }
    catch (statError) { return statError.code === 'ENOENT' ? [] : [ctx.staging]; }
  }
}

function describe(ctx, record, moved = [], retained = [], entries = []) {
  return { moved, retained, entries, leftovers: remaining(ctx), emptiedParents: [...ctx.removedParents] };
}

function artifactFiles(ctx, manifest = true) {
  const paths = [];
  for (const name of run('cleanup', ctx.staging, () => ctx.fs.readdirSync(ctx.staging))) {
    const path = join(ctx.staging, name);
    if (!(recordTemporary.test(name) || (manifest && name === 'manifest.json'))) fail('cleanup', path, 'EFOREIGN');
    const stat = run('cleanup', path, () => ctx.fs.lstatSync(path));
    if (!stat.isFile() || stat.nlink !== 1) fail('cleanup', path, 'EFOREIGN');
    paths.push(path);
  }
  return paths;
}

function clean(ctx) {
  const paths = artifactFiles(ctx);
  for (const path of paths.filter(path => path !== manifestPath(ctx))) run('cleanup', path, () => ctx.fs.unlinkSync(path));
  if (paths.includes(manifestPath(ctx))) run('cleanup', manifestPath(ctx), () => ctx.fs.unlinkSync(manifestPath(ctx)));
  run('cleanup', ctx.staging, () => ctx.fs.rmdirSync(ctx.staging));
}

function restore(ctx, record, entries = record.entries, reports = [], reason) {
  let cause;
  for (const entry of [...entries].reverse()) {
    const original = pathOf(ctx.root, entry.original);
    const staged = pathOf(ctx.root, entry.staged);
    let restored = false;
    let itemFailure;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (!optionalStat(staged, ctx.fs, 'move')) break;
        checkParent(ctx, original, 'move');
        if (optionalStat(original, ctx.fs, 'move')) fail('move', original, 'EEXIST');
        if (entry.state !== 'verified') entry.state = 'restored';
        save(ctx, record, 'manifest');
        run('move', original, () => ctx.fs.renameSync(staged, original));
        restored = true;
        break;
      } catch (error) { if (attempt === 1) { itemFailure = error; cause ??= error; } }
    }
    if (restored || itemFailure) reports.push({ original, staged, action: restored ? 'restored' : 'kept',
      ...(itemFailure ? { reason: itemFailure.code } : reason ? { reason } : {}) });
  }
  return cause;
}

function cleanup(ctx) {
  let cause;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (!optionalStat(ctx.staging, ctx.fs, 'cleanup')) return;
      clean(ctx);
      return;
    } catch (error) { cause = error; }
  }
  return cause;
}

function removeTree(ctx, path) {
  const stat = optionalStat(path, ctx.fs, 'purge');
  if (!stat) return;
  if (!stat.isDirectory()) { run('purge', path, () => ctx.fs.unlinkSync(path)); return; }
  for (const entry of run('purge', path, () => ctx.fs.readdirSync(path, { withFileTypes: true }))) removeTree(ctx, join(path, entry.name));
  run('purge', path, () => ctx.fs.rmdirSync(path));
}

function removeParents(ctx, record, entries) {
  const parents = [...new Set(entries.map(entry => dirname(pathOf(ctx.root, entry.original))))];
  for (const parent of parents) {
    if (parent === ctx.root) continue;
    const stat = optionalStat(parent, ctx.fs, 'parents');
    if (!stat || stat.isSymbolicLink()) continue;
    checkParent(ctx, join(parent, '.parent-check'), 'parents');
    if (!stat?.isDirectory() || run('parents', parent, () => ctx.fs.readdirSync(parent)).length !== 0) continue;
    const name = relative(ctx.root, parent);
    if (!record.emptiedParents.includes(name)) record.emptiedParents.push(name);
    save(ctx, record, 'parents');
    run('parents', parent, () => ctx.fs.rmdirSync(parent));
    ctx.removedParents.add(parent);
  }
}

function restoreResult(ctx, record, cause, moved, outstanding = []) {
  const reports = [];
  const restoreFailure = restore(ctx, record, record.entries, reports);
  const cleanupFailure = restoreFailure ? undefined : cleanup(ctx);
  return result(ctx, restoreFailure ? 'partial' : 'restored', restoreFailure ?? cause ?? cleanupFailure,
    { ...describe(ctx, record, moved, [], reports), remaining: outstanding });
}

function recoveryItem(ctx, entry) {
  const path = pathOf(ctx.root, entry.original);
  const staged = pathOf(ctx.root, entry.staged);
  const stat = run('verify', staged, () => ctx.fs.lstatSync(staged));
  const type = kind(stat);
  const [location, name] = entry.original.split(sep);
  const item = { path, type, location, name: name ?? '', label: entry.original + (type === 'dir' ? '/' : ''),
    class: type === 'link' ? 'owned-link' : 'owned-copy', fingerprint: Object.fromEntries(fingerprintKeys.map(key => [key, stat[key]])) };
  if (type === 'link') {
    item.linkTarget = run('verify', staged, () => ctx.fs.readlinkSync(staged));
    item.resolvedTarget = resolve(dirname(path), item.linkTarget);
    item.checkoutRoot = dirname(name ? dirname(item.resolvedTarget) : item.resolvedTarget);
  }
  return item;
}

function readRecord(ctx) {
  const staging = optionalStat(ctx.staging, ctx.fs, 'staging');
  if (!staging) return null;
  if (!staging.isDirectory()) fail('manifest', ctx.staging, 'ESTAGING');
  const names = run('manifest', ctx.staging, () => ctx.fs.readdirSync(ctx.staging));
  if (!names.includes('manifest.json')) {
    return { empty: true, artifacts: artifactFiles(ctx, false) };
  }
  const manifest = run('manifest', manifestPath(ctx), () => ctx.fs.lstatSync(manifestPath(ctx)));
  if (!manifest.isFile() || manifest.nlink !== 1) fail('manifest', manifestPath(ctx), 'ERECORD');
  let record;
  try { record = JSON.parse(ctx.fs.readFileSync(manifestPath(ctx), 'utf8')); }
  catch (error) { fail('manifest', manifestPath(ctx), error instanceof SyntaxError ? 'ERECORD' : codeOf(error)); }
  if (!record || typeof record !== 'object' || Array.isArray(record)) fail('manifest', manifestPath(ctx), 'ERECORD');
  if (record.version !== 1) fail('manifest', manifestPath(ctx), 'EVERSION');
  if (!['staging', 'committed', 'purging'].includes(record.phase) || !Array.isArray(record.entries) ||
      !Array.isArray(record.emptiedParents)) fail('manifest', manifestPath(ctx), 'ERECORD');
  record = { version: record.version, phase: record.phase, entries: record.entries, emptiedParents: record.emptiedParents };
  const allowed = new Set(['manifest.json']);
  const originals = new Set();
  const stagedItems = [];
  const retained = [];
  for (let index = 0; index < record.entries.length; index++) {
    const entry = record.entries[index];
    if (!entry || typeof entry !== 'object' || !scanPath(entry.original) ||
        entry.staged !== join(directoryName, `item-${index}`) || !['link', 'file', 'dir'].includes(entry.type) ||
        !['pending', 'staged', 'verified', 'restored'].includes(entry.state)) fail('manifest', ctx.staging, 'EENTRY');
    record.entries[index] = { original: entry.original, staged: entry.staged, type: entry.type, state: entry.state };
    const original = resolve(ctx.root, entry.original);
    const staged = pathOf(ctx.root, entry.staged);
    checkParent(ctx, original, 'manifest', true);
    if (originals.has(original) || allowed.has(basename(staged))) fail('manifest', ctx.staging, 'EENTRY');
    for (const other of originals) if (inside(other, original) || inside(original, other)) fail('manifest', ctx.staging, 'EENTRY');
    originals.add(original);
    allowed.add(basename(staged));
    const stat = optionalStat(staged, ctx.fs, 'manifest');
    if (stat && kind(stat) === 'special') fail('manifest', staged, 'EENTRY');
    if (stat) stagedItems.push(original);
  }
  const possibleParents = new Set([...originals].map(path => relative(ctx.root, dirname(path))).filter(Boolean));
  if (record.emptiedParents.some(path => typeof path !== 'string' || !possibleParents.has(path)) ||
      new Set(record.emptiedParents).size !== record.emptiedParents.length) fail('manifest', ctx.staging, 'EENTRY');
  for (const name of names) {
    const path = join(ctx.staging, name);
    if (allowed.has(name)) continue;
    if (!recordTemporary.test(name)) fail('manifest', path, 'EFOREIGN');
    const stat = run('manifest', path, () => ctx.fs.lstatSync(path));
    if (!stat.isFile() || stat.nlink !== 1) fail('manifest', path, 'EFOREIGN');
  }
  for (const entry of record.entries) {
    const staged = optionalStat(pathOf(ctx.root, entry.staged), ctx.fs, 'manifest');
    const original = optionalStat(pathOf(ctx.root, entry.original), ctx.fs, 'manifest');
    if (!staged && !original && record.phase === 'staging') fail('manifest', pathOf(ctx.root, entry.staged), 'EENTRY');
    if (!staged && original) retained.push(pathOf(ctx.root, entry.original));
  }
  return { record, staged: stagedItems, retained };
}

export function stageAndCommit({ configDir, items, replacements, verify, commit = commitReplacements, fs = fsFacade }) {
  const ctx = context(configDir, fs);
  let record;
  let created = false;
  const moved = [];
  try {
    record = plan(ctx, items, replacements);
    if (verify !== undefined && typeof verify !== 'function') fail('validate', ctx.root, 'EINVAL');
    if (optionalStat(ctx.staging, fs, 'staging')) fail('staging', ctx.staging, 'EEXIST');
    run('staging', ctx.staging, () => fs.mkdirSync(ctx.staging, { mode: 0o700 }));
    created = true;
    const device = run('staging', ctx.staging, () => fs.lstatSync(ctx.staging)).dev;
    for (const entry of record.entries) {
      const parent = dirname(pathOf(ctx.root, entry.original));
      if (run('staging', parent, () => fs.lstatSync(parent)).dev !== device) fail('staging', parent, 'EXDEV');
    }
    save(ctx, record, 'manifest');
    for (let index = 0; index < record.entries.length; index++) {
      const entry = record.entries[index];
      const original = pathOf(ctx.root, entry.original);
      checkParent(ctx, original, 'recheck');
      const stat = run('recheck', original, () => fs.lstatSync(original));
      if (kind(stat) !== entry.type || !fingerprintKeys.every(key => stat[key] === items[index].fingerprint[key])) fail('recheck', original, 'ESTALE');
      save(ctx, record, 'manifest');
      run('move', original, () => fs.renameSync(original, pathOf(ctx.root, entry.staged)));
      moved.push(original);
      entry.state = 'staged';
      if (verify) {
        const verified = run('verify', original, () => verify(items[index], pathOf(ctx.root, entry.staged)));
        if (verified !== true) fail('verify', original, verified?.ok === false ? codeOf(verified) : 'ESTALE');
      }
      entry.state = 'verified';
      save(ctx, record, 'manifest');
    }
  } catch (error) {
    if (!created) return result(ctx, error.step === 'staging' || error.step === 'validate' ? 'refused' : 'restored', error);
    const restored = restoreResult(ctx, record, error, moved);
    if (error.step === 'staging' && restored.outcome === 'restored') restored.outcome = 'refused';
    return restored;
  }
  let response;
  try {
    response = commit(replacements, { fs });
  } catch (error) {
    const outstanding = Array.isArray(error?.remaining) ? error.remaining.filter(path => typeof path === 'string') : [];
    return restoreResult(ctx, record, failure('commit', ctx.staging, codeOf(error)), moved, outstanding);
  }
  if (!response?.committed) {
    let outstanding = Array.isArray(response?.remaining) ? response.remaining.filter(path => typeof path === 'string') : [];
    if (response?.changed && !outstanding.length) outstanding = replacements.map(replacement => replacement.path);
    return restoreResult(ctx, record,
      failure('commit', typeof response?.failure?.path === 'string' ? response.failure.path : ctx.staging, codeOf(response?.failure)), moved, [...new Set(outstanding)]);
  }
  const reports = [];
  try {
    record.phase = 'committed';
    save(ctx, record, 'mark');
    record.phase = 'purging';
    save(ctx, record, 'mark');
    for (const entry of record.entries) {
      removeTree(ctx, pathOf(ctx.root, entry.staged));
      reports.push({ original: pathOf(ctx.root, entry.original), staged: pathOf(ctx.root, entry.staged), action: 'purged' });
    }
    removeParents(ctx, record, record.entries);
    clean(ctx);
    return result(ctx, 'committed', undefined, describe(ctx, record, moved, [], reports));
  } catch (error) { return result(ctx, 'committed', error, describe(ctx, record, moved, [], reports)); }
}

export function inspectStaging(configDir, fs = fsFacade) {
  const ctx = context(configDir, fs);
  try {
    if (!optionalStat(ctx.staging, fs, 'staging')) return { present: false };
    const inspected = readRecord(ctx);
    if (!inspected) return { present: false };
    if (inspected.empty) return { present: true, readable: true, staged: [], retained: [], safeToDelete: true };
    return { present: true, readable: true, phase: inspected.record.phase, entries: inspected.record.entries,
      staged: inspected.staged, retained: inspected.retained, safeToDelete: inspected.staged.length === 0 };
  } catch (error) {
    return { present: true, readable: false, reason: codeOf(error), staged: [], retained: [], safeToDelete: false, failure: error };
  }
}

export function recoverStaging({ configDir, verify, finishRemoval = false, fs = fsFacade }) {
  const ctx = context(configDir, fs);
  try {
    const inspected = readRecord(ctx);
    if (!inspected) return result(ctx, 'restored');
    if (inspected.empty) {
      try {
        for (const path of artifactFiles(ctx, false)) run('cleanup', path, () => fs.unlinkSync(path));
        run('cleanup', ctx.staging, () => fs.rmdirSync(ctx.staging));
        return result(ctx, 'restored');
      } catch (error) { return result(ctx, 'restored', error, { leftovers: remaining(ctx) }); }
    }
    const { record } = inspected;
    const reports = [];
    const restoreEntries = [];
    const purged = [];
    const reasons = new Map();
    let cause;
    for (const entry of record.entries) {
      const original = pathOf(ctx.root, entry.original);
      const staged = pathOf(ctx.root, entry.staged);
      if (!inspected.staged.includes(original)) {
        reports.push({ original, staged, action: 'kept', reason: inspected.retained.includes(original) ? 'not-staged' : 'absent' });
        continue;
      }
      let reason = finishRemoval !== true ? 'removal-not-established' : typeof verify !== 'function' ? 'verifier-unavailable' : 'ownership-unproven';
      if (finishRemoval === true && typeof verify === 'function') {
        try {
          if (run('verify', original, () => verify(recoveryItem(ctx, entry), staged)) === true) {
            record.phase = 'purging';
            save(ctx, record, 'mark');
            removeTree(ctx, staged);
            purged.push(entry);
            reports.push({ original, staged, action: 'purged' });
            continue;
          }
        } catch (error) {
          cause ??= error;
          reason = error.step === 'verify' ? 'verification-failed' : 'purge-failed';
        }
      }
      restoreEntries.push(entry);
      reasons.set(entry, reason);
    }
    let restoreFailure;
    for (const entry of [...restoreEntries].reverse()) {
      const failed = restore(ctx, record, [entry], reports, reasons.get(entry));
      restoreFailure ??= failed;
    }
    if (!restoreFailure) {
      let parentFailure;
      try { removeParents(ctx, record, purged); } catch (error) { parentFailure = error; cause ??= error; }
      if (!parentFailure) { const cleanupFailure = cleanup(ctx); cause ??= cleanupFailure; }
    }
    return result(ctx, restoreFailure ? 'partial' : purged.length ? 'committed' : 'restored', restoreFailure ?? cause,
      describe(ctx, record, inspected.staged, inspected.retained, reports));
  } catch (error) { return result(ctx, 'unrecoverable', error, { leftovers: [ctx.staging] }); }
}
