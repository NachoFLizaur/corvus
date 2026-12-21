import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fsFacade } from './fs-facade.mjs';
import { capture } from './ownership-gate.mjs';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const kinds = ['agent', 'command', 'skill'];
const codeOf = error => typeof error?.code === 'string' && /^E[A-Z0-9_]+$/.test(error.code) ? error.code : 'EIO';
const selectable = ['owned-link', 'owned-copy', 'differing'];
const typeOf = stat => stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other';
const entries = (path, fs) => fs.readdirSync(path, { withFileTypes: true }).map(entry => entry.name).sort();
const reject = (reason, path, code) => { throw { reason, path, ...(code ? { code } : {}) }; };

function readTree(root, fs, corpus = false, expected) {
  const tree = new Map();
  const visit = (directory, prefix) => {
    for (const name of entries(directory, fs)) {
      const path = join(directory, name);
      const key = prefix ? `${prefix}/${name}` : name;
      const stat = fs.lstatSync(path);
      const type = typeOf(stat);
      if (type === 'file') {
        const other = expected?.get(key);
        const bytes = !expected || (other?.type === 'file' && other.size === stat.size) ? fs.readFileSync(path) : null;
        tree.set(key, { type, size: stat.size, bytes });
      }
      else if (type === 'dir') {
        tree.set(key, { type });
        visit(path, key);
      } else {
        if (corpus) reject('corpus-invalid-entry', path);
        tree.set(key, { type });
      }
    }
  };
  visit(root, '');
  return tree;
}

function readCorpus(root, fs) {
  const inventory = new Map();
  let path = root;
  try {
    for (const kind of kinds) {
      path = join(root, kind);
      if (!fs.lstatSync(path).isDirectory()) reject('corpus-not-directory', path);
      const items = new Map();
      for (const name of entries(path, fs)) {
        if (kind !== 'skill' && !name.endsWith('.md')) continue;
        const itemPath = join(path, name);
        const stat = fs.lstatSync(itemPath);
        if (kind === 'skill') {
          if (!stat.isDirectory()) reject('corpus-invalid-entry', itemPath);
          items.set(name, { type: 'dir', tree: readTree(itemPath, fs, true) });
        } else {
          if (!stat.isFile()) reject('corpus-invalid-entry', itemPath);
          items.set(name, { type: 'file', size: stat.size, bytes: fs.readFileSync(itemPath) });
        }
      }
      inventory.set(kind, items);
    }
    return { status: 'readable', inventory };
  } catch (error) {
    return { status: 'unreadable', reason: error.reason ?? (error.code === 'ENOENT' ? 'corpus-missing' : 'corpus-unreadable'), path: error.path ?? path, ...(error.code ? { code: codeOf(error) } : {}) };
  }
}

function sameTree(actual, expected, subset = false) {
  return (subset || actual.size === expected.size) && [...actual].every(([path, item]) => {
    const other = expected.get(path);
    return other && item.type === other.type && (item.type === 'dir' ||
      (item.type === 'file' && item.size === other.size && item.bytes.equals(other.bytes)));
  });
}

function matches(path, stat, packaged, fs) {
  if (typeOf(stat) !== packaged.type) return false;
  if (packaged.type === 'file') return stat.size === packaged.size && fs.readFileSync(path).equals(packaged.bytes);
  return sameTree(readTree(path, fs, false, packaged.tree), packaged.tree);
}

