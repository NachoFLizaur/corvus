import { dirname, isAbsolute, join, resolve } from 'node:path';

const names = ['opencode.json', 'opencode.jsonc'];
const present = value => typeof value === 'string' && value.length > 0;

/** Resolve the host's global config directory and files; a relative directory resolves against the supplied absolute cwd.
 * An empty OPENCODE_CONFIG_DIR still wins, as the host's nullish fallback does; otherFiles are the project config
 * names in cwd, each ancestor and their .opencode folders, nearest first. */
export function resolveConfigLocations({ env = {}, home, cwd }) {
  if (typeof home !== 'string' || !isAbsolute(cwd)) throw new TypeError('home must be a string and cwd must be absolute');
  const override = env.OPENCODE_CONFIG_DIR;
  const source = override !== undefined && override !== null ? 'OPENCODE_CONFIG_DIR'
    : present(env.XDG_CONFIG_HOME) ? 'XDG_CONFIG_HOME' : 'home';
  const directory = source === 'OPENCODE_CONFIG_DIR' ? override
    : join(source === 'XDG_CONFIG_HOME' ? env.XDG_CONFIG_HOME : join(home, '.config'), 'opencode');
  const otherFiles = [];
  for (let current = resolve(cwd);; current = dirname(current)) {
    for (const folder of [current, join(current, '.opencode')]) otherFiles.push(...names.map(name => join(folder, name)));
    if (dirname(current) === current) break;
  }
  return {
    directory, absoluteDirectory: resolve(cwd, directory), source,
    emptyOverride: source === 'OPENCODE_CONFIG_DIR' && directory === '',
    globalFiles: names.map(name => resolve(cwd, directory, name)), otherFiles,
    uninspectedSources: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT'].filter(name => present(env[name])),
  };
}
