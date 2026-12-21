#!/usr/bin/env node

// Corvus AI — Plugin Installer for OpenCode

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createOutput, lineColumn, message, parseFailure, quote, removalHint, shellWord } from './output.mjs';
import { resolveConfigLocations } from './config-locations.mjs';
import { readDocument } from './config-document.mjs';
import { commitReplacements, findConfigBackups, resolveReferent } from './config-commit.mjs';
import { fsFacade } from './fs-facade.mjs';
import { identifyEntry, isCorvusSpec, localPluginPath, modelPluginEffects, planInstall, planUninstall } from './plugin-effects.mjs';
import { inspectPackage, inspectPackageLocation } from './package-report.mjs';
import { confirm, secondConsent } from './prompt.mjs';
import { comparePackagedItems, proveManualInstallItem, scanManualInstall, selectManualInstallItems, retainedManualInstallItems } from './manual-install.mjs';
import { inspectMigrationFolder, stageAndCommit } from './migration-transaction.mjs';
import { createOwnershipGate } from './ownership-gate.mjs';

// ---------------------------------------------------------------------------
// Color helpers (disabled when stdout is not a terminal)
// ---------------------------------------------------------------------------
const output = createOutput();
const { DIM, BOLD, RESET } = output.styles;
const { info, ok, warn, error: err } = output;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const PLUGIN_ENTRY = 'corvus-ai@latest';
const MAX_LOCAL_MANIFEST_BYTES = 1024 * 1024;

// Pin the "plugins" entry to this installer's version so they stay aligned,
// rather than following a moving dist-tag.
const OWN_VERSION = readOwnVersion();
const V2_PLUGIN_ENTRY = OWN_VERSION ? `corvus-ai@${OWN_VERSION}` : PLUGIN_ENTRY;
const INSTALLER_COMMAND = `npx ${OWN_VERSION ? V2_PLUGIN_ENTRY : 'corvus-ai'}`;
const COMMAND_HAZARD = 'Use an explicit installer version: an unqualified npx corvus-ai can run an older copy installed in the current project.';
let commandHazardShown = false;
const SCREEN = {
  current: 'OpenCode 2 loads now (predicted from the files inspected):',
  planned: 'OpenCode 2 would load after this change (predicted):',
  saved: 'OpenCode 2 loads after saving (predicted):',
  environment: 'This prediction holds for the environment the installer ran in; OpenCode may start in a different environment.',
  scope: 'Predictions go by package name in the config files inspected; OpenCode decides by the plugin id a package exports, so a plugin under another name can change the result.',
};
const VERBS = { remove: ['Removed', 'Would remove'], update: ['Updated', 'Would update'], create: ['Created', 'Would create'] };
const MANUAL_LOCATIONS = ['agent', 'agents', 'command', 'commands', 'skill', 'skills'];
let migrationFolderFound = false;
let backupLeft = false;
let gate;
let finishStepsShown = false;
let scopeShown = false;

function verb(action, planned = dryRun) {
  return VERBS[action][Number(planned)];
}

function displayPath(file) {
  const relative = path.relative(getV2ConfigDir(), file);
  return quote(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? relative : file);
}

function printScope() {
  if (!scopeShown) info(SCREEN.scope);
  scopeShown = true;
}

function printSteps(heading, steps) {
  if (!steps.length) return;
  if (heading.startsWith('To finish')) finishStepsShown = true;
  process.stdout.write(`\n${BOLD}  ${heading}:${RESET}\n`);
  steps.forEach((step, index) => process.stdout.write(`  ${index + 1}. ${step}\n`));
}

function printResult(level, headline, reasons = [], steps = []) {
  if (backupLeft && level === 'ok') level = 'warn';
  output.result(level, headline);
  for (const reason of reasons) output[level === 'ok' ? 'warn' : level](`  ${reason}`);
  printSteps('To finish, if the predictions above hold', steps);
}

function unchangedSummary() {
  return 'No files were changed.';
}

function refusalFix(code, file) {
  return {
    malformed: 'Fix the JSON syntax at that position', 'duplicate-plugins': 'Keep a single "plugins" key',
    'non-object-root': 'Make the file a JSON object, such as {}', 'comments-only': 'Add a JSON object such as {} after the comments',
    substitution: 'Replace each substitution that is in a plugin entry or property name with a literal value',
    'unquoted-file-substitution': 'Remove each "{file:...}" substitution named above, or move it into a string value',
    'unresolved-substitution': 'Set every environment variable named in those substitutions, in the environment the installer runs in, to a value that keeps the file valid with the same top-level keys and plugin entries, or replace those substitutions with literal values',
    'invalid-utf8': 'Save the file as UTF-8', 'too-deep': 'Reduce the nesting in that file', hardlink: 'Make it a file with a single link',
    dangling: 'Fix or remove that symlink', 'non-regular': 'Replace it with a regular file', unresolvable: 'Fix the symlink chain or file access',
    'non-array-plugins': 'Fix the "plugins" key manually', unanswered: 'Answer the confirmation prompt, or use --force',
    empty: 'Unset OPENCODE_CONFIG_DIR or give it a directory',
    unreadable: 'Restore read access to the file',
    'migration-folder': `Resolve the migration folder ${quote(file)} as described above (move its entries back or remove them, then delete it)`,
    'config-backup': `Resolve ${quote(file)} as described above`,
    device: `Move the manual-install items at ${quote(file)} onto the config directory's filesystem or review their removal by hand`,
    filesystem: `Fix the file access or filesystem problem reported above for ${quote(file)}`,
    verification: 'Review the changed manual-install items and keep any edits you need before retrying',
    'saved-effect': 'Review the saved config file and correct the inspection problem reported above',
    'migration-cleanup': `Delete what remains in ${quote(file)} by hand to finish the removal`,
  }[code] ?? 'Review the file and correct the problem reported above';
}

function closeRefusal(code, file, { failure = false, cancelled = false, warning = false, summary, fix } = {}) {
  const flow = uninstallMode ? 'Uninstall' : migrate ? 'Migration' : 'Install';
  const suffix = uninstallMode ? ' --uninstall' : migrate ? ' --migrate' : '';
  const state = summary ?? unchangedSummary();
  if (cancelled) info(`${flow} cancelled. ${unchangedSummary()} Nothing needs fixing; run '${INSTALLER_COMMAND}${suffix}' again when ready.`);
  else {
    (warning ? warn : err)(`${flow} ${warning ? 'needs attention' : failure ? 'failed' : 'refused'}. ${state} ${fix ?? refusalFix(code, file)}, then run '${INSTALLER_COMMAND}${suffix}' again.`);
    if (!warning) process.exitCode = 1;
  }
}

function readOwnVersion() {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    return typeof version === 'string' && version.length > 0 ? version : null;
  } catch {
    return null;
  }
}

function printCommandHazard() {
  if (OWN_VERSION || commandHazardShown) return;
  warn(COMMAND_HAZARD);
  commandHazardShown = true;
}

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
      printCommandHazard();
      err(message`Unknown option: ${arg}`);
      err(`Run '${INSTALLER_COMMAND} --help' for usage.`);
      process.exit(1);
  }
}

