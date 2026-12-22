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
import { isCorvusSpec, planInstall, planUninstall } from './plugin-effects.mjs';
import { confirm } from './prompt.mjs';

// ---------------------------------------------------------------------------
// Color helpers (disabled when stdout is not a terminal)
// ---------------------------------------------------------------------------
const output = createOutput();
const { DIM, BOLD, RESET } = output.styles;
let headerGap = false;
const afterHeader = print => text => {
  if (headerGap) process.stdout.write('\n');
  headerGap = false;
  print(text);
};
const [info, warn, err] = [output.info, output.warn, output.error].map(afterHeader);

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const PLUGIN_ENTRY = 'corvus-ai@latest';
const DOCS = 'https://github.com/NachoFLizaur/corvus';

// Pin the "plugins" entry to this installer's version so they stay aligned,
// rather than following a moving dist-tag.
const OWN_VERSION = readOwnVersion();
const V2_PLUGIN_ENTRY = OWN_VERSION ? `corvus-ai@${OWN_VERSION}` : PLUGIN_ENTRY;
const INSTALLER_COMMAND = `npx ${OWN_VERSION ? V2_PLUGIN_ENTRY : 'corvus-ai'}`;
const COMMAND_HAZARD = 'Use an explicit installer version: an unqualified npx corvus-ai can run an older copy installed in the current project.';
const SUBSTITUTION = /\{(?:env|file):[^}]+\}/;
let commandHazardShown = false;
let backupLeft = false;

function displayPath(file) {
  const relative = path.relative(getV2ConfigDir(), file);
  return quote(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? relative : file);
}

function displayPaths(files) {
  return files.map(displayPath).join(' and ');
}

function printResult(headline, listed, planned = false) {
  headerGap = false;
  output.result(listed || backupLeft ? 'warn' : planned ? 'info' : 'ok', `${headline}${listed ? ' Other Corvus entries are listed above.' : ''}`);
}

function unchangedSummary() {
  return 'No files were changed.';
}

function refusalFix(code, file) {
  return {
    malformed: 'Fix the JSON syntax at that position', 'duplicate-plugins': 'Keep a single "plugins" key',
    'non-object-root': 'Make the file a JSON object, such as {}', 'comments-only': 'Add a JSON object such as {} after the comments',
    'invalid-utf8': 'Save the file as UTF-8', 'too-deep': 'Reduce the nesting in that file', hardlink: 'Make it a file with a single link',
    dangling: 'Fix or remove that symlink', 'non-regular': 'Replace it with a regular file', unresolvable: 'Fix the symlink chain or file access',
    'non-array-plugins': 'Fix the "plugins" key manually', unanswered: 'Answer the confirmation prompt, or use --force',
    empty: 'Unset OPENCODE_CONFIG_DIR or give it a directory', 'not-directory': `Make ${quote(getV2ConfigDir())} a directory, or point OPENCODE_CONFIG_DIR at another directory`,
    unreadable: 'Restore read access to the file',
    'config-backup': `Resolve ${quote(file)} as described above`,
    changed: `Check that ${quote(file)} is as you want it`,
    filesystem: `Fix the file access or filesystem problem reported above for ${quote(file)}`,
  }[code] ?? 'Review the file and correct the problem reported above';
}