function verifyLink(item, kind, locationLink, fs, linkPath = item.path) {
  item.linkTarget = fs.readlinkSync(linkPath);
  const resolved = resolve(dirname(item.path), item.linkTarget);
  const targetStat = fs.statSync(resolved);
  if (targetStat.isDirectory()) item.label += '/';
  if (locationLink || kind === 'skill') {
    if (!targetStat.isDirectory()) return { class: 'not-owned', reason: 'non-regular' };
  } else if (!targetStat.isFile()) return { class: 'not-owned', reason: 'non-regular' };
  const target = fs.realpathSync(resolved);
  const kindPath = locationLink ? target : dirname(target);
  if (basename(kindPath) !== kind || (!locationLink && basename(target) !== item.name)) {
    return { class: 'not-owned', reason: 'unexpected-link-target' };
  }
  if (!fs.lstatSync(kindPath).isDirectory()) return { class: 'not-owned', reason: 'unexpected-link-target' };
  const checkoutRoot = dirname(kindPath);
  const manifest = join(checkoutRoot, 'package.json');
  let verified = false;
  try {
    verified = fs.lstatSync(manifest).isFile() && JSON.parse(fs.readFileSync(manifest, 'utf8')).name === 'corvus-ai';
  } catch {}
  if (!verified) return { class: 'not-owned', reason: 'unverified-checkout' };
  return { class: 'owned-link', reason: 'corvus-link', checkoutRoot, target };
}

function hiddenItems(target, location, inventory, fs) {
  const hidden = [];
  const hiddenDetails = [];
  for (const name of entries(target, fs)) {
    const path = join(target, name);
    const stat = fs.lstatSync(path);
    const packaged = inventory.get(name);
    if (!packaged || !matches(path, stat, packaged, fs)) {
      const label = `${location}/${name}${stat.isDirectory() ? '/' : ''}`;
      hidden.push(label);
      hiddenDetails.push({ label, packaged: Boolean(packaged) });
    }
  }
  return { hidden, hiddenDetails };
}

function classify(item, stat, kind, corpus, fs, locationLink = false) {
  if (corpus.status !== 'readable') return { class: 'not-owned', reason: corpus.reason };
  try {
    if (stat.isSymbolicLink()) {
      if (!locationLink && !corpus.inventory.get(kind).has(item.name)) return { class: 'not-owned', reason: 'name-not-packaged' };
      const result = verifyLink(item, kind, locationLink, fs);
      if (result.class === 'owned-link' && locationLink) {
        Object.assign(item, hiddenItems(result.target, item.location, corpus.inventory.get(kind), fs));
      }
      const { target, ...classification } = result;
      return { ...classification, ...(target ? { resolvedTarget: target } : {}) };
    }
    if ((kind === 'skill' && !stat.isDirectory()) || (kind !== 'skill' && !stat.isFile())) {
      return { class: 'not-owned', reason: 'non-regular' };
    }
    if (kind !== 'skill' && !item.name.endsWith('.md')) return { class: 'not-owned', reason: 'unsupported-entry' };
    const packaged = corpus.inventory.get(kind).get(item.name);
    if (!packaged) return { class: 'not-owned', reason: 'name-not-packaged' };
    if (packaged.type === 'dir') {
      const tree = readTree(item.path, fs, false, packaged.tree);
      if (sameTree(tree, packaged.tree)) return { class: 'owned-copy', reason: 'identical-copy' };
      if (sameTree(tree, packaged.tree, true)) return { class: 'differing', reason: 'incomplete-copy' };
      return { class: 'differing', reason: 'content-differs' };
    }
    return matches(item.path, stat, packaged, fs)
      ? { class: 'owned-copy', reason: 'identical-copy' }
      : { class: 'differing', reason: 'content-differs' };
  } catch (error) {
    return { class: 'not-owned', reason: stat.isSymbolicLink() && error.code === 'ENOENT' ? 'dangling-link' : 'unreadable', code: codeOf(error) };
  }
}

function identify(path, fs) {
  try { return capture(path, { fs }); } catch { return null; }
}

function describe(path, root, location, name, stat) {
  const type = stat ? typeOf(stat) : 'unknown';
  return { path, label: relative(root, path).split(sep).join('/') + (type === 'dir' ? '/' : ''), location, name, type };
}

/** Return classifications from corpus bytes, checkout metadata and lstat snapshots read during this scan.
 * Unreadable evidence yields kept items; corpus failure disables ownership. Removable items and listed location directories carry the identity read here. */