// Validate flag combinations
if (uninstallMode && migrate) {
  printCommandHazard();
  err('--uninstall and --migrate cannot be used together.');
  err(`Run them one at a time; see '${INSTALLER_COMMAND} --help'.`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------
function printHelp() {
  process.stdout.write(`${BOLD}Corvus AI${RESET} ${DIM}- Plugin Installer for OpenCode${RESET}

${BOLD}Usage:${RESET} ${INSTALLER_COMMAND} [options]

${BOLD}Options:${RESET}
  ${BOLD}(no flags)${RESET}     Install for OpenCode 2 (2.0.20 or later): add ${V2_PLUGIN_ENTRY} to "plugins"
                 in the global config ($OPENCODE_CONFIG_DIR, else $XDG_CONFIG_HOME/opencode,
                 default ~/.config/opencode).
  ${BOLD}--migrate${RESET}      Replace a manual install (Corvus files copied or linked into the config
                 directory) with the plugin. Removes unchanged copies and links. Edited or
                 incomplete copies are kept unless you confirm them separately in a terminal.
                 Refuses while a migration folder left by an earlier run exists.
  ${BOLD}--uninstall${RESET}    Remove Corvus from "plugins" in the global config files. A corvus-ai package
                 left in the config directory or $XDG_CACHE_HOME/opencode (default
                 ~/.cache/opencode) is reported, never deleted. Project files and the
                 OpenCode 1 "plugin" key are reported, never edited.
  ${BOLD}--dry-run${RESET}      Show what would change; change nothing.
  ${BOLD}--force${RESET}        Answer yes to the confirmation prompt. Edited copies are still kept.
  ${BOLD}--help, -h${RESET}     Show this help.
  ${BOLD}--v2, --global${RESET} No effect (kept for older scripts).

Run with the same OPENCODE_CONFIG_DIR / XDG_CONFIG_HOME / XDG_CACHE_HOME that OpenCode uses.
${COMMAND_HAZARD}

${BOLD}Examples:${RESET}
  ${INSTALLER_COMMAND}                       Install plugin globally for OpenCode 2
  ${INSTALLER_COMMAND} --migrate             Migrate from manual files to plugin
  ${INSTALLER_COMMAND} --uninstall           Remove plugin entry
  ${INSTALLER_COMMAND} --dry-run             Preview what would change

This installer writes the OpenCode 2 "plugins" key into the global config.
OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.
Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.
`);
}

// ---------------------------------------------------------------------------
// OpenCode v2 helpers
// ---------------------------------------------------------------------------

const configLocations = resolveConfigLocations({ env: process.env, home: os.homedir(), cwd: process.cwd() });

function getV2ConfigDir() {
  return configLocations.absoluteDirectory;
}

function getXdgCacheHome() {
  return configLocations.cacheHome;
}

// ---------------------------------------------------------------------------
// Install flow (OpenCode v2)
// ---------------------------------------------------------------------------

function printV2Header(title, targetPath) {
  process.stdout.write(`\n${BOLD}  Corvus AI ${DIM}- ${title} (OpenCode 2)${RESET}\n`);
  process.stdout.write(`  Config directory: ${quote(getV2ConfigDir())} (global, ${configLocations.source === 'home' ? 'default under HOME' : `from ${variableName(configLocations.source)}`})\n`);
  if (uninstallMode) process.stdout.write(`  Package cache: ${quote(path.resolve(getXdgCacheHome(), 'opencode'))}\n`);
  if (migrate) process.stdout.write('  Manual-install files are looked for in the same directory.\n');
  if (configLocations.uninspectedSources.length) info(`Sources not inspected: ${configLocations.uninspectedSources.map(variableName).join(', ')}.`);
  if (configLocations.projectDiscoveryDisabledBy) info(`Project config files are left out: ${configLocations.projectDiscoveryDisabledBy} is set in the environment the installer ran in; OpenCode may start in a different environment.`);
  printLocationWarnings();
  process.stdout.write('\n');
}

function variableName(name) {
  return { HOME: 'HOME', XDG_CONFIG_HOME: 'XDG_CONFIG_HOME', XDG_CACHE_HOME: 'XDG_CACHE_HOME',
    OPENCODE_CONFIG_DIR: 'OPENCODE_CONFIG_DIR', OPENCODE_CONFIG: 'OPENCODE_CONFIG', OPENCODE_CONFIG_CONTENT: 'OPENCODE_CONFIG_CONTENT' }[name] ?? 'an uninspected source';
}

function printLocationWarnings() {
  for (const source of configLocations.relativeSources) warn(`${variableName(source)} is relative; paths derived from it resolve against the current directory. OpenCode uses its own working directory.`);
}

function printV2XdgTip() {
  if (configLocations.source !== 'home') return;
  process.stdout.write(
    `\n${DIM}  Does OpenCode run with a different XDG_CONFIG_HOME or OPENCODE_CONFIG_DIR? Re-run with the same value, e.g.:${RESET}\n`
  );
  process.stdout.write(
    `    ${BOLD}XDG_CONFIG_HOME=<dir> ${INSTALLER_COMMAND}${RESET}\n`
  );
}

function printV2CompatibilityNotice(targetPath, writes = true) {
  if (writes) info(message`This installer writes the OpenCode 2 "plugins" key into ${targetPath}.`);
  warn('OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.');
  warn('Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.');
}

function printV2NextSteps() {
  if (!finishStepsShown) process.stdout.write(`\n${BOLD}  Next steps:${RESET}\n`);
  if (!finishStepsShown) process.stdout.write(`  1. Restart ${BOLD}opencode${RESET} to load the plugin.\n`);
  process.stdout.write(`${finishStepsShown ? '\n  Then start' : '  2. Start'} with ${BOLD}@corvus${RESET} for multi-agent orchestration.\n`);
  printDocs();
}

function printDocs() {
  process.stdout.write('  Docs: https://github.com/NachoFLizaur/corvus\n');
}

function inspectInstallConfigs({ leaveUnresolved = false } = {}) {
  const observations = [];
  const diagnostics = [];
  const uninspected = [];
  const aliases = [];
  let refused = false;
  const globals = new Set();
  for (const [scope, files] of [['global', configLocations.globalFiles], ['other', configLocations.otherFiles]]) {
    for (const filePath of files) {
      const level = scope === 'global' ? 'error' : 'warn';
      const resolved = resolveReferent(filePath, fsFacade);
      if (resolved.refused) {
        uninspected.push({ source: filePath, reason: 'unreadable' });
        diagnostics.push({ level, path: filePath, code: resolved.refused, errorCode: resolved.code });
        if (scope === 'global') refused = true;
        else observations.push({ path: filePath, scope, physicalId: filePath, document: readDocument('!') });
        continue;
      }
      if (scope === 'other' && globals.has(resolved.referent)) aliases.push({ path: filePath, referent: resolved.referent });
      if (scope === 'other' && (resolved.kind === 'absent' || globals.has(resolved.referent))) continue;
      if (scope === 'global') globals.add(resolved.referent);
      let bytes;
      let fileState;
      try {
        fileState = configFileState(filePath, resolved);
        bytes = resolved.kind === 'absent' ? null : fsFacade.readFileSync(filePath);
      } catch (error) {
        uninspected.push({ source: filePath, reason: 'unreadable' });
        diagnostics.push({ level, path: filePath, code: 'unreadable', errorCode: error.code ?? 'EIO' });
        if (scope === 'global') refused = true;
        else observations.push({ path: filePath, scope, physicalId: resolved.referent, document: readDocument('!') });
        continue;
      }
      const text = bytes === null ? null : bytes.toString('utf8');
      let document;
      let failure;
      if (bytes && !bytes.equals(Buffer.from(text, 'utf8'))) failure = { code: 'invalid-utf8' };
      else {
        try { document = readDocument(text, { env: process.env }); } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          failure = { code: 'too-deep' };
        }
      }
      if (failure) document = readDocument('!');
      const localIdentities = Object.create(null);
      for (const entry of [...document.legacy.entries, ...document.plugins.entries]) {
        const local = localPluginPath(entry.spec, filePath);
        if (local) localIdentities[entry.spec] = inspectLocalIdentity(local);
      }
      if (document.status === 'unresolved' || (document.status !== 'refused' && document.certainty === 'unresolved' &&
          document.tokens.some(token => token.kind === 'env' ? typeof process.env[token.raw.slice(5, -1)] === 'string' : !token.quoted))) uninspected.push({ source: filePath, reason: 'unresolved' });
      observations.push({ path: filePath, scope, physicalId: resolved.referent, bytes, fileState, document, localIdentities });
      if (failure || document.status === 'refused') {
        uninspected.push({ source: filePath, reason: 'unreadable' });
        diagnostics.push({ level, path: filePath, text, ...(failure ?? document.refusal) });
        if (scope === 'global') refused = true;
      }
      if (document.status === 'unresolved') {
        for (const token of document.tokens.filter(token => token.site !== 'other')) diagnostics.push({ level: leaveUnresolved ? 'warn' : level, path: filePath, text, code: 'substitution', ...token });
        if (scope === 'global' && !leaveUnresolved) refused = true;
      }
      for (const token of document.tokens.filter(token => token.site === 'other')) {
        diagnostics.push({ level: 'warn', path: filePath, physicalId: resolved.referent, code: 'token', ...token });
      }
    }
  }
  const plugins = observations.flatMap(observation => [observation.path, ...aliases.filter(alias => alias.referent === observation.physicalId).map(alias => alias.path)]
    .flatMap(from => [...observation.document.legacy.entries, ...observation.document.plugins.entries].map(entry => ({ spec: entry.spec, from }))));
  const projects = !configLocations.projectDiscoveryDisabledBy;
  return { observations: observations.filter(item => projects || item.scope === 'global'), refused, uninspected, plugins,
    diagnostics: diagnostics.filter(item => projects || configLocations.globalFiles.includes(item.path)),
    projectFiles: observations.filter(item => item.scope !== 'global').map(item => item.path) };
}

function buildGate(inspected, scan) {
  const root = scan?.root ?? safeRealpath(getV2ConfigDir());
  gate = createOwnershipGate({
    configDir: getV2ConfigDir(),
    documents: [...configLocations.globalFiles.map(file => ({ path: file, global: true })),
      ...inspected.projectFiles.map(file => ({ path: file, global: false }))],
    plugins: inspected.plugins,
    uninspected: [...configLocations.uninspectedSources.map(source => ({ source, reason: 'variable' })), ...inspected.uninspected],
    locations: MANUAL_LOCATIONS.map(name => path.join(root, name)),
    plan: { links: (scan?.items ?? []).filter(item => item.class === 'owned-link').map(item => item.path),
      directories: (scan?.locations ?? []).filter(location => location.identity).map(location => location.path) },
    home: os.homedir(), env: process.env,
  });
}

function doubtReasons(named = false) {
  const entries = new Set(gate.doubts.filter(doubt => doubt.entry !== undefined).map(doubt => doubt.source));
  return [...new Set(gate.doubts.filter(doubt => !named || doubt.reason !== 'unresolved' || !entries.has(doubt.source)).map(doubt => doubt.reason === 'variable' ? `${variableName(doubt.source)} is set and not inspected`
    : doubt.reason === 'unreadable' ? `a config file could not be inspected${named ? ` (${quote(doubt.source)})` : ''}`
      : doubt.code === 'unresolvable' && doubt.entry === undefined ? `the path ${quote(String(doubt.source))} could not be resolved`
        : `a plugin entry could not be resolved or identified${named ? ` (${typeof doubt.entry === 'string' ? `${quote(doubt.entry)} in ` : ''}${quote(String(doubt.source))})` : ''}`))];
}

function protectionText(found) {
  if (found.code === 'doubt') return `may be configured as a local plugin, because ${doubtReasons(true).join(' and ')}`;
  if (found.code === 'unresolved') return `is at a location that could not be resolved (${failureCode(found.cause)})`;
  const relation = { equal: 'is', contains: 'contains', inside: 'is inside' }[found.relation];
  return `${relation} ${{
    plugin: `a directory configured as a local plugin by ${quote(String(found.entry))} in ${quote(String(found.source))}`,
    document: `the config file ${quote(String(found.source))} or a link it resolves through`,
    'link-target': `the directory that the link ${quote(String(found.source))} points to`,
    'package-root': `the Corvus checkout or package directory ${quote(found.protected)}, whose files are source, not a manual install`,
  }[found.member]}`;
}

function inspectLocalIdentity(local) {
  if (!local.path) return { status: 'unidentified', reason: local.reason };
  try {
    const target = fsFacade.realpathSync(local.path);
    const stat = fsFacade.lstatSync(target);
    if (stat.isFile()) return { ...local, status: 'ignored' };
    if (!stat.isDirectory()) return { ...local, status: 'unidentified' };
    const manifest = path.join(target, 'package.json');
    const manifestStat = fsFacade.lstatSync(manifest);
    if (!manifestStat.isFile() || manifestStat.size > MAX_LOCAL_MANIFEST_BYTES) return { ...local, status: 'unidentified' };
    const bytes = fsFacade.readFileSync(manifest);
    const text = bytes.toString('utf8');
    if (!bytes.equals(Buffer.from(text, 'utf8'))) return { ...local, status: 'unidentified' };
    const value = JSON.parse(text);
    if (typeof value?.name !== 'string' || !value.name.length) return { ...local, status: 'unidentified' };
    return { ...local, status: 'identified', name: value.name };
  } catch { return { ...local, status: 'unidentified' }; }
}

function configFileState(file, resolved) {
  if (resolved.kind === 'absent') return { kind: 'absent', referent: resolved.referent };
  const stat = fsFacade.lstatSync(file);
  return { kind: stat.isSymbolicLink() ? 'link' : 'file', referent: resolved.referent,
    ...(stat.isSymbolicLink() ? { target: fsFacade.readlinkSync(file) } : {}) };
}

function revalidateConfigs(observations) {
  for (const observation of observations.filter(item => item.scope === 'global')) {
    try {
      const resolved = resolveReferent(observation.path, fsFacade);
      if (resolved.refused || JSON.stringify(configFileState(observation.path, resolved)) !== JSON.stringify(observation.fileState)) throw new Error();
      const bytes = resolved.kind === 'absent' ? null : fsFacade.readFileSync(observation.path);
      if (bytes === null ? observation.bytes !== null : !observation.bytes?.equals(bytes)) throw new Error();
    } catch {
      closeRefusal(undefined, observation.path, { fix: 'The configuration changed while the installer was waiting. Review it',
        summary: 'The installer did not move or write any files.' });
      return false;
    }
  }
  return true;
}

function diagnosticMessages(item) {
  const position = lineColumn(item.text ?? '', item.offset);
  const at = position ? ` at line ${position.line}, column ${position.column}` : '';
  const file = quote(item.path);
  switch (item.code) {
    case 'malformed': return [parseFailure(item.path, item.text, item.offset)];
    case 'non-array-plugins': return [`"plugins" in ${file} is not an array${at}.`, 'OpenCode 2 expects "plugins": ["corvus-ai@1.2.3"]. Fix the key manually, then re-run.'];
    case 'duplicate-plugins': return [`"plugins" appears more than once in ${file}${at}; the installer does not choose between them.`];
    case 'non-object-root': return [`Config ${file}${at} must have an object at the root.`];
    case 'comments-only': return [`Config ${file}${at} contains only comments, with no JSON value.`];
    case 'substitution': return [`Cannot edit ${file}${at}: substitution ${quote(item.raw)} is in a plugin entry or property name.`];
    case 'invalid-utf8': return [`Cannot edit ${file}: the file is not valid UTF-8.`];
    case 'too-deep': return [`Cannot edit ${file}: config is too deeply nested to edit safely.`];
    case 'token': return [message`Substitution ${item.raw} in ${item.path} is kept as written; no environment or file value is displayed.`];
    case 'hardlink': return [`Cannot inspect ${file}: the file has more than one hard link.`];
    case 'dangling': return [`Cannot inspect ${file}: the symlink points to nothing.`];
    case 'non-regular': return [`Cannot inspect ${file}: it is not a regular file.`];
    case 'unresolvable': return [`Cannot inspect ${file}: the symlink chain or file access cannot be followed: ${failureCode(item.errorCode)}.`];
    case 'unreadable': return [`Cannot read ${file}: ${failureCode(item.errorCode)}.`];
    case 'unsupported-entry': return [`Cannot edit ${file}${at}: the entry is not a supported plugin string or package object.`];
    case 'verification-failed': return [`Refusing to edit ${file}: the proposed change could not be verified.`];
    case 'invalid-document': return [`Cannot edit ${file}: the config snapshot is unavailable.`];
    case 'invalid-operation': case 'invalid-index': case 'invalid-spec': return [`Cannot plan a safe plugin edit of ${file}.`];
    case 'invalid-pin': return ['Cannot install: this package does not provide a usable pinned spec.'];
    case 'inconsistent-alias': return [`Cannot edit ${file}: aliased names no longer describe the same document.`];
    case 'other-scope-alias': return [`Cannot edit ${file}: it aliases a read-only config source.`];
    case 'missing-physical-identity': return [`Cannot edit ${file}: its config file could not be established.`];
    case 'missing-global-documents': return ['Cannot edit: no global config files were inspected.'];
    default: return [`Cannot safely edit ${file}; no config was written.`];
  }
}

function reportDiagnostics(diagnostics) {
  const seen = new Set();
  for (const item of diagnostics) {
    const key = `${item.physicalId ?? item.path}:${item.code}:${item.offset ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const text of diagnosticMessages(item)) (item.level === 'error' ? err : warn)(text);
  }
}

function entryPosition(entry, observations) {
  return lineColumn(observations.find(item => item.physicalId === entry.physicalId)?.document.text ?? '', entry.span?.offset);
}

function entryLabel(entry, context, observations = []) {
  const position = entryPosition(entry, observations);
  const label = `${quote(entry.spec)} in ${quote(entry.key)}${position ? ` (line ${position.line})` : `[${entry.index}]`}`;
  return context?.physicalId === entry.physicalId ? label : `${label} in ${displayPath(entry.path)}`;
}

function entryRow(entry, observations, effect) {
  const position = entryPosition(entry, observations);
  return `  ${quote(entry.key)}${position ? '' : `[${entry.index}]`}: ${quote(entry.spec)}${entry.form === 'tuple' ? ' (with options)' : ''}${position ? ` (line ${position.line}, column ${position.column})` : ''}${entry.localIdentity?.path ? ` (resolved path ${quote(entry.localIdentity.path)})` : ''}: ${effect}${entry.localIdentity ? '; the installer never edits or removes local-path entries' : ''}.`;
}

function finalWinner(entry, model) {
  const seen = new Set();
  while (entry?.reason.winner && !seen.has(entry.id)) {
    seen.add(entry.id);
    entry = model.entries.find(item => item.id === entry.reason.winner);
  }
  return entry;
}

function unresolvedReason(model, observations, physicalId) {
  const reasons = model.qualifications.filter(item => item.code !== 'environment-dependent').map(item => {
    if (item.code === 'uninspected-source') return `${variableName(item.source)} is set, and the installer does not read it`;
    if (item.code === 'version-dependent-project-discovery') return 'the installer ran inside the global config directory, and OpenCode versions differ on whether they also read it as a project directory. Run the installer from another directory for a definite result';
    if (item.code === 'unidentified-local-entry') {
      const entry = model.entries.find(entry => entry.id === item.entry);
      return `local plugin entry the installer could not identify: ${entryLabel(entry, undefined, observations)}`;
    }
    const observation = observations.find(observation => observation.path === item.path);
    const tokens = observation?.document.tokens ?? [];
    const here = physicalId !== undefined && physicalId === observation?.physicalId;
    if (tokens.length) return `substitution ${tokens.map(token => quote(token.raw)).join(', ')}${here ? '' : ` in ${quote(item.path)}`} cannot be resolved safely`;
    if (here) return "this config file's effect cannot be established";
    return item.path ? message`the effect of ${item.path} cannot be established` : 'a plugin operation cannot be established';
  });
  return [...new Set(reasons)].join('; ') || 'a dependency cannot be established';
}

function effectText(entry, model, observations) {
  if (entry.reason?.code === 'malformed-entry') return 'malformed Corvus entry; expected to be ignored';
  if (entry.kind === 'local-unidentified') return 'local plugin entry the installer could not identify';
  if (entry.kind === 'local-ignored') return 'expected to be ignored: the path is a file, and OpenCode requires a directory';
  if (entry.effect === 'unresolved') return `cannot be determined because ${unresolvedReason(model, observations, entry.physicalId)}`;
  if (entry.kind === 'selector') return entry.action === 'remove'
    ? 'expected to disable matching earlier Corvus loads; later loads can re-enable them'
    : 'expected to re-enable matching earlier Corvus loads';
  if (entry.effect === 'active') return 'expected to load';
  if (entry.effect === 'deduplicated') {
    const winner = finalWinner(entry, model);
    return `expected to be skipped as a duplicate; ${winner?.effect === 'disabled' ? `the final entry is ${effectText(winner, model, observations)}`
      : `${entryLabel(winner, entry, observations)} is expected to load`}`;
  }
  if (entry.effect === 'failed-duplicate') return `expected to fail as a duplicate (Duplicate plugin ID: corvus); ${entryLabel(finalWinner(entry, model), entry, observations)} is expected to load instead`;
  const directive = model.entries.find(item => item.id === entry.reason.directive);
  return directive ? `expected to be disabled by ${entryLabel(directive, entry, observations)}` : 'not expected to load';
}

function configGroups(observations) {
  const groups = new Map();
  for (const observation of observations) {
    const group = groups.get(observation.physicalId);
    if (group) group.paths.push(observation.path);
    else groups.set(observation.physicalId, { ...observation, paths: [observation.path] });
  }
  return [...groups.values()];
}

function reportAliases(observations) {
  for (const group of configGroups(observations).filter(group => group.paths.length > 1)) info(`${group.paths.map(displayPath).join(' and ')} name the same config file; OpenCode reads it ${group.paths.length === 2 ? 'twice' : `${group.paths.length} times`}.`);
}

function reportConfigModel(model, observations, phase = 'current') {
  const groups = configGroups(observations).filter(group => model.entries.some(entry => entry.physicalId === group.physicalId)
    || group.document.legacy.present || group.document.plugins.entries.length);
  if (!groups.length) return;
  printScope();
  info(SCREEN[phase]);
  for (const group of groups) {
    info(`${group.scope === 'other' ? quote(group.path) : displayPath(group.path)}${group.scope === 'other' ? ' (project file; not edited by the installer)' : ''}:`);
    const rows = new Map();
    for (const entry of model.entries.filter(entry => entry.physicalId === group.physicalId)) rows.set(`${entry.key}:${entry.index}`, entry);
    const malformed = model.skipped.filter(entry => entry.physicalId === group.physicalId && isCorvusSpec(entry.spec));
    for (const entry of malformed) if (!rows.has(`${entry.key}:${entry.index}`)) rows.set(`${entry.key}:${entry.index}`, entry);
    const others = [...group.document.legacy.entries.map(entry => ['plugin', entry]), ...group.document.plugins.entries.map(entry => ['plugins', entry])]
      .filter(([key, entry]) => !rows.has(`${key}:${entry.index}`)).length;
    for (const entry of rows.values()) {
      const kept = entry.reason.code === 'malformed-entry' && entry.key === 'plugins' && (entry.form === 'tuple' || !uninstallMode);
      const legacyPin = entry.scope === 'global' && entry.key === 'plugin' && entry.kind === 'corvus' && entry.spec === V2_PLUGIN_ENTRY;
      const text = entryRow(entry, observations, `${effectText(entry, model, observations)}${kept ? '; left unchanged' : legacyPin ? '; the installer never edits the OpenCode 1 "plugin" key' : ''}`);
      (['active', 'deduplicated'].includes(entry.effect) && !legacyPin ? info : warn)(text);
    }
    if (others) info(`  ${others} other plugin ${others === 1 ? 'entry (not named corvus-ai) is' : 'entries (not named corvus-ai) are'} left unchanged.`);
  }
}

function finishEntry(entry, observations, directive = false) {
  const position = entryPosition(entry, observations);
  return `${directive ? 'Remove the directive' : entry.key === 'plugin' ? 'Delete' : 'Remove'} ${quote(entry.spec)}${directive ? '' : ` from ${quote(entry.key)}`} in ${quote(entry.path)}${position ? ` (line ${position.line})` : ''}.${entry.localIdentity ? '\n     Remove only the config entry, not the local directory; the installer leaves both unchanged.' : entry.key === 'plugin' && !directive ? '\n     The installer never edits the OpenCode 1 "plugin" key. Keep that entry only if OpenCode 1 still uses this file.' : ''}`;
}

function unidentifiedSteps(model, observations) {
  return distinctEntries(model.entries.filter(entry => entry.kind === 'local-unidentified')).map(entry =>
    `Check whether ${entryLabel(entry, undefined, observations)} is Corvus; if it is, remove that config entry or accept that it may load instead. The installer leaves local-path entries unchanged.`);
}

function reportUnidentifiedLocals(observations) {
  const entries = [];
  for (const observation of observations) for (const key of ['plugin', 'plugins']) {
    for (const entry of (key === 'plugin' ? observation.document.legacy : observation.document.plugins).entries) {
      if (identifyEntry(entry, key, observation.localIdentities?.[entry.spec]).kind !== 'local-unidentified') continue;
      entries.push({ ...entry, key, path: observation.path, physicalId: observation.physicalId, kind: 'local-unidentified' });
    }
  }
  for (const entry of distinctEntries(entries)) warn(`${dryRun ? 'Would keep' : 'Kept'} local plugin entry the installer could not identify: ${entryLabel(entry, undefined, observations)}.`);
  printSteps('To finish', unidentifiedSteps({ entries }, observations));
}

function distinctEntries(entries) {
  return [...new Map(entries.map(entry => [`${entry.physicalId}:${entry.key}:${entry.index}`, entry])).values()];
}

function pinEntry(model) {
  const ignored = new Set(model.skipped.map(entry => entry.id));
  return model.entries.find(entry => entry.scope === 'global' && entry.key === 'plugins' && entry.kind === 'corvus'
    && entry.spec === V2_PLUGIN_ENTRY && !ignored.has(entry.id));
}

function reportInstallResult(model, observations, changed, planned = false, qualifications = {}) {
  const reasons = [...(qualifications.reasons ?? [])];
  const steps = [];
  let level = planned ? 'info' : 'ok';
  let headline;
  const pin = quote(V2_PLUGIN_ENTRY);
  const saved = pinEntry(model);
  const where = saved ? ` in ${displayPath(saved.path)}` : '';
  const write = changed ? `${planned ? 'Would save' : 'Saved'} ${pin}${where}` : `${pin} is already saved${where}`;
  const untouched = !changed && !qualifications.acted;
  if (model.loaded.effect === 'active' && model.loaded.spec === V2_PLUGIN_ENTRY) {
    headline = `${write}; it is expected to load.${untouched && !qualifications.warning ? ' Nothing to change.' : ''}`;
    if (qualifications.suffix) headline = headline.replace(/\.$/, qualifications.suffix);
    if (qualifications.warning) level = 'warn';
  } else {
    level = 'warn';
    headline = `${write}, but what loads cannot be determined.`;
    if (model.loaded.effect === 'unresolved') reasons.push(`What loads cannot be determined because ${unresolvedReason(model, observations)}.`);
    else if (model.loaded.effect === 'active') {
      const winner = model.entries.find(entry => entry.id === model.loaded.entry);
      headline = `${write}, but OpenCode 2 is expected to load ${quote(winner.spec)} from the ${quote(winner.key)} key instead.`;
      steps.push(...distinctEntries(model.entries.filter(entry => entry.kind === 'corvus'
        && !(entry.scope === 'global' && entry.key === 'plugins' && entry.spec === V2_PLUGIN_ENTRY))).map(entry => finishEntry(entry, observations)), 'Restart opencode.');
    } else {
      headline = `${write}, but the pin is not expected to load.`;
      reasons.push(saved?.effect === 'disabled' ? `The saved pin is ${effectText(saved, model, observations)}.` : 'The saved entry is not predicted to load.');
      const directive = model.entries.find(item => item.id === saved?.reason.directive);
      if (directive) steps.push(finishEntry(directive, observations, true), 'Restart opencode.');
    }
    if (untouched) headline += ' Nothing was written.';
  }
  if (model.certainty === 'environment-dependent') reasons.push(SCREEN.environment);
  if (model.loaded.effect === 'active' && model.loaded.spec === V2_PLUGIN_ENTRY) {
    const duplicates = distinctEntries(model.entries.filter(entry => entry.kind === 'corvus' && entry.spec !== V2_PLUGIN_ENTRY
      && ['failed-duplicate', 'deduplicated'].includes(entry.effect)));
    if (duplicates.length) {
      level = 'warn';
      headline = headline.replace('Nothing to change.', 'The saved pin needs no change.');
      if (duplicates.every(entry => entry.effect === 'failed-duplicate')) reasons.push(`${duplicates.length} other Corvus ${duplicates.length === 1 ? 'entry is' : 'entries are'} still configured and expected to fail as ${duplicates.length === 1 ? 'a duplicate' : 'duplicates'}.`);
      else for (const entry of duplicates) reasons.push(`${entryLabel(entry, undefined, observations)} is still configured: ${effectText(entry, model, observations)}.`);
      steps.push(...duplicates.map(entry => finishEntry(entry, observations)));
      if (!steps.includes('Restart opencode.')) steps.push('Restart opencode.');
    }
  }
  if (model.loaded.effect !== 'active') {
    for (const entry of distinctEntries(model.entries.filter(entry => entry.kind === 'corvus' && entry.spec !== V2_PLUGIN_ENTRY))) {
      const step = finishEntry(entry, observations);
      if (!steps.includes(step)) steps.push(step);
    }
  }
  steps.push(...unidentifiedSteps(model, observations));
  if (steps.includes('Restart opencode.')) {
    steps.splice(steps.indexOf('Restart opencode.'), 1);
    steps.push('Restart opencode.');
  }
  printScope();
  printResult(level, headline, reasons, steps);
  reportPendingMigration();
}

function reportPendingMigration() {
  if (migrationFolderFound && !migrate) warn(`The migration folder reported above was left as found; '${INSTALLER_COMMAND} --migrate' refuses to run while it exists.`);
}

function interruptedState() {
  const configDir = safeRealpath(getV2ConfigDir());
  return { configDir, folder: inspectMigrationFolder(configDir), backups: findConfigBackups(configLocations.globalFiles) };
}

function reportRemovalHint(filePath, kind, proven = false) {
  const blocker = proven ? deleteCommandBlocker(filePath) : null;
  if (proven && !blocker) info(removalHint(filePath, kind));
  else info(`${quote(filePath)}: review it; remove it by hand if you no longer need it.${blocker ? ` No delete command is printed because ${blocker}.` : ''}`);
}

function deleteCommandBlocker(filePath) {
  const covered = [filePath, safeRealpath(filePath)].map(candidate => gate.covers(candidate)).find(found => found && found.code !== 'doubt');
  if (covered) return covered.member === 'plugin' ? 'it is, contains or is inside a directory configured as a local plugin' : `it ${protectionText(covered)}`;
  const doubts = doubtReasons();
  return doubts.length ? `${doubts.join(' and ')}, so this path may be configured as a local plugin` : null;
}

function folderEntryText(entry, status) {
  const kind = entry.label.split('/')[0].replace(/s$/, '');
  if (entry.type === 'unreadable') return `cannot be read (${failureCode(entry.code)})`;
  if (entry.type === 'link') return `link to ${quote(entry.linkTarget)}`;
  if (entry.type === 'dir' && entry.files === 0) return 'empty directory';
  const shape = entry.type === 'dir' ? `directory (${entry.files} ${entry.files === 1 ? 'file' : 'files'})` : entry.type === 'file' ? 'file' : 'not a file, directory or link';
  return `${shape}, ${{
    identical: `identical to the packaged ${kind}`, partial: `part of the packaged ${kind}; every file present is identical to the packaged one`,
    differs: `differs from the packaged ${kind}`, 'not-packaged': 'not a packaged name',
    unreadable: 'could not be read for comparison', unverifiable: 'not compared because the packaged files could not be read',
  }[status]}`;
}

function configsInside(folder) {
  return [...configLocations.globalFiles, ...configLocations.otherFiles].flatMap(file => {
    const resolved = resolveReferent(file, fsFacade);
    const relative = resolved.refused || resolved.kind === 'absent' ? '..' : path.relative(folder, resolved.referent);
    return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? [] : [{ file, referent: resolved.referent }];
  });
}

function pinFact(inspected) {
  const pin = quote(V2_PLUGIN_ENTRY);
  const holder = inspected.observations.find(item => item.scope === 'global' && item.document.plugins.entries.some(entry => entry.spec === V2_PLUGIN_ENTRY));
  if (holder) return `The global config currently has ${pin} in "plugins" (${displayPath(holder.path)}).`;
  return inspected.refused ? `Whether the global config has ${pin} in "plugins" could not be determined: a global config file could not be inspected.`
    : `The global config currently does not have ${pin} in "plugins".`;
}

function reportMigrationFolder(folder, configDir, { inspected, own = false } = {}) {
  if (folder.state === 'absent') return;
  const where = quote(folder.path);
  if (folder.state === 'unknown') {
    warn(`Cannot check for a migration folder at ${where}: ${failureCode(folder.code)}.`);
    return;
  }
  migrationFolderFound = true;
  const untouched = own ? '' : ' This run leaves it as found.';
  if (folder.state === 'not-directory') warn(`${where} exists but is not a directory${folder.type === 'link' ? ` (it is a link to ${quote(folder.linkTarget ?? '')})` : folder.type === 'file' ? ' (it is a file)' : ''}; the installer does not recognize it.${untouched}`);
  else if (folder.state === 'unreadable') warn(`The migration folder ${where} exists but cannot be listed: ${failureCode(folder.code)}.${untouched}`);
  else if (!folder.entries.length) warn(`The migration folder ${where} exists and is empty${own ? '.' : '; an earlier migration may have been interrupted.'}${untouched}`);
  else if (own) warn(`The migration folder ${where} still holds ${folder.entries.length} ${folder.entries.length === 1 ? 'entry' : 'entries'}:`);
  else if (folder.shaped) warn(`The migration folder ${where} exists; an earlier migration may have been interrupted.${untouched} It holds ${folder.entries.length} ${folder.entries.length === 1 ? 'entry' : 'entries'}, listed as found:`);
  else warn(`The migration folder ${where} exists and holds content the installer does not recognize.${untouched} It holds ${folder.entries.length} ${folder.entries.length === 1 ? 'entry' : 'entries'}, listed as found:`);
  const entries = folder.entries ?? [];
  const hollow = entry => entry.type === 'dir' && entry.files === 0;
  const compared = entries.filter(entry => ['file', 'dir'].includes(entry.type) && !hollow(entry));
  const statuses = new Map(comparePackagedItems(compared).map((status, index) => [compared[index], status]));
  for (const entry of entries) warn(`  ${quote(entry.label)}: ${folderEntryText(entry, statuses.get(entry) ?? 'not-packaged')}`);
  const linked = folder.state === 'listed' ? configsInside(folder.path) : [];
  for (const { file, referent } of linked) warn(`The config file ${quote(file)} resolves to ${quote(referent)} inside this folder; moving or deleting that entry changes the config OpenCode reads.`);
  if (inspected) warn(pinFact(inspected));
  if (folder.state !== 'listed') {
    warn(`Review ${where} by hand and move or remove it${own ? '' : `; '${INSTALLER_COMMAND} --migrate' refuses to run while it exists`}.`);
    return;
  }
  const duplicate = !deleteCommandBlocker(folder.path) && entries.every(entry => entry.type === 'link' || hollow(entry) || ['identical', 'partial'].includes(statuses.get(entry)));
  if (entries.length && folder.shaped && own) warn(`To finish the removal, delete the folder; to keep an entry instead, first move it back to the same relative path under ${quote(configDir)} without overwriting anything.`);
  else if (entries.length && folder.shaped) warn(`The labels are the names found in the folder, not a verified record of where the entries came from. To undo the migration, move each entry back to the same relative path under ${quote(configDir)} without overwriting anything; to finish it, delete the folder. Then run '${INSTALLER_COMMAND} --migrate' again.`);
  else if (entries.length) warn(`Review it by hand: move anything you want to keep out of it, then delete the folder.${own ? '' : ` Then run '${INSTALLER_COMMAND} --migrate' again.`}`);
  if (duplicate) {
    warn(entries.length ? 'Nothing in it is unique: every entry is a link, an empty directory or holds only files identical to packaged ones. To delete it:' : 'To delete it:');
    warn(removalHint(folder.path, 'directory'));
  }
}

function printNames(names, print = info) {
  let line = '  ';
  for (const name of names) {
    const value = quote(name);
    if (line.length > 2 && line.length + value.length + 2 > 92) {
      print(`${line},`);
      line = '  ';
    }
    line += `${line.length > 2 ? ', ' : ''}${value}`;
  }
  if (line.length > 2) print(line);
}

function migrationStep(step) {
  return { staging: 'creating the migration folder', move: 'moving a manual-install item', recheck: 'rechecking a manual-install item',
    verify: 'checking a set-aside Corvus file', commit: 'saving configuration', purge: 'removing set-aside items', parents: 'removing an emptied directory',
    cleanup: 'removing the migration folder', validate: 'validating migration inputs',
  }[step] ?? 'processing manual-install items';
}

function reportMigrationOutcome(result, configDir) {
  const staging = path.join(configDir, '.corvus-ai-migration');
  if (result.failure) {
    const print = result.outcome === 'committed' ? warn : err;
    if (result.failure.step === 'verify') print(`Could not verify manual-install item ${quote(result.failure.path)} as a Corvus file after inspection: ${failureCode(result.failure.code)}.`);
    else print(`Migration failed while ${migrationStep(result.failure.step)} for ${quote(result.failure.path)} (${failureCode(result.failure.code)}).`);
  }
  if (result.outcome === 'restored') {
    if (result.failure?.step === 'verify') err('Nothing was removed. Configuration was left unchanged.');
  } else if (result.outcome === 'committed') {
    if (result.leftovers.length) warn(`Configuration saved, but migration cleanup is incomplete in ${quote(staging)}.`);
  } else if (result.outcome !== 'refused') err(message`Migration could not finish; inspect the items in ${staging} before making further changes.`);
  for (const file of result.remaining) err(message`Config rollback is unfinished at ${file}; review this file before making further changes.`);
  reportLeftoverBackups(result.backups, result.outcome === 'committed');
  for (const leftover of result.leftovers) warn(message`Migration leftover: ${leftover}.`);
  for (const entry of result.entries.filter(entry => entry.action === 'kept')) err(`Could not put ${quote(entry.original)} back (${failureCode(entry.reason)}); it remains at ${quote(entry.staged)}.`);
  if (result.leftovers.length) reportMigrationFolder(inspectMigrationFolder(configDir), configDir, { own: true });
  return result.outcome === 'committed' && !result.leftovers.length && !result.failure;
}

function fileFacts(file, name) {
  if (file.kind === 'absent') return `the ${name} does not exist`;
  if (file.kind === 'unreadable') return `the ${name} cannot be checked (${failureCode(file.code)})`;
  if (file.kind !== 'file') return `the ${name} is ${{ link: 'a symbolic link', dir: 'a directory' }[file.kind] ?? 'not a regular file'}`;
  return `the ${name} is ${file.size} ${file.size === 1 ? 'byte' : 'bytes'}, modified ${new Date(file.mtimeMs).toISOString()}${file.nlink > 1 ? ', and has more than one hard link' : ''}`;
}

function reportConfigBackup({ path: file, referent, backup, config, identical }) {
  const single = item => item.kind === 'file' && item.nlink === 1;
  const covered = gate.covers(backup.path);
  warn(`The name the installer uses for the backup of ${quote(file)}${referent === file ? '' : `, which resolves to ${quote(referent)},`} is taken: ${quote(backup.path)}.`);
  if (covered?.member === 'document') {
    warn(`  That path ${protectionText(covered)}, so it is not treated as a backup and no command is printed. The installer needs the name free before it writes: give that config file another name or location.`);
    return;
  }
  const blocker = covered?.code === 'unresolved' ? `the backup ${protectionText(covered)}`
    : !single(backup) ? 'the backup is not a regular file with a single link'
      : !single(config) ? `the config file ${config.kind === 'absent' ? 'does not exist' : 'is not a regular file with a single link'}`
        : [backup.path, referent].some(item => shellWord(item) === null) ? 'a path holds characters that cannot be written safely in a command' : null;
  warn('  The installer makes this backup before it rewrites a config file in place and removes it afterwards, so an earlier run may have been interrupted. This run leaves both files as found.');
  warn(`  Observed: ${fileFacts(config, 'config file')}; ${fileFacts(backup, 'backup')}${identical === null ? '' : `; their bytes ${identical ? 'are identical' : 'differ'}`}.`);
  warn('  The installer cannot verify that the backup is the complete earlier config.');
  if (blocker) {
    warn(`  No command is printed because ${blocker}. Review both by hand: put the content you want into the config file, then delete or move ${quote(backup.path)}.`);
    return;
  }
  warn('  To keep the current config, delete the backup:');
  warn(`    ${removalHint(backup.path, 'file')}`);
  if (identical) return;
  warn('  To go back to the backup, copy its bytes onto the config file in place, then delete the backup:');
  warn(`    cat -- ${shellWord(backup.path)} > ${shellWord(referent)} && ${removalHint(backup.path, 'file')}`);
}

function reportInterruptedState(state, inspected) {
  for (const found of state.backups) reportConfigBackup(found);
  reportMigrationFolder(state.folder, state.configDir, { inspected });
  if (!state.backups.length) return false;
  closeRefusal('config-backup', state.backups[0].backup.path);
  return true;
}

function replacementsFor(plan, observations) {
  return plan.changes.map(change => ({
    path: change.path, expected: observations.find(item => item.physicalId === change.physicalId).bytes,
    next: Buffer.from(change.next, 'utf8'),
  }));
}

function predictedObservations(plan, observations) {
  return observations.map(observation => {
    const replacement = plan.changes.find(change => change.physicalId === observation.physicalId);
    return replacement ? { ...observation, document: readDocument(replacement.next, { env: process.env }) } : observation;
  });
}

function reportConfigWrites(changes, planned = false) {
  for (const change of changes) info(`${verb(change.expected === null ? 'create' : 'update', planned)} ${displayPath(change.path)}${planned && change.expected === null ? ` with "plugins": [${quote(V2_PLUGIN_ENTRY)}]` : ''}.`);
}

function installTarget(plan, observations) {
  return (plan && pinEntry(plan.predicted)?.path)
    ?? observations.find(item => item.scope === 'global' && item.document.status !== 'absent')?.path ?? configLocations.globalFiles[0];
}

function failureStep(step) {
  return { backup: 'making its backup', create: 'creating it', write: 'writing it', restore: 'restoring it', read: 'reading it',
    unlink: 'removing it', rmdir: 'removing a directory', check: 'checking for changes', resolve: 'following the file path', mkdir: 'creating its directory',
    aliases: 'checking file aliases', validate: 'checking the proposed change',
  }[step] ?? 'checking it';
}

function failureCode(code) {
  const phrase = { EACCES: 'permission denied', EPERM: 'permission denied', ENOTDIR: 'not a directory', EMLINK: 'too many links',
    EINVAL: 'invalid value', ENOENT: 'file or directory not found', EEXIST: 'the destination already exists', EISDIR: 'is a directory',
    ELOOP: 'too many symbolic links', ENOTEMPTY: 'directory is not empty', EROFS: 'read-only filesystem', ENOSPC: 'no space left',
    EXDEV: 'the paths are on different filesystems', EIO: 'input/output error', EBADF: 'invalid file descriptor', EBUSY: 'item is in use',
    EPROTECTED: 'the path is protected',
  }[code];
  return phrase ? `${phrase} (${quote(code)})` : 'the file operation could not finish';
}

function restoredText(files) {
  return `${files.map(displayPath).join(' and ')} ${files.length === 1 ? 'was' : 'were'} restored in place to ${files.length === 1 ? 'its' : 'their'} earlier content`;
}

function reportLeftoverBackups(backups, saved) {
  for (const backup of backups) (saved ? warn : err)(`${saved ? 'The config is saved, but its backup' : 'The backup'} ${quote(backup)} ${saved ? 'could not be removed; delete it by hand once you no longer need the earlier content' : 'was left in place; review it before making further changes'}. The installer reports it and refuses to run while it exists.`);
  if (backups.length) process.exitCode = 1;
  backupLeft ||= saved && backups.length > 0;
}

function reportCommitFailure(committed) {
  err(`Could not save ${quote(committed.failure.path)} while ${failureStep(committed.failure.step)} (${failureCode(committed.failure.code)}).`);
  for (const filePath of committed.remaining) err(message`Remains changed: ${filePath}.`);
  for (const failure of [...committed.restoreFailures, ...committed.cleanupFailures]) err(`Could not recover ${quote(failure.path)} while ${failureStep(failure.step)} (${failureCode(failure.code)}).`);
  reportLeftoverBackups(committed.backups, false);
  closeRefusal('filesystem', committed.failure.path, { failure: true, summary: committed.remaining.length ? 'Config rollback has unfinished paths listed above.'
    : committed.restored.length ? `${restoredText(committed.restored)}; no other file was changed.${committed.backups.length ? ' Cleanup problems are reported above.' : ''}`
      : committed.cleanupFailures.length ? 'No config file was changed; cleanup problems are reported above.' : unchangedSummary() });
}

function reportBlocked(plan, observations, targetPath) {
  for (const block of plan?.blocked ?? []) {
    const observation = observations.find(item => item.path === block.path);
    const refusal = block.refusal ?? block;
    const token = observation?.document.tokens?.find(token => token.offset === refusal.offset);
    reportDiagnostics([{ level: 'error', path: block.path ?? targetPath, text: observation?.document.text, ...refusal, ...(token ? { raw: token.raw } : {}) }]);
  }
}

function commitInstallPlan(plan, observations) {
  const committed = commitReplacements(replacementsFor(plan, observations), { fs: fsFacade, gate });
  if (!committed.committed) {
    reportCommitFailure(committed);
    return false;
  }
  reportConfigWrites(plan.changes);
  reportLeftoverBackups(committed.backups, true);
  return true;
}

async function installV2() {
  const interrupted = interruptedState();
  const inspected = inspectInstallConfigs();
  buildGate(inspected);
  const { observations, refused, diagnostics } = inspected;
  const options = { env: process.env, uninspectedSources: configLocations.uninspectedSources, discoveryQualifications: configLocations.discoveryQualifications };
  let plan;
  if (!refused) {
    try { plan = planInstall(observations, V2_PLUGIN_ENTRY, options); } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      diagnostics.push({ level: 'error', path: configLocations.globalFiles[0], code: 'too-deep' });
    }
  }
  const targetPath = installTarget(plan, observations);
  printV2Header('Plugin Installer', targetPath);
  if (reportInterruptedState(interrupted, inspected)) return;
  if (refused || !plan || plan.blocked.length) {
    reportDiagnostics(diagnostics);
    if (!refused) reportBlocked(plan, observations, targetPath);
    reportUnidentifiedLocals(observations);
    closeRefusal(diagnostics.find(item => item.level === 'error')?.code ?? plan?.blocked[0]?.refusal?.code ?? plan?.blocked[0]?.code, targetPath);
    return;
  }
  reportDiagnostics(diagnostics);
  if (plan.changes.length) printV2CompatibilityNotice(targetPath);
  reportAliases(observations);
  reportConfigModel(plan.current, observations);
  for (const observation of observations.filter(item => item.scope === 'global' && item.document.status === 'empty')) {
    if (!plan.changes.some(change => change.physicalId === observation.physicalId)) warn(message`Empty config ${observation.path} is ignored by the host and will be left unchanged.`);
  }
  if (dryRun) reportConfigWrites(plan.changes, true);
  if (dryRun && plan.changes.length) reportConfigModel(plan.predicted, predictedObservations(plan, observations), 'planned');
  if (dryRun) {
    reportInstallResult(plan.predicted, predictedObservations(plan, observations), Boolean(plan.changes.length), Boolean(plan.changes.length));
    printDocs();
    info('Dry run complete. No files were changed.');
    return;
  }
  if (!plan.changes.length) {
    reportInstallResult(plan.current, observations, false);
    printDocs();
    return;
  }
  if (!commitInstallPlan(plan, observations)) return;
  const reread = inspectInstallConfigs();
  if (reread.refused) {
    reportDiagnostics(reread.diagnostics.filter(item => item.level === 'error'));
    warn('Config entry saved, but its effect could not be verified after the write.');
    closeRefusal('saved-effect', targetPath, { failure: true, summary: 'The config entry was saved, but its effect could not be verified.' });
    return;
  }
  let model;
  try { model = modelPluginEffects(reread.observations, options); } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    warn('Config entry saved, but its effect is too deeply nested to verify safely.');
    closeRefusal('saved-effect', targetPath, { failure: true, summary: 'The config entry was saved, but its effect could not be verified.' });
    return;
  }
  reportConfigModel(model, reread.observations, 'saved');
  reportInstallResult(model, reread.observations, true);
  if (model.loaded.effect === 'active' && model.loaded.spec === V2_PLUGIN_ENTRY) printV2NextSteps();
  else printDocs();
  printV2XdgTip();
}

// ---------------------------------------------------------------------------
// Uninstall flow
// ---------------------------------------------------------------------------
async function uninstall() {
  const interrupted = interruptedState();
  const inspected = inspectInstallConfigs({ leaveUnresolved: true });
  buildGate(inspected);
  const { observations, diagnostics } = inspected;
  const options = { env: process.env, uninspectedSources: configLocations.uninspectedSources, discoveryQualifications: configLocations.discoveryQualifications };
  printV2Header('Plugin Uninstaller', getV2ConfigDir());
  if (reportInterruptedState(interrupted, inspected)) return;
  const seenDiagnostics = new Set();
  let plan;
  try { plan = planUninstall(observations, options); } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    err('Cannot plan uninstall: config is too deeply nested to edit safely.');
  }
  if (inspected.refused || !plan || plan.blocked.length) {
    reportUninstallDiagnostics(diagnostics, observations, seenDiagnostics);
    if (plan && !inspected.refused) for (const block of plan.blocked) {
      const observation = observations.find(item => item.path === block.path);
      reportDiagnostics([{ level: 'error', path: block.path ?? getV2ConfigDir(), text: observation?.document.text, ...(block.refusal ?? block) }]);
    }
    closeRefusal(diagnostics.find(item => item.level === 'error')?.code ?? plan?.blocked[0]?.refusal?.code ?? plan?.blocked[0]?.code, getV2ConfigDir());
    return;
  }
  reportUninstallDiagnostics(diagnostics, observations, seenDiagnostics);
  const leftovers = reportPackages();
  reportAliases(observations);
  reportConfigModel(plan.current, observations);
  const removed = [];
  for (const change of plan.changes) {
    const indexes = new Set(change.operations.filter(op => op.type === 'remove').map(op => op.index));
    const entries = plan.current.entries.filter(entry => entry.path === change.path && entry.key === 'plugins' && indexes.has(entry.index));
    removed.push(...entries);
  }
  for (const document of plan.unchanged) warn(message`Config file ${document.path} is left unchanged because of a substitution in a plugin entry or property name.`);
  const predicted = predictedObservations(plan, observations);
  const prompting = !force && plan.changes.length > 0;
  if (dryRun || prompting) {
    if (removed.length) info('Would remove:');
    for (const entry of removed) info(`  ${quote(entry.spec)} from ${quote(entry.key)} in ${displayPath(entry.path)}.`);
    reportEmptiedKeys(plan.changes, true);
  }
  if (plan.changes.length && (dryRun || prompting)) reportConfigModel(plan.predicted, predicted, 'planned');
  if (!(plan.predicted.loaded.effect === 'active' && plan.predicted.entries.find(entry => entry.id === plan.predicted.loaded.entry)?.scope === 'other')
      && plan.predicted.entries.some(entry => entry.scope === 'other' && entry.kind === 'corvus')) {
    warn('Project files keep their Corvus entries; those can load once the global entry is removed.');
  }
  if (dryRun) {
    reportUninstallResult(plan.predicted, predicted, removed, true, leftovers);
    printDocs();
    info('Dry run complete. No files were changed.');
    return;
  }
  if (plan.changes.length) {
    const consent = await confirm(`Remove ${removed.length} Corvus ${removed.length === 1 ? 'entry' : 'entries'} from ${[...new Set(removed.map(entry => entry.path))].map(displayPath).join(' and ')}?`, { force });
    if (consent.reason !== 'forced') process.stdout.write('\n');
    if (!consent.confirmed) {
      if (consent.reason === 'unanswered') {
        err('No confirmation answer received.');
        closeRefusal('unanswered');
      } else closeRefusal(undefined, undefined, { cancelled: true });
      return;
    }
    if (consent.reason !== 'forced' && !revalidateConfigs(observations)) return;
  }
  const committed = commitReplacements(replacementsFor(plan, observations), { fs: fsFacade, gate });
  if (!committed.committed) {
    reportCommitFailure(committed);
    return;
  }
  for (const entry of removed) info(`Removed ${quote(entry.spec)} from ${quote(entry.key)} in ${displayPath(entry.path)}.`);
  reportEmptiedKeys(plan.changes);
  reportConfigWrites(plan.changes);
  reportLeftoverBackups(committed.backups, true);
  const reread = inspectInstallConfigs({ leaveUnresolved: true });
  reportUninstallDiagnostics(reread.diagnostics, reread.observations, seenDiagnostics);
  const model = modelPluginEffects(reread.observations, options);
  if (plan.changes.length && (!prompting || JSON.stringify(model) !== JSON.stringify(plan.predicted))) reportConfigModel(model, reread.observations, 'saved');
  reportUninstallResult(model, reread.observations, removed, false, leftovers);
  printDocs();
  if (reread.refused) closeRefusal('saved-effect', getV2ConfigDir(), { failure: true, summary: 'Config changes are reported above; the config could not be fully inspected afterward.' });
}

function reportEmptiedKeys(changes, planned = false) {
  for (const change of changes) {
    const after = readDocument(change.next).plugins;
    if (!after.present) info(`The emptied "plugins" key ${planned ? 'would be' : 'was'} removed from ${displayPath(change.path)}.`);
    else if (!after.entries.length) warn(`"plugins" in ${displayPath(change.path)} ${planned ? 'would stay' : 'stays'} as an empty array because the property carries a comment; OpenCode 1.18.15 and older reject a config containing "plugins".`);
  }
}

function inspectionFailure({ step, code }) {
  const reason = { 'classify-root': 'it is not a directory', 'classify-node-modules': 'it is not a real directory', 'classify-manifest': 'it is not a regular file',
    'classify-package': 'it is not a directory or a link', 'classify-package-manifest': 'it has no regular package.json of its own',
    'package-name': 'its package name could not be read as corvus-ai', parse: 'it is not valid JSON', read: 'it could not be read',
  }[step] ?? 'it could not be checked';
  return `${reason} (${failureCode(code)})`;
}

function reportUninstallDiagnostics(diagnostics, observations, seen) {
  reportDiagnostics(diagnostics.filter(item => {
    const physical = observations.find(observation => observation.path === item.path)?.physicalId ?? item.path;
    const key = `${physical}:${item.code}:${item.raw ?? item.offset ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }));
}

