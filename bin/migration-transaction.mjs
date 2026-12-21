import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { commitReplacements, resolveReferent } from './config-commit.mjs';
import { fsFacade } from './fs-facade.mjs';
import { capture } from './ownership-gate.mjs';

const directoryName = '.corvus-ai-migration';
const locations = new Set(['agent', 'agents', 'command', 'commands', 'skill', 'skills']);
const refusalCodes = { absent: 'ENOENT', occupied: 'EEXIST', 'not-empty': 'ENOTEMPTY', stale: 'ESTALE', unverified: 'ESTALE', protected: 'EPROTECTED', doubt: 'EPROTECTED' };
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
const context = (configDir, fs, gate) => ({ root: resolve(configDir), staging: join(resolve(configDir), directoryName), fs, gate, holders: [], removedParents: new Set(),
  folder: { path: join(resolve(configDir), directoryName) } });
const refused = (step, outcome) => failure(step, outcome.path, outcome.cause ?? refusalCodes[outcome.code] ?? 'EINVAL');
const own = (ctx, directory) => ({ kind: 'own', identity: directory.identity ??= capture(directory.path, { fs: ctx.fs }) });
const admitted = (ctx, step, path, action) => {
  const outcome = run(step, path, () => action(ctx.gate));
  if (!outcome.ok && outcome.code !== 'absent') throw refused(step, outcome);
  return outcome.ok;
};
const blank = () => ({ moved: [], leftovers: [], emptiedParents: [], entries: [], remaining: [], restoredConfigs: [], backups: [] });
const result = (outcome, cause, details = {}) => ({ outcome, ...(cause ? { failure: cause } : {}), ...blank(), ...details });
const scanPath = name => typeof name === 'string' && !isAbsolute(name) && name.split(sep).length <= 2 &&
  name.split(sep).every(part => part !== '' && part !== '.' && part !== '..') && locations.has(name.split(sep)[0]);
const sorted = names => [...names].sort();
const strings = value => Array.isArray(value) ? value.filter(path => typeof path === 'string') : [];
const configState = response => ({ restoredConfigs: strings(response?.restored), backups: strings(response?.backups) });

