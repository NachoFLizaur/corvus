import { dirname, isAbsolute, join, resolve } from 'node:path';

const names = ['opencode.json', 'opencode.jsonc'];
const present = value => typeof value === 'string' && value.length > 0;

/** Resolve the host's config locations; config paths from a relative home use the supplied absolute cwd.
 * An empty OPENCODE_CONFIG_DIR still wins, as the host's nullish fallback does; projectDiscoveryDisabledBy
 * names the variable that turns project config discovery off, read as the host reads it. */
export function resolveConfigLocations({ env = {}, home, cwd }) {
  if (typeof home !== 'string' || !isAbsolute(cwd)) throw new TypeError('home must be a string and cwd must be absolute');
  const override = env.OPENCODE_CONFIG_DIR;
  const source = override !== undefined && override !== null ? 'OPENCODE_CONFIG_DIR'
    : present(env.XDG_CONFIG_HOME) ? 'XDG_CONFIG_HOME' : 'home';
  const directory = source === 'OPENCODE_CONFIG_DIR' ? override
    : join(source === 'XDG_CONFIG_HOME' ? env.XDG_CONFIG_HOME : join(home, '.config'), 'opencode');
  const globalFiles = names.map(name => resolve(cwd, directory, name));
  const ancestors = [];
  for (let current = resolve(cwd);; current = dirname(current)) {
    ancestors.unshift(current);
    if (dirname(current) === current) break;
  }
  const globalCwd = resolve(cwd) === resolve(cwd, directory);
  const candidateRoots = globalCwd ? [join(cwd, '.opencode')]
    : [...ancestors, ...ancestors.map(ancestor => join(ancestor, '.opencode'))];
  const otherFiles = candidateRoots.flatMap(directory => names.map(name => join(directory, name)))
    .filter(file => !globalFiles.includes(file));
  const projectFlag = ['OPENCODE_CONFIG_PROJECT_DISABLE', 'OPENCODE_DISABLE_PROJECT_CONFIG'].find(name => env[name] !== undefined && env[name] !== null);
  const projectValue = projectFlag === undefined ? undefined : env[projectFlag];
  const cache = env.XDG_CACHE_HOME;
  const cacheHome = present(cache) ? cache : join(home, '.cache');
  const relativeSources = [...new Set([
    ...(!isAbsolute(directory) ? [source === 'home' ? 'HOME' : source] : []),
    ...(!isAbsolute(cacheHome) ? [present(cache) ? 'XDG_CACHE_HOME' : 'HOME'] : []),
  ])];
  return {
    directory, absoluteDirectory: resolve(cwd, directory), source,
    emptyOverride: source === 'OPENCODE_CONFIG_DIR' && directory === '',
    globalFiles, otherFiles,
    discoveryQualifications: globalCwd ? [{ code: 'version-dependent-project-discovery' }] : [],
    projectDiscoveryDisabledBy: projectValue === '1' || (typeof projectValue === 'string' && projectValue.toLowerCase() === 'true') ? projectFlag : null,
    cacheHome, relativeSources,
    uninspectedSources: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT'].filter(name => present(env[name])),
  };
}