function safeRealpath(filePath) {
  try { return fsFacade.realpathSync(filePath); } catch { return path.resolve(filePath); }
}

function reportPackageItem(item, label) {
  const where = quote(item.path);
  if (item.kind === 'location') warn(`${label} location ${where} was not inspected: ${inspectionFailure(item.failure)}.`);
  else if (item.kind === 'modules') warn(`${where} was not inspected: ${inspectionFailure(item.failure)}.`);
  else if (item.kind === 'manifest' && item.failure) warn(`${label} manifest ${where} was not inspected: ${inspectionFailure(item.failure)}. Whether it lists corvus-ai is unknown.`);
  else if (item.kind === 'manifest') {
    warn(`${label} manifest ${where} lists corvus-ai in "dependencies" (${item.lines.length === 1 ? 'line' : 'lines'} ${item.lines.join(', ')}) and is left unchanged.`);
    info(`Remove that "corvus-ai" entry from ${where} by hand if you no longer need it.`);
  } else {
    warn(`${label} leftover at ${where} is left unchanged.${item.kind === 'link' ? ` It is a link to ${quote(item.target)}; the installer does not follow it.` : ''}`);
    if (item.failure) warn(`  ${inspectionFailure(item.failure)}, so it is not treated as Corvus.`);
    reportRemovalHint(item.path, item.kind === 'link' ? 'link' : 'directory', !item.failure);
  }
}