function closeRefusal(code, file, { failure = false, cancelled = false, summary } = {}) {
  const flow = uninstallMode ? 'Uninstall' : 'Install';
  const suffix = uninstallMode ? ' --uninstall' : '';
  if (cancelled) info(`${flow} cancelled. ${unchangedSummary()} Nothing needs fixing; run '${INSTALLER_COMMAND}${suffix}' again when ready.`);
  else {
    err(`${flow} ${failure ? 'failed' : 'refused'}. ${summary ?? unchangedSummary()} ${refusalFix(code, file)}, then run '${INSTALLER_COMMAND}${suffix}' again.`);
    process.exitCode = 1;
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
let dryRun = false;

const args = process.argv.slice(2);
let stop = args.includes('--migrate');

if (stop) {
  err(`--migrate was removed in 0.12.0. Remove manual-install files by hand; see "Manual Install" in the README: ${DOCS}`);
  process.exitCode = 1;
}

for (const arg of args) {
  if (stop) break;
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
    case '--dry-run':
      dryRun = true;
      break;
    case '--help':
    case '-h':
      printHelp();
      stop = true;
      break;
    default:
      printCommandHazard();
      err(message`Unknown option: ${arg}`);
      err(`Run '${INSTALLER_COMMAND} --help' for usage.`);
      process.exitCode = 1;
      stop = true;
  }
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------
function printHelp() {
  process.stdout.write(`${BOLD}Corvus AI${RESET} ${DIM}- Plugin Installer for OpenCode${RESET}

${BOLD}Usage:${RESET} ${INSTALLER_COMMAND} [options]

${BOLD}Options:${RESET}
  ${BOLD}(no flags)${RESET}     Install for OpenCode 2 (2.0.20 or later): save ${V2_PLUGIN_ENTRY} in "plugins"
                 in the global config ($OPENCODE_CONFIG_DIR, else $XDG_CONFIG_HOME/opencode,
                 default ~/.config/opencode). Valid Corvus entries already there are set to that
                 version in place; none is removed.
  ${BOLD}--uninstall${RESET}    Remove Corvus from "plugins" in the global config files. Project files and the
                 OpenCode 1 "plugin" key are listed, never edited. No package is deleted.
  ${BOLD}--dry-run${RESET}      Show what would change; change nothing.
  ${BOLD}--force${RESET}        Answer yes to the uninstall confirmation.
  ${BOLD}--help, -h${RESET}     Show this help.
  ${BOLD}--v2, --global${RESET} No effect (kept for older scripts).

Run with the same OPENCODE_CONFIG_DIR / XDG_CONFIG_HOME that OpenCode uses.
${COMMAND_HAZARD}

${BOLD}Examples:${RESET}
  ${INSTALLER_COMMAND}                       Install plugin globally for OpenCode 2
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

const configLocations = stop ? null : resolveConfigLocations({ env: process.env, home: os.homedir(), cwd: process.cwd() });

function getV2ConfigDir() {
  return configLocations.absoluteDirectory;
}

// ---------------------------------------------------------------------------
// Install flow (OpenCode v2)
// ---------------------------------------------------------------------------

function printV2Header(title) {
  process.stdout.write(`\n${BOLD}  Corvus AI ${DIM}- ${title} (OpenCode 2)${RESET}\n`);
  process.stdout.write(`  Config directory: ${quote(getV2ConfigDir())} (global, ${configLocations.source === 'home' ? 'default under HOME' : `from ${configLocations.source}`})\n`);
  if (configLocations.uninspectedSources.length) info(`Sources not inspected: ${configLocations.uninspectedSources.join(', ')}.`);
  if (!path.isAbsolute(configLocations.directory)) warn(`${configLocations.source === 'home' ? 'HOME' : configLocations.source} is relative; paths derived from it resolve against the current directory. OpenCode uses its own working directory.`);
  headerGap = true;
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

function printV2CompatibilityNotice(files) {
  info(`This installer writes the OpenCode 2 "plugins" key into ${files}.`);
  warn('OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.');
  warn('Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.');
}

function printV2NextSteps() {
  process.stdout.write(`\n${BOLD}  Next steps:${RESET}\n`);
  process.stdout.write(`  1. Restart ${BOLD}opencode${RESET}; it reads its config when it starts.\n`);
  process.stdout.write(`  2. Start with ${BOLD}@corvus${RESET} for multi-agent orchestration.\n`);
}

function printDocs() {
  process.stdout.write(`  Docs: ${DOCS}\n`);
}

function readConfig(filePath) {
  const resolved = resolveReferent(filePath, fsFacade);
  if (resolved.refused) return { path: filePath, code: resolved.refused === 'non-regular' && resolved.code === 'ENOTDIR' ? 'not-directory' : resolved.refused, errorCode: resolved.code };
  const found = { path: filePath, physicalId: resolved.referent, inspected: resolved };
  let bytes = null;
  try { if (resolved.kind !== 'absent') bytes = fsFacade.readFileSync(filePath); } catch (error) {
    return { ...found, code: 'unreadable', errorCode: error.code ?? 'EIO' };
  }
  const text = bytes === null ? null : bytes.toString('utf8');
  if (bytes && !bytes.equals(Buffer.from(text, 'utf8'))) return { ...found, code: 'invalid-utf8' };
  try {
    const document = readDocument(text);
    return document.status === 'refused' ? { ...found, text, ...document.refusal } : { ...found, bytes, document };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { ...found, code: 'too-deep' };
  }
}

function diagnosticMessages(item) {
  const position = lineColumn(item.text ?? '', item.offset);
  const at = position ? ` at line ${position.line}, column ${position.column}` : '';
  const file = quote(item.path);
  switch (item.code) {
    case 'malformed': return [`${parseFailure(item.path, item.text, item.offset)}${SUBSTITUTION.test(item.text) ? ' The installer reads the file as written, without applying substitutions.' : ''}`];
    case 'non-array-plugins': return [`"plugins" in ${file} is not an array${at}.`, 'OpenCode 2 expects "plugins": ["corvus-ai@1.2.3"]. Fix the key manually, then re-run.'];
    case 'duplicate-plugins': return [`"plugins" appears more than once in ${file}${at}; the installer does not choose between them.`];
    case 'non-object-root': return [`Config ${file}${at} must have an object at the root.`];
    case 'comments-only': return [`Config ${file}${at} contains only comments, with no JSON value.`];
    case 'invalid-utf8': return [`Cannot edit ${file}: the file is not valid UTF-8.`];
    case 'too-deep': return [`Cannot edit ${file}: config is too deeply nested to edit safely.`];
    case 'hardlink': return [`Cannot inspect ${file}: the file has more than one hard link.`];
    case 'dangling': return [`Cannot inspect ${file}: the symlink points to nothing.`];
    case 'non-regular': return [`Cannot inspect ${file}: it is not a regular file.`];
    case 'not-directory': return [`Cannot inspect ${file}: part of the path to it is not a directory.`];
    case 'unresolvable': return [`Cannot inspect ${file}: the symlink chain or file access cannot be followed: ${failureCode(item.errorCode)}.`];
    case 'unreadable': return [`Cannot read ${file}: ${failureCode(item.errorCode)}.`];
    case 'verification-failed': return [`Refusing to edit ${file}: the proposed change could not be verified.`];
    default: return [`Cannot safely edit ${file}; no config was written.`];
  }
}

const isCorvus = entry => isCorvusSpec(entry.spec);

function entryRows(config, key, keep = isCorvus) {
  return (key === 'plugin' ? config.document.legacy : config.document.plugins).entries.filter(keep)
    .map(entry => `${quote(key)} in ${displayPath(config.path)}, line ${lineColumn(config.document.text, entry.span.offset).line}: ${quote(entry.spec)}${entry.ignored && isCorvus(entry) ? ' (left as written: its "options" is not an object)' : ''}`);
}

function reportOtherEntries(rows) {
  if (!rows.length) return false;
  warn('Other Corvus entries, left as written:');
  for (const row of rows) warn(`  ${row}`);
  warn(`These entries ${uninstallMode ? "stay configured and may still load Corvus (a project file's entries in that project)" : 'may load instead of, or duplicate, the pin'}. Remove the ones you do not want by hand; the installer ${uninstallMode ? 'never edits the "plugin" key or a project file' : 'does not edit them'}.`);
  return true;
}

function reportUndetermined(configs) {
  const rows = configs.flatMap(config => ['plugin', 'plugins'].flatMap(key => entryRows(config, key, entry => SUBSTITUTION.test(entry.spec) && !isCorvus(entry))));
  if (!rows.length) return;
  info('Entries whose package name holds a substitution:');
  for (const row of rows) info(`  ${row}`);
  info('The installer does not evaluate substitutions, so whether these are Corvus cannot be determined; they are left as written.');
}

function reportSubstitutions(changes) {
  for (const change of changes) for (const entry of change.entries.filter(entry => SUBSTITUTION.test(entry.spec))) {
    const act = uninstallMode ? `${dryRun ? 'Would remove' : 'Removed'} the "plugins" entry ${quote(entry.spec)} from`
      : `${dryRun ? 'Would replace' : 'Replaced'} the "plugins" entry ${quote(entry.spec)} with ${quote(V2_PLUGIN_ENTRY)} in`;
    warn(`${act} ${displayPath(change.path)}, line ${lineColumn(String(change.expected), entry.span.offset).line}; the installer does not evaluate substitutions.`);
  }
}

function reportManualInstall() {
  const found = [];
  try {
    for (const kind of ['agent', 'command', 'skill']) {
      for (const entry of fs.readdirSync(fileURLToPath(new URL(`../${kind}`, import.meta.url)), { withFileTypes: true })) {
        if (kind === 'skill' ? !entry.isDirectory() : !entry.name.endsWith('.md')) continue;
        for (const item of [kind, `${kind}s`].map(directory => path.join(getV2ConfigDir(), directory, entry.name))) {
          try { fsFacade.lstatSync(item); found.push(item); } catch {}
        }
      }
    }
  } catch {}
  if (found.length) warn(`${found.length} ${found.length === 1 ? 'item' : 'items'} in ${quote(getV2ConfigDir())} ${found.length === 1 ? 'has the name of a packaged Corvus agent, command or skill' : 'have the names of packaged Corvus agents, commands or skills'}, such as ${quote(found[0])}. OpenCode may load ${found.length === 1 ? 'it' : 'them'} instead of or alongside the plugin; see "Manual Install" in the README.`);
}

function fileFacts(file, name) {
  if (file.kind === 'absent') return `the ${name} does not exist`;
  if (file.kind === 'unreadable') return `the ${name} cannot be checked (${failureCode(file.code)})`;
  if (file.kind !== 'file') return `the ${name} is ${{ link: 'a symbolic link', dir: 'a directory' }[file.kind] ?? 'not a regular file'}`;
  return `the ${name} is ${file.size} ${file.size === 1 ? 'byte' : 'bytes'}, modified ${new Date(file.mtimeMs).toISOString()}${file.nlink > 1 ? ', and has more than one hard link' : ''}`;
}

function reportConfigBackup({ path: file, referent, backup, config, identical, usedBy }) {
  const single = item => item.kind === 'file' && item.nlink === 1;
  warn(`The name the installer uses for the backup of ${quote(file)}${referent === file ? '' : `, which resolves to ${quote(referent)},`} is taken: ${quote(backup.path)}.`);
  if (usedBy) {
    warn(`  That path is the config file ${quote(usedBy)} or a link it resolves through, so it is not treated as a backup and no command is printed. The installer needs the name free before it writes: give that config file another name or location.`);
    return;
  }
  const blocker = !single(backup) ? 'the backup is not a regular file with a single link'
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
  warn(`    ${removalHint(backup.path)}`);
  if (identical) return;
  if (!backup.size && config.size) return warn('  The backup is empty: going back to it would empty the config, so no command for that is printed.');
  warn('  To go back to the backup, copy its bytes onto the config file in place, then delete the backup:');
  warn(`    [ -r ${shellWord(backup.path)} ] && cat -- ${shellWord(backup.path)} > ${shellWord(referent)} && ${removalHint(backup.path)}`);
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
    ESTALE: 'the file changed after the installer read it', EIO: 'input/output error', EBADF: 'invalid file descriptor', EBUSY: 'item is in use',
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
  err(committed.failure.code === 'ESTALE' ? `Stopped: ${quote(committed.failure.path)} changed after the installer read it.` : `Could not save ${quote(committed.failure.path)} while ${failureStep(committed.failure.step)} (${failureCode(committed.failure.code)}).`);
  for (const filePath of committed.remaining) err(message`Remains changed: ${filePath}.`);
  for (const failure of [...committed.restoreFailures, ...committed.cleanupFailures]) err(`Could not recover ${quote(failure.path)} while ${failureStep(failure.step)} (${failure.code === 'ESTALE' && failure.step !== 'restore' ? 'it is no longer what this run created' : failureCode(failure.code)}).`);
  reportLeftoverBackups(committed.backups, false);
  closeRefusal(committed.failure.code === 'ESTALE' ? 'changed' : 'filesystem', committed.failure.path, { failure: true, summary: committed.remaining.length ? 'Config rollback has unfinished paths listed above.'
    : committed.restored.length ? `${restoredText(committed.restored)}; no other file was changed.${committed.backups.length ? ' Cleanup problems are reported above.' : ''}`
      : committed.cleanupFailures.length ? 'No config file was changed; cleanup problems are reported above.' : unchangedSummary() });
}

function commit(plan, configs) {
  const committed = commitReplacements(configs.flatMap(config => {
    const change = plan.changes.find(item => item.path === config.path);
    const next = change ? Buffer.from(change.next, 'utf8') : config.bytes;
    return [config, ...config.aliases].map(({ path: name, inspected }) => ({ path: name, inspected, expected: config.bytes, next }));
  }), { fs: fsFacade });
  if (committed.committed) reportLeftoverBackups(committed.backups, true);
  else reportCommitFailure(committed);
  return committed.committed;
}

function refusePlan(plan) {
  if (!plan.blocked) return false;
  for (const text of diagnosticMessages(plan.blocked)) err(text);
  closeRefusal(plan.blocked.code, plan.blocked.path);
  return true;
}

function begin(title) {
  const backups = findConfigBackups(configLocations.globalFiles);
  const configs = new Map();
  for (const file of configLocations.globalFiles) {
    const found = readConfig(file);
    const first = configs.get(found.physicalId ?? file);
    if (first) first.aliases.push(found);
    else configs.set(found.physicalId ?? file, { ...found, aliases: [] });
  }
  printV2Header(title);
  for (const found of backups) reportConfigBackup(found);
  if (backups.length) return closeRefusal('config-backup', backups[0].backup.path);
  const failed = [...configs.values()].filter(config => config.code);
  for (const config of failed) for (const text of diagnosticMessages(config)) err(text);
  return failed.length ? closeRefusal(failed[0].code, failed[0].path) : [...configs.values()];
}

async function installV2() {
  const configs = begin('Plugin Installer');
  if (!configs) return;
  const plan = planInstall(configs, V2_PLUGIN_ENTRY);
  if (refusePlan(plan)) return;
  reportManualInstall();
  if (plan.changes.length) printV2CompatibilityNotice(plan.changes.map(change => quote(change.path)).join(' and '));
  const listed = reportOtherEntries(configs.flatMap(config => [...entryRows(config, 'plugin'), ...entryRows(config, 'plugins', entry => isCorvus(entry) && entry.ignored)]));
  reportUndetermined(configs);
  const pin = quote(V2_PLUGIN_ENTRY);
  const files = displayPaths(plan.changes.map(change => change.path));
  if (!plan.changes.length) {
    const holders = configs.filter(config => config.document.plugins.entries.some(entry => entry.spec === V2_PLUGIN_ENTRY && !entry.ignored));
    printResult(`${pin} is already saved in ${displayPaths(holders.map(config => config.path))}. Nothing to change.`, listed);
  } else {
    if (!dryRun && !commit(plan, configs)) return;
    reportSubstitutions(plan.changes);
    printResult(`${dryRun ? 'Would save' : 'Saved'} ${pin} in ${files}.`, listed, dryRun);
    if (!dryRun) printV2NextSteps();
  }
  printDocs();
  if (dryRun) info('Dry run complete. No files were changed.');
  else if (plan.changes.length) printV2XdgTip();
}

// ---------------------------------------------------------------------------
// Uninstall flow
// ---------------------------------------------------------------------------
async function uninstall() {
  const configs = begin('Plugin Uninstaller');
  if (!configs) return;
  const plan = planUninstall(configs);
  if (refusePlan(plan)) return;
  const seen = new Set(configs.map(config => config.physicalId));
  const projects = [];
  for (const file of configLocations.otherFiles) {
    const found = readConfig(file);
    if (found.physicalId && seen.has(found.physicalId)) continue;
    seen.add(found.physicalId);
    if (found.code) warn(`${diagnosticMessages(found)[0]} This project file is skipped.`);
    else projects.push(found);
  }
  const listed = reportOtherEntries([...configs.flatMap(config => entryRows(config, 'plugin')),
    ...projects.flatMap(config => [...entryRows(config, 'plugin'), ...entryRows(config, 'plugins')])]);
  reportUndetermined([...configs, ...projects]);
  info('No package is inspected or deleted; uninstall only edits "plugins" in the global config files.');
  const count = plan.changes.reduce((total, change) => total + change.removed, 0);
  const entries = `${count} Corvus ${count === 1 ? 'entry' : 'entries'} from ${displayPaths(plan.changes.map(change => change.path))}`;
  if (!count) printResult('No Corvus entry found in "plugins" in the global config files; nothing to remove.', listed);
  else if (dryRun) {
    reportSubstitutions(plan.changes);
    reportEmptiedKeys(plan.changes);
    printResult(`Would remove ${entries}.`, listed, true);
  } else {
    const consent = await confirm(`Remove ${entries}?`, { force });
    if (consent.reason !== 'forced') process.stdout.write('\n');
    if (!consent.confirmed) {
      if (consent.reason === 'unanswered') {
        err('No confirmation answer received.');
        closeRefusal('unanswered');
      } else closeRefusal(undefined, undefined, { cancelled: true });
      return;
    }
    if (!commit(plan, configs)) return;
    reportSubstitutions(plan.changes);
    reportEmptiedKeys(plan.changes);
    printResult(`Removed ${entries}.`, listed);
  }
  printDocs();
  if (dryRun) info('Dry run complete. No files were changed.');
}

function reportEmptiedKeys(changes) {
  for (const change of changes) {
    const after = readDocument(change.next).plugins;
    if (!after.present) info(`The emptied "plugins" key ${dryRun ? 'would be' : 'was'} removed from ${displayPath(change.path)}.`);
    else if (!after.entries.length) warn(`"plugins" in ${displayPath(change.path)} ${dryRun ? 'would stay' : 'stays'} as an empty array because the property carries a comment; OpenCode 1.18.15 and older reject a config containing "plugins".`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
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
    } else await (uninstallMode ? uninstall() : installV2());
  } catch (error) {
    err(`Operation failed while checking files: ${failureCode(error.code)}.`);
    closeRefusal('filesystem', getV2ConfigDir(), { failure: true, summary: 'Inspect any completed changes reported above before retrying.' });
  }
}

if (!stop) await main();
