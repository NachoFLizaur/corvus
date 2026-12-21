import { join } from 'node:path';
import jsonc from 'jsonc-parser';
import { fsFacade } from './fs-facade.mjs';

const codeOf = error => typeof error?.code === 'string' && /^E[A-Z0-9_]+$/.test(error.code) ? error.code : 'EIO';
const fail = (step, code) => { throw { step, code }; };
const properties = (node, key) => node?.type === 'object' ? node.children.filter(property => property.children[0].value === key) : [];
const run = (step, action) => {
  try { return action(); } catch (error) { throw error?.step ? error : { step, code: codeOf(error) }; }
};

function lstat(path, fs) {
  try { return fs.lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function parse(bytes) {
  const text = bytes.toString('utf8');
  if (!bytes.equals(Buffer.from(text))) fail('parse', 'EILSEQ');
  const errors = [];
  const root = jsonc.parseTree(text, errors, { disallowComments: true });
  if (errors.length || root?.type !== 'object') fail('parse', 'EINVAL');
  return { text, root };
}

function dependencyLines({ text, root }) {
  return properties(root, 'dependencies').flatMap(property => properties(property.children[1], 'corvus-ai'))
    .map(property => text.slice(0, property.offset).split(/\r\n|\r|\n/).length);
}

/** Describe a package path without changing it: null when absent, a link with its unfollowed target,
 * or a directory whose own package.json names corvus-ai; anything else throws. */
export function inspectPackage(path, { fs = fsFacade } = {}) {
  const entry = lstat(path, fs);
  if (!entry) return null;
  if (entry.isSymbolicLink()) return { kind: 'link', target: run('readlink', () => fs.readlinkSync(path)) };
  if (!entry.isDirectory()) fail('classify-package', 'ENOTDIR');
  const own = join(path, 'package.json');
  if (!lstat(own, fs)?.isFile()) fail('classify-package-manifest', 'EINVAL');
  if (jsonc.getNodeValue(parse(run('read', () => fs.readFileSync(own))).root).name !== 'corvus-ai') fail('package-name', 'EINVAL');
  return { kind: 'package' };
}

/** List what a package location holds without changing it: the corvus-ai dependency lines of a
 * manifest that was read and parsed, the package entry, and every inspection that failed. */
export function inspectPackageLocation(root, { fs = fsFacade } = {}) {
  const items = [];
  const inspect = (path, kind, scan) => {
    try { scan(); } catch (error) { items.push({ path, kind, failure: error?.step ? error : { step: 'lstat', code: codeOf(error) } }); }
  };
  let rootStat;
  inspect(root, 'location', () => {
    rootStat = lstat(root, fs);
    if (rootStat && !rootStat.isDirectory()) fail('classify-root', 'ENOTDIR');
  });
  if (!rootStat?.isDirectory()) return items;
  const manifest = join(root, 'package.json');
  inspect(manifest, 'manifest', () => {
    const stat = lstat(manifest, fs);
    if (!stat) return;
    if (!stat.isFile()) fail('classify-manifest', 'EINVAL');
    const lines = dependencyLines(parse(run('read', () => fs.readFileSync(manifest))));
    if (lines.length) items.push({ path: manifest, kind: 'manifest', lines });
  });
  const modules = join(root, 'node_modules');
  inspect(modules, 'modules', () => {
    const stat = lstat(modules, fs);
    if (!stat) return;
    if (!stat.isDirectory()) fail('classify-node-modules', 'ENOTDIR');
    const path = join(modules, 'corvus-ai');
    inspect(path, 'package', () => {
      const found = inspectPackage(path, { fs });
      if (found) items.push({ path, ...found });
    });
  });
  return items;
}