function reportPackages() {
  const reported = new Set();
  let found = 0;
  for (const [root, label] of [[path.resolve(getXdgCacheHome(), 'opencode'), 'Package'], [getV2ConfigDir(), 'Package'], [path.join(process.cwd(), '.opencode'), 'Project package']]) {
    const physical = safeRealpath(root);
    if (reported.has(physical)) continue;
    reported.add(physical);
    const items = inspectPackageLocation(label === 'Package' ? physical : root);
    for (const item of items) reportPackageItem(item, label);
    found += items.filter(item => !item.failure || item.kind === 'package').length;
    if (label === 'Package' && !items.length) info(message`No corvus-ai package or dependency found in ${root}.`);
  }
  for (let current = process.cwd();; current = path.dirname(current)) {
    if (!reported.has(safeRealpath(current))) {
      const modules = path.join(current, 'node_modules');
      try {
        const stat = fsFacade.lstatSync(modules);
        if (stat.isDirectory()) {
          const packagePath = path.join(modules, 'corvus-ai');
          try {
            const entry = inspectPackage(packagePath);
            if (entry) {
              found++;
              warn(message`Stale package ${packagePath} is left unchanged.`);
              reportRemovalHint(packagePath, entry.kind === 'link' ? 'link' : 'directory', true);
            }
          } catch {
            found++;
            warn(message`${packagePath} was not verified as the Corvus package and is left unchanged.`);
            reportRemovalHint(packagePath, 'directory');
          }
        } else if (stat.isSymbolicLink()) warn(message`Linked node_modules at ${modules} was not inspected.`);
      } catch (error) { if (error.code !== 'ENOENT') warn(`Cannot inspect ${quote(modules)}: ${failureCode(error.code)}.`); }
    }
    if (path.dirname(current) === current) break;
  }
  return found > 0;
}

