import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fsFacade } from './fs-facade.mjs';

const packageName = 'corvus-ai';
const token = /\{(?:env|file):[^}]*\}/;
const proofs = {
  own: () => true,
  corpus: (proof, type) => type !== 'link' && typeof proof.verify === 'function',
  link: (proof, type) => type === 'link' && typeof proof.verify === 'function',
  consent: (proof, type) => type !== 'dir' || Array.isArray(proof.identity.files),
  document: (proof, type) => type === 'file' && Buffer.isBuffer(proof.bytes),
  location: (proof, type) => type === 'dir',
  rollback: (proof, type) => type === 'dir' || (type === 'file' && Buffer.isBuffer(proof.bytes)),
};
const movable = ['own', 'corpus', 'link', 'consent'];
const removable = [...movable, 'location', 'rollback'];
const codeOf = error => typeof error?.code === 'string' && /^E[A-Z0-9_]+$/.test(error.code) ? error.code : 'EIO';
const refuse = (code, path, detail = {}) => ({ ok: false, code, path, ...detail });
const gone = (path, code) => refuse(code === 'ENOENT' ? 'absent' : 'unresolved', path, { cause: code });
const typeOf = stat => stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other';
const idOf = stat => `${stat.dev}:${stat.ino}`;
const within = name => name !== '' && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name);
const sameObject = (seen, now) => ['type', 'dev', 'ino'].every(key => seen[key] === now[key]);
const same = (seen, now) => sameObject(seen, now) && (now.type === 'dir' || ['size', 'mtimeMs', 'target'].every(key => seen[key] === now[key]));
const sameFiles = (seen, now) => Array.isArray(seen) && seen.length === now.length && seen.every((file, index) =>
  ['path', 'type', 'ino', 'size', 'mtimeMs'].every(key => file?.[key] === now[index][key]));

function proven(proof) {
  const identity = proof?.identity;
  return typeof proof?.kind === 'string' && Object.hasOwn(proofs, proof.kind) && ['file', 'dir', 'link'].includes(identity?.type) &&
    Number.isFinite(identity.dev) && Number.isFinite(identity.ino) && proofs[proof.kind](proof, identity.type);
}

function list(root, fs, prefix = '', files = []) {
  for (const name of fs.readdirSync(join(root, prefix)).sort()) {
    const path = join(prefix, name);
    const stat = fs.lstatSync(join(root, path));
    const type = typeOf(stat);
    files.push(type === 'dir' ? { path, type, ino: stat.ino } : { path, type, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs });
    if (type === 'dir') list(root, fs, path, files);
  }
  return files;
}

/** Read what a proof records about a path: type, device, inode, size, mtime, a link's target
 * and, with files, every entry below a directory. The final link is not followed. */
export function capture(path, { fs = fsFacade, files = false } = {}) {
  const stat = fs.lstatSync(path);
  const type = typeOf(stat);
  return { type, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs,
    ...(type === 'link' ? { target: fs.readlinkSync(path) } : {}),
    ...(type === 'dir' && files ? { files: list(path, fs) } : {}) };
}

function trace(path, fs, follow = true) {
  if (typeof path !== 'string' || !isAbsolute(path)) return { code: 'EINVAL' };
  const hops = [];
  const pending = path.slice(parse(path).root.length).split(sep).filter(Boolean);
  let current = parse(path).root;
  let ids = [];
  for (let budget = 64; pending.length;) {
    const name = pending.shift();
    if (name === '.') continue;
    if (name === '..') {
      ids.pop();
      current = dirname(current);
      continue;
    }
    const next = join(current, name);
    let stat;
    try { stat = fs.lstatSync(next); } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return { code: codeOf(error) };
      if (pending.includes('..')) return { code: 'ENOENT' };
      return { path: join(next, ...pending.filter(part => part !== '.')), ids, hops, missing: true, base: current };
    }
    if (stat.isSymbolicLink() && (follow || pending.length)) {
      if (--budget < 0) return { code: 'ELOOP' };
      hops.push({ path: next, ids: [...ids, idOf(stat)] });
      let target;
      try { target = fs.readlinkSync(next); } catch (error) { return { code: codeOf(error) }; }
      const { root } = parse(target);
      if (root) {
        current = root;
        ids = [];
      }
      pending.unshift(...target.slice(root.length).split(sep).filter(Boolean));
      continue;
    }
    current = next;
    ids.push(idOf(stat));
  }
  return { path: current, ids, hops, missing: false };
}