export function scanManualInstall({ configDir, corpusRoot = packageRoot, fs = fsFacade }) {
  const corpus = readCorpus(resolve(corpusRoot), fs);
  const { inventory, ...corpusStatus } = corpus;
  const result = { root: null, rootStatus: 'unreadable', corpus: corpusStatus, items: [], mentions: [], locations: [] };
  try {
    const stat = fs.lstatSync(configDir);
    if ((!stat.isDirectory() && !stat.isSymbolicLink()) || (stat.isSymbolicLink() && !fs.statSync(configDir).isDirectory())) {
      return { ...result, reason: 'root-not-directory' };
    }
    result.root = fs.realpathSync(configDir);
    if (!fs.lstatSync(result.root).isDirectory()) return { ...result, reason: 'root-not-directory' };
    result.rootStatus = 'readable';
  } catch (error) {
    return { ...result, rootStatus: error.code === 'ENOENT' ? 'absent' : 'unreadable', reason: error.code === 'ENOENT' ? 'root-absent' : 'root-unreadable', code: codeOf(error) };
  }
  for (const kind of kinds) {
    for (const location of [kind, `${kind}s`]) {
      const path = join(result.root, location);
      let stat;
      try { stat = fs.lstatSync(path); } catch (error) {
        if (error.code !== 'ENOENT') {
          const item = { ...describe(path, result.root, location, location), class: 'not-owned', reason: 'unreadable', code: codeOf(error) };
          result.items.push(item);
          result.locations.push({ label: item.label, type: item.type, class: item.class, reason: item.reason });
        }
        continue;
      }
      if (!stat.isDirectory()) {
        const item = describe(path, result.root, location, location, stat);
        Object.assign(item, stat.isSymbolicLink() ? classify(item, stat, kind, corpus, fs, true) : { class: 'not-owned', reason: corpus.reason ?? 'non-regular' });
        result.items.push(item);
        result.locations.push({ label: item.label, type: item.type, class: item.class, reason: item.reason });
        continue;
      }
      let names;
      try { names = entries(path, fs); } catch (error) {
        const item = { ...describe(path, result.root, location, location, stat), class: 'not-owned', reason: 'unreadable', code: codeOf(error) };
        result.items.push(item);
        result.locations.push({ label: item.label, type: item.type, class: item.class, reason: item.reason });
        continue;
      }
      result.locations.push({ label: `${location}/`, type: 'dir', class: 'container', path, identity: identify(path, fs) });
      for (const name of names) {
        const itemPath = join(path, name);
        const packaged = inventory?.get(kind);
        const nameEvidence = packaged?.has(name) ? { packagedName: name } : {};
        let itemStat;
        try { itemStat = fs.lstatSync(itemPath); } catch (error) {
          result.items.push({ ...describe(itemPath, result.root, location, name), ...nameEvidence, class: 'not-owned', reason: 'unreadable', code: codeOf(error) });
          continue;
        }
        const item = { ...describe(itemPath, result.root, location, name, itemStat), ...nameEvidence };
        if (kind === 'skill' && (itemStat.isFile() || itemStat.isSymbolicLink()) && name.endsWith('.md') && packaged?.has(name.slice(0, -3))) item.packagedName = name.slice(0, -3);
        Object.assign(item, kind !== 'skill' && !name.endsWith('.md')
          ? { class: 'not-owned', reason: corpus.reason ?? 'unsupported-entry' }
          : classify(item, itemStat, kind, corpus, fs));
        result.items.push(item);
      }
    }
  }
  for (const item of result.items.filter(item => selectable.includes(item.class))) {
    try { item.identity = capture(item.path, { fs, files: true }); } catch (error) {
      Object.assign(item, { class: 'not-owned', reason: 'unreadable', code: codeOf(error) });
    }
  }
  const path = join(result.root, 'AGENTS.md');
  try {
    const stat = fs.lstatSync(path);
    if (stat.isFile() || stat.isSymbolicLink()) result.mentions.push({ ...describe(path, result.root, '', 'AGENTS.md', stat), class: 'mention', reason: 'agents-document' });
  } catch (error) {
    if (error.code !== 'ENOENT') result.mentions.push({ ...describe(path, result.root, '', 'AGENTS.md'), class: 'mention', reason: 'unreadable', code: codeOf(error) });
  }
  return result;
}