function remainingGlobalCorvus(model, observations) {
  const remaining = new Map();
  for (const observation of observations.filter(item => item.scope === 'global')) {
    for (const key of ['plugin', 'plugins']) {
      for (const entry of (key === 'plugin' ? observation.document.legacy : observation.document.plugins).entries) {
        const evidence = entry.spec === undefined && entry.span && observation.document.text
          ? readDocument(`{"plugins":[${observation.document.text.slice(entry.span.offset, entry.span.offset + entry.span.length)}]}`).plugins.entries[0] : entry;
        if (!isCorvusSpec(evidence?.spec) && identifyEntry(evidence, key, observation.localIdentities?.[evidence?.spec]).kind !== 'corvus') continue;
        const row = [...model.entries, ...model.skipped].find(row => row.physicalId === observation.physicalId && row.key === key && row.index === entry.index);
        remaining.set(`${observation.physicalId}:${key}:${entry.index}`, { ...row, ...entry, spec: evidence.spec,
          form: evidence.form, key, path: observation.path, physicalId: observation.physicalId });
      }
    }
  }
  for (const entry of model.entries.filter(entry => entry.scope === 'other' && entry.kind === 'corvus')) {
    remaining.set(`${entry.physicalId}:${entry.key}:${entry.index}`, entry);
  }
  return [...remaining.values()];
}

