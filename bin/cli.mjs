#!/usr/bin/env node

// Corvus AI — Plugin Installer for OpenCode

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createOutput, lineColumn, message, parseFailure, quote, removalHint } from './output.mjs';
import { resolveConfigLocations } from './config-locations.mjs';
import { readDocument } from './config-document.mjs';
import { COMMIT_RECORD_NAME, clearCommitRecord, commitReplacements, inspectCommitRecord, listConfigTemporaries, resolveReferent } from './config-commit.mjs';
import { fsFacade } from './fs-facade.mjs';
import { identifyEntry, isCorvusSpec, localPluginPath, modelPluginEffects, planInstall, planUninstall } from './plugin-effects.mjs';
import { cleanupPackages, inspectPackage, packageLeftovers } from './package-cleanup.mjs';
import { confirm, secondConsent } from './prompt.mjs';
import { scanManualInstall, selectManualInstallItems, retainedManualInstallItems, verifyManualInstallItem, verifyRecoveredManualInstallItem } from './manual-install.mjs';
import { inspectStaging, recoverStaging, stageAndCommit } from './migration-transaction.mjs';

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
};
const VERBS = { remove: ['Removed', 'Would remove'], update: ['Updated', 'Would update'], create: ['Created', 'Would create'] };
const artifactChanges = [];
const reportedTemporaries = new Set();
let migrationRecoveryRan = false;
let migrationRecoverySummary;
let recoveredRemovals = 0;
let pendingMigration;
const configuredLocalPaths = new Set();
let finishStepsShown = false;

function verb(action, planned = dryRun) {
  return VERBS[action][Number(planned)];
}

function displayPath(file) {
  const relative = path.relative(getV2ConfigDir(), file);
  return quote(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? relative : file);
}

function printSteps(heading, steps) {
  if (!steps.length) return;
  if (heading === 'To finish') finishStepsShown = true;
  process.stdout.write(`\n${BOLD}  ${heading}:${RESET}\n`);
  steps.forEach((step, index) => process.stdout.write(`  ${index + 1}. ${step}\n`));
}

function printResult(level, headline, reasons = [], steps = []) {
  output.result(level, headline);
  for (const reason of reasons) output[level === 'ok' ? 'warn' : level](`  ${reason}`);
  printSteps('To finish', steps);
}

function unchangedSummary() {
  const artifacts = artifactChanges.map(file => `${path.basename(file) === COMMIT_RECORD_NAME ? 'update record' : 'leftover temporary file'} ${quote(file)}`).join(' and ');
  if (migrationRecoverySummary) return `${migrationRecoverySummary}${artifacts ? ` Also removed ${artifacts}.` : ''} Nothing else was changed.`;
  return artifacts ? `No config file was changed. Removed ${artifacts}.` : 'No files were changed.';
}

