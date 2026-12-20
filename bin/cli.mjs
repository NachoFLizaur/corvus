#!/usr/bin/env node

// Corvus AI — Plugin Installer for OpenCode
// Usage: npx corvus-ai [--v2] [--global] [--force] [--uninstall] [--migrate] [--dry-run] [--help]

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Color helpers (disabled when stdout is not a terminal)
// ---------------------------------------------------------------------------
const isTTY = process.stdout.isTTY;
const RED = isTTY ? '\x1b[0;31m' : '';
const GREEN = isTTY ? '\x1b[0;32m' : '';
const YELLOW = isTTY ? '\x1b[0;33m' : '';
const BLUE = isTTY ? '\x1b[0;34m' : '';
const DIM = isTTY ? '\x1b[2m' : '';
const BOLD = isTTY ? '\x1b[1m' : '';
const RESET = isTTY ? '\x1b[0m' : '';

const info = (msg) => process.stdout.write(`${BLUE}[info]${RESET}  ${msg}\n`);
const ok = (msg) => process.stdout.write(`${GREEN}[ok]${RESET}    ${msg}\n`);
const warn = (msg) => process.stdout.write(`${YELLOW}[warn]${RESET}  ${msg}\n`);
const err = (msg) => process.stderr.write(`${RED}[error]${RESET} ${msg}\n`);

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const PLUGIN_ENTRY = 'corvus-ai@latest';

// Pin the "plugins" entry to this installer's version so they stay aligned,
// rather than following a moving dist-tag.
const OWN_VERSION = readOwnVersion();
const V2_PLUGIN_ENTRY = OWN_VERSION ? `corvus-ai@${OWN_VERSION}` : PLUGIN_ENTRY;

function readOwnVersion() {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    return typeof version === 'string' && version.length > 0 ? version : null;
  } catch {
    return null;
  }
}

const CORVUS_AGENTS = [
  'corvus.md',
  'code-explorer.md',
  'code-implementer.md',
  'code-quality.md',
  'task-planner.md',
  'requirements-analyst.md',
  'ux-dx-quality.md',
  'researcher.md',
];

const CORVUS_COMMANDS = [
  'git-commit.md',
  'summary.md',
  'readme.md',
  'cleanup-subagents.md',
];

const CORVUS_SKILLS = [
  'corvus-phase-0',
  'corvus-phase-1',
  'corvus-phase-2',
  'corvus-phase-4',
  'corvus-phase-5',
  'corvus-phase-6',
  'corvus-phase-7',
  'corvus-extras',
  'frontend-design',
];

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------
let globalInstall = false;
let force = false;
let uninstallMode = false;
let migrate = false;
let dryRun = false;

const args = process.argv.slice(2);

for (const arg of args) {
  switch (arg) {
    case '--global':
      globalInstall = true;
      break;
    case '--v2':
      break;
    case '--force':
      force = true;
      break;
    case '--uninstall':
      uninstallMode = true;
      break;
    case '--migrate':
      migrate = true;
      break;
    case '--dry-run':
      dryRun = true;
      break;
    case '--help':
    case '-h':
      printHelp();
      process.exit(0);
      break;
    default:
      err(`Unknown option: ${arg}`);
      err("Run 'npx corvus-ai --help' for usage.");
      process.exit(1);
  }
}