function lineage(node, self) {
  const { root } = parse(node.path);
  const parts = node.path.slice(root.length).split(sep).filter(Boolean);
  const directories = [];
  for (let depth = parts.length - (self ? 0 : 1); depth >= 0; depth--) {
    directories.push({ path: join(root, ...parts.slice(0, depth)), ids: node.ids.slice(0, depth), missing: depth > node.ids.length });
  }
  return directories;
}

function relation(candidate, member) {
  const tail = relative(member.path, candidate.path);
  if (tail === '') return 'equal';
  if (within(tail)) return 'inside';
  if (within(relative(candidate.path, member.path))) return 'contains';
  const own = candidate.missing ? undefined : candidate.ids[candidate.ids.length - 1];
  const theirs = member.missing ? undefined : member.ids[member.ids.length - 1];
  if (theirs && candidate.ids.includes(theirs)) return own === theirs ? 'equal' : 'inside';
  if (own && member.ids.includes(own)) return 'contains';
}

function locate(spec, from, home, env) {
  if (typeof spec !== 'string') return { doubt: 'unresolvable' };
  if (token.test(spec)) {
    const plain = spec.replace(/\{env:([^}]*)\}/g, (text, name) => typeof env?.[name.trim()] === 'string' ? env[name.trim()] : text);
    return { doubt: 'token', path: token.test(plain) ? undefined : locate(plain, from, home, env).path };
  }
  const url = /^file:/i.test(spec);
  if (url && spec.slice(5, 7) === '//') {
    try { return { path: fileURLToPath(spec) }; } catch { return { doubt: 'unresolvable' }; }
  }
  const target = url ? spec.slice(5) : spec;
  if (!url && !/^(?:[.~/\\]|[a-zA-Z]:)/.test(target)) return {};
  if (isAbsolute(target)) return { path: target };
  const tilde = /^~(?:[/\\]|$)/.test(target);
  const base = tilde ? home : typeof from === 'string' ? dirname(from) : undefined;
  if (typeof base !== 'string' || !isAbsolute(base) || (!tilde && /^~|^[a-zA-Z]:|\\/.test(target))) return { doubt: 'unresolvable' };
  return { path: `${base}${sep}${tilde ? target.slice(1) : target}` };
}