function reportUninstallResult(model, observations, removed, planned, leftovers) {
  const remaining = remainingGlobalCorvus(model, observations);
  const complete = !remaining.length && model.certainty === 'resolved' && !model.loaded.qualified && model.loaded.effect !== 'active' && model.loaded.effect !== 'unresolved';
  const level = complete ? planned ? 'info' : 'ok' : 'warn';
  const files = [...new Set(removed.map(entry => entry.path))].map(displayPath).join(' and ');
  let headline = removed.length ? `${verb('remove', planned)} ${removed.length} Corvus ${removed.length === 1 ? 'entry' : 'entries'} from ${files}.`
    : remaining.some(entry => entry.key === 'plugins' && entry.scope !== 'other') ? `No Corvus entry ${planned ? 'would be' : 'was'} removed from "plugins" in the global config files.` : 'Nothing to remove from global Corvus entries in "plugins".';
  if (removed.length && complete) headline += ' No inspected config file is expected to load Corvus.';
  else if (remaining.length || model.loaded.effect === 'active') headline = headline.replace(/\.$/, `, but Corvus ${planned ? 'would still be' : 'is still'} configured:`);
  const reasons = [];
  const steps = [];
  for (const entry of remaining) {
    const winner = finalWinner(entry, model);
    const directive = model.entries.find(item => item.id === winner?.reason?.directive);
    reasons.push(`${entryLabel(entry, undefined, observations)} is still configured: ${effectText(entry, model, observations)}${directive?.scope === 'other' ? '; it is still expected to load in projects without that directive' : ''}.`);
    if (entry.reason?.code !== 'malformed-entry') steps.push(finishEntry(entry, observations));
  }
  if (model.loaded.effect === 'unresolved') reasons.push(`What loads cannot be determined because ${unresolvedReason(model, observations)}.`);
  steps.push(...unidentifiedSteps(model, observations));
  if (model.certainty === 'environment-dependent') reasons.push(SCREEN.environment);
  if (steps.length) steps.push('Restart opencode.');
  if (removed.length || remaining.length) printScope();
  printResult(level, headline, reasons, steps);
  if (leftovers) info('The corvus-ai package items reported above are left in place; the installer never deletes packages or edits package.json.');
  reportPendingMigration();
}

