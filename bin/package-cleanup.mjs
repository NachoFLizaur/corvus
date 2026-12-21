import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import jsonc from 'jsonc-parser';
import { fsFacade } from './fs-facade.mjs';
import { commitReplacements } from './config-commit.mjs';

const codeOf = error => typeof error?.code === 'string' && /^E[A-Z0-9_]+$/.test(error.code) ? error.code : 'EIO';
const fail = (step, code) => { throw { step, code }; };
const end = node => node.offset + node.length;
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
  return { text, root, value: jsonc.getNodeValue(root) };
}

function manifestReplacement(path, fs) {
  const expected = run('read', () => fs.readFileSync(path));
  const source = parse(expected);
  const dependencies = properties(source.root, 'dependencies');
  if (dependencies.length > 1) fail('verify', 'EINVAL');
  const parent = dependencies[0]?.children[1];
  const owned = properties(parent, 'corvus-ai');
  if (!owned.length) return null;
  if (owned.length > 1) fail('verify', 'EINVAL');
  const node = owned[0];
  const siblings = parent.children;
  const index = siblings.indexOf(node);
  const scanner = jsonc.createScanner(source.text, false);
  const commas = [];
  while (scanner.scan() !== jsonc.SyntaxKind.EOF) {
    if (scanner.getToken() === jsonc.SyntaxKind.CommaToken) commas.push(scanner.getTokenOffset());
  }
  const after = commas.find(offset => offset >= end(node) && offset < (siblings[index + 1]?.offset ?? end(parent) - 1));
  const before = index ? commas.find(offset => offset >= end(siblings[index - 1]) && offset < node.offset) : undefined;
  const comma = after ?? before;
  const cuts = [{ offset: node.offset, length: node.length }, ...(comma === undefined ? [] : [{ offset: comma, length: 1 }])];
  const nextText = cuts.sort((a, b) => b.offset - a.offset).reduce((text, cut) => text.slice(0, cut.offset) + text.slice(cut.offset + cut.length), source.text);
  const next = Buffer.from(nextText);
  const checked = parse(next);
  const wanted = jsonc.getNodeValue(source.root);
  delete wanted.dependencies['corvus-ai'];
  if (!isDeepStrictEqual(checked.value, wanted)) fail('verify', 'EINVAL');
  return { path, expected, next };
}

/** Return the inspected package action or null for an absent path; ownership failures throw. */
export function inspectPackage(path, { fs = fsFacade } = {}) {
  const entry = lstat(path, fs);
  if (!entry) return null;
  if (entry.isSymbolicLink()) return 'unlink-package';
  if (!entry.isDirectory()) fail('classify-package', 'ENOTDIR');
  const own = join(path, 'package.json');
  if (!lstat(own, fs)?.isFile()) fail('classify-package-manifest', 'EINVAL');
  if (parse(run('read', () => fs.readFileSync(own))).value.name !== 'corvus-ai') fail('package-name', 'EINVAL');
  return 'remove-package';
}

function inspectRoot(root, fs) {
  const items = [];
  const inspect = (path, action, scan) => {
    try { scan(); } catch (error) { items.push({ path, action, failure: error?.step ? error : { step: 'lstat', code: codeOf(error) } }); }
  };
  let rootStat;
  inspect(root, 'inspect-root', () => {
    rootStat = lstat(root, fs);
    if (rootStat && !rootStat.isDirectory()) fail('classify-root', 'ENOTDIR');
  });
  if (!rootStat?.isDirectory()) return items;
  const manifest = join(root, 'package.json');
  inspect(manifest, 'remove-dependency', () => {
    const stat = lstat(manifest, fs);
    if (!stat) return;
    if (!stat.isFile()) fail('classify-manifest', 'EINVAL');
    const replacement = manifestReplacement(manifest, fs);
    if (replacement) items.push({ path: manifest, action: 'remove-dependency', replacement });
  });
  const modules = join(root, 'node_modules');
  inspect(modules, 'inspect-node-modules', () => {
    const stat = lstat(modules, fs);
    if (!stat) return;
    if (!stat.isDirectory()) fail('classify-node-modules', 'ENOTDIR');
    const path = join(modules, 'corvus-ai');
    inspect(path, 'remove-package', () => {
      const action = inspectPackage(path, { fs });
      if (action) items.push({ path, action });
    });
  });
  return items;
}

function removeTree(path, fs) {
  const stat = run('lstat', () => fs.lstatSync(path));
  if (stat.isSymbolicLink() || stat.isFile()) return run('unlink', () => fs.unlinkSync(path));
  if (!stat.isDirectory()) fail('classify-child', 'ENOTSUP');
  for (const entry of run('readdir', () => fs.readdirSync(path, { withFileTypes: true }))) {
    removeTree(join(path, entry.name), fs);
  }
  run('rmdir', () => fs.rmdirSync(path));
}

/** Return per-item cleanup outcomes or read-only previews for the supplied package roots. */
export function cleanupPackages(roots, { fs = fsFacade, dryRun = false } = {}) {
  const results = [];
  for (const root of new Set(roots)) {
    for (const item of inspectRoot(root, fs)) {
      const { path, action } = item;
      if (item.failure) {
        results.push({ path, action, failure: item.failure });
        continue;
      }
      try {
        if (!dryRun) {
          if (item.replacement) {
            const committed = commitReplacements([item.replacement], { fs });
            if (!committed.committed) throw { step: committed.failure.step, code: committed.failure.code };
          } else if (action === 'unlink-package') run('unlink', () => fs.unlinkSync(path));
          else removeTree(path, fs);
        }
        results.push({ path, action, ok: true });
      } catch (error) {
        results.push({ path, action, failure: error?.step ? error : { step: 'cleanup', code: codeOf(error) } });
      }
    }
  }
  return results;
}

/** Return package paths and dependency manifests present under a read-only root. */
export function packageLeftovers(root, { fs = fsFacade } = {}) {
  return inspectRoot(root, fs).map(({ path, action, failure }) => ({ path, action, ...(failure ? { failure } : { ok: true }) }));
}