// Validate flag combinations
if (uninstallMode && migrate) {
  err('--uninstall and --migrate cannot be used together.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------
function printHelp() {
  process.stdout.write(`${BOLD}Corvus AI${RESET} ${DIM}— Plugin Installer for OpenCode${RESET}

${BOLD}Usage:${RESET} npx corvus-ai [options]

${BOLD}Options:${RESET}
  ${BOLD}(no flags)${RESET}     Install for OpenCode 2 (2.0.20 or later): pin corvus-ai to this
                 installer's version in the global "plugins" array under
                 $XDG_CONFIG_HOME/opencode (default ~/.config/opencode).
  ${BOLD}--v2${RESET}           Deprecated no-op; OpenCode 2 is the only supported host
  ${BOLD}--global${RESET}       No-op; the installer always targets the global config
  ${BOLD}--uninstall${RESET}    Remove corvus-ai from discovered "plugins" arrays and clean up cached packages
  ${BOLD}--migrate${RESET}      Remove manual corvus files from the global config dir and add plugin
  ${BOLD}--force${RESET}        Skip confirmation prompts
  ${BOLD}--dry-run${RESET}      Preview changes without modifying anything
  ${BOLD}--help, -h${RESET}     Show this help message

${BOLD}Examples:${RESET}
  npx corvus-ai                       Install plugin globally for OpenCode 2
  npx corvus-ai --migrate             Migrate from manual files to plugin
  npx corvus-ai --uninstall           Remove plugin entry
  npx corvus-ai --dry-run             Preview what would change

This installer writes the OpenCode 2 "plugins" key into the global config.
OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.
Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.
`);
}

// ---------------------------------------------------------------------------
// OpenCode v2 helpers
// ---------------------------------------------------------------------------

/** Config files OpenCode v2 reads (the legacy `config.json` name is v1-only). */
const V2_CONFIG_FILES = ['opencode.jsonc', 'opencode.json'];

/** True when the config dir comes from an explicit XDG_CONFIG_HOME. */
function hasCustomXdgConfigHome() {
  const xdg = process.env.XDG_CONFIG_HOME;
  return typeof xdg === 'string' && xdg.trim().length > 0;
}

/**
 * The global config directory OpenCode v2 reads: $XDG_CONFIG_HOME/opencode,
 * falling back to ~/.config/opencode when XDG_CONFIG_HOME is unset or empty.
 */
function getV2ConfigDir() {
  const base = hasCustomXdgConfigHome()
    ? process.env.XDG_CONFIG_HOME.trim()
    : path.join(os.homedir(), '.config');
  return path.join(base, 'opencode');
}

/** The cache dir OpenCode v2 installs plugin packages under: $XDG_CACHE_HOME or ~/.cache. */
function getXdgCacheHome() {
  const xdg = process.env.XDG_CACHE_HOME;
  return typeof xdg === 'string' && xdg.trim().length > 0
    ? xdg.trim()
    : path.join(os.homedir(), '.cache');
}

/** Existing v2 config file in load order, else the file to create (opencode.json). */
function getV2TargetPath() {
  const dir = getV2ConfigDir();
  for (const file of V2_CONFIG_FILES) {
    const p = path.join(dir, file);
    if (fs.existsSync(p)) return p;
  }
  return path.join(dir, 'opencode.json');
}

/** Render a `"plugins": [...]` key with one entry per line. */
function renderPluginsArray(entries) {
  if (entries.length === 0) return '"plugins": []';
  const formatted = entries.map((e) => JSON.stringify(e)).join(',\n    ');
  return `"plugins": [\n    ${formatted}\n  ]`;
}

const PLUGINS_ARRAY_REGEX = /"plugins"\s*:\s*\[[\s\S]*?\]/;

/** The v2 `plugins` array, or [] when the key is absent. */
function readPluginsArray(data, filePath) {
  if (data.plugins === undefined) return [];
  if (!Array.isArray(data.plugins)) {
    err(`"plugins" in ${filePath} is not an array.`);
    err('OpenCode 2 expects "plugins": ["corvus-ai@1.2.3"]. Fix the key manually, then re-run.');
    process.exit(1);
  }
  return data.plugins;
}

/**
 * Replace every corvus entry with a single pinned entry, in place.
 * Appends when no corvus entry exists. Other entries keep their order.
 */
function withSingleCorvusEntry(entries, entry) {
  const result = [];
  let replaced = false;
  for (const e of entries) {
    if (!isCorvusEntry(e)) {
      result.push(e);
      continue;
    }
    if (!replaced) {
      result.push(entry);
      replaced = true;
    }
  }
  if (!replaced) result.push(entry);
  return result;
}

/**
 * Write text only if it still parses as JSON(C). The comment-preserving edits below
 * are textual, so a hand-formatted config could defeat them — refuse rather than
 * corrupt the user's file.
 */
function writeV2Text(filePath, text, manualHint) {
  try {
    JSON.parse(stripJsonComments(text));
  } catch (e) {
    err(`Refusing to edit ${filePath}: the change would produce invalid JSON (${e.message}).`);
    err(manualHint);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text);
}

/**
 * Write the v2 `plugins` array, preserving comments, unknown keys, and any singular
 * v1 `plugin` key (this path never reads or writes `data.plugin`).
 */
function writePluginsArray(filePath, raw, data, entries) {
  const manualHint = `Add ${JSON.stringify(V2_PLUGIN_ENTRY)} to the "plugins" array in ${filePath} manually.`;

  // New file — write clean JSON
  if (raw === null) {
    writeNewConfig(filePath, { plugins: entries });
    return;
  }

  // Existing "plugins" array — rebuild it
  if (PLUGINS_ARRAY_REGEX.test(raw)) {
    writeV2Text(
      filePath,
      raw.replace(PLUGINS_ARRAY_REGEX, () => renderPluginsArray(entries)),
      manualHint
    );
    return;
  }

  // No "plugins" key — insert after the opening brace (no trailing comma when the
  // object has no other keys, which would be invalid JSON)
  const rendered = renderPluginsArray(entries);
  const hasOtherKeys = Object.keys(data).length > 0;
  writeV2Text(
    filePath,
    raw.replace(/\{/, () => (hasOtherKeys ? `{\n  ${rendered},` : `{\n  ${rendered}\n`)),
    manualHint
  );
}

/**
 * Remove corvus entries from the v2 `plugins` array, dropping the key entirely when
 * nothing else remains. Never touches a singular v1 `plugin` key.
 */
function removeFromPluginsArray(filePath, raw, remaining) {
  const manualHint = `Remove the corvus-ai entry from the "plugins" array in ${filePath} manually.`;

  if (remaining.length > 0) {
    writeV2Text(
      filePath,
      raw.replace(PLUGINS_ARRAY_REGEX, () => renderPluginsArray(remaining)),
      manualHint
    );
    return;
  }

  // Drop the whole key, taking the neighbouring comma with it
  const keyRegex = /(,?)\s*"plugins"\s*:\s*\[[\s\S]*?\](\s*,)?/;
  const withoutKey = raw.replace(keyRegex, (_m, lead, trail) => (trail ? lead : ''));
  try {
    JSON.parse(stripJsonComments(withoutKey));
    fs.writeFileSync(filePath, withoutKey);
    return;
  } catch {
    // Formatting defeated the key removal — leave a valid empty array instead
    writeV2Text(filePath, raw.replace(PLUGINS_ARRAY_REGEX, () => '"plugins": []'), manualHint);
  }
}

/** What a v2 write would do to the `plugins` array of an already-read config. */
function planV2Entry(data, filePath) {
  const existing = readPluginsArray(data, filePath);
  const corvus = existing.filter(isCorvusEntry);
  return {
    existing,
    corvus,
    upToDate: corvus.length === 1 && corvus[0] === V2_PLUGIN_ENTRY,
  };
}

/** Preview line for a planned v2 write (dry runs). */
function infoV2Plan(plan, filePath) {
  if (plan.upToDate) {
    info(`Plugin "${V2_PLUGIN_ENTRY}" is already in the plugins array of ${filePath}`);
  } else if (plan.corvus.length > 0) {
    info(
      `Would replace ${plan.corvus.map((e) => `"${e}"`).join(', ')} with "${V2_PLUGIN_ENTRY}" in the plugins array of ${filePath}`
    );
  } else {
    info(`Would add "${V2_PLUGIN_ENTRY}" to the plugins array of ${filePath}`);
  }
}

/** Report the untouched legacy key; false selects guidance after plural Corvus removal. */
function noteV1PluginKey(data, filePath, hasPluralCorvus = true) {
  if (!('plugin' in data)) return null;
  const entries = Array.isArray(data.plugin) ? data.plugin : [];
  const idx = findPluginEntry(entries);
  if (idx === -1) {
    info(`${filePath} has a legacy "plugin" key — left untouched. The installer never edits that key.`);
    return null;
  }
  const entry = entries[idx];
  warn(`${filePath} ${hasPluralCorvus ? 'also' : 'still'} lists "${entry}" under the legacy "plugin" key. The installer never edits that key.`);
  if (!hasPluralCorvus) {
    info('On OpenCode 2, that entry still loads Corvus; remove it to finish uninstalling. OpenCode 1 users can leave it only as the exact pin corvus-ai@0.11.2.');
  } else if (entry === V2_PLUGIN_ENTRY) {
    info(`OpenCode 2 loads "${entry}" once; identical specs in both keys are deduplicated.`);
    info('You can remove it from "plugin" to keep one source.');
  } else {
    warn(`On OpenCode 2, "${entry}" loads instead of "${V2_PLUGIN_ENTRY}", even when the legacy entry is older; the "plugins" entry is marked failed ("Duplicate plugin ID: corvus").`);
    info('For OpenCode 2, remove it from "plugin" yourself, then restart opencode.');
  }
  return entry;
}

/**
 * Find all config files whose `key` array contains corvus-ai by walking up from cwd,
 * mirroring OpenCode's findUp discovery logic, then checking the global config dir.
 * Returns array of file paths.
 */
function findConfigsWithCorvus(key, globalDir, globalFiles) {
  const found = [];
  let current = process.cwd();

  while (true) {
    // Check opencode.jsonc and opencode.json at this level
    for (const file of ['opencode.jsonc', 'opencode.json']) {
      const p = path.join(current, file);
      if (fs.existsSync(p)) {
        const { data } = readConfig(p);
        if (findPluginEntry(data[key]) !== -1) found.push(p);
      }
    }
    // Check .opencode/ directory at this level
    for (const file of ['opencode.jsonc', 'opencode.json']) {
      const p = path.join(current, '.opencode', file);
      if (fs.existsSync(p)) {
        const { data } = readConfig(p);
        if (findPluginEntry(data[key]) !== -1) found.push(p);
      }
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  // Also check global config
  for (const file of globalFiles) {
    const p = path.join(globalDir, file);
    if (fs.existsSync(p)) {
      const { data } = readConfig(p);
      if (findPluginEntry(data[key]) !== -1) found.push(p);
    }
  }

  // Deduplicate (in case global dir was already visited during walk-up)
  return [...new Set(found)];
}

/** v2 discovery: the plural `plugins` key, rooted at the XDG-resolved config dir. */
function findAllConfigsWithCorvusV2(key = 'plugins') {
  return findConfigsWithCorvus(key, getV2ConfigDir(), V2_CONFIG_FILES);
}

/**
 * Strip JSONC comments (single-line // and block comments) from a string.
 * Preserves strings that contain // or comment-like patterns.
 */
function stripJsonComments(text) {
  let result = '';
  let i = 0;
  const len = text.length;

  while (i < len) {
    // String literal — copy verbatim
    if (text[i] === '"') {
      result += '"';
      i++;
      while (i < len && text[i] !== '"') {
        if (text[i] === '\\') {
          result += text[i++]; // backslash
          if (i < len) result += text[i++]; // escaped char
        } else {
          result += text[i++];
        }
      }
      if (i < len) result += text[i++]; // closing quote
      continue;
    }

    // Single-line comment
    if (text[i] === '/' && i + 1 < len && text[i + 1] === '/') {
      // Skip until end of line
      while (i < len && text[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (text[i] === '/' && i + 1 < len && text[i + 1] === '*') {
      i += 2;
      while (i < len && !(text[i] === '*' && i + 1 < len && text[i + 1] === '/')) i++;
      i += 2; // skip closing */
      continue;
    }

    result += text[i++];
  }

  return result;
}

/**
 * Read and parse an opencode config file, handling JSONC.
 * Returns { data, raw, existed } where raw is the original file content.
 */
function readConfig(filePath) {
  if (!fs.existsSync(filePath)) {
    return { data: {}, raw: null, existed: false };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const stripped = stripJsonComments(raw);

  try {
    return { data: JSON.parse(stripped), raw, existed: true };
  } catch (e) {
    err(`Failed to parse ${filePath}: ${e.message}`);
    process.exit(1);
  }
}

/**
 * Write a brand-new config file (no existing content to preserve).
 */
function writeNewConfig(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
}

/**
 * Check if a plugin array entry is corvus-ai.
 * Matches "corvus-ai" or "corvus-ai@x.y.z".
 */
function isCorvusEntry(entry) {
  return typeof entry === 'string' && (entry === 'corvus-ai' || entry.startsWith('corvus-ai@'));
}

/**
 * Check if the plugin array contains a corvus-ai entry.
 * Matches "corvus-ai" or "corvus-ai@x.y.z".
 */
function findPluginEntry(plugins) {
  if (!Array.isArray(plugins)) return -1;
  return plugins.findIndex(isCorvusEntry);
}

/**
 * Remove corvus-ai from a directory's package.json dependencies and node_modules.
 * Returns an array of actions taken (for display).
 */
function cleanupNodeModules(dir) {
  const actions = [];

  // Remove from package.json
  const pkgPath = path.join(dir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.dependencies && pkg.dependencies['corvus-ai']) {
        delete pkg.dependencies['corvus-ai'];
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
        actions.push(`Removed corvus-ai from ${pkgPath}`);
      }
    } catch {}
  }

  // Remove node_modules/corvus-ai
  const modPath = path.join(dir, 'node_modules', 'corvus-ai');
  if (fs.existsSync(modPath)) {
    fs.rmSync(modPath, { recursive: true });
    actions.push(`Removed ${modPath}`);
  }

  return actions;
}

/**
 * Walk up from `start` to filesystem root, looking for node_modules/corvus-ai.
 * Returns array of directories (not the node_modules path) where it was found.
 * Skips directories in the `exclude` set.
 */
function findStaleNodeModules(start, exclude) {
  const found = [];
  let current = path.resolve(start);
  while (true) {
    if (!exclude.has(current)) {
      const modPath = path.join(current, 'node_modules', 'corvus-ai');
      if (fs.existsSync(modPath)) {
        found.push(current);
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return found;
}

/**
 * Prompt user for confirmation. Returns true if confirmed.
 */
async function confirm(message) {
  if (force) return true;

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const answer = await rl.question(`  ${message} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer);
}

// ---------------------------------------------------------------------------
// Install flow (OpenCode v2)
// ---------------------------------------------------------------------------

/** Header shared by the v2 flows: target file and where the config dir came from. */
function printV2Header(title, targetPath) {
  process.stdout.write(`\n${BOLD}  Corvus AI ${DIM}— ${title} (OpenCode 2)${RESET}\n`);
  process.stdout.write(`  Target: ${BOLD}${targetPath}${RESET} ${DIM}(global)${RESET}\n`);
  if (hasCustomXdgConfigHome()) {
    process.stdout.write(
      `  Config dir from ${BOLD}$XDG_CONFIG_HOME${RESET}=${BOLD}${process.env.XDG_CONFIG_HOME.trim()}${RESET}\n`
    );
  }
  process.stdout.write('\n');
}

/** Match the installer's config directory to OpenCode's XDG_CONFIG_HOME. */
function printV2XdgTip() {
  if (hasCustomXdgConfigHome()) return;
  process.stdout.write(
    `\n${DIM}  Run OpenCode with a custom XDG_CONFIG_HOME? Re-run with the same value:${RESET}\n`
  );
  process.stdout.write(
    `    ${BOLD}XDG_CONFIG_HOME=<dir> npx corvus-ai${RESET}\n`
  );
}

function printV2CompatibilityNotice(targetPath) {
  info(`This installer writes the OpenCode 2 "plugins" key into ${targetPath}.`);
  warn('OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.');
  warn('Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.');
}

function printV2NextSteps(legacyEntry, targetPath) {
  process.stdout.write(`\n${BOLD}  Next steps:${RESET}\n`);
  if (legacyEntry && legacyEntry !== V2_PLUGIN_ENTRY) {
    process.stdout.write(`  1. Remove "${legacyEntry}" from the legacy "plugin" key in ${targetPath} for OpenCode 2.\n`);
    process.stdout.write(`  2. Restart ${BOLD}opencode${RESET} to load "${V2_PLUGIN_ENTRY}".\n`);
  } else {
    process.stdout.write(`  1. Restart ${BOLD}opencode${RESET} to load the plugin.\n`);
    process.stdout.write(`  2. Start with ${BOLD}@corvus${RESET} for multi-agent orchestration.\n`);
  }
}

async function installV2() {
  const targetPath = getV2TargetPath();
  printV2Header('Plugin Installer', targetPath);

  const { data, raw, existed } = readConfig(targetPath);
  const existing = readPluginsArray(data, targetPath);
  const corvus = existing.filter(isCorvusEntry);
  const upToDate = corvus.length === 1 && corvus[0] === V2_PLUGIN_ENTRY;

  if (!upToDate) printV2CompatibilityNotice(targetPath);
  const legacyEntry = noteV1PluginKey(data, targetPath);

  if (existing.length > 0) {
    info(`Current "plugins": ${existing.map((e) => JSON.stringify(e)).join(', ')}`);
  }

  // Already pinned to this exact version, and no duplicate corvus entries
  if (upToDate) {
    ok(`"${V2_PLUGIN_ENTRY}" is already in the plugins array.`);
    info(legacyEntry && legacyEntry !== V2_PLUGIN_ENTRY
      ? 'Nothing to write; remove the legacy entry above for OpenCode 2.'
      : 'Nothing to do.');
    process.stdout.write('\n');
    process.exit(0);
  }

  // Show what will happen
  if (!existed) {
    info(`File does not exist. Will create: ${targetPath}`);
  }
  if (corvus.length === 0) {
    info(`Will add "${V2_PLUGIN_ENTRY}" to the plugins array.`);
  } else {
    info(
      `Will replace ${corvus.map((e) => `"${e}"`).join(', ')} with "${V2_PLUGIN_ENTRY}" in the plugins array.`
    );
  }

  if (dryRun) {
    process.stdout.write('\n');
    info('Dry run complete. No files were changed.');
    process.stdout.write('\n');
    process.exit(0);
  }

  const entries = withSingleCorvusEntry(existing, V2_PLUGIN_ENTRY);
  writePluginsArray(targetPath, raw, data, entries);

  process.stdout.write('\n');
  const result = legacyEntry && legacyEntry !== V2_PLUGIN_ENTRY
    ? 'Plugin entry saved; legacy entry still loads on OpenCode 2.'
    : 'Plugin installed for OpenCode 2!';
  process.stdout.write(`${GREEN}${BOLD}  ${result}${RESET}\n\n`);
  process.stdout.write(`  Config: ${BOLD}${targetPath}${RESET}\n`);
  if (corvus.length === 0) {
    process.stdout.write(
      `  Added:  ${BOLD}"${V2_PLUGIN_ENTRY}"${RESET} to the ${BOLD}"plugins"${RESET} array\n`
    );
  } else {
    process.stdout.write(
      `  Updated: ${corvus.map((e) => `"${e}"`).join(', ')} → ${BOLD}"${V2_PLUGIN_ENTRY}"${RESET} in the ${BOLD}"plugins"${RESET} array\n`
    );
  }
  printV2NextSteps(legacyEntry, targetPath);
  printV2XdgTip();
  process.stdout.write(`\n  Docs: https://github.com/NachoFLizaur/corvus\n\n`);
}

// ---------------------------------------------------------------------------
// Uninstall flow
// ---------------------------------------------------------------------------
async function uninstall() {
  const label = 'Plugin Uninstaller (OpenCode 2)';
  process.stdout.write(`\n${BOLD}  Corvus AI ${DIM}— ${label}${RESET}\n\n`);

  // Find all config files that reference corvus-ai
  const configFiles = findAllConfigsWithCorvusV2();
  let removedFromPlugins = false;
  let hasLegacyCorvus = false;

  if (configFiles.length === 0) {
    warn('corvus-ai was not found in any "plugins" array.');
    info('Searched project configs (walking up from cwd), .opencode/ directories, and global config.');
    process.stdout.write('\n');
  } else {
    info(`Found corvus-ai in ${configFiles.length} config file(s):`);
    for (const f of configFiles) {
      process.stdout.write(`    ${BOLD}${f}${RESET}\n`);
    }
    process.stdout.write('\n');
  }

  // Preview cleanup targets
  const cacheDir = path.join(getXdgCacheHome(), 'opencode');
  const localDir = path.join(process.cwd(), '.opencode');
  const globalDir = getV2ConfigDir();
  const cleanupDirs = [cacheDir, localDir, globalDir];

  if (dryRun) {
    for (const dir of cleanupDirs) {
      const pkgPath = path.join(dir, 'package.json');
      const modPath = path.join(dir, 'node_modules', 'corvus-ai');
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
          if (pkg.dependencies?.['corvus-ai']) {
            info(`Would remove corvus-ai from ${pkgPath}`);
          }
        } catch {}
      }
      if (fs.existsSync(modPath)) {
        info(`Would remove ${modPath}`);
      }
    }

    const cleaned = new Set(cleanupDirs.map((d) => path.resolve(d)));
    const stale = findStaleNodeModules(process.cwd(), cleaned);
    if (stale.length > 0) {
      for (const dir of stale) {
        warn(`Would warn about stale: ${path.join(dir, 'node_modules', 'corvus-ai')}`);
      }
    }

    process.stdout.write('\n');
    info('Dry run complete. No files were changed.');
    process.stdout.write('\n');
    process.exit(0);
  }

  if (configFiles.length === 0) {
    // No config entries, but still proceed to clean up cached packages
  } else {
    if (!(await confirm('Remove corvus-ai from all config files and clean up cached packages?'))) {
      info('Uninstall cancelled.');
      process.stdout.write('\n');
      process.exit(0);
    }

    // Remove config entries
    for (const filePath of configFiles) {
      const { data, raw } = readConfig(filePath);

      const existing = readPluginsArray(data, filePath);
      const removed = existing.filter(isCorvusEntry);
      if (removed.length === 0) continue;
      const remaining = existing.filter((e) => !isCorvusEntry(e));
      removeFromPluginsArray(filePath, raw, remaining);
      removedFromPlugins = true;
      ok(`Removed ${removed.map((e) => `"${e}"`).join(', ')} from ${filePath}`);
      if (noteV1PluginKey(data, filePath, false)) hasLegacyCorvus = true;
    }
  }

  // Point out corvus entries left in a singular "plugin" key we never edit
  const v1Leftovers = findAllConfigsWithCorvusV2('plugin').filter(
    (f) => !configFiles.includes(f)
  );
  for (const filePath of v1Leftovers) {
    const { data } = readConfig(filePath);
    if (noteV1PluginKey(data, filePath, false)) hasLegacyCorvus = true;
  }

  // --- Clean up cached/installed packages ---
  const allActions = [];
  for (const dir of cleanupDirs) {
    if (!fs.existsSync(dir)) continue;
    allActions.push(...cleanupNodeModules(dir));
  }

  for (const action of allActions) {
    ok(action);
  }

  // --- Warn about stale node_modules in ancestor directories ---
  const cleaned = new Set(cleanupDirs.map((d) => path.resolve(d)));
  const stale = findStaleNodeModules(process.cwd(), cleaned);
  if (stale.length > 0) {
    process.stdout.write('\n');
    warn('corvus-ai was also found in node_modules at:');
    for (const dir of stale) {
      process.stdout.write(`    ${YELLOW}${path.join(dir, 'node_modules', 'corvus-ai')}${RESET}\n`);
    }
    process.stdout.write('\n');
    info('These are outside OpenCode\'s managed directories.');
    info('To fully remove, run:');
    for (const dir of stale) {
      process.stdout.write(`    ${BOLD}rm -rf ${path.join(dir, 'node_modules', 'corvus-ai')}${RESET}\n`);
    }
  }

  process.stdout.write('\n');
  let result = 'Plugin removed!';
  if (!removedFromPlugins && allActions.length === 0) {
    result = 'Nothing to remove from "plugins" or managed packages.';
  } else if (hasLegacyCorvus) {
    result = removedFromPlugins
      ? 'Corvus removed from "plugins"; a legacy "plugin" entry still loads it on OpenCode 2 (see above).'
      : 'Managed packages cleaned; a legacy "plugin" entry still loads Corvus on OpenCode 2 (see above).';
  }
  process.stdout.write(`${GREEN}${BOLD}  ${result}${RESET}\n\n`);
}

// ---------------------------------------------------------------------------
// Migrate flow
// ---------------------------------------------------------------------------
async function migrateFlow() {
  const targetPath = getV2TargetPath();
  const configDir = getV2ConfigDir();

  process.stdout.write(`\n${BOLD}  Corvus AI ${DIM}— Migration Tool (OpenCode 2)${RESET}\n`);
  process.stdout.write(`  Plugin target: ${BOLD}${targetPath}${RESET} ${DIM}(global)${RESET}\n`);
  process.stdout.write(`  Cleanup target: ${BOLD}${configDir}${RESET}\n\n`);

  // --- Scan for manual corvus files ---
  const filesToRemove = [];
  const dirsToRemove = [];

  // Agents
  for (const f of CORVUS_AGENTS) {
    const p = path.join(configDir, 'agent', f);
    if (fs.existsSync(p)) filesToRemove.push(p);
  }

  // Commands
  for (const f of CORVUS_COMMANDS) {
    const p = path.join(configDir, 'command', f);
    if (fs.existsSync(p)) filesToRemove.push(p);
  }

  // Skills (directories)
  for (const s of CORVUS_SKILLS) {
    const p = path.join(configDir, 'skill', s);
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      dirsToRemove.push(p);
    }
  }

  // Also check for AGENTS.md in config dir
  const agentsMd = path.join(configDir, 'AGENTS.md');
  if (fs.existsSync(agentsMd)) {
    // Only remove if it looks like a corvus AGENTS.md
    const content = fs.readFileSync(agentsMd, 'utf8');
    if (content.includes('corvus') || content.includes('Corvus')) {
      filesToRemove.push(agentsMd);
    }
  }

  const totalItems = filesToRemove.length + dirsToRemove.length;
  const { data: previewData } = readConfig(targetPath);
  const previewPlan = planV2Entry(previewData, targetPath);

  if (totalItems > 0 || !previewPlan.upToDate) printV2CompatibilityNotice(targetPath);
  let legacyEntry = noteV1PluginKey(previewData, targetPath);

  if (totalItems === 0 && previewPlan.upToDate) {
    ok(`"${V2_PLUGIN_ENTRY}" is already in the plugins array.`);
    info(legacyEntry && legacyEntry !== V2_PLUGIN_ENTRY
      ? 'Nothing to write; remove the legacy entry above for OpenCode 2.'
      : 'Nothing to do.');
    process.stdout.write('\n');
    process.exit(0);
  }
  infoV2Plan(previewPlan, targetPath);

  if (totalItems === 0) {
    info(`No manual corvus files found in ${configDir}`);
    process.stdout.write('\n');
  } else {
    // Display what will be removed
    process.stdout.write(`  ${BOLD}Files to remove:${RESET} ${filesToRemove.length}\n`);
    for (const f of filesToRemove) {
      process.stdout.write(`    ${RED}-${RESET} ${path.relative(configDir, f)}\n`);
    }

    if (dirsToRemove.length > 0) {
      process.stdout.write(`\n  ${BOLD}Directories to remove:${RESET} ${dirsToRemove.length}\n`);
      for (const d of dirsToRemove) {
        process.stdout.write(`    ${RED}-${RESET} ${path.relative(configDir, d)}/\n`);
      }
    }

    process.stdout.write(`\n  ${BOLD}Total:${RESET} ${totalItems} item(s) to remove\n\n`);

    if (dryRun) {
      process.stdout.write('\n');
      info('Dry run complete. No files were changed.');
      process.stdout.write('\n');
      process.exit(0);
    }

    if (!(await confirm('Remove these files and install the plugin?'))) {
      info('Migration cancelled.');
      process.stdout.write('\n');
      process.exit(0);
    }

    process.stdout.write('\n');

    // Remove files
    for (const f of filesToRemove) {
      fs.unlinkSync(f);
      ok(`Removed: ${path.relative(configDir, f)}`);
    }

    // Remove directories
    for (const d of dirsToRemove) {
      fs.rmSync(d, { recursive: true });
      ok(`Removed: ${path.relative(configDir, d)}/`);
    }

    // Clean up empty parent directories
    for (const subdir of ['agent', 'command', 'skill']) {
      const dirPath = path.join(configDir, subdir);
      if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
        const entries = fs.readdirSync(dirPath);
        if (entries.length === 0) {
          fs.rmdirSync(dirPath);
          info(`Cleaned up empty directory: ${subdir}/`);
        }
      }
    }

    process.stdout.write('\n');
    ok(`Removed ${totalItems} corvus item(s) from ${configDir}`);
  }

  // --- Now do the install step ---
  process.stdout.write('\n');

  const { data, raw } = readConfig(targetPath);

  const plan = planV2Entry(data, targetPath);
  const legacyEntries = Array.isArray(data.plugin) ? data.plugin : [];
  legacyEntry = legacyEntries[findPluginEntry(legacyEntries)] ?? null;

  // A dry run with no manual files reaches the install step.
  if (dryRun) {
    process.stdout.write('\n');
    info('Dry run complete. No files were changed.');
    process.stdout.write('\n');
    process.exit(0);
  }

  if (plan.upToDate) {
    ok(`"${V2_PLUGIN_ENTRY}" is already in the plugins array.`);
  } else {
    writePluginsArray(targetPath, raw, data, withSingleCorvusEntry(plan.existing, V2_PLUGIN_ENTRY));
    if (plan.corvus.length > 0) {
      ok(
        `Replaced ${plan.corvus.map((e) => `"${e}"`).join(', ')} with "${V2_PLUGIN_ENTRY}" in ${targetPath}`
      );
    } else {
      ok(`Added "${V2_PLUGIN_ENTRY}" to the plugins array in ${targetPath}`);
    }
  }

  process.stdout.write('\n');
  const result = legacyEntry && legacyEntry !== V2_PLUGIN_ENTRY
    ? 'Migration complete; legacy entry still loads on OpenCode 2.'
    : 'Migration complete!';
  process.stdout.write(`${GREEN}${BOLD}  ${result}${RESET}\n\n`);
  if (totalItems > 0) {
    process.stdout.write(`  Manual files removed: ${BOLD}${totalItems}${RESET}\n`);
  }
  process.stdout.write(`  Plugin config:        ${BOLD}${targetPath}${RESET}\n`);
  printV2NextSteps(legacyEntry, targetPath);
  printV2XdgTip();
  process.stdout.write(`\n  Docs: https://github.com/NachoFLizaur/corvus\n\n`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
if (args.includes('--v2')) {
  info('--v2 is deprecated and no longer needed; OpenCode 2 is the only supported host (no-op).');
}
if (globalInstall) {
  info('The installer always targets the global OpenCode 2 config, so --global is implied (no-op).');
}
if (!OWN_VERSION) {
  warn(
    `Could not read this package's version; using "${V2_PLUGIN_ENTRY}". A moving tag can change the installed version on a later resolution; pin an explicit version in "plugins" to keep it fixed.`
  );
}

if (uninstallMode) {
  await uninstall();
} else if (migrate) {
  await migrateFlow();
} else {
  await installV2();
}