// ---------------------------------------------------------------------------
// Migrate flow
// ---------------------------------------------------------------------------
function reportManualScan(scan, preview) {
  info(scan.items.length || scan.mentions.length ? 'Manual install found:' : 'Manual-install inspection:');
  if (scan.corpus.status !== 'readable') warn("The plugin's bundled files could not be read, so no manual-install item can be verified as a Corvus file. Nothing will be removed; the plugin entry can still be installed.");
  const owned = selectManualInstallItems(scan);
  const asking = !dryRun && canAskDiffering(scan);
  const retainedAction = asking ? 'Found' : dryRun ? 'Would keep' : 'Kept';
  const action = preview ? 'Would remove' : 'To remove:';
  for (const location of new Set(owned.filter(item => item.class === 'owned-copy').map(item => item.location))) {
    const copies = owned.filter(item => item.class === 'owned-copy' && item.location === location);
    info(`${action} ${copies.length} unchanged ${copies.length === 1 ? 'copy' : 'copies'} from ${quote(`${location}/`)}:`);
    printNames(copies.map(item => `${item.name}${item.type === 'dir' ? '/' : ''}`));
  }
  const incomplete = scan.items.filter(item => item.class === 'differing' && item.reason === 'incomplete-copy');
  if (incomplete.length) {
    warn(`${retainedAction} ${incomplete.length} incomplete ${incomplete.length === 1 ? 'copy' : 'copies'} (some bundled skill files are missing; every file present is unchanged):`);
    for (const item of incomplete) warn(`  ${quote(item.path)}`);
    warn(`OpenCode may load ${incomplete.length === 1 ? 'it' : 'them'} instead of, or alongside, the packaged ${incomplete.length === 1 ? 'skill' : 'skills'} of the same name until removed.`);
    if (!asking && !dryRun) reportCopyReview(incomplete);
  }
  for (const checkout of new Set(owned.filter(item => item.class === 'owned-link').map(item => item.checkoutRoot))) {
    const links = owned.filter(item => item.class === 'owned-link' && item.checkoutRoot === checkout);
    info(`${action} ${links.length === 1 ? 'link' : 'links'} ${links.map(item => quote(item.label)).join(', ')} (the checkout ${quote(checkout)} is kept).`);
    for (const item of links) for (const hidden of item.hiddenDetails ?? []) {
      warn(`  ${quote(hidden.label)}${hidden.packaged ? ' in the checkout differs from the packaged version; after the link is removed this copy is no longer read from the config directory.' : ' exists only in the checkout; after the link is removed it is no longer read from the config directory.'}`);
    }
  }
  const differing = scan.items.filter(item => item.class === 'differing' && item.reason !== 'incomplete-copy');
  if (differing.length) {
    warn(`${retainedAction} ${differing.length} edited ${differing.length === 1 ? 'copy' : 'copies'} (same name as a Corvus file, different content). OpenCode may load ${differing.length === 1 ? 'it' : 'them'} instead of, or alongside, the packaged version until removed:`);
    for (const item of differing) warn(`  ${quote(item.path)}`);
    if (!asking && !dryRun) reportCopyReview(differing);
  }
  if (asking) info('You will be asked about these copies separately.');
  const guarded = scan.items.filter(item => item.protection);
  for (const protection of new Set(guarded.map(item => item.protection))) {
    const items = guarded.filter(item => item.protection === protection);
    warn(`${dryRun ? 'Would keep' : 'Kept'} ${items.length} ${items.length === 1 ? 'item, which' : 'items, each of which'} ${protection}:`);
    printNames(items.map(item => item.label), warn);
  }
  const kept = retainedManualInstallItems(scan).filter(item => item.class === 'not-owned' && !item.protection);
  for (const location of new Set(kept.map(item => item.location))) {
    const items = kept.filter(item => item.location === location);
    const unrelated = items.filter(item => !isNamedKeptItem(item) && ['name-not-packaged', 'unsupported-entry'].includes(item.reason) && item.type !== 'link');
    if (unrelated.length > 3) info(`${unrelated.length} other files in ${quote(`${location}/`)} are left untouched.`);
    for (const item of items.filter(item => unrelated.length <= 3 || !unrelated.includes(item))) {
      const sameName = isNamedKeptItem(item);
      const kind = item.location.startsWith('agent') ? 'agent' : item.location.startsWith('command') ? 'command' : 'skill';
      const skillFile = sameName && kind === 'skill' && item.type === 'file' && item.name === `${item.packagedName}.md`;
      const reason = skillFile ? "a skill file with a packaged skill's name" : { 'name-not-packaged': 'not a Corvus file; left unchanged', 'unsupported-entry': 'not a Corvus file; left unchanged',
        'corpus-missing': 'packaged files could not be read', 'corpus-unreadable': 'packaged files could not be read',
        'corpus-not-directory': 'packaged files could not be read', 'corpus-invalid-entry': 'packaged files could not be read',
        'non-regular': 'not a Corvus file; left unchanged', 'unverified-checkout': 'not a verified Corvus checkout',
        'unexpected-link-target': 'the link points outside the expected Corvus location', 'dangling-link': 'the link has no target',
        unreadable: 'the item could not be read',
      }[item.reason] ?? 'it could not be verified as a Corvus file';
      (sameName ? warn : info)(`${dryRun ? 'Would keep' : 'Kept'} ${quote(sameName ? item.path : item.label)} (${reason})${item.linkTarget ? `; link target ${quote(item.linkTarget)}` : ''}${sameName ? `; OpenCode may load it instead of, or alongside, the packaged ${kind} of the same name until it is removed` : ''}.`);
    }
  }
  if (kept.some(isNamedKeptItem)) info('Review the kept items above and remove them by hand if you no longer need them. The installer leaves them unchanged.');
  for (const item of scan.mentions) info(`${displayPath(item.path)} is left in place; the migration never removes it.`);
  if (!owned.length && !differing.length && !incomplete.length) info('No removable Corvus files found.');
}

function reportCopyReview(items) {
  info(`Review ${items.length === 1 ? 'it' : 'them'} and remove ${items.length === 1 ? 'it' : 'them'} by hand if you no longer need ${items.length === 1 ? 'it' : 'them'}, or run '${INSTALLER_COMMAND} --migrate' in a terminal without --force and answer yes to the second question.`);
}

function isNamedKeptItem(item) {
  return item.class === 'not-owned' && typeof item.packagedName === 'string' && item.reason !== 'dangling-link';
}

function retainedNameItems(scan, consent = {}) {
  return retainedManualInstallItems(scan, consent).filter(item => item.class === 'differing' || isNamedKeptItem(item));
}

function reportMigrationResult(model, observations, changed, retained, { complete = true, planned = false, removed = false, acted = removed } = {}) {
  const reasons = [];
  if (retained.length) reasons.push(planned
    ? `${retained.length} ${retained.length === 1 ? 'item' : 'items'} listed above would be kept and may still load instead of, or alongside, packaged files.`
    : `${retained.length} kept ${retained.length === 1 ? 'item' : 'items'} listed above may still load instead of, or alongside, packaged files.`);
  if (!complete) reasons.push('Migration cleanup remains incomplete.');
  reportInstallResult(model, observations, changed, planned, {
    warning: retained.length > 0 || !complete, acted,
    suffix: removed ? `. The manual install ${planned ? 'would be' : 'is'} removed.` : undefined,
    reasons,
  });
}