/** Return owned items from a readable scan, including differing items only for explicit consent. */
export function selectManualInstallItems(scan, { differing = false } = {}) {
  if (scan.corpus.status !== 'readable' || scan.rootStatus !== 'readable') return [];
  return scan.items.filter(item => item.class === 'owned-link' || item.class === 'owned-copy' || (differing === true && item.class === 'differing'));
}

export function retainedManualInstallItems(scan, consent = {}) {
  const selected = new Set(selectManualInstallItems(scan, consent));
  return [...scan.items.filter(item => !selected.has(item)), ...scan.mentions];
}

/** Return ownership from packaged bytes or bounded checkout metadata; unreadable evidence returns false.
 * The item is read where it currently lies; separately consented differing items return true. */
export function verifyManualInstallItem(item, stagedPath, { corpusRoot = packageRoot, fs = fsFacade } = {}) {
  if (item.class === 'differing') return true;
  try {
    const stat = fs.lstatSync(stagedPath);
    const kind = kinds.find(kind => item.location === kind || item.location === `${kind}s`);
    if (!kind) return false;
    if (item.class === 'owned-link') {
      if (!stat.isSymbolicLink()) return false;
      const observed = { ...item };
      const proof = verifyLink(observed, kind, item.label === item.location || item.label === `${item.location}/`, fs, stagedPath);
      return proof.class === 'owned-link' && proof.checkoutRoot === item.checkoutRoot &&
        proof.target === item.resolvedTarget && observed.linkTarget === item.linkTarget;
    }
    if (item.class !== 'owned-copy') return false;
    const corpus = readCorpus(resolve(corpusRoot), fs);
    const packaged = corpus.inventory?.get(kind)?.get(item.name);
    return Boolean(packaged && matches(stagedPath, stat, packaged, fs));
  } catch { return false; }
}

/** Return the ownership proof a scanned item can offer: packaged bytes, a verified link, or the separately confirmed file list.
 * The verifier re-reads the item at the path it is given; an item with no removable class has no proof. */
export function proveManualInstallItem(item, options) {
  const verify = path => verifyManualInstallItem(item, path, options);
  return item.class === 'owned-copy' ? { kind: 'corpus', identity: item.identity, verify }
    : item.class === 'owned-link' ? { kind: 'link', identity: item.identity, verify }
      : item.class === 'differing' ? { kind: 'consent', identity: item.identity } : undefined;
}

/** Compare found entries, each `{ label, path }`, with the packaged item of the same location and name; reads only.
 * Returns one of identical, partial (a directory whose every file is a packaged one), differs, not-packaged, unreadable or unverifiable per entry. */
export function comparePackagedItems(found, { corpusRoot = packageRoot, fs = fsFacade } = {}) {
  const corpus = readCorpus(resolve(corpusRoot), fs);
  return found.map(({ label, path }) => {
    const [location, name, ...deeper] = label.replace(/\/$/, '').split('/');
    const kind = kinds.find(kind => location === kind || location === `${kind}s`);
    if (!kind || !name || deeper.length) return 'not-packaged';
    if (corpus.status !== 'readable') return 'unverifiable';
    const packaged = corpus.inventory.get(kind).get(name);
    if (!packaged) return 'not-packaged';
    try {
      const stat = fs.lstatSync(path);
      if (typeOf(stat) !== packaged.type) return 'differs';
      if (packaged.type === 'file') return matches(path, stat, packaged, fs) ? 'identical' : 'differs';
      const tree = readTree(path, fs, false, packaged.tree);
      return sameTree(tree, packaged.tree) ? 'identical' : sameTree(tree, packaged.tree, true) ? 'partial' : 'differs';
    } catch { return 'unreadable'; }
  });
}