function refusalFix(code, file) {
  return {
    malformed: 'Fix the JSON syntax at that position', 'duplicate-plugins': 'Keep a single "plugins" key',
    'non-object-root': 'Make the file a JSON object, such as {}', 'comments-only': 'Add a JSON object such as {} after the comments',
    substitution: 'Replace each substitution that is in a plugin entry or property name with a literal value', 'unresolved-substitution': 'Set every environment variable named in those substitutions, in the environment the installer runs in, to a value that keeps the file valid with the same top-level keys and plugin entries, or replace those substitutions with literal values',
    'invalid-utf8': 'Save the file as UTF-8', 'too-deep': 'Reduce the nesting in that file', hardlink: 'Make it a file with a single link',
    dangling: 'Fix or remove that symlink', 'non-regular': 'Replace it with a regular file', unresolvable: 'Fix the symlink chain or file access',
    'non-array-plugins': 'Fix the "plugins" key manually', unanswered: 'Answer the confirmation prompt, or use --force',
    record: `Make sure ${quote(getV2ConfigDir())} is a directory the installer can read and write${file === getV2ConfigDir() ? '' : ` so it can remove ${quote(file)}; if the installer did not write that file, or it is not a regular file with a single link, move it out of the directory`}`,
    temporary: `Review ${quote(file)} and make sure the installer can remove it`,
    empty: 'Unset OPENCODE_CONFIG_DIR or give it a directory',
    unreadable: 'Restore read access to the file',
    'migration-folder': 'Restore the items by hand as described above and resolve the migration folder contents',
    'recovery-location': `Make room at the original location ${quote(file)} so the set-aside item can be put back`,
    'recovery-parent': `Restore the original parent directory ${quote(file)} so the set-aside item can be put back`,
    'recovery-device': `Restore the set-aside item to ${quote(file)} by hand without overwriting anything and resolve the cross-filesystem manual install`,
    device: `Move the manual-install items at ${quote(file)} onto the config directory's filesystem or review their removal by hand`,
    filesystem: `Fix the file access or filesystem problem reported above for ${quote(file)}`,
    verification: 'Review the changed manual-install items and keep any edits you need before retrying',
    'saved-effect': 'Review the saved config file and correct the inspection problem reported above',
    'migration-cleanup': `Restore access to the remaining items in ${quote(file)} so their removal can finish`,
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
                 Also finishes an interrupted migration.
  ${BOLD}--uninstall${RESET}    Remove Corvus from "plugins" in the global config files and delete the
                 corvus-ai package from the config directory and $XDG_CACHE_HOME/opencode
                 (default ~/.cache/opencode). Project files and the OpenCode 1 "plugin" key
                 are reported, never edited.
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

function printV2CompatibilityNotice(targetPath) {
  info(message`This installer writes the OpenCode 2 "plugins" key into ${targetPath}.`);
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
  let refused = false;
  const globals = new Set();
  for (const [scope, files] of [['global', configLocations.globalFiles], ['other', configLocations.otherFiles]]) {
    for (const filePath of files) {
      const level = scope === 'global' ? 'error' : 'warn';
      const resolved = resolveReferent(filePath, fsFacade);
      if (resolved.refused) {
        diagnostics.push({ level, path: filePath, code: resolved.refused, errorCode: resolved.code });
        if (scope === 'global') refused = true;
        else observations.push({ path: filePath, scope, physicalId: filePath, document: readDocument('!') });
        continue;
      }
      if (scope === 'other' && (resolved.kind === 'absent' || globals.has(resolved.referent))) continue;
      if (scope === 'global') globals.add(resolved.referent);
      let bytes;
      let fileState;
      try {
        fileState = configFileState(filePath, resolved);
        bytes = resolved.kind === 'absent' ? null : fsFacade.readFileSync(filePath);
      } catch (error) {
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
        if (local) {
          localIdentities[entry.spec] = inspectLocalIdentity(local);
          if (local.path) configuredLocalPaths.add(safeRealpath(local.path));
        }
      }
      observations.push({ path: filePath, scope, physicalId: resolved.referent, bytes, fileState, document, localIdentities });
      if (failure || document.status === 'refused') {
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
  return { observations, refused, diagnostics };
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
        summary: artifactChanges.length || migrationRecoveryRan ? unchangedSummary() : 'The installer did not move or write any files.' });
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

function effectText(entry, model, observations, planned = false) {
  const find = id => model.entries.find(item => item.id === id);
  if (entry.kind === 'local-unidentified') return 'local plugin entry the installer could not identify';
  if (entry.kind === 'local-ignored') return `the host ${planned ? 'would ignore' : 'ignores'} a configured path to a file; it requires a directory`;
  if (entry.effect === 'unresolved') return `cannot be determined because ${unresolvedReason(model, observations, entry.physicalId)}`;
  if (entry.kind === 'selector') return entry.action === 'remove'
    ? `${planned ? 'would disable' : 'disables'} matching earlier Corvus loads; later loads can re-enable them`
    : `${planned ? 'would re-enable' : 're-enables'} matching earlier Corvus loads`;
  if (entry.effect === 'active') return planned ? 'would load' : 'loads';
  if (entry.effect === 'deduplicated') {
    const winner = finalWinner(entry, model);
    if (winner?.effect === 'disabled') return `${planned ? 'would be ' : ''}skipped as a duplicate; the final entry ${planned ? 'would be' : 'is'} ${effectText(winner, model, observations)}`;
    return `${planned ? 'would be ' : ''}skipped as a duplicate; ${entryLabel(winner, entry, observations)} ${planned ? 'would load' : 'loads'}`;
  }
  if (entry.effect === 'failed-duplicate') return `${planned ? 'would fail' : 'fails'} (Duplicate plugin ID: corvus); ${entryLabel(finalWinner(entry, model), entry, observations)} ${planned ? 'would load' : 'loads'} instead`;
  const directive = find(entry.reason.directive);
  return directive ? `${planned ? 'would be ' : ''}disabled by ${entryLabel(directive, entry, observations)}` : 'not loadable: malformed entry';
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
  const planned = phase === 'planned';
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
      const effect = entry.reason.code === 'malformed-entry' ? `malformed Corvus entry; the host ${planned ? 'would ignore' : 'ignores'} it${entry.form === 'tuple' && entry.key === 'plugins' ? '; left unchanged' : ''}` : effectText(entry, model, observations, planned);
      const text = entryRow(entry, observations, effect);
      (['active', 'deduplicated'].includes(entry.effect) ? info : warn)(text);
    }
    if (others) info(`  ${others} other plugin ${others === 1 ? 'entry (not Corvus) is' : 'entries (not Corvus) are'} left unchanged.`);
  }
}

function finishEntry(entry, observations, directive = false) {
  const position = entryPosition(entry, observations);
  return `${directive ? 'Remove the directive' : entry.key === 'plugin' ? 'Delete' : 'Remove'} ${quote(entry.spec)}${directive ? '' : ` from ${quote(entry.key)}`} in ${quote(entry.path)}${position ? ` (line ${position.line})` : ''}.${entry.localIdentity ? '\n     Remove only the config entry, not the local directory; the installer leaves both unchanged.' : entry.key === 'plugin' && !directive ? '\n     The installer never edits the OpenCode 1 "plugin" key. Keep that entry only if OpenCode 1 still uses this file.' : ''}`;
}

function unidentifiedSteps(model, observations) {
  return distinctEntries(model.entries.filter(entry => entry.kind === 'local-unidentified')).map(entry =>
    `Check whether ${entryLabel(entry, undefined, observations)} is Corvus; if it is, remove that config entry or accept that it loads instead. The installer leaves local-path entries unchanged.`);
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

function reportInstallResult(model, observations, changed, planned = false, qualifications = {}) {
  const reasons = [...(qualifications.reasons ?? [])];
  const steps = [];
  let level = planned ? 'info' : 'ok';
  let headline;
  const pin = quote(V2_PLUGIN_ENTRY);
  if (model.loaded.effect === 'active' && model.loaded.spec === V2_PLUGIN_ENTRY) {
    headline = changed ? `Corvus ${OWN_VERSION ?? '(latest)'} ${planned ? 'would be installed' : 'installed'} for OpenCode 2.`
      : `${pin} is already installed and is the only Corvus entry that loads. Nothing to change.`;
    if (qualifications.suffix) headline = headline.replace(/\.$/, qualifications.suffix);
    if (qualifications.pending && !changed) headline = `${pin} is already installed for OpenCode 2, but the migration preview is incomplete.`;
    if (qualifications.warning) level = 'warn';
  } else {
    level = 'warn';
    const saved = changed ? planned ? `${pin} would be saved` : `Saved ${pin}` : `${pin} is already saved`;
    headline = `${saved}, but what ${planned ? 'would load' : 'loads'} cannot be determined.`;
    if (model.loaded.effect === 'unresolved') reasons.push(`What ${planned ? 'would load' : 'loads'} cannot be determined because ${unresolvedReason(model, observations)}.`);
    else if (model.loaded.effect === 'active') {
      const winner = model.entries.find(entry => entry.id === model.loaded.entry);
      headline = `${saved}, but OpenCode 2 ${planned ? 'would still load' : 'is expected to load'} ${quote(winner.spec)} from the ${quote(winner.key)} key instead.`;
      steps.push(...distinctEntries(model.entries.filter(entry => entry.kind === 'corvus'
        && !(entry.scope === 'global' && entry.key === 'plugins' && entry.spec === V2_PLUGIN_ENTRY))).map(entry => finishEntry(entry, observations)), 'Restart opencode.');
    } else {
      const entry = model.entries.find(entry => entry.kind === 'corvus' && entry.spec === V2_PLUGIN_ENTRY && entry.effect === 'disabled');
      headline = `${saved}, but the pin ${planned ? 'would not be' : 'is not'} expected to load.`;
      reasons.push(entry ? `The saved pin is ${effectText(entry, model, observations)}.` : 'The saved entry is not predicted to load.');
      const directive = model.entries.find(item => item.id === entry?.reason.directive);
      if (directive) steps.push(finishEntry(directive, observations, true), 'Restart opencode.');
    }
    if (!changed) headline += artifactChanges.length ? ' No config file was written.' : ' Nothing was written.';
  }
  if (model.certainty === 'environment-dependent') reasons.push(SCREEN.environment);
  if (model.loaded.effect === 'active' && model.loaded.spec === V2_PLUGIN_ENTRY) {
    const duplicates = distinctEntries(model.entries.filter(entry => entry.kind === 'corvus' && entry.spec !== V2_PLUGIN_ENTRY
      && ['failed-duplicate', 'deduplicated'].includes(entry.effect)));
    if (duplicates.length) {
      level = 'warn';
      headline = headline.replace('Nothing to change.', 'The saved pin needs no change.');
      if (duplicates.every(entry => entry.effect === 'failed-duplicate')) reasons.push(`${duplicates.length} other Corvus ${duplicates.length === 1 ? 'entry is' : 'entries are'} still configured but ${planned ? 'would fail' : duplicates.length === 1 ? 'fails' : 'fail'} as ${duplicates.length === 1 ? 'a duplicate' : 'duplicates'}.`);
      else for (const entry of duplicates) reasons.push(`${entryLabel(entry, undefined, observations)} is still configured: ${effectText(entry, model, observations, planned)}.`);
      steps.push(...duplicates.map(entry => finishEntry(entry, observations)));
      if (!steps.includes('Restart opencode.')) steps.push('Restart opencode.');
    }
    if (recoveredRemovals) reasons.push(`The interrupted migration's ${recoveredRemovals} set-aside ${recoveredRemovals === 1 ? 'item was' : 'items were'} removed above.`);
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
  printResult(level, headline, reasons, steps);
  reportPendingMigration();
}

function reportPendingMigration() {
  if (pendingMigration?.readable && !migrate) warn(`The interrupted migration above still needs '${INSTALLER_COMMAND} --migrate'.`);
}

function interruptedState() {
  const configDir = safeRealpath(getV2ConfigDir());
  return { configDir, staging: inspectStaging(configDir), temporaries: listConfigTemporaries(configLocations.globalFiles) };
}

function commitRecordPath() {
  return path.join(getV2ConfigDir(), COMMIT_RECORD_NAME);
}

function insideMigrationStaging(file, configDir) {
  const relative = path.relative(path.join(configDir, '.corvus-ai-migration'), file);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function commitRecordReason(reason) {
  return { ERECORD: 'the record is malformed or is not a private regular file', EVERSION: 'the record uses an unsupported version',
    EREFERENT: 'the record does not describe the current global config files', ESTALE: 'the record changed while it was inspected',
    EACCES: 'permission to read the record was denied', EPERM: 'permission to read the record was denied',
  }[reason] ?? 'the record could not be read safely';
}

function reportCommitRecord() {
  const recordPath = commitRecordPath();
  const inspection = inspectCommitRecord(recordPath, { configPaths: configLocations.globalFiles, fs: fsFacade });
  if (inspection.present) {
    if (!inspection.valid) warn(`Not using update record ${quote(recordPath)} (${commitRecordReason(inspection.reason)}).`);
    else if (inspection.state === 'completed' && dryRun) info('An earlier config update had finished.');
    else if (inspection.state === 'not-applied') info('An earlier configuration update did not apply; nothing was changed by it.');
    else if (inspection.state === 'mixed') {
      warn('An earlier config update was interrupted after writing some files:');
      for (const document of inspection.documents) warn(`  ${displayPath(document.path)}: ${document.state === 'planned' ? 'new content' : 'old content'}.`);
    } else if (inspection.state === 'changed') {
      warn('Files changed after an earlier, unfinished config update:');
      for (const document of inspection.documents.filter(document => ['changed', 'missing'].includes(document.state))) warn(`  ${displayPath(document.path)}: ${document.state === 'missing' ? 'missing' : 'changed since then'}.`);
    }
  }
  const cleanupFs = dryRun ? new Proxy(fsFacade, { get(target, key) {
    if (key === 'unlinkSync') return file => fs.accessSync(path.dirname(file), fs.constants.W_OK | fs.constants.X_OK);
    return target[key];
  } }) : fsFacade;
  if (inspection.present && inspection.valid) {
    const temporaries = listConfigTemporaries(configLocations.globalFiles, fsFacade);
    for (const file of temporaries.files) {
      if (insideMigrationStaging(file, safeRealpath(getV2ConfigDir()))) continue;
      try {
        const stat = fsFacade.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('unverified temporary');
        cleanupFs.unlinkSync(file);
        if (dryRun) {
          reportedTemporaries.add(file);
          warn(message`Leftover temporary file from an interrupted config write: ${file}. OpenCode does not read it; it may contain a copy of your config.`);
          info('A real run removes it.');
        } else {
          artifactChanges.push(file);
          info(message`Removed leftover temporary file ${file}.`);
        }
      } catch {
        err(message`Cannot remove leftover temporary file ${file}.`);
        closeRefusal('temporary', file);
        return false;
      }
    }
  }
  const cleared = clearCommitRecord(recordPath, { fs: cleanupFs });
  if (!dryRun) artifactChanges.push(...cleared.removed);
  if (!cleared.cleared) {
    for (const file of cleared.remaining) err(message`Cannot clear update record at ${file}.`);
    closeRefusal('record', cleared.remaining[0] ?? recordPath);
    return false;
  }
  if (inspection.present || cleared.removed.length) {
    const subject = inspection.present ? inspection.valid ? 'its update record' : 'that record' : `${cleared.removed.length === 1 ? 'a leftover partial update record' : 'leftover partial update records'} from the config directory`;
    if (dryRun) info(`A real run first clears ${subject}${inspection.valid ? ` ${quote(recordPath)}` : ''}; config files are not changed by that.`);
    else info(inspection.valid && inspection.state === 'completed' ? 'Cleared a leftover record from an earlier, completed config update. Config files were not changed by this.' : `Cleared ${subject}. Config files were not changed by this.`);
    if (!inspection.valid || ['mixed', 'changed'].includes(inspection.state)) info('This run works from the config files as they are.');
  }
  return true;
}

function reportCommitLeftover(result) {
  if (!result.committed || !result.record?.present) return;
  warn(message`Config saved. Its update record ${result.record.path} could not be removed; it is safe to delete:`);
  reportRemovalHint(result.record.path, 'file', 'installer-artifact', { print: warn });
}

function reportRemovalHint(filePath, kind, proof, { print = info, listed = false } = {}) {
  if (isConfiguredLocalPath(filePath)) proof = undefined;
  if (['package-link', 'corvus-package', 'verified-staged', 'installer-artifact'].includes(proof)) print(removalHint(filePath, kind));
  else print(listed ? 'Review the items above; remove them by hand if you no longer need them.'
    : `${quote(filePath)}: review it; remove it by hand if you no longer need it.`);
}

function stagingReason(reason) {
  return { ERECORD: 'the recovery record is missing, unreadable or malformed', EVERSION: 'the recovery record uses an unsupported version',
    EENTRY: 'the recorded manual-install items do not match their locations', EFOREIGN: 'the migration folder contains unrecognized content',
    ESTAGING: 'the migration folder path is not a real directory',
    EACCES: 'permission to inspect the recovery evidence was denied', EPERM: 'permission to inspect the recovery evidence was denied',
  }[reason] ?? 'the recovery evidence could not be read safely';
}

function reportStaging(inspection, configDir) {
  const staging = path.join(configDir, '.corvus-ai-migration');
  if (!inspection.readable) {
    warn(`An interrupted migration left ${quote(staging)}, but it cannot be recovered automatically: ${stagingReason(inspection.reason)}. Corvus will not change it.`);
    warn(`To restore by hand, move the items inside it back into ${quote(configDir)}. Keep the folder until you have.`);
  }
  else if (inspection.staged.length) {
    warn(`A previous migration was interrupted. ${inspection.staged.length} ${inspection.staged.length === 1 ? 'item is' : 'items are'} set aside in the migration folder ${quote(staging)}:`);
    printNames(inspection.staged.map(original => path.relative(configDir, original)), warn);
    warn(`Run '${INSTALLER_COMMAND} --migrate' to finish it. Depending on the configuration it finds, it puts these items back or finishes removing them. This run leaves that folder alone.`);
  } else {
    warn(`${quote(staging)} holds only bookkeeping from an interrupted migration. '${INSTALLER_COMMAND} --migrate' removes it. This run leaves that folder alone.`);
    if (dryRun) info('A real migration run removes it.');
    else if (inspection.safeToDelete) reportRemovalHint(staging, 'directory', 'installer-artifact', { print: warn });
  }
  reportNotMoved(inspection.retained ?? [], configDir, false);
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

function reportNotMoved(originals, configDir, checkedAgain = migrate) {
  if (originals.length) info(`Not moved by the interrupted run (still in place): ${originals.map(original => quote(path.relative(configDir, original))).join(', ')}.${checkedAgain ? ' They are checked again below.' : ''}`);
}

function migrationStep(step) {
  return { staging: 'creating the migration folder', move: 'moving a manual-install item', recheck: 'rechecking a manual-install item',
    verify: 'checking a set-aside Corvus file', commit: 'saving configuration', purge: 'removing set-aside items', parents: 'removing an emptied directory',
    manifest: 'saving the recovery record', mark: 'saving recovery progress', cleanup: 'removing recovery bookkeeping', validate: 'validating migration inputs',
  }[step] ?? 'processing migration evidence';
}

function reportMigrationOutcome(result, configDir, recovery = false, previous) {
  const staging = path.join(configDir, '.corvus-ai-migration');
  if (result.failure) {
    const print = result.outcome === 'committed' || recovery ? warn : err;
    if (result.failure.step === 'verify') print(`Could not verify manual-install item ${quote(result.failure.path)} as a Corvus file after inspection: ${failureCode(result.failure.code)}.`);
    else print(`${recovery ? 'Migration recovery' : 'Migration'} failed while ${recovery && result.outcome === 'unrecoverable' ? 'reading the recovery record' : migrationStep(result.failure.step)} for ${quote(result.failure.path)} (${failureCode(result.failure.code)}).`);
  }
  if (recovery) {
    const purged = result.entries.filter(entry => entry.action === 'purged').sort((a, b) => a.original.localeCompare(b.original));
    const restored = result.entries.filter(entry => entry.action === 'restored').sort((a, b) => a.original.localeCompare(b.original));
    recoveredRemovals += purged.length;
    const actions = [];
    if (purged.length) actions.push(`Finished removing ${purged.map(entry => quote(path.relative(configDir, entry.original))).join(', ')}`);
    if (restored.length) actions.push(`Put back ${restored.map(entry => quote(path.relative(configDir, entry.original))).join(', ')}`);
    if (actions.length) info(`  ${actions.join('. ')}. Config files were not changed by the recovery.`);
    migrationRecoverySummary = actions.length ? `Recovery ${actions.join('. ').replace(/^./, char => char.toLowerCase())}. Config files were not changed by the recovery.`
      : result.leftovers.length ? 'Recovery could not finish; its outcome is reported above. Config files were not changed by the recovery.'
        : 'Recovery removed leftover migration bookkeeping. Config files were not changed by the recovery.';
    for (const entry of result.entries) {
      if (entry.action !== 'kept') continue;
      if (!['not-staged', 'absent'].includes(entry.reason)) warn(`Kept in the migration folder at ${quote(entry.staged)} because ${recoveryReason(entry.reason)}.`);
      else if (entry.reason === 'absent') warn(message`No item was found at the original location or in the migration folder for ${entry.original}.`);
    }
  }
  if (result.outcome === 'restored') {
    if (recovery && !result.moved.length && !result.leftovers.length) info(message`Removed leftover migration bookkeeping ${staging}. Config files were not changed by the recovery.`);
    else if (!recovery && result.failure?.step === 'verify') err('Nothing was removed. Configuration was left unchanged.');
  } else if (result.outcome === 'committed') {
    if (result.leftovers.length) warn(`${recovery ? 'Migration recovery' : 'Configuration saved, but migration'} cleanup is incomplete in ${quote(staging)}.`);
  } else if (result.outcome !== 'refused') err(message`Migration could not finish; inspect the items and recovery record in ${staging} before making further changes.`);
  for (const file of result.remaining) err(message`Config rollback is unfinished at ${file}; review this file before making further changes.`);
  const inspection = inspectStaging(configDir);
  for (const leftover of result.leftovers) {
    warn(message`Migration leftover: ${leftover}.`);
    if (inspection.safeToDelete) {
      try {
        const entry = inspection.entries?.find(entry => path.join(configDir, entry.staged) === leftover);
        const proof = entry ? undefined : 'installer-artifact';
        reportRemovalHint(leftover, fsFacade.lstatSync(leftover).isDirectory() ? 'directory' : 'file', proof, { print: warn });
      } catch {}
    }
  }
  reportNotMoved(recovery ? result.retained : result.retained.filter(original => !previous?.retained?.includes(original)), configDir, !result.failure && !result.leftovers.length);
  if (inspection.present && !inspection.safeToDelete) {
    if (!inspection.readable) reportStaging({ ...inspection, retained: [] }, configDir);
    else warn(`Items remain set aside in the migration folder ${quote(staging)}. To restore by hand, move them back into ${quote(configDir)}; keep the folder until then.`);
  }
  if (['partial', 'unrecoverable'].includes(result.outcome)) {
    for (const entry of inspection.entries ?? []) {
      for (const name of ['original', 'staged']) {
        const file = path.join(configDir, entry[name]);
        try {
          fsFacade.lstatSync(file);
          err(`Item remains at ${quote(file)} (${name === 'original' ? 'original location' : 'in the migration folder'}).`);
        } catch (error) { if (error.code !== 'ENOENT') err(`Cannot inspect item ${quote(file)}: ${failureCode(error.code)}.`); }
      }
    }
  }
  return ['committed', ...(recovery ? ['restored'] : [])].includes(result.outcome) && !result.leftovers.length && !result.failure;
}

function recoveryReason(reason) {
  return { EEXIST: 'its original location is occupied', ENOENT: 'its original parent directory is missing',
    EACCES: 'permission to put it back was denied', EPERM: 'permission to put it back was denied',
    ENOTDIR: 'its original parent is not a real directory',
    EXDEV: 'its original location is on another filesystem',
  }[reason] ?? 'it could not be put back safely';
}

function verifyRecoveredItem(item, stagedPath) {
  if (isConfiguredLocalPath(item.path)) return false;
  if (item.class === 'owned-link') {
    try {
      const resolvedTarget = fsFacade.realpathSync(item.resolvedTarget);
      item = { ...item, resolvedTarget, checkoutRoot: path.dirname(item.name ? path.dirname(resolvedTarget) : resolvedTarget) };
    } catch { return false; }
  }
  return verifyRecoveredManualInstallItem(item, stagedPath);
}

function recoveryBlocker(inspection, configDir, finishRemoval) {
  for (const entry of inspection.entries ?? []) {
    const original = path.join(configDir, entry.original);
    if (!inspection.staged.includes(original)) continue;
    const staged = path.join(configDir, entry.staged);
    try {
      const stat = fsFacade.lstatSync(staged);
      const type = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file';
      const [location, name = ''] = entry.original.split(path.sep);
      const item = { path: original, type, location, name, label: entry.original + (type === 'dir' ? '/' : ''), class: type === 'link' ? 'owned-link' : 'owned-copy' };
      if (type === 'link') {
        item.linkTarget = fsFacade.readlinkSync(staged);
        item.resolvedTarget = path.resolve(path.dirname(original), item.linkTarget);
      }
      if (finishRemoval && verifyRecoveredItem(item, staged)) continue;
      try {
        fsFacade.lstatSync(original);
        return { original, staged, reason: 'EEXIST' };
      } catch (error) { if (error.code !== 'ENOENT') continue; }
      try {
        const parent = fsFacade.lstatSync(path.dirname(original));
        if (!parent.isDirectory()) return { original, staged, reason: 'ENOTDIR' };
        if (parent.dev !== fsFacade.lstatSync(path.dirname(staged)).dev) return { original, staged, reason: 'EXDEV' };
      } catch (error) { if (error.code === 'ENOENT') return { original, staged, reason: 'ENOENT' }; }
    } catch {}
  }
}

function closeRecoveryBlocker(blocker) {
  const code = blocker.reason === 'EEXIST' ? 'recovery-location' : blocker.reason === 'EXDEV' ? 'recovery-device' : 'recovery-parent';
  closeRefusal(code, code === 'recovery-parent' ? path.dirname(blocker.original) : blocker.original, { summary: 'Config files were left as found; the interrupted migration is unfinished.' });
}

function reportInterruptedState(state, reportOnly = true) {
  for (const file of state.temporaries.files) {
    if (!fs.existsSync(file) || reportedTemporaries.has(file)) continue;
    const staged = insideMigrationStaging(file, state.configDir);
    warn(`Leftover temporary file from an interrupted config write: ${quote(file)}. OpenCode does not read it; it may contain a copy of your config.${staged && !state.staging.safeToDelete ? ' Review it by hand; this run leaves it alone.' : ' Delete it when you no longer need it:'}`);
    reportRemovalHint(file, 'file', !staged || state.staging.safeToDelete ? 'installer-artifact' : undefined, { print: warn });
  }
  for (const failure of state.temporaries.failures) {
    if (failure.step === 'resolve' && resolveReferent(failure.path, fsFacade).refused === 'hardlink') warn(`Cannot inspect config file ${quote(failure.path)}: the file has more than one hard link; leftover temporary files were not inspected.`);
    else warn(`Cannot inspect leftover temporary files at ${quote(failure.path)}: ${failureCode(failure.code)}.`);
  }
  if (!state.staging.present) return true;
  pendingMigration = state.staging;
  if (reportOnly || !state.staging.readable) reportStaging(state.staging, state.configDir);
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
  return plan?.predicted.entries.find(entry => entry.scope === 'global' && entry.key === 'plugins' && entry.kind === 'corvus' && entry.spec === V2_PLUGIN_ENTRY)?.path
    ?? observations.find(item => item.scope === 'global' && item.document.status !== 'absent')?.path ?? configLocations.globalFiles[0];
}

function failureStep(step) {
  return { temp: 'creating a temporary file', write: 'writing it', rename: 'replacing the file', read: 'reading it',
    unlink: 'removing it', rmdir: 'removing a directory', record: 'saving the update record', 'record-remove': 'removing the update record',
    'record-clear': 'clearing the update record', mode: 'preserving its permissions', sync: 'syncing it to disk', close: 'closing it',
    stat: 'checking it', check: 'checking for changes', resolve: 'following the file path', mkdir: 'creating its directory',
    link: 'placing the new file', aliases: 'checking file aliases', validate: 'checking the proposed change', parse: 'reading the JSON syntax',
    verify: 'verifying the proposed change', 'package-name': 'reading the package name', lstat: 'checking the file', readdir: 'reading the directory',
    cleanup: 'removing leftover files',
  }[step] ?? 'checking it';
}

function failureCode(code) {
  const phrase = { EACCES: 'permission denied', EPERM: 'permission denied', ENOTDIR: 'not a directory', EMLINK: 'too many links',
    EINVAL: 'invalid value', ENOENT: 'file or directory not found', EEXIST: 'the destination already exists', EISDIR: 'is a directory',
    ELOOP: 'too many symbolic links', ENOTEMPTY: 'directory is not empty', EROFS: 'read-only filesystem', ENOSPC: 'no space left',
    EXDEV: 'the paths are on different filesystems', EIO: 'input/output error', EBADF: 'invalid file descriptor', EBUSY: 'item is in use',
  }[code];
  return phrase ? `${phrase} (${quote(code)})` : 'the file operation could not finish';
}

function reportCommitFailure(committed) {
  const changedConfig = committed.remaining.some(file => committed.written.includes(file));
  err(`Could not save ${quote(committed.failure.path)} while ${failureStep(committed.failure.step)} (${failureCode(committed.failure.code)}).`);
  if (committed.changed) for (const filePath of committed.remaining) err(message`Remains changed: ${filePath}.`);
  for (const failure of [...committed.restoreFailures, ...committed.cleanupFailures]) err(`Could not recover ${quote(failure.path)} while ${failureStep(failure.step)} (${failureCode(failure.code)}).`);
  closeRefusal('filesystem', committed.failure.path, { failure: true, summary: changedConfig ? 'Config rollback has unfinished paths listed above.'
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
  const committed = commitReplacements(replacementsFor(plan, observations), { fs: fsFacade, record: commitRecordPath() });
  if (!committed.committed) {
    reportCommitFailure(committed);
    return false;
  }
  reportConfigWrites(plan.changes);
  reportCommitLeftover(committed);
  return true;
}

async function installV2() {
  const interrupted = interruptedState();
  const { observations, refused, diagnostics } = inspectInstallConfigs();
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
  if (!reportCommitRecord()) return;
  reportInterruptedState(interrupted);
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
  const { observations, diagnostics } = inspected;
  const options = { env: process.env, uninspectedSources: configLocations.uninspectedSources, discoveryQualifications: configLocations.discoveryQualifications };
  printV2Header('Plugin Uninstaller', getV2ConfigDir());
  if (!reportCommitRecord()) return;
  reportInterruptedState(interrupted);
  const seenDiagnostics = new Set();
  const roots = [...new Set([path.resolve(getXdgCacheHome(), 'opencode'), getV2ConfigDir()])];
  const cleanupPreview = uninstallPackageCleanup(roots, true);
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
  reportPackageLeftovers(roots);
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
  const prompting = !force && (plan.changes.length || cleanupPreview.some(location => location.items.some(item => item.ok)));
  if (dryRun || prompting) {
    if (removed.length || cleanupPreview.some(location => location.items.some(item => item.ok))) info('Would remove:');
    for (const entry of removed) info(`  ${quote(entry.spec)} from ${quote(entry.key)} in ${displayPath(entry.path)}.`);
    reportPackageCleanup(cleanupPreview, true);
  }
  if (plan.changes.length && (dryRun || prompting)) reportConfigModel(plan.predicted, predicted, 'planned');
  if (!(plan.predicted.loaded.effect === 'active' && plan.predicted.entries.find(entry => entry.id === plan.predicted.loaded.entry)?.scope === 'other')
      && plan.predicted.entries.some(entry => entry.scope === 'other' && entry.kind === 'corvus')) {
    warn('Project files keep their Corvus entries; those can load once the global entry is removed.');
  }
  if (dryRun) {
    reportUninstallResult(plan.predicted, predicted, removed, true, cleanupPreview.some(location => location.items.some(item => item.failure)));
    printDocs();
    info('Dry run complete. No files were changed.');
    return;
  }
  if (plan.changes.length || cleanupPreview.some(location => location.items.some(item => item.ok))) {
    const consent = await confirm(uninstallPrompt(removed, cleanupPreview), { force });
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
  const committed = commitReplacements(replacementsFor(plan, observations), { fs: fsFacade, record: commitRecordPath() });
  if (!committed.committed) {
    reportCommitFailure(committed);
    return;
  }
  for (const entry of removed) info(`Removed ${quote(entry.spec)} from ${quote(entry.key)} in ${displayPath(entry.path)}.`);
  reportConfigWrites(plan.changes);
  reportCommitLeftover(committed);
  const cleanup = uninstallPackageCleanup(roots, false);
  reportPackageCleanup(cleanup, false, dryRun || prompting);
  const reread = inspectInstallConfigs({ leaveUnresolved: true });
  reportUninstallDiagnostics(reread.diagnostics, reread.observations, seenDiagnostics);
  const model = modelPluginEffects(reread.observations, options);
  if (plan.changes.length && (!prompting || JSON.stringify(model) !== JSON.stringify(plan.predicted))) reportConfigModel(model, reread.observations, 'saved');
  reportUninstallResult(model, reread.observations, removed, false, cleanup.some(location => location.items.some(item => item.failure)));
  printDocs();
  if (reread.refused) closeRefusal('saved-effect', getV2ConfigDir(), { failure: true, summary: 'Config changes and package cleanup are reported above; the config could not be fully inspected afterward.' });
  else if (cleanup.some(location => location.items.some(item => item.failure))) closeRefusal(undefined, undefined, {
    warning: true, summary: 'The config outcome is reported above; package cleanup has reported leftovers.',
    fix: 'Review the package paths reported above and remove unwanted leftovers by hand',
  });
}

function uninstallPackageCleanup(roots, planned) {
  const physical = new Map();
  return roots.map(root => {
    const target = safeRealpath(root);
    const packagePath = path.join(target, 'node_modules/corvus-ai');
    if (isConfiguredLocalPath(packagePath) || configuredLocalPaths.has(target)) return { root, items: [
      { path: packagePath, kept: true },
    ] };
    if (!physical.has(target)) physical.set(target, cleanupPackages([target], { dryRun: planned }));
    return { root, items: physical.get(target) };
  });
}

function isConfiguredLocalPath(file) {
  const target = safeRealpath(file);
  return [...configuredLocalPaths].some(local => {
    const relative = path.relative(target, local);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
}

function uninstallPrompt(removed, cleanup) {
  const parts = [];
  if (removed.length) parts.push(`${removed.length} Corvus ${removed.length === 1 ? 'entry' : 'entries'} from ${[...new Set(removed.map(entry => entry.path))].map(displayPath).join(' and ')}`);
  for (const { root, items } of cleanup) {
    if (!items.some(item => item.ok)) continue;
    parts.push(`${items.some(item => item.ok && item.action !== 'remove-dependency') ? 'the corvus-ai package' : 'the corvus-ai dependency'} from ${quote(root)}`);
  }
  return `Remove ${parts.join(' and ')}?`;
}

function packageFailure(item) {
  return item.failure.step === 'classify-node-modules' ? 'it is not a real directory'
    : item.failure.step === 'package-name' ? 'its package name could not be read as corvus-ai'
      : `could not finish ${failureStep(item.failure.step)}`;
}

function reportPackageCleanup(locations, planned, previewed = false) {
  const isSkipped = item => item.failure.step.startsWith('classify-') || ['package-name', 'parse', 'verify'].includes(item.failure.step);
  for (const { root, items } of locations.filter(location => location.items.length)) {
    const failures = items.filter(item => item.failure);
    const successful = items.filter(item => item.ok);
    for (const item of items) {
      if (item.kept) {
        warn(`${dryRun ? 'Would keep' : 'Kept'} package cleanup location ${quote(root)} because ${quote(item.path)} is configured by a local-path plugin entry. Its files and dependency manifest ${dryRun ? 'would be' : 'are'} left unchanged.`);
      } else if (item.failure) {
        const skipped = isSkipped(item);
        warn(`${planned ? skipped ? 'Would skip' : 'Could not remove' : skipped ? 'Skipped' : 'Could not remove'} ${quote(item.path)}: ${packageFailure(item)} (${failureCode(item.failure.code)}).`);
      } else if (item.action === 'remove-dependency') info(`${planned ? '  ' : 'Removed '}corvus-ai from dependencies in ${quote(item.path)}.`);
      else info(`${planned ? '  ' : 'Removed '}${quote(item.path)}${item.action === 'unlink-package' ? ' (link only)' : ''}.`);
    }
    const actions = [...new Set(successful.map(item => item.action === 'remove-dependency' ? 'corvus-ai dependency' : item.action === 'unlink-package' ? 'package link' : 'package directory'))].join(' and ');
    if (failures.length) warn(`Package cleanup in ${quote(root)} ${planned ? 'would be' : 'is'} incomplete: ${successful.length ? `${planned ? 'would remove' : 'removed'} ${actions}; ` : ''}${failures.map(item => `${quote(item.path)}: ${packageFailure(item)} (${failureCode(item.failure.code)})`).join('; ')}.`);
  }
  if (!previewed) for (const { root } of locations.filter(location => !location.items.length)) info(message`Nothing to clean in ${root} (no corvus-ai package there).`);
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

function reportPackageLeftovers(cleanupRoots) {
  const globalRoots = new Set(cleanupRoots.map(safeRealpath));
  const local = path.join(process.cwd(), '.opencode');
  for (const item of globalRoots.has(safeRealpath(local)) ? [] : packageLeftovers(local)) {
    warn(message`Project package leftover at ${item.path} is left unchanged.`);
    if (item.failure) warn(`  ${packageFailure(item)} (${failureCode(item.failure.code)}), so it is not treated as Corvus.`);
    if (item.action === 'remove-dependency') info(message`Remove corvus-ai from dependencies in ${item.path} by hand.`);
    else reportRemovalHint(item.path, item.action === 'unlink-package' ? 'link' : 'directory', item.failure ? undefined
      : item.action === 'unlink-package' ? 'package-link' : item.action === 'remove-package' ? 'corvus-package' : undefined);
  }
  for (let current = process.cwd();; current = path.dirname(current)) {
    if (!globalRoots.has(safeRealpath(current))) {
      const modules = path.join(current, 'node_modules');
      try {
        const stat = fsFacade.lstatSync(modules);
        if (stat.isDirectory()) {
          const packagePath = path.join(modules, 'corvus-ai');
          try {
            const action = inspectPackage(packagePath);
            if (action) {
              warn(message`Stale package ${packagePath} is left unchanged.`);
              reportRemovalHint(packagePath, action === 'unlink-package' ? 'link' : 'directory', action === 'unlink-package' ? 'package-link' : 'corvus-package');
            }
          } catch {
            warn(message`${packagePath} was not verified as the Corvus package and is left unchanged.`);
            reportRemovalHint(packagePath, 'directory');
          }
        } else if (stat.isSymbolicLink()) warn(message`Linked node_modules at ${modules} was not inspected.`);
      } catch (error) { if (error.code !== 'ENOENT') warn(`Cannot inspect ${quote(modules)}: ${failureCode(error.code)}.`); }
    }
    if (path.dirname(current) === current) break;
  }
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

function reportUninstallResult(model, observations, removed, planned, cleanupFailed = false) {
  const remaining = remainingGlobalCorvus(model, observations);
  const complete = !remaining.length && model.certainty === 'resolved' && !model.loaded.qualified && model.loaded.effect !== 'active' && model.loaded.effect !== 'unresolved';
  const level = complete && !cleanupFailed ? planned ? 'info' : 'ok' : 'warn';
  const files = [...new Set(removed.map(entry => entry.path))].map(displayPath).join(' and ');
  let headline = removed.length ? `${verb('remove', planned)} ${removed.length} Corvus ${removed.length === 1 ? 'entry' : 'entries'} from ${files}.`
    : 'Nothing to remove from global Corvus entries in "plugins".';
  if (removed.length && complete && !cleanupFailed) headline += ` No inspected config file ${planned ? 'would load' : 'loads'} Corvus ${planned ? 'after this change' : 'now'}.`;
  else if (remaining.length || model.loaded.effect === 'active') headline = headline.replace(/\.$/, `, but Corvus ${planned ? 'would still be' : 'is still'} configured:`);
  const reasons = [];
  const steps = [];
  for (const entry of remaining) {
    const winner = finalWinner(entry, model);
    const directive = model.entries.find(item => item.id === winner?.reason?.directive);
    reasons.push(`${entryLabel(entry, undefined, observations)} is still configured: ${entry.reason?.code === 'malformed-entry' ? 'malformed Corvus entry; the host ignores it' : effectText(entry, model, observations, planned)}${directive?.scope === 'other' ? '; it still loads in projects without that directive' : ''}.`);
    if (entry.reason?.code !== 'malformed-entry') steps.push(finishEntry(entry, observations));
  }
  if (model.loaded.effect === 'unresolved') reasons.push(`What ${planned ? 'would load' : 'loads'} cannot be determined because ${unresolvedReason(model, observations)}.`);
  steps.push(...unidentifiedSteps(model, observations));
  if (model.certainty === 'environment-dependent') reasons.push(SCREEN.environment);
  if (cleanupFailed) reasons.push(planned ? 'Package cleanup has reported items it cannot safely remove.' : removed.length ? 'Config changes completed; package cleanup has reported leftovers.' : 'No config entries were removed; package cleanup has reported leftovers.');
  if (steps.length) steps.push('Restart opencode.');
  printResult(level, headline, reasons, steps);
  reportPendingMigration();
}

// ---------------------------------------------------------------------------
// Migrate flow
// ---------------------------------------------------------------------------
function reportManualScan(scan, preview, setAside = 0) {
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
  const kept = retainedManualInstallItems(scan).filter(item => item.class === 'not-owned');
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
        'configured-local-plugin': 'configured by a local-path plugin entry',
      }[item.reason] ?? 'it could not be verified as a Corvus file';
      (sameName ? warn : info)(`${dryRun ? 'Would keep' : 'Kept'} ${quote(sameName ? item.path : item.label)} (${reason})${item.linkTarget ? `; link target ${quote(item.linkTarget)}` : ''}${sameName ? `; OpenCode may load it instead of, or alongside, the packaged ${kind} of the same name until it is removed` : ''}.`);
    }
  }
  if (kept.some(isNamedKeptItem)) info('Review the kept items above and remove them by hand if you no longer need them. The installer leaves them unchanged.');
  for (const item of scan.mentions) info(`${displayPath(item.path)} is left in place; the migration never removes AGENTS.md.`);
  if (setAside) warn(`${setAside} ${setAside === 1 ? 'item is' : 'items are'} set aside by an interrupted migration. A real run first puts them back or finishes removing them, then inspects the manual install. This preview cannot list those items.`);
  else if (!owned.length && !differing.length && !incomplete.length) info('No removable Corvus files found.');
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

function reportMigrationResult(model, observations, changed, retained, complete = true, planned = false, removed = false, setAside = 0) {
  const active = model.loaded.effect === 'active' && model.loaded.spec === V2_PLUGIN_ENTRY;
  const reasons = [];
  if (retained.length) reasons.push(planned
    ? `${retained.length} ${retained.length === 1 ? 'item' : 'items'} listed above would be kept and may still load instead of, or alongside, packaged files.`
    : `${retained.length} kept ${retained.length === 1 ? 'item' : 'items'} listed above may still load instead of, or alongside, packaged files.`);
  if (!complete) reasons.push('Migration cleanup remains incomplete.');
  if (setAside) reasons.push(`${setAside} set-aside ${setAside === 1 ? 'item needs' : 'items need'} recovery before the manual install can be inspected; this preview cannot determine its removal or the edited-copy count among those items.`);
  reportInstallResult(model, observations, changed || removed || (active && retained.length > 0), planned, {
    warning: retained.length > 0 || !complete || setAside > 0,
    pending: setAside > 0,
    suffix: removed && !setAside ? `. The manual install ${planned ? 'would be' : 'is'} removed.` : undefined,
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
  let inspected = inspectInstallConfigs();
  const options = { env: process.env, uninspectedSources: configLocations.uninspectedSources, discoveryQualifications: configLocations.discoveryQualifications };
  let plan;
  const prepare = () => {
    plan = undefined;
    if (!inspected.refused) {
      try { plan = planInstall(inspected.observations, V2_PLUGIN_ENTRY, options); } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        inspected.diagnostics.push({ level: 'error', path: configLocations.globalFiles[0], code: 'too-deep' });
      }
    }
  };
  const target = () => installTarget(plan, inspected.observations);
  prepare();
  const headerTarget = target();
  printV2Header('Migration Tool', headerTarget);
  if (!reportCommitRecord()) return;
  reportInterruptedState(interrupted, dryRun);
  let recovered = true;
  if (interrupted.staging.present && !interrupted.staging.readable) {
    closeRefusal('migration-folder', path.join(interrupted.configDir, '.corvus-ai-migration'));
    return;
  }
  const finishRemoval = !inspected.refused && plan !== undefined && !plan.blocked.length && !plan.changes.length
    && inspected.observations.filter(item => item.scope === 'global').every(item => ['editable', 'empty', 'absent'].includes(item.document.status) && item.document.certainty !== 'unresolved')
    && plan.predicted.loaded.effect !== 'unresolved';
  const blocker = interrupted.staging.present ? recoveryBlocker(interrupted.staging, interrupted.configDir, finishRemoval) : undefined;
  if (blocker && dryRun) {
    warn(`Would keep in the migration folder at ${quote(blocker.staged)} because ${recoveryReason(blocker.reason)}.`);
    closeRecoveryBlocker(blocker);
    return;
  }
  if (interrupted.staging.present && !dryRun) {
    if (interrupted.staging.staged.length) warn('A previous migration was interrupted; recovering it first.');
    recovered = reportMigrationOutcome(recoverStaging({ configDir: interrupted.configDir, verify: verifyRecoveredItem, finishRemoval }), interrupted.configDir, true, interrupted.staging);
    migrationRecoveryRan = true;
    inspected = inspectInstallConfigs();
    prepare();
    if (recovered) info('Recovery finished; continuing with the migration.');
  }
  const { observations, diagnostics } = inspected;
  const scan = scanManualInstall({ configDir: getV2ConfigDir() });
  scan.items = scan.items.map(item => isConfiguredLocalPath(item.path) ? { ...item, class: 'not-owned', reason: 'configured-local-plugin' } : item);
  const targetPath = target();
  if (targetPath !== headerTarget) info(message`Plugin target after recovery: ${targetPath}.`);
  const owned = selectManualInstallItems(scan);
  const reportedKept = retainedNameItems(scan);
  const preview = dryRun || (!force && (owned.length > 0 || canAskDiffering(scan)));
  const predicted = plan ? predictedObservations(plan, observations) : observations;
  reportDiagnostics(diagnostics);
  let unresolved = false;
  for (const observation of inspected.refused ? [] : predicted.filter(item => item.scope === 'global' && item.document.certainty === 'unresolved')) {
    unresolved = true;
    for (const token of observation.document.tokens.filter(token => token.kind === 'env')) {
      const position = lineColumn(observation.document.text, token.offset);
      err(`Cannot migrate ${quote(observation.path)}${position ? ` at line ${position.line}, column ${position.column}` : ''}: substitution ${quote(token.raw)} leaves global plugin effects unresolved.`);
    }
  }
  if (scan.rootStatus === 'unreadable') err(message`Cannot inspect config directory ${getV2ConfigDir()}; it is not a readable directory.`);
  if (!recovered || inspected.refused || !plan || plan.blocked.length || unresolved || scan.rootStatus === 'unreadable') {
    if (!inspected.refused) reportBlocked(plan, observations, targetPath);
    reportUnidentifiedLocals(observations);
    if (!recovered && blocker) {
      closeRecoveryBlocker(blocker);
      return;
    }
    closeRefusal(diagnostics.find(item => item.level === 'error')?.code ?? (unresolved ? 'unresolved-substitution' : undefined), targetPath);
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
  if (plan.changes.length || owned.length) printV2CompatibilityNotice(targetPath);
  reportAliases(observations);
  reportConfigModel(plan.current, observations);
  const setAside = dryRun && interrupted.staging.readable ? interrupted.staging.staged.length : 0;
  reportManualScan(scan, preview, setAside);
  if (preview) reportConfigWrites(plan.changes, true);
  if (preview && plan.changes.length) reportConfigModel(plan.predicted, predicted, 'planned');
  if (dryRun) {
    if (!plan.changes.length && !owned.length && !reportedKept.length && !setAside && (scan.items.length || scan.mentions.length)) {
      printResult('info', 'Retained items are left in place; the plugin entry is unchanged.');
      if (plan.current.certainty === 'environment-dependent') warn(SCREEN.environment);
    } else reportMigrationResult(plan.predicted, predicted, Boolean(plan.changes.length), reportedKept, true,
      Boolean(plan.changes.length || owned.length || reportedKept.length || setAside),
      owned.length > 0 && retainedManualInstallItems(scan).length === 0, setAside);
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
    const result = stageAndCommit({ configDir: scan.root, items: selected, replacements: replacementsFor(plan, observations), verify: verifyManualInstallItem });
    complete = reportMigrationOutcome(result, scan.root);
    if (result.outcome !== 'committed') {
      const restored = result.entries.some(entry => entry.action === 'restored');
      const summary = result.outcome === 'partial' ? 'Unfinished restoration paths are reported above; inspect them before changing files.'
        : restored && result.remaining.length ? 'The manual-install items were put back; unfinished config rollback paths are listed above.'
          : restored ? 'The manual-install items were put back; config files were left as found for this attempt.'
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
  if (!preview || JSON.stringify(model) !== JSON.stringify(plan.predicted)) reportConfigModel(model, reread.observations, 'saved');
  reportMigrationResult(model, reread.observations, true, retainedNameItems(scan, consent), complete, false,
    complete && selected.length > 0 && retainedManualInstallItems(scan, consent).length === 0);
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