function namesPackage(directory, fs) {
  let text;
  try { text = fs.readFileSync(join(directory, 'package.json'), 'utf8'); } catch (error) {
    return !['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code);
  }
  try { return JSON.parse(text)?.name === packageName; } catch { return /"name"\s*:\s*"corvus-ai"/.test(text); }
}

/** Build the run's protected set once. The returned remove, move and overwrite are the only way to delete, rename or rewrite;
 * each needs a proof that is re-checked at the call, and covers answers for printed delete commands. A refusal is { ok: false, code, path }
 * and touches nothing. Codes: no-proof, wrong-kind, unresolved, absent, protected, doubt, stale, unverified, not-listed, not-empty, occupied. */
export function createOwnershipGate({ configDir, documents = [], plugins = [], uninspected = [], locations = [], plan = {}, home, env = {}, fs = fsFacade } = {}) {
  const members = [];
  const registry = [];
  const manifests = new Map();
  const interrupted = new Map();
  const doubts = uninspected.map(({ source, reason }) => ({ code: 'uninspected', source, ...(reason ? { reason } : {}) }));
  const protect = (type, node, origin) => {
    const member = { type, ...origin, path: node.path, ids: node.ids, missing: Boolean(node.missing) };
    members.push(member);
    return member;
  };
  const reach = (type, path, origin) => {
    const nodes = [...new Set([path, resolve(path)])].map(form => trace(form, fs));
    if (nodes.every(node => node.code) || nodes.some(node => node.code && node.code !== 'ENOENT')) {
      doubts.push({ code: 'unresolvable', ...origin });
      protect(type, { path: resolve(path), ids: [], missing: true }, origin);
    }
    return nodes.filter(node => !node.code).map(node => {
      for (const hop of node.hops) protect(type, hop, origin);
      return { node, member: protect(type, node, origin) };
    });
  };
  const packaged = directory => {
    if (!manifests.has(directory)) manifests.set(directory, namesPackage(directory, fs));
    return manifests.get(directory);
  };

  for (const document of documents) {
    const named = [document.path, document.referent, ...(document.chain ?? [])].filter(path => typeof path === 'string');
    for (const path of new Set(named)) {
      for (const { node, member } of reach('document', path, { source: document.path })) {
        registry.push({ member, base: node.base, global: document.global === true });
      }
    }
  }
  for (const { spec, from } of plugins) {
    const found = locate(spec, from, home, env);
    if (found.doubt) doubts.push({ code: found.doubt, source: from, entry: spec });
    if (found.path) reach('plugin', found.path, { source: from, entry: spec });
  }
  if (configDir !== undefined) {
    const node = trace(configDir, fs);
    if (node.code) doubts.push({ code: 'unresolvable', source: configDir });
    else for (const directory of lineage(node, true)) if (packaged(directory.path)) protect('package-root', directory, { source: directory.path });
  }
  for (const link of plan.links ?? []) {
    const node = trace(link, fs);
    if (node.code) doubts.push({ code: 'unresolvable', source: link });
    else if (node.path !== trace(link, fs, false).path) protect('link-target', node, { source: link });
  }
  if (doubts.length) {
    for (const location of locations) {
      for (const node of [trace(location, fs), trace(location, fs, false)]) {
        protect('location', node.code ? { path: resolve(String(location)), ids: [], missing: true } : node, { source: location });
      }
    }
  }
  const planned = (plan.directories ?? []).map(directory => trace(directory, fs, false)).filter(node => !node.code);

  const guard = (path, node, own = false) => {
    for (const member of members) {
      const found = relation(node, member);
      if (!found || (own && found === 'inside')) continue;
      if (member.type === 'location') return refuse('doubt', path, { doubts });
      return refuse('protected', path, { member: member.type, relation: found, protected: member.path, source: member.source,
        ...(member.entry === undefined ? {} : { entry: member.entry }) });
    }
    if (own) return;
    const root = lineage(node, false).find(directory => packaged(directory.path));
    if (root) return refuse('protected', path, { member: 'package-root', relation: 'inside', protected: root.path, source: root.path });
  };
  const created = (path, node, proof) => {
    const fresh = registry.filter(document => document.global && document.member.missing);
    const listed = proof.identity.type === 'file'
      ? fresh.some(document => document.member.path === node.path)
      : fresh.some(document => within(relative(node.path, document.member.path)) && within(relative(document.base, node.path)));
    if (!listed) return refuse('not-listed', path);
  };
  const look = (path, files) => {
    try { return capture(path, { fs, files }); } catch (error) { return { code: codeOf(error) }; }
  };
  const check = (path, proof, returning) => {
    const { kind, identity } = proof;
    const deep = identity.type === 'dir' && (kind === 'corpus' || kind === 'consent');
    const now = look(path, deep);
    if (now.code) return gone(path, now.code);
    if (!(returning ? sameObject : same)(identity, now)) return refuse('stale', path, { changed: 'identity' });
    if (deep && identity.files && !sameFiles(identity.files, now.files)) return refuse('stale', path, { changed: 'files' });
    if (kind === 'rollback' && now.type === 'file') {
      try { if (!fs.readFileSync(path).equals(proof.bytes)) return refuse('stale', path, { changed: 'bytes' }); } catch (error) { return gone(path, codeOf(error)); }
    }
    if (kind === 'corpus' || kind === 'link') {
      let verified;
      try { verified = proof.verify(path); } catch (error) { return refuse('unverified', path, { cause: codeOf(error) }); }
      if (verified !== true) return refuse('unverified', path);
      const after = look(path, deep);
      if (after.code || !same(now, after) || (deep && !sameFiles(now.files, after.files))) return refuse('stale', path, { changed: 'files' });
    }
    return { ok: true, now };
  };
  const admit = (path, proof, kinds, returning = false) => {
    if (!proven(proof)) return refuse('no-proof', path);
    if (!kinds.includes(proof.kind)) return refuse('wrong-kind', path, { kind: proof.kind });
    const node = trace(path, fs, false);
    if (node.code) return refuse('unresolved', path, { cause: node.code });
    if (node.missing) return refuse('absent', path);
    if (proof.kind === 'location' && !planned.some(directory => directory.path === node.path)) return refuse('not-listed', path);
    return (proof.kind === 'rollback' ? created(path, node, proof) : guard(path, node, proof.kind === 'own')) ?? check(path, proof, returning);
  };
  const partial = (current, { from, to }) => {
    let shared = 0;
    while (shared < current.length && shared < to.length && current[shared] === to[shared]) shared++;
    return current.subarray(shared).equals(from.subarray(shared));
  };
  const state = (proof, stat, current, next) => {
    if (!stat.isFile() || stat.dev !== proof.identity.dev || stat.ino !== proof.identity.ino) return 'stale';
    if (current.equals(next)) return 'written';
    const began = interrupted.get(idOf(stat));
    return current.equals(proof.bytes) || (began?.to.equals(proof.bytes) && partial(current, began)) ? 'held' : 'stale';
  };
  const inspected = (path, node, proof, next) => {
    if (node.missing) return refuse('absent', path);
    if (!registry.some(document => document.global && relation(node, document.member) === 'equal')) return refuse('not-listed', path);
    try {
      const found = state(proof, fs.statSync(path), fs.readFileSync(path), next);
      return found === 'stale' ? refuse('stale', path, { changed: 'bytes' }) : found === 'written' ? { ok: true, unchanged: true } : undefined;
    } catch (error) { return gone(path, codeOf(error)); }
  };

  const covers = path => {
    const node = trace(path, fs, false);
    return node.code ? refuse('unresolved', path, { cause: node.code }) : guard(path, node) ?? null;
  };

  const remove = (path, proof) => {
    const admitted = admit(path, proof, removable);
    if (!admitted.ok) return admitted;
    const { now } = admitted;
    if (now.type !== 'dir') {
      fs.unlinkSync(path);
      return { ok: true };
    }
    if (!now.files) {
      try { if (fs.readdirSync(path).length) return refuse('not-empty', path); } catch (error) { return gone(path, codeOf(error)); }
    }
    const open = [];
    for (const file of now.files ?? []) {
      while (open.length && !within(relative(open[open.length - 1], file.path))) fs.rmdirSync(join(path, open.pop()));
      if (file.type === 'dir') open.push(file.path);
      else fs.unlinkSync(join(path, file.path));
    }
    while (open.length) fs.rmdirSync(join(path, open.pop()));
    fs.rmdirSync(path);
    return { ok: true };
  };

  const move = (from, to, proof) => {
    if (!proven(proof)) return refuse('no-proof', from);
    const target = trace(to, fs, false);
    if (target.code) return refuse('unresolved', to, { cause: target.code });
    const blocked = target.missing ? guard(to, target, proof.kind === 'own') : refuse('occupied', to);
    if (blocked) return blocked;
    const admitted = admit(from, proof, movable, proof.kind === 'own');
    if (!admitted.ok) return admitted;
    fs.renameSync(from, to);
    return { ok: true };
  };

  const overwrite = (path, bytes, proof) => {
    if (!Buffer.isBuffer(bytes)) throw new TypeError('bytes must be a Buffer');
    if (!proven(proof)) return refuse('no-proof', path);
    if (proof.kind !== 'document') return refuse('wrong-kind', path, { kind: proof.kind });
    const node = trace(path, fs);
    if (node.code) return refuse('unresolved', path, { cause: node.code });
    const early = inspected(path, node, proof, bytes);
    if (early) return early;
    const fd = fs.openSync(path, 'r+');
    let found;
    try {
      const stat = fs.fstatSync(fd);
      const current = fs.readFileSync(fd);
      found = state(proof, stat, current, bytes);
      if (found === 'held') {
        interrupted.set(idOf(stat), { from: current, to: bytes });
        for (let offset = 0; offset < bytes.length;) {
          const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
          if (written <= 0) throw Object.assign(new Error('write made no progress'), { code: 'EIO' });
          offset += written;
        }
        fs.ftruncateSync(fd, bytes.length);
        fs.fsyncSync(fd);
        interrupted.delete(idOf(stat));
      }
    } catch (error) {
      try { fs.closeSync(fd); } catch {}
      throw error;
    }
    fs.closeSync(fd);
    return found === 'stale' ? refuse('stale', path, { changed: 'bytes' }) : { ok: true, ...(found === 'written' ? { unchanged: true } : {}) };
  };

  return Object.freeze({ doubts: Object.freeze(doubts), covers, remove, move, overwrite });
}