function globalReferents(ctx) {
  const referents = new Set();
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const named = join(ctx.root, name);
    const target = resolveReferent(named, ctx.fs);
    if (!target.refused) referents.add(target.referent);
    else if (target.refused === 'hardlink') {
      const physical = run('validate', named, () => ctx.fs.realpathSync(named));
      if (run('validate', physical, () => ctx.fs.lstatSync(physical)).isFile()) referents.add(physical);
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

function plan(ctx, items, replacements, directories) {
  checkRoot(ctx);
  if (!Array.isArray(items) || !Array.isArray(replacements) || !Array.isArray(directories) ||
      !['move', 'remove', 'covers'].every(name => typeof ctx.gate?.[name] === 'function') ||
      directories.some(directory => typeof directory?.path !== 'string' || !directory.identity)) fail('validate', ctx.root, 'EINVAL');
  const paths = new Set();
  const entries = items.map(item => {
    if (!item || typeof item.path !== 'string' || !isAbsolute(item.path) || !['link', 'file', 'dir'].includes(item.type) ||
        typeof item.proof?.kind !== 'string' || item.proof.identity?.type !== item.type) fail('validate', ctx.root, 'EINVAL');
    const original = resolve(item.path);
    if (!scanPath(relative(ctx.root, original))) fail('validate', original, 'EENTRY');
    checkParent(ctx, original, 'validate');
    if (paths.has(original)) fail('validate', original, 'EEXIST');
    for (const previous of paths) {
      if (inside(previous, original) || inside(original, previous)) fail('validate', original, 'EINVAL');
    }
    const covered = run('validate', original, () => ctx.gate.covers(original));
    if (covered) fail('validate', original, covered.cause ?? 'EINVAL');
    paths.add(original);
    return { original, staged: join(ctx.staging, relative(ctx.root, original)), type: item.type, proof: item.proof };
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
  return entries;
}

function contents(ctx, directory) {
  return sorted(ctx.fs.readdirSync(directory)).map(name => join(directory, name));
}

function remaining(ctx) {
  try {
    const paths = contents(ctx, ctx.staging).flatMap(path => {
      if (!ctx.holders.some(holder => holder.path === path)) return [path];
      try { const held = contents(ctx, path); return held.length ? held : [path]; } catch { return [path]; }
    });
    return paths.length ? paths : [ctx.staging];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    try { return ctx.fs.lstatSync(ctx.staging) ? [ctx.staging] : []; }
    catch (statError) { return statError.code === 'ENOENT' ? [] : [ctx.staging]; }
  }
}

function describe(ctx, moved = [], entries = []) {
  return { moved, entries, leftovers: remaining(ctx), emptiedParents: [...ctx.removedParents] };
}

function clean(ctx) {
  for (const directory of [...[...ctx.holders].reverse(), ctx.folder]) {
    const removed = admitted(ctx, 'cleanup', directory.path, gate => gate.remove(directory.path, own(ctx, directory)));
    if (!removed && directory === ctx.folder) fail('cleanup', directory.path, 'ENOENT');
  }
}

function restore(ctx, entries, reports) {
  let cause;
  for (const entry of [...entries].reverse()) {
    let restored = false;
    let itemFailure;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (!optionalStat(entry.staged, ctx.fs, 'move')) break;
        checkParent(ctx, entry.original, 'move');
        restored = admitted(ctx, 'move', entry.original, gate => gate.move(entry.staged, entry.original, { kind: 'own', identity: entry.proof.identity }));
        break;
      } catch (error) { if (attempt === 1) { itemFailure = error; cause ??= error; } }
    }
    if (restored || itemFailure) reports.push({ original: entry.original, staged: entry.staged, action: restored ? 'restored' : 'kept',
      ...(itemFailure ? { reason: itemFailure.code } : {}) });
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

function removeParents(ctx, entries, directories) {
  const parents = new Set(entries.map(entry => dirname(entry.original)));
  for (const directory of directories.filter(directory => parents.has(resolve(directory.path)))) {
    const outcome = run('parents', directory.path, () => ctx.gate.remove(directory.path, { kind: 'location', identity: directory.identity }));
    if (outcome.ok) ctx.removedParents.add(resolve(directory.path));
    else if (outcome.cause) throw refused('parents', outcome);
  }
}

function dropEmptyHolders(ctx) {
  for (const holder of [...ctx.holders].reverse()) {
    try { ctx.gate.remove(holder.path, own(ctx, holder)); } catch {}
  }
}

function restoreResult(ctx, entries, cause, moved, outstanding = [], config = {}) {
  const reports = [];
  const restoreFailure = restore(ctx, entries, reports);
  if (restoreFailure) dropEmptyHolders(ctx);
  const cleanupFailure = restoreFailure ? undefined : cleanup(ctx);
  return result(restoreFailure ? 'partial' : 'restored', restoreFailure ?? cause ?? cleanupFailure,
    { ...describe(ctx, moved, reports), remaining: outstanding, ...config });
}

/** Set items aside, commit the config, then delete them; any failure before the commit puts every item back.
 * Every move and deletion goes through the gate with the item's proof, re-checked at the move and again at the deletion.
 * Acts only on a folder this call created; an existing folder refuses the call before anything moves. */
export function stageAndCommit({ configDir, items, replacements, directories = [], gate, commit = commitReplacements, fs = fsFacade }) {
  const ctx = context(configDir, fs, gate);
  let entries = [];
  let created = false;
  const moved = [];
  try {
    entries = plan(ctx, items, replacements, directories);
    if (optionalStat(ctx.staging, fs, 'staging')) fail('staging', ctx.staging, 'EEXIST');
    run('staging', ctx.staging, () => fs.mkdirSync(ctx.staging, { mode: 0o700 }));
    created = true;
    const device = run('staging', ctx.staging, () => own(ctx, ctx.folder)).identity.dev;
    for (const entry of entries) {
      const parent = dirname(entry.original);
      if (run('staging', parent, () => fs.lstatSync(parent)).dev !== device) fail('staging', parent, 'EXDEV');
    }
    for (const holder of sorted(new Set(entries.map(entry => dirname(entry.staged)).filter(holder => holder !== ctx.staging)))) {
      run('staging', holder, () => fs.mkdirSync(holder, { mode: 0o700 }));
      ctx.holders.push({ path: holder });
      run('staging', holder, () => own(ctx, ctx.holders[ctx.holders.length - 1]));
    }
    for (const entry of entries) {
      checkParent(ctx, entry.original, 'recheck');
      const outcome = run('move', entry.original, () => gate.move(entry.original, entry.staged, entry.proof));
      if (!outcome.ok) {
        const checked = outcome.code === 'unverified' || outcome.changed === 'files' ? 'verify'
          : ['absent', 'stale', 'unresolved'].includes(outcome.code) ? 'recheck' : 'move';
        throw { ...refused(checked, outcome), path: entry.original };
      }
      moved.push(entry.original);
    }
  } catch (error) {
    if (!created) return result(error.step === 'staging' || error.step === 'validate' ? 'refused' : 'restored', error);
    const restored = restoreResult(ctx, entries, error, moved);
    if (error.step === 'staging' && restored.outcome === 'restored') restored.outcome = 'refused';
    return restored;
  }
  let response;
  try {
    response = commit(replacements, { fs, gate });
  } catch (error) {
    return restoreResult(ctx, entries, failure('commit', ctx.staging, codeOf(error)), moved, strings(error?.remaining), configState(error));
  }
  if (!response?.committed) {
    let outstanding = strings(response?.remaining);
    if (response?.changed && !outstanding.length) outstanding = replacements.map(replacement => replacement.path);
    return restoreResult(ctx, entries,
      failure('commit', typeof response?.failure?.path === 'string' ? response.failure.path : ctx.staging, codeOf(response?.failure)), moved, [...new Set(outstanding)], configState(response));
  }
  const reports = [];
  try {
    for (const entry of entries) {
      admitted(ctx, 'purge', entry.staged, () => gate.remove(entry.staged, entry.proof));
      reports.push({ original: entry.original, staged: entry.staged, action: 'purged' });
    }
    removeParents(ctx, entries, directories);
    clean(ctx);
    return result('committed', undefined, { ...describe(ctx, moved, reports), ...configState(response) });
  } catch (error) { return result('committed', error, { ...describe(ctx, moved, reports), ...configState(response) }); }
}

function countFiles(directory, fs) {
  let files = 0;
  for (const name of fs.readdirSync(directory)) {
    const stat = fs.lstatSync(join(directory, name));
    files += stat.isDirectory() ? countFiles(join(directory, name), fs) : 1;
  }
  return files;
}

function observe(path, label, fs) {
  try {
    const stat = fs.lstatSync(path);
    const type = kind(stat);
    return { label: type === 'dir' ? `${label}/` : label, path, type,
      ...(type === 'link' ? { linkTarget: fs.readlinkSync(path) } : {}), ...(type === 'dir' ? { files: countFiles(path, fs) } : {}) };
  } catch (error) { return { label, path, type: 'unreadable', code: codeOf(error) }; }
}

/** List what a migration folder physically holds: entries by observed relative label, kind, file count and link target.
 * Reads only; no name or file inside the folder is treated as a record. `shaped` says only that every label is a location or location/name. */
export function inspectMigrationFolder(configDir, fs = fsFacade) {
  const path = join(resolve(configDir), directoryName);
  let stat;
  try { stat = fs.lstatSync(path); } catch (error) {
    return error.code === 'ENOENT' ? { path, state: 'absent' } : { path, state: 'unknown', code: codeOf(error) };
  }
  if (!stat.isDirectory()) {
    let linkTarget;
    try { if (stat.isSymbolicLink()) linkTarget = fs.readlinkSync(path); } catch {}
    return { path, state: 'not-directory', type: kind(stat), ...(linkTarget === undefined ? {} : { linkTarget }) };
  }
  let names;
  try { names = sorted(fs.readdirSync(path)); } catch (error) { return { path, state: 'unreadable', code: codeOf(error) }; }
  const entries = [];
  let shaped = true;
  for (const name of names) {
    const top = join(path, name);
    let held;
    try {
      if (locations.has(name) && fs.lstatSync(top).isDirectory()) held = sorted(fs.readdirSync(top));
    } catch (error) { entries.push({ label: name, path: top, type: 'unreadable', code: codeOf(error) }); continue; }
    if (!held) {
      const entry = observe(top, name, fs);
      if (!locations.has(name) || ['file', 'special'].includes(entry.type)) shaped = false;
      entries.push(entry);
      continue;
    }
    if (!held.length) entries.push({ label: `${name}/`, path: top, type: 'dir', files: 0 });
    for (const item of held) {
      const entry = observe(join(top, item), `${name}/${item}`, fs);
      if (entry.type === 'special') shaped = false;
      entries.push(entry);
    }
  }
  return { path, state: 'listed', entries, shaped };
}