function canAskDiffering(scan) {
  return scan.items.some(item => item.class === 'differing') && !force && process.stdin.isTTY && process.stdout.isTTY;
}

async function differingConsent(scan) {
  if (!canAskDiffering(scan)) return { differing: false };
  const kept = scan.items.some(item => item.reason === 'incomplete-copy');
  warn(`Separate confirmation for ${kept ? 'edited or incomplete' : 'edited'} copies:`);
  for (const item of scan.items.filter(item => item.class === 'differing')) warn(quote(item.path));
  const response = await confirm(`Also remove these ${kept ? 'edited or incomplete' : 'edited'} copies?`, {});
  process.stdout.write('\n');
  return { differing: secondConsent({ inputTTY: process.stdin.isTTY, outputTTY: process.stdout.isTTY,
    answer: response.reason === 'answered' && response.confirmed ? 'yes' : undefined }) };
}

async function migrateFlow() {
  const interrupted = interruptedState();
  const inspected = inspectInstallConfigs();
  const scan = scanManualInstall({ configDir: getV2ConfigDir() });
  buildGate(inspected, scan);
  const options = { env: process.env, uninspectedSources: configLocations.uninspectedSources, discoveryQualifications: configLocations.discoveryQualifications };
  let plan;
  if (!inspected.refused) {
    try { plan = planInstall(inspected.observations, V2_PLUGIN_ENTRY, options); } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      inspected.diagnostics.push({ level: 'error', path: configLocations.globalFiles[0], code: 'too-deep' });
    }
  }
  const targetPath = installTarget(plan, inspected.observations);
  printV2Header('Migration Tool', targetPath);
  if (reportInterruptedState(interrupted, inspected)) return;
  if (migrationFolderFound) {
    closeRefusal('migration-folder', interrupted.folder.path);
    return;
  }
  const { observations, diagnostics } = inspected;
  scan.items = scan.items.map(item => {
    const protection = item.identity ? gate.covers(item.path) : null;
    return protection ? { ...item, class: 'not-owned', reason: 'protected', protection: protectionText(protection) } : item;
  });
  const owned = selectManualInstallItems(scan);
  const reportedKept = retainedNameItems(scan);
  const preview = dryRun || (!force && (owned.length > 0 || canAskDiffering(scan)));
  const predicted = plan ? predictedObservations(plan, observations) : observations;
  reportDiagnostics(diagnostics);
  let unresolved = false;
  let unquotedFile = false;
  for (const observation of inspected.refused ? [] : predicted.filter(item => item.scope === 'global' && item.document.certainty === 'unresolved')) {
    unresolved = true;
    const unquoted = observation.document.tokens.filter(token => token.kind === 'file' && !token.quoted);
    unquotedFile ||= unquoted.length > 0;
    for (const token of unquoted.length ? unquoted : observation.document.tokens.filter(token => token.kind === 'env')) {
      const position = lineColumn(observation.document.text, token.offset);
      err(`Cannot migrate ${quote(observation.path)}${position ? ` at line ${position.line}, column ${position.column}` : ''}: substitution ${quote(token.raw)} leaves global plugin effects unresolved.`);
    }
  }
  if (scan.rootStatus === 'unreadable') err(message`Cannot inspect config directory ${getV2ConfigDir()}; it is not a readable directory.`);
  if (inspected.refused || !plan || plan.blocked.length || unresolved || scan.rootStatus === 'unreadable') {
    if (!inspected.refused) reportBlocked(plan, observations, targetPath);
    reportUnidentifiedLocals(observations);
    closeRefusal(diagnostics.find(item => item.level === 'error')?.code ?? (unquotedFile ? 'unquoted-file-substitution' : unresolved ? 'unresolved-substitution' : undefined), targetPath);
    return;
  }
  if (dryRun && owned.length) {
    const device = fsFacade.lstatSync(scan.root).dev;
    const across = owned.find(item => fsFacade.lstatSync(path.dirname(item.path)).dev !== device);
    if (across) {
      err(`Cannot move manual-install item ${quote(across.path)} into the migration folder: ${failureCode('EXDEV')}.`);
      closeRefusal('device', path.dirname(across.path), { summary: unchangedSummary() });
      return;
    }
  }
  if (plan.changes.length || owned.length) printV2CompatibilityNotice(targetPath, plan.changes.length > 0);
  reportAliases(observations);
  reportConfigModel(plan.current, observations);
  reportManualScan(scan, preview);
  if (preview) reportConfigWrites(plan.changes, true);
  if (preview && plan.changes.length) reportConfigModel(plan.predicted, predicted, 'planned');
  if (dryRun) {
    if (!plan.changes.length && !owned.length && !reportedKept.length && (scan.items.length || scan.mentions.length)) {
      printResult('info', 'Retained items are left in place; the plugin entry is unchanged.');
      if (plan.current.certainty === 'environment-dependent') warn(SCREEN.environment);
    } else reportMigrationResult(plan.predicted, predicted, plan.changes.length > 0, reportedKept, {
      planned: Boolean(plan.changes.length || owned.length || reportedKept.length), acted: owned.length > 0,
      removed: owned.length > 0 && retainedManualInstallItems(scan).length === 0 });
    printDocs();
    info('Dry run complete. No files were changed.');
    return;
  }
  if (!plan.changes.length && !owned.length && !canAskDiffering(scan)) {
    if (reportedKept.length) reportMigrationResult(plan.current, observations, false, reportedKept);
    else if (scan.items.length || scan.mentions.length) {
      info('Retained items are left in place; the plugin entry is unchanged.');
      if (plan.current.certainty === 'environment-dependent') warn('This prediction holds for the environment the installer ran in; OpenCode may start in a different environment.');
    }
    else reportInstallResult(plan.current, observations, false);
    printDocs();
    return;
  }
  if (owned.length || canAskDiffering(scan)) {
    const pinAction = `${plan.changes.length ? 'save' : 'keep'} ${quote(V2_PLUGIN_ENTRY)} in ${displayPath(targetPath)}`;
    const first = await confirm(owned.length ? `Remove the ${owned.length} manual-install ${owned.length === 1 ? 'item' : 'items'} listed above and ${pinAction}?`
      : `${pinAction[0].toUpperCase()}${pinAction.slice(1)}? ${scan.items.some(item => item.reason === 'incomplete-copy') ? 'Edited or incomplete' : 'Edited'} copies need a separate confirmation.`, { force });
    if (first.reason !== 'forced') process.stdout.write('\n');
    if (!first.confirmed) {
      if (first.reason === 'unanswered') { err('No confirmation answer received.'); closeRefusal('unanswered'); }
      else closeRefusal(undefined, undefined, { cancelled: true });
      return;
    }
    if (first.reason !== 'forced' && !revalidateConfigs(observations)) return;
  }
  const consent = await differingConsent(scan);
  if (canAskDiffering(scan) && !revalidateConfigs(observations)) return;
  const selected = selectManualInstallItems(scan, consent);
  const retained = retainedManualInstallItems(scan, consent).filter(item => item.class === 'differing');
  if (canAskDiffering(scan) && retained.length) reportCopyReview(retained);
  let complete = true;
  if (selected.length) {
    const result = stageAndCommit({ configDir: scan.root, items: selected.map(item => ({ ...item, proof: proveManualInstallItem(item) })),
      replacements: replacementsFor(plan, observations), directories: scan.locations.filter(location => location.identity), gate });
    complete = reportMigrationOutcome(result, scan.root);
    if (result.outcome !== 'committed') {
      const restored = result.entries.some(entry => entry.action === 'restored');
      const summary = result.outcome === 'partial' ? 'Unfinished restoration paths are reported above; inspect them before changing files.'
        : restored && result.remaining.length ? 'The manual-install items were put back; unfinished config rollback paths are listed above.'
          : restored ? `The manual-install items were put back; ${result.restoredConfigs.length ? restoredText(result.restoredConfigs) : 'config files were left as found for this attempt'}.`
            : result.leftovers.length ? 'No config file was changed; migration leftovers are reported above.' : unchangedSummary();
      closeRefusal(result.failure?.step === 'verify' ? 'verification' : result.failure?.code === 'EXDEV' ? 'device' : 'filesystem', result.failure?.path ?? scan.root, {
        failure: result.outcome !== 'refused',
        summary,
      });
      return;
    }
    const removed = selected.filter(item => result.entries.some(entry => entry.original === item.path && entry.action === 'purged'));
    if (removed.length) {
      info(`Removed ${removed.length} manual-install ${removed.length === 1 ? 'item' : 'items'}:`);
      printNames(removed.map(item => item.label));
    }
    for (const parent of result.emptiedParents) info(message`Removed emptied directory ${parent}.`);
    reportConfigWrites(plan.changes);
  } else if (!commitInstallPlan(plan, observations)) return;
  if (!complete) process.exitCode = 1;
  const reread = inspectInstallConfigs();
  if (reread.refused) {
    reportDiagnostics(reread.diagnostics.filter(item => item.level === 'error'));
    warn('Config entry saved, but its effect could not be verified after the write.');
    closeRefusal('saved-effect', targetPath, { failure: true, summary: 'The config entry was saved, but its effect could not be verified.' });
    return;
  }
  let model;
  try { model = modelPluginEffects(reread.observations, options); } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    warn('Config entry saved, but its effect is too deeply nested to verify safely.');
    closeRefusal('saved-effect', targetPath, { failure: true, summary: 'The config entry was saved, but its effect could not be verified.' });
    return;
  }
  if (!preview || JSON.stringify(model) !== JSON.stringify(plan.predicted)) reportConfigModel(model, reread.observations, plan.changes.length ? 'saved' : 'current');
  reportMigrationResult(model, reread.observations, plan.changes.length > 0, retainedNameItems(scan, consent), { complete, acted: selected.length > 0,
    removed: complete && selected.length > 0 && retainedManualInstallItems(scan, consent).length === 0 });
  if (complete && !retained.length && model.loaded.effect === 'active' && model.loaded.spec === V2_PLUGIN_ENTRY) printV2NextSteps();
  else printDocs();
  if (!complete) closeRefusal('migration-cleanup', path.join(scan.root, '.corvus-ai-migration'), { failure: true, summary: 'The saved config is left in place; remaining manual-install items are reported above.' });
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
    message`Could not read this package's version; using ${V2_PLUGIN_ENTRY}. A moving tag can change the installed version on a later resolution; pin an explicit version in "plugins" to keep it fixed.`
  );
  printCommandHazard();
}

try {
  if (configLocations.emptyOverride) {
    err('OPENCODE_CONFIG_DIR is empty. Unset it or give a directory; no config was read or written.');
    closeRefusal('empty');
    process.exit(1);
  }
  if (uninstallMode) {
    await uninstall();
  } else if (migrate) {
    await migrateFlow();
  } else {
    await installV2();
  }
} catch (error) {
  err(`Operation failed while checking files: ${failureCode(error.code)}.`);
  closeRefusal('filesystem', getV2ConfigDir(), { failure: true, summary: 'Inspect any completed changes reported above before retrying.' });
}
