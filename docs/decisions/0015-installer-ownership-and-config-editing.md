---
id: ADR-0015
status: proposed
date: 2026-12-20
scope:
  - bin/*.mjs
  - src/__tests__/installer-*.test.ts
  - src/__tests__/cli-v2.test.ts
  - src/__tests__/fixtures/installer-sandbox.ts
  - package.json
---

# ADR-0015: Installer Config Editing and In-Place Writes

## Context and Problem

The installer edits a user's global OpenCode config. This record complements
[ADR-0011](0011-opencode-v2-only.md): the installer remains OpenCode 2-only, writes global `plugins`
only and leaves the legacy `plugin` key for users who still share a config with OpenCode 1. The
previous installer had these defects:

- A text regex could edit `plugins` inside a comment or stop at a string's first `]`, and
  comment-stripping plus `JSON.parse` rejected trailing commas that the host accepts
  ([regex](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L313),
  [validation](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L352-L354)).
- It read one global file from an XDG-only directory, recognized only string entries and printed
  unescaped config values
  ([directory](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L226-L231),
  [target](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L242-L249),
  [entry match](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L662-L664),
  [status line](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L826-L828)).
- `--migrate` chose manual-install files by a fixed name list, removed them through linked folders
  and before the config was read, and treated an `AGENTS.md` mentioning Corvus as removable
  ([inventory](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L51-L79),
  [scan](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L1041-L1068),
  [removal](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L1117-L1149)).
- `--uninstall` deleted `node_modules/corvus-ai` recursively and rewrote `package.json` in three
  directories, on the package name alone
  ([cleanup](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L679-L703),
  [directories](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L908-L911)).

Host facts that constrain the design, from OpenCode 2.0.20's pinned source:

- Config parsing uses `jsonc-parser` with `allowTrailingComma: true`
  ([config.ts](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config.ts#L104-L140)),
  exactly 3.3.1
  ([package.json](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/package.json#L133)).
- `opencode.json` and `opencode.jsonc` both load, in that order
  ([order](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config.ts#L185-L237)),
  and the host's own config updater edits the last existing one
  ([update](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config.ts#L331-L333)).
- Repeated identical plugin targets are replaced, the first enabled plugin with a given ID wins, and
  a later different target with that ID fails as a duplicate
  ([supervisor](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/plugin/supervisor.ts#L26-L110)).
- `{env:…}` and `{file:…}` substitution precedes parsing
  ([substitution](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config/variable.ts#L26-L84)).
- `OPENCODE_CONFIG_DIR` replaces the XDG-derived config directory
  ([override](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/util/src/global.ts#L77-L80)).

[POSIX rename](https://pubs.opengroup.org/onlinepubs/9799919799/functions/rename.html) replaces a
name atomically, but with a new file, and
[Node 18's filesystem API](https://nodejs.org/download/release/v18.20.8/docs/api/fs.html#fsopensyncpath-flags-mode)
cannot read or copy access-control lists or extended attributes.
[npm exec](https://github.com/npm/cli/blob/v11.0.0/docs/lib/content/commands/npm-exec.md#L22-L38)
lets an unqualified package name select a local executable, so the installer derives its pin and
rerun command from its own version (`bin/cli.mjs:38`).

## Considered Options

- **Host parser with installer-computed span edits, verified by re-parse** — chosen because grammar
  parity and byte preservation can each be checked before any write.
- **The parser's `modify()`** — rejected because in 3.3.1 removing the last element of an array
  emits invalid JSON (`["a","b"]` becomes `["a""]`), and removing an element discards the comments
  beside it.
- **Hand-written lexer, `comment-json` or JSON5** — rejected because the first makes escapes and
  Unicode installer-owned risks, the second reserializes the file and the third is not the host's
  grammar.
- **Rewrite an existing config in place behind a verified backup** — chosen because the file itself
  is kept, so owner, group, mode, access-control entries, extended attributes and the links in front
  of it survive without being copied. It gives up atomicity; writing first and cutting the length
  afterward, instead of truncating first, at least never exposes an empty file.
- **Atomic replacement through a temporary file and rename** — rejected because the replacement is a
  new file: access-control entries and extended attributes cannot be read or copied with Node 18 and
  are lost, owner and group carry over only where the process may set them, and temporaries leave
  leftovers of their own.
- **Authenticate a leftover backup and recover from it automatically** — rejected because no secret
  exists that another writer of the config directory lacks, so a file under the backup name cannot
  be shown to be this installer's, or complete; report-only was chosen, under a fixed name beside
  the config because a later run can only look for a name it can compute.
- **Consolidate the Corvus entries into one** — tried and removed: it deleted an entry that
  re-enabled Corvus after a `-corvus` directive, and choosing which entry to keep needed a model of
  what the host loads. Setting every entry in place needs neither.
- **Predict what the host loads and report each entry's effect** — tried and removed: the model had
  to follow directives, aliases, local paths, physical versus spelled paths across global and
  project files, and substitutions evaluated for an environment OpenCode may not start with, and
  each of those produced wrong predictions. The installer never observes the host, so it lists
  entries instead.
- **Delete leftover packages, or report them with delete commands** — rejected because a package
  name is not proof of ownership and a leftover package is not loaded once its config entry is gone,
  so there is no decision for the user to take.
- **Migrate manual installs automatically (`--migrate`)** — tried and removed. Deleting user files
  safely needed ownership proofs (bytes equal to the packaged files, verified links), a set-aside
  folder with a put-back, a second confirmation for edited copies, reports for interrupted runs and
  the load predictions above. That machinery was most of the installer and where its defects kept
  appearing, down to a second question that an interrupt answered as a partial yes; README steps
  replace it. The general ownership-proof module went with it, because the operations left belong to
  one function and a second home for their checks could drift.

## Decision

- Parse with exact-pinned `jsonc-parser` 3.3.1 (`bin/config-document.mjs:1`, `package.json:69`),
  because it is the host's parser at the host's version, with no dependencies of its own. Edit by
  replacing or removing value and comma spans the installer computes itself
  (`bin/config-document.mjs:112`, `bin/config-document.mjs:146`), because `modify()` is unsafe here.
  After every edit re-parse and compare the `plugins` values, the bytes of every other property, the
  BOM and the line-ending styles (`bin/config-document.mjs:169`, `bin/config-document.mjs:216`),
  because a valid original does not prove a valid, correctly targeted replacement.
- Refuse a malformed or comments-only document, a non-object root, a duplicate top-level `plugins`,
  a non-array `plugins` (`bin/config-document.mjs:46`) and a file that is not valid UTF-8
  (`bin/cli.mjs:243`), because the host's last-wins and skip behaviors are too ambiguous for editing
  a user's file. Treat an absent or blank file as an empty object (`bin/config-document.mjs:92`),
  because install needs a defined creation case. Report a position, never a source excerpt
  (`bin/output.mjs:31`), because config text can hold credentials.
- Edit only the elements of the top-level `plugins` array, adding the property when install needs
  it, because every other byte belongs to the user. When uninstall empties the array, drop the key
  unless a comment sits anywhere in the property (`bin/plugin-effects.mjs:34`,
  `bin/config-document.mjs:79`), because OpenCode 1.18.15 and older reject a config that holds the
  key, while dropping a commented property would delete text the user wrote; say which of the two
  happened (`bin/cli.mjs:497`), because the user cannot otherwise tell why the key stayed.
- Recognize a Corvus package entry by spelling: `corvus-ai`, or `corvus-ai@` plus any suffix, a
  `{env:…}` or `{file:…}` substitution included (`bin/plugin-effects.mjs:4`), as a `plugins` string,
  an object's `package`, a legacy string or the head of a legacy tuple
  (`bin/config-document.mjs:60`), because the previous installer treated those as Corvus, so an
  upgrade or uninstall never leaves an older Corvus entry behind unnoticed, and an entry skipped for
  its substitution would stay configured beside the pin; not an npm alias of another package
  (`corvus-ai@npm:other@…`), because it installs that package. When install sets or uninstall
  removes an entry whose spec holds a substitution, name the text that was replaced or removed, with
  file and line, at warning level and without changing the result or the exit code
  (`bin/plugin-effects.mjs:13`, `bin/cli.mjs:299`), because the edit discards an indirection the
  user wrote. Leave everything else as written, because what it resolves to is not known.
- Install sets every recognized `plugins` entry in both global files to the pin in place, changing
  only `package` in an object, and never removes or reorders one (`bin/plugin-effects.mjs:21`,
  `bin/config-document.mjs:209`), because the host replaces repeated identical targets, so equal
  pins need no consolidation, and an entry after a directive keeps doing what it did. Leave an
  object whose `options` is not an object as written, list it, and set or add a pin instead of
  treating it as one (`bin/config-document.mjs:69`, `bin/plugin-effects.mjs:23`), because the
  installer does not observe what the host does with it. With no entry to set, append one string
  entry to the last existing global file, else to a new `opencode.json`
  (`bin/plugin-effects.mjs:24`), because the host's updater edits that file and the previous
  installer created that one.
- Read and edit a file as written and never evaluate a substitution, because the expansion is not
  the installer's to know; add one clause to the refusal of a malformed file that holds a token
  (`bin/cli.mjs:258`), because that file may parse for the host.
- Resolve the directory as `OPENCODE_CONFIG_DIR`, else `opencode` under the XDG config home, else
  under `~/.config` (`bin/config-locations.mjs:11`), because that is what the host reads. Refuse an
  empty override and warn about a relative directory (`bin/cli.mjs:522`, `bin/cli.mjs:204`), because
  the current directory is not a safe implicit target.
- Send every config write through one function (`bin/config-commit.mjs:261`, `bin/cli.mjs:390`) and
  call no mutating filesystem function anywhere else under `bin/`, because each check below sits at
  the moment of its operation, where a second writer would skip it. A source scan enforces this
  (`src/__tests__/installer-config-commit.test.ts:1240`), and the user's files are reached through
  one injected object (`bin/fs-facade.mjs:3`), because tests must be able to fail or stop the write
  at every call without a fault hook in the shipped path.
- Write an existing config in place: open it without truncating, write the full new content from
  offset 0, only then cut the length to the new size, flush, and read back
  (`bin/config-commit.mjs:235`, `bin/config-commit.mjs:243`, `bin/config-commit.mjs:254`), because
  the file's owner, group, mode, access-control entries, extended attributes and the links in front
  of it then survive by construction. Because the length is cut only after the last byte is written,
  a concurrent reader, or a kill, finds exactly one of: the old bytes; the new bytes up to some
  offset followed by the old bytes from that offset; the complete new bytes followed by a leftover
  tail of the old content, only when the old content was longer; or the complete new bytes — never
  an empty file where the original was not empty. This is not atomic, because readers are not
  excluded during a write.
- Write only the file that was inspected: give the write, for every inspected global name, the
  resolved target, device, inode and mode seen at inspection, with its document's bytes
  (`bin/cli.mjs:237`, `bin/cli.mjs:391`), and for both names when one is a link to the other
  (`bin/cli.mjs:414`); compare them before any backup is made, again immediately before each write,
  and on the open descriptor before the first byte changes (`bin/config-commit.mjs:138`,
  `bin/config-commit.mjs:296`, `bin/config-commit.mjs:306`, `bin/config-commit.mjs:238`); refuse any
  difference, because a confirmation can wait for any length of time and the edit was computed for
  the bytes that were read, and a second name retargeted, replaced or removed meanwhile would leave
  a config the edit never reached behind a result that says it was written. Check the documents an
  edit leaves alone too, because a config appearing beside the edited one changes what the edit
  means.
- Before the first byte of any config changes, back up every existing file about to be written,
  beside its resolved file as `<file name>.corvus-backup`: created exclusively, owner-only, flushed,
  read back and compared with the original (`bin/config-commit.mjs:12`, `bin/config-commit.mjs:193`,
  `bin/config-commit.mjs:301`), because the backup is the only complete copy while a write is in
  flight, exclusive creation never follows or overwrites what is at that name, and a partial backup
  can then exist only while the config is untouched. Refuse when the name is taken
  (`bin/config-commit.mjs:299`), because that file is not this run's. Accept that an access-control
  entry the directory makes new files inherit applies to the backup too (observed on macOS), because
  Node 18 can neither detect nor remove one.
- Treat the write as committed when every document has been written, flushed and read back with its
  new bytes, because only then is every byte known to be on disk. Before that point roll back:
  restore in place each document this run began writing, only while it holds bytes this run's own
  write produces; remove a config this run created while it holds only this run's bytes, and
  directories it created while they are empty (`bin/config-commit.mjs:314`,
  `bin/config-commit.mjs:241`, `bin/config-commit.mjs:205`), because a half-applied change is not
  what the user asked for and anything else there is not this run's. Name what could not be put
  back, including a directory whose identity could not be read when it was made
  (`bin/config-commit.mjs:162`, `bin/cli.mjs:382`), and call a restored file restored
  (`bin/cli.mjs:370`), because a write did happen to it. After that point undo nothing: remove each
  backup while it is still the file this run created (`bin/config-commit.mjs:273`,
  `bin/config-commit.mjs:213`), and report one that could not be removed as a saved config with a
  warning and a failing exit (`bin/cli.mjs:374`), because the new content is verified on disk and
  undoing a finished write is the larger risk.
- Create a new config exclusively with the default mode (`bin/config-commit.mjs:311`), because the
  umask is the user's policy for new files. Write a symlinked config through its link, and two names
  for one file once (`bin/config-commit.mjs:287`), because dotfile links must stay. Refuse a
  hard-linked, dangling, non-regular or unresolvable config (`bin/config-commit.mjs:37`), because a
  write through one hard link changes whatever else shares the file, and the others offer no file to
  write.
- At the start of every install and uninstall, dry-runs included, look for the backup name beside
  each global config's resolved file, and when it is taken report it and refuse before changing
  anything (`bin/config-commit.mjs:108`, `bin/cli.mjs:409`), because it may hold the only complete
  copy of a config that an interrupted write damaged, and the next write needs the name. Never
  restore or delete it, and say that its completeness cannot be verified (`bin/cli.mjs:341`),
  because a file under a fixed name is not proof that this installer wrote it or finished writing
  it. Print two advisory commands (delete the backup; or test that it is readable, `cat` it onto the
  config and delete it) only when both are regular single-link files, the name is not a config's own
  file or a link it resolves through, and every path is a printable-ASCII shell word, and only the
  first when the bytes are identical or the backup is empty while the config is not
  (`bin/cli.mjs:336`, `bin/cli.mjs:346`, `bin/cli.mjs:349`, `bin/config-commit.mjs:127`), because a
  command must not be offered for a path the output cannot quote or for a config itself, and an
  interruption between creating a backup and filling it leaves an empty one that would empty the
  config if copied back. Test readability first, because the redirect would otherwise empty the
  config; use `cat`, not `cp`, because on macOS `cp` dropped the destination's extended attributes.
- State in a result only what the write did and verified — saved, already saved, removed, nothing to
  remove (`bin/cli.mjs:438`, `bin/cli.mjs:473`) — and never what OpenCode loads, because the
  installer does not observe the host. List the other Corvus entries the run saw with file, key and
  line, under one sentence that they may load instead of, or duplicate, the pin (`bin/cli.mjs:278`,
  `bin/cli.mjs:283`), because that is everything the installer knows. Use `ok`, or `info` for a
  dry-run, only when no such entry is listed and `warn` otherwise, with the same exit code
  (`bin/cli.mjs:57`), because a saved pin beside such an entry is not an all-clear. After that list,
  name at `info` level every entry of either key, in the files the run reads, whose package name
  holds a substitution and is not recognized, under one sentence that the installer does not
  evaluate substitutions and so cannot determine whether they are Corvus (`bin/cli.mjs:291`),
  because the host substitutes before it parses, so such an entry can be Corvus when OpenCode
  starts; never edit one, and leave the result as it is, because nothing is known about it. Print
  install's list and ADR-0011's OpenCode 1 notice before the write (`bin/cli.mjs:431`), because the
  user should see both while the file is still as found.
- Uninstall removes every recognized entry from `plugins` in the global files and nothing else,
  after one confirmation that `--force` or a piped answer satisfies and that input ending without an
  answer refuses (`bin/plugin-effects.mjs:31`, `bin/prompt.mjs:4`, `bin/cli.mjs:479`), because an
  unattended script needs an explicit failing outcome. List the legacy entries and the entries of
  project config files, each physical file once (`bin/cli.mjs:458`, `bin/config-locations.mjs:17`),
  and never edit them, because the legacy key may serve OpenCode 1 and project configuration belongs
  to the project. Inspect and delete no package, and say so (`bin/cli.mjs:470`), because a package
  name proves no ownership.
- Remove `--migrate`: the flag prints one line and ends with an error before any config is read
  (`bin/cli.mjs:114`), because safe automatic deletion needed the machinery listed under Considered
  Options. End that refusal, an unknown option, an empty override and help by letting the process
  finish with its exit status set and nothing further run (`bin/cli.mjs:532`), never by exiting at
  once, because an immediate exit drops text still queued for a pipe that is full. Keep one notice
  on install: check, by existence only, for packaged agent, command and skill names in the config
  directory's singular and plural folders and point to the README (`bin/cli.mjs:307`), because a
  user coming from a manual install would otherwise get no pointer.
- Print paths, specs and arguments as JSON-quoted printable ASCII (`bin/output.mjs:1`), because
  terminal controls and bidirectional text can forge readable output; shell-quote the two backup
  commands and print neither for a path that is not printable ASCII (`bin/output.mjs:14`), because
  display escaping is not a pasteable pathname.

## Consequences

**Good**: a config edit changes only `plugins` entries and is checked before the write; the write
keeps the file itself, with its owner, group, mode, access-control entries, extended attributes and
links, and touches only the file that was inspected. Install never removes an entry, uninstall
changes nothing outside the global config files, and results say only what was written. One function
holds every operation that changes the filesystem.

**Bad**: the config write is not atomic. A reader can see a partly written config for the duration
of one write, and a kill inside it can leave a damaged config with the backup beside it; install and
uninstall then refuse until the user deletes the backup or copies it back. A backup found by a later
run may be partial or not the installer's own, and the commands are still printed beside the
statement that completeness cannot be verified. In a directory with an inheritable access-control
entry the backup is readable by whoever that entry names for as long as it exists, despite its
owner-only mode. Nothing removes manual-install files or leftover packages automatically; the user
follows the README. No statement is made about what loads, so a legacy or project entry, or Corvus
under a path, a URL or another package name, can shadow or duplicate the pin until the user removes
it; an entry listed as undetermined may be one of them. Setting or removing a `corvus-ai@…` entry
discards a substitution written after the `@`; the run names the text but does not keep it. A
hard-linked config is refused. Editing is stricter than host loading for malformed or ambiguous
documents. Two installer processes at once, or another writer of the same file, can make a run
refuse or fail, because there is no lock. A rollback can itself fail; what remains is named. Every
package install gains one more runtime dependency. Only macOS was exercised: Linux, Windows and
power loss are untested, as are the Bun, pnpm and Yarn package runners, and Node 18 compatibility
rests on the APIs used and a syntax check, not on a Node 18 run.

**Neutral**: spacing is not tidied: a removed entry can leave an empty line. A comment inside an
entry that uninstall removes goes with it, and an added entry goes before a comment that trailed the
last one. The manual-install notice matches exact packaged names only. When the installer cannot
read its own version it falls back to `corvus-ai@latest` with a warning.

## Verification

Run `bun run build`, then `bun test`. The installer suites are in `src/__tests__/`:

- `installer-config-document.test.ts`, `installer-plugin-effects.test.ts` and
  `installer-config-locations.test.ts`: parsing, span edits and refused shapes; the recognition rule
  with the install and uninstall edits; directory precedence and file names.
- `installer-config-commit.test.ts`: the write sequence and its states at every filesystem call,
  backups, a taken backup name, files that are no longer what was inspected, rollback, new files
  under the umask, and the source scan for mutating calls.
- `installer-install.test.ts`, `installer-uninstall.test.ts` and `cli-v2.test.ts`: whole runs on
  isolated roots (`fixtures/installer-sandbox.ts`), including kills at each write call, the
  found-backup report and its commands, preserved file attributes, the lists of other entries,
  entries holding a substitution, names changed while the confirmation waits, the manual-install
  notice, the confirmation, the removed `--migrate` option, early returns on a full pipe and escaped
  output.
- `installer-output.test.ts`, `installer-prompt.test.ts` and `installer-docs.test.ts`: ASCII quoting
  and shell words; answered, piped and unanswered input; pinned commands in the README.

For host conformance, run the installer in isolated HOME, XDG and config directories against
OpenCode 2.0.20, 2.0.32 and 2.6.5 and check that the configs it writes load there: load-level
checks, not model-driven sessions or a durability test.
