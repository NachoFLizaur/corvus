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

# ADR-0015: Installer Ownership and Config Editing

## Context and Problem

The installer rewrites user configuration and removes manual-install files. A wrong
ownership inference can delete a source checkout; a syntactically valid edit can still
leave another Corvus version active. This record complements
[ADR-0011](0011-opencode-v2-only.md): the installer remains OpenCode 2-only, writes global
`plugins` only and leaves the legacy `plugin` key for users who still share a config
with OpenCode 1.

The previous installer descended through linked manual-install directories, deleted
files before validating the rendered replacement, and treated an `AGENTS.md` mentioning
Corvus as removable
([scan at v0.11.2](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L1041-L1068),
[removal before the config is read](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L1117-L1149)).
Its fixed name inventory missed shipped items
([inventory](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L51-L79)).
A text regex could edit `plugins` inside a comment or stop at a string's first `]`;
comment-stripping plus `JSON.parse` rejected trailing commas that the host accepts
([regex](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L313),
[validation](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L352-L354)).
Installation inspected only one global file, recognized only string entries and printed
unescaped config values
([target](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L242-L249),
[entry match](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L662-L664),
[status line](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L826-L828)).

The implemented boundaries are separate: document parsing and verified span editing
(`bin/config-document.mjs:126`, `bin/config-document.mjs:222`), the one writer of config
files (`bin/config-commit.mjs:217`), ordered plugin effects (`bin/plugin-effects.mjs:90`),
manual ownership (`bin/manual-install.mjs:165`), the migration transaction
(`bin/migration-transaction.mjs:213`), read-only package inspection
(`bin/package-report.mjs:48`) and the gate that admits every deletion, move and overwrite
(`bin/ownership-gate.mjs:147`). These boundaries need a common contract rather than
independent best-effort cleanup rules.

Three forces shape that contract. Nothing in the config directory tells the installer's
own leftovers apart from what another program or the user put there, so a run has no
proof that it owns what an earlier run left. Replacing a file by rename gives readers an
atomic switch but makes a new file, and the installer cannot carry everything over to
it. And the installer never observes OpenCode: what loads is decided by the plugin id a
package exports, which only loading reveals.

Host facts that constrain the contract, from OpenCode 2.0.20's pinned source:

- Config parsing uses `jsonc-parser` with `allowTrailingComma: true`
  ([config.ts](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config.ts#L104-L140));
  the dependency is exactly 3.3.1
  ([package.json](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/package.json#L133)).
- Both `opencode.json` and `opencode.jsonc` load, in that order
  ([names](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config/discovery.ts#L11),
  [document order](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config.ts#L185-L237)).
  Each document folds legacy strings or tuples before native strings or package objects
  ([normalization](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config/normalize.ts#L185-L190)).
- Plugin operations preserve exact-target insertion order, replace repeated targets,
  remove or re-enable matching IDs, and keep the first enabled plugin with a given ID;
  later different targets with that ID fail as duplicates
  ([supervisor](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/plugin/supervisor.ts#L26-L110)).
- Substitution precedes parsing. `{env:…}` inserts raw values throughout the text;
  `{file:…}` inserts JSON-escaped file content, except references on line-comment lines
  ([substitution](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config/variable.ts#L26-L84)).
  Raw environment expansion can therefore introduce a later `plugins` property, and
  escaped file content can still end a block comment.
- Relative local plugin paths resolve against their config document's directory;
  configured files are ignored because a local plugin must be a directory
  ([plugin source](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config/plugin/source.ts#L113-L159)).
- `OPENCODE_CONFIG_DIR` replaces the XDG-derived config directory
  ([override](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/util/src/global.ts#L77-L80),
  [XDG roots](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/util/src/global-roots.ts#L4-L18)).

Filesystem and execution constraints matter independently of the host grammar:

- [POSIX rename](https://pubs.opengroup.org/onlinepubs/9799919799/functions/rename.html)
  replaces a name atomically, but the file under the name is a new one.
  [Node 18 filesystem APIs](https://nodejs.org/download/release/v18.20.8/docs/api/fs.html#fsopensyncpath-flags-mode)
  provide exclusive creation, positioned writes, truncation of an open file and syncing,
  and can copy a mode; they have no call that reads or copies access-control lists or
  extended attributes, and an unprivileged process cannot set an arbitrary owner or
  group. Pathname checks do not exclude a hostile concurrent writer.
- [npm exec's version matching](https://github.com/npm/cli/blob/v11.0.0/docs/lib/content/commands/npm-exec.md#L22-L38)
  permits an unqualified package name to select a local executable. The installer derives
  its pin and rerun command from its own package version (`bin/cli.mjs:36`), not from
  which host binary happens to be on PATH.

## Considered Options

- **Host parser with verified installer-owned spans** — chosen because grammar parity
  and byte preservation can be checked separately before filesystem mutation.
- **Hand-written lexer** — rejected because escapes, Unicode and punctuation would
  become installer-owned parsing risks in a destructive tool.
- **`comment-json`** — rejected because reserialization drops trailing commas and adds
  two dependencies; **JSON5** was rejected because its grammar differs from the host's.
- **Vendored parser bundle** — rejected because attribution and update maintenance
  would move into this package without improving host compatibility.
- **The parser's `modify()`** — rejected because removing the last element of a compact
  array can emit invalid JSON, and array replacement or deletion can discard comments.
- **Edit the last duplicate `plugins` property** — rejected because the host's last-wins
  parse does not establish which copy the user maintains.
- **Write an existing config in place behind a verified backup** — chosen because the
  file itself is kept, so its owner, group, mode, access-control entries, extended
  attributes and the links in front of it survive without being copied, and no
  temporary-file machinery is needed. It gives up atomicity: a reader can see a partly
  written config for the duration of one write, and a kill can leave a damaged config
  with the backup beside it.
- **Atomic replacement through a temporary file and rename** — rejected because the
  replacement is a new file: access-control entries and extended attributes cannot be
  read or copied with Node 18 and are lost, even through a rollback, and owner and group
  carry over only where the process may set them. It also needs temporaries with their
  own leftovers to recognize after an interruption, mode copying and a separate
  placement for new files.
- **Truncate, then write** — rejected because a reader or a kill would find an empty or
  short file; writing first and cutting the length afterwards never exposes an empty
  file for a non-empty original.
- **Replace a config symlink, or refuse every symlink** — rejected because replacing the
  link breaks dotfile managers, and blanket refusal blocks a common configuration layout.
- **A backup in the global config directory, under a random name, or made by a platform
  copy** — rejected because beside the resolved file the backup is found by the
  resolution the write already performs, a later run can only look for a name it can
  compute, and on macOS a platform copy neither carried the original's access-control
  entries nor avoided one inherited from the directory.
- **Treat global filenames independently** — rejected because aliases need one consistent
  write and one backup; the second stale check would otherwise fail only after the first
  write.
- **Edit one global file and warn, or refuse whenever both contain Corvus** — rejected
  because a stale first entry can defeat the pin, while two editable files can be safely
  reconciled without asking the user to do the same edit manually.
- **Resolve and execute plugins to discover their exported IDs** — rejected because
  installation must not execute configured packages merely to classify them; local
  `package.json` inspection provides narrower read-only evidence.
- **Keep "installed" as the result, backed by a more detailed model** — rejected because
  plugin identity is the exported ID, which only loading reveals; **dropping predictions**
  was rejected because they tell the user which entry to delete.
- **Expand uninstall to project files** — rejected because uninstall should not write
  where this installer never installs; per-project confirmation adds a new scope rather
  than making global removal safer.
- **Keep deleting leftover packages** — rejected because a package name is not proof and
  a package of another version is not byte-identical to this release, so the deletion
  would need a weaker proof written into the ownership gate for this one feature, and it
  would keep rewriting `package.json`. OpenCode 2 keeps npm plugins in its own versioned
  cache, which the installer never cleaned, and a leftover is not loaded once its entry
  is gone.
- **Drop the emptied `plugins` key whenever an array empties, or always leave an empty
  array** — rejected because the first deletes comments the user wrote in the property,
  and the second leaves a key that OpenCode 1.18.15 and older reject where the previous
  installer removed it.
- **Always keep differing copies, or ship hashes of older releases** — not chosen
  because separate interactive consent permits intentional removal without treating a
  name as proof; historical hashes add another shipped inventory and still cannot
  recognize edited content. Automatic deletion by name or product mention is rejected
  because neither establishes ownership.
- **Disable automatic migration in favor of manual removal** — rejected because
  verified links and unchanged copies can be removed safely by setting them aside
  reversibly.
- **Delete then write, or commit then delete directly** — rejected because the first
  loses files on config refusal and the second cannot restore a partly deleted tree.
- **Copy manual items aside instead of renaming them, or add a power-loss crash journal**
  — rejected because copying must reconstruct links and metadata, while certified crash
  durability exceeds what the installer promises after an interrupted process, which is
  a report.
- **Authenticate and recover: keep a record of a config update, or a manifest in the
  migration folder, and let a later run finish or undo the interrupted work** — rejected
  because no secret exists that another writer of the config directory lacks, so a
  record cannot grant ownership of user content or of a config file it names, and
  matching digests cannot prove a usable installation. Keeping recovery only for items
  identical to packaged files was rejected because putting items back, removing emptied
  directories and acting on stale state would remain. Keeping a record only to say that
  an earlier update was interrupted was rejected because it reserves a name the
  installer would then have to defend.
- **Correct each path comparison where it stands, allow-list safe roots, or accept a name
  plus a confirmation as proof** — rejected because the list of comparison sites is
  itself the defect, the config directory can be the checkout, and a name is what the
  previous installer trusted.
- **Predict whether each kept manual copy loads or overrides a packaged item** —
  rejected because frontmatter identity, version-dependent discovery and undetermined
  precedence among same-named items cannot be inferred from a filename scan. Parsing
  frontmatter would emulate only part of a changing host discovery algorithm.
- **Ignore substitutions outside plugin fields** — rejected because raw environment
  expansion can inject properties and file content can end a comment; **refuse every
  environment token** was rejected because ordinary provider-key configurations remain
  safely editable. Reading `{file:…}` targets was rejected because it reads files the
  user did not ask the installer to inspect.
- **Report directives without computing their effect** — rejected because a saved pin
  followed by `-corvus` is not an enabled plugin.
- **`JSON.stringify` alone, terminal-sequence stripping or readable Unicode output** —
  rejected because C1 controls and bidirectional text remain, stripping is incomplete,
  and an ASCII boundary has fewer exceptional cases.
- **Spawn-only failure tricks or a shipped environment fault hook** — rejected because
  the former cannot reach every I/O step and the latter puts test controls on the shipped
  execution path.
- **Keep the old XDG-only resolver, silently or with an override warning** — rejected
  because an OpenCode config-directory override would still send the installer and host
  to different files.

## Decision

- Use exact-pinned `jsonc-parser` 3.3.1 for parsing, tree access and scanning
  (`bin/config-document.mjs:1`, `package.json:69`), because it matches the host's
  grammar and is MIT-licensed with no runtime dependencies
  ([package metadata](https://github.com/microsoft/node-jsonc-parser/blob/v3.3.1/package.json#L1-L27)).
  Keep edits as installer-owned value and comma spans, never `modify()`, because the
  compact-array deletion defect makes an unchecked library edit unsuitable here.
  Reparse and verify expected plugin values, unrelated property bytes, BOM and existing
  line-ending styles before any write (`bin/config-document.mjs:213`), because a valid
  original document does not prove a valid or correctly targeted replacement.
- Refuse malformed, comments-only or non-object documents, duplicate top-level
  `plugins` and non-array `plugins` (`bin/config-document.mjs:46`), because loading's
  last-wins or skip behavior is too ambiguous for editing user files. Treat absent,
  empty or whitespace-only targets as empty objects, because installation needs a
  defined creation case; report an untouched blank sibling as ignored by the host
  (`bin/cli.mjs:954`), because the host rejects an empty document instead of reading it
  as an empty config. Report syntax positions without source excerpts, because config
  text can contain credentials (`bin/output.mjs:31`).
- Edit only the elements of the top-level `plugins` array, adding the property when
  install needs it, because every other byte belongs to the user. When `--uninstall`
  removes the last element, drop the emptied key with its comma and its own line unless
  a comment sits anywhere in the property (`bin/config-document.mjs:78`,
  `bin/config-document.mjs:167`, `bin/plugin-effects.mjs:236`), because OpenCode 1.18.15
  and older reject a config that contains the key, while dropping a commented property
  would delete text the user wrote; in that case leave `"plugins": []` and say what it
  means for those hosts (`bin/cli.mjs:1076`), because the user cannot otherwise tell why
  the key stayed. Never drop the key when install or `--migrate` empties an array by
  consolidation, because the run has just written `plugins` into the same directory, so
  those hosts gain nothing from the larger edit.
- Act only on state the run created itself: report what an earlier run left — a
  migration folder, a file under a backup name — and never move, restore, rewrite or
  delete it, because nothing distinguishes it from what another writer of the config
  directory put there, so acting on it would act on state the run cannot prove it owns.
  Keep no record of an update between runs, including one that spans both global files,
  because the next run converges from the files as it finds them without one. Keep
  rollback inside the running process, because it is bound to the run that made the
  changes.
- Admit every deletion, move and overwrite through one gate built once per run
  (`bin/ownership-gate.mjs:147`, `bin/cli.mjs:367`), with no other installer code calling
  the functions that delete, rename, truncate or overwrite, because sites that each
  compared paths in their own way disagreed, and one physical test at the moment of the
  operation cannot drift from its siblings. Require a proof that the gate re-checks
  immediately before acting (`bin/ownership-gate.mjs:7`, `bin/ownership-gate.mjs:228`) —
  an object this run created or moved, bytes equal to the packaged files, a link whose
  target this run verified, an item the user confirmed separately with the identity and
  file list read at the scan, the planned write of an inspected global config, an
  emptied location directory the scan listed, or the undoing of this run's own first
  creation — because ownership decided earlier, elsewhere or by name was the defect.
- Refuse to delete or move a path that equals, contains or lies inside a member of a
  protected set, compared by physical identity rather than spelling
  (`bin/ownership-gate.mjs:106`, `bin/ownership-gate.mjs:206`): every inspected config
  file with the links it resolves through; every directory a plugin entry names as a
  local path, in relative, home-relative, `file:` and set-variable spellings; the target
  of every verified manual-install link; and any directory whose own `package.json`
  names `corvus-ai` that is, or contains, the config directory or the path
  (`bin/ownership-gate.mjs:174`), because a checkout used as the config directory is
  source, a config reached through a manual-install link must stay reachable, and a
  configured local plugin is the user's. When in doubt, do not delete: if a possibly
  local entry cannot be resolved or holds a substitution, an inspected source cannot be
  read or parsed, or `OPENCODE_CONFIG` or `OPENCODE_CONFIG_CONTENT` is set, protect every
  manual-install location, keep every item with the reason named and print no delete
  command (`bin/ownership-gate.mjs:197`, `bin/cli.mjs:692`), because a source the
  installer could not read may name any of those paths. Leave what the gate refuses in
  place and report it, because a refusal is information about the user's files.
- Route every config write through one function (`bin/config-commit.mjs:217`), because
  the mechanism must be testable, and replaceable, in one place. Write an existing
  config in place: open it without truncating, write the full new content from offset 0,
  only then cut the length to the new size, flush, and read back
  (`bin/ownership-gate.mjs:323`, `bin/config-commit.mjs:210`), because the file's owner,
  group, mode, access-control entries, extended attributes and the links in front of it
  then survive by construction. Because the length is cut only after the last byte is
  written, a concurrent reader, or a kill, finds exactly one of: the old bytes; the new
  bytes up to some offset followed by the old bytes from that offset; the complete new
  bytes followed by a leftover tail of the old content, only when the old content was
  longer; or the complete new bytes — never an empty file where the original was not
  empty. This is not atomic, because readers are not excluded while a write is in flight.
- Before the first byte of any config changes, back up every existing file of the batch
  beside its resolved file as `<file name>.corvus-backup`, created exclusively and
  owner-only, synced, read back and compared with the original
  (`bin/config-commit.mjs:20`, `bin/config-commit.mjs:166`, `bin/config-commit.mjs:259`),
  because the backup is the only complete copy while a write is in flight, exclusive
  creation never follows or overwrites what is already at that name, a name without a
  random part is one a later run can look for, and a partial backup can then exist only
  while the config is untouched. Refuse the batch when a backup name is taken
  (`bin/config-commit.mjs:257`), because the file there is not this run's. Accept as a
  limit that an access-control entry the directory makes new files inherit applies to
  the backup too — observed on macOS (APFS), where a platform copy behaved the same —
  because Node 18 can neither detect nor remove such an entry.
- Treat a batch as committed when every planned document has been written, flushed and
  read back with its planned bytes, because only then is every planned byte known to be
  on disk. Before that point undo: restore each written
  document in place from the bytes read at inspection, remove a config and directories
  this run created, and remove the backups of settled documents
  (`bin/config-commit.mjs:272`), because a half-applied batch is not what the user asked
  for; describe a restored document as restored, not unchanged (`bin/cli.mjs:886`),
  because a write did happen to it, and keep the backup of one that could not be
  restored, because it is then the only good copy. After that point undo nothing: remove
  the backups, and when a removal fails report a saved config with the backup named, at
  warning level with a nonzero exit, and let a migration go on to its deletions
  (`bin/config-commit.mjs:227`, `bin/cli.mjs:890`), because the planned content is
  verified on disk and rolling back a completed write over a leftover is the larger risk.
- Create a new config exclusively with the default mode (`bin/config-commit.mjs:269`),
  because the process umask is the user's policy for new files; on failure remove it
  only while it is the same file holding a prefix of this run's bytes, and only
  directories this run created (`bin/config-commit.mjs:185`), because anything else
  there belongs to someone else. Keep a config symlink and write the file it resolves
  to; group global names that resolve to one file into one write and one backup while
  retaining both host-load observations, because dotfile links and repeated reads have
  different identities. Refuse hard-linked, dangling, non-regular or unresolvable
  targets (`bin/config-commit.mjs:42`), because a write through one hard link changes
  whatever else shares the file, and the others offer no file to write.
- Look for the backup name beside each global config's resolved file at the start of
  every flow, dry-runs included, and when it is taken report it and refuse before
  changing anything (`bin/config-commit.mjs:101`, `bin/cli.mjs:838`), because it may hold
  the only complete copy of a config that an interrupted write damaged, and the next
  write needs the name. Report only what the run observes — both paths, the file a link
  resolves to, sizes, modification times and whether the bytes are identical — and state
  that completeness cannot be verified (`bin/cli.mjs:812`), because a file under a fixed
  name is not proof that this installer wrote it or finished writing it. Print two
  advisory commands — delete the backup to keep the current config, or copy its bytes
  onto the config with `cat` and a redirect, then delete it — only when both are regular
  single-link files, the backup path is not a config file or on a config's link chain,
  and every path renders as a printable-ASCII shell word, and only the first when the
  bytes are identical; otherwise give escaped paths and worded guidance, because a
  pasteable command must not be offered for a path the output boundary cannot quote or
  for a file that is itself a config. Use `cat`, not `cp`, because on macOS `cp` onto an
  existing file replaced the destination's extended attributes.
- Keep one loadable Corvus package-spec entry across the distinct global `plugins`
  documents: update the first entry in host order that the host would load, changing
  only `package` in object form, and remove the other entries it would load
  (`bin/plugin-effects.mjs:245`), because leaving a stale entry earlier in host order
  can defeat the pin. Leave an entry the host skips — an object whose `options` is not an
  object — as written and report it (`bin/plugin-effects.mjs:53`), because updating it
  would produce a pin that does not load while a working entry beside it was removed.
  With none, append to the last existing global file in host order (`opencode.jsonc` if
  both exist, otherwise the existing file), because the host's own config updater edits
  that file
  ([update](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config.ts#L331-L333));
  with neither, create `opencode.json` as the previous installer did
  ([target](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L242-L249)),
  where the host's updater would create `opencode.jsonc`. Preserve object options and
  comments outside removed values, because their bytes are not part of the package
  change; a removed object entry goes with its options and the comments inside it,
  because the entry is removed as one value.
- Recognize `corvus-ai` and `corvus-ai@…` strings in either key, native package objects
  and legacy tuples (`bin/plugin-effects.mjs:14`), because these are positive package
  identities in the host's supported forms; the match is a prefix, so `corvus-ai@file:…`
  and `corvus-ai@npm:…` spellings are handled like registry specs, because the installer
  does not interpret what follows the `@`. Resolve direct local paths relative to their
  config file and inspect their own regular `package.json` read-only
  (`bin/plugin-effects.mjs:25`, `bin/cli.mjs:402`), because the package name can identify
  Corvus without executing it. Leave entries written as local paths unedited, and
  qualify dependent results when one cannot be identified, because inability to inspect
  is not evidence that it is another plugin. Do not recognize Corvus under another
  package name, such as an alias, because alias resolution is outside this narrow
  identity rule. Edit only package-spec entries in the global files' `plugins`, never
  legacy keys or directives, because recognition grants reporting evidence, not
  ownership of every configured source.
- Compute effects in document order, legacy before native, with exact-target
  replacement, first-ID-wins, removal and enable directives
  (`bin/plugin-effects.mjs:98`), because entry presence alone cannot establish loading.
  Report each identified Corvus entry's position and predicted effect — expected to
  load, to be skipped or to fail as a duplicate, to be disabled, or undetermined —
  because conflicts must not disappear behind the first match. State as fact only what
  the run wrote and re-read (saved, already saved, removed), word every statement about
  loading as an expectation, and say once per run that predictions go by package name in
  the inspected files (`bin/cli.mjs:617`, `bin/cli.mjs:46`), because the installer never
  observes the host. Use `ok` only for a verified write with a positive prediction, and
  `warn` when the pin is predicted not to load or the outcome cannot be determined
  (`bin/cli.mjs:620`), because a saved but blocked pin is not an all-clear. Report a
  global legacy entry equal to the pin at warning level (`bin/cli.mjs:577`), because the
  installer never updates that key, so the entry would load ahead of a later pin.
- Separate substitution editability from effect certainty
  (`bin/config-document.mjs:86`, `bin/config-document.mjs:113`), because the raw document
  and host-expanded document can differ. Block editing when a token is in a plugin
  entry or top-level property name, refusing install and migration when the document
  is global, because the installer cannot identify what that entry or name expands to;
  elsewhere preserve the raw token and permit span edits, because unrelated token text
  need not be rewritten. Evaluate environment substitutions in memory only, before and
  after edits, and require identical top-level names and plugin operations, because raw
  expansion can add or replace properties; never print or persist expanded values or
  read referenced files, because secrets and user-selected file access must stay outside
  this operation. Qualify matching evaluations for the installer's environment; mark
  unset variables, changed structure or plugin operations, file tokens in plugin fields
  and any file token outside a string literal unresolved
  (`bin/config-document.mjs:111`), because OpenCode may start with different values and
  inserted file content can end a comment. Use only saved/removed wording for unresolved
  effects, and refuse migration before setting anything aside if global plugin
  operations remain unresolved (`bin/cli.mjs:1345`), because removing manual files
  requires a determined global replacement. Unresolved other-scope sources qualify the
  result rather than refuse migration, because those sources are not mutated.
- Resolve all flows through `OPENCODE_CONFIG_DIR ?? <XDG config home>/opencode`, with
  the home fallback `.config/opencode` (`bin/config-locations.mjs:9`), because that is
  the directory the host reads. Refuse an explicitly empty override and warn about
  relative roots (`bin/cli.mjs:1479`, `bin/cli.mjs:263`), because an ambiguous current
  directory is not a safe implicit global target. Note nonempty `OPENCODE_CONFIG` and
  `OPENCODE_CONFIG_CONTENT` by name without inspecting their values, because global
  edits cannot establish the effect of those additional sources. Leave project config
  files out of the prediction, and say so, when `OPENCODE_CONFIG_PROJECT_DISABLE`, if
  defined, or otherwise `OPENCODE_DISABLE_PROJECT_CONFIG` is `1` or `true` in any letter
  case (`bin/config-locations.mjs:27`, `bin/cli.mjs:252`), because OpenCode 2.0.20,
  2.0.32 and 2.6.5 were observed to skip project discovery under those values; keep
  those files as sources for the protected set, because a deletion must not depend on a
  variable that may differ when OpenCode starts.
- Uninstall edits global files only and reports other-scope entries with predicted
  effects and remaining-removal guidance (`bin/cli.mjs:994`), because project
  configuration belongs to the project. Leave substitution-blocked global documents
  unchanged while removing package specs from editable global files, because a token
  must not be mistaken for an owned literal. Delete no package and rewrite no
  `package.json`: inspect the global config directory, `$XDG_CACHE_HOME/opencode` (home
  fallback `.cache/opencode`, the variable used exactly as set) and the current
  project's `.opencode` read-only, reading a package link's target without following it
  (`bin/package-report.mjs:35`, `bin/cli.mjs:1121`), and report what is found, because a
  package name is not proof of ownership and a package of another version is not
  byte-identical to this release, so the gate has no proof that would admit the
  deletion. Name a `corvus-ai` dependency only when its manifest was read and parsed,
  because an instruction about an unread file is a guess. Print a delete command for a
  package directory whose own manifest names `corvus-ai`, or for a link at that path,
  only when the protected set does not cover it and no source is in doubt
  (`bin/cli.mjs:692`), because a printed command must not point at a user's local plugin
  or checkout.
- Derive the manual inventory from bundled agent, command and skill files and inspect
  singular and plural locations (`bin/manual-install.mjs:40`, `bin/manual-install.mjs:181`),
  because a fixed name list becomes incomplete as the corpus grows. Automatically
  select only links into a matching Corvus checkout/package layout or byte-identical
  copies, including every nested skill file with no extras, and only when the protected
  set does not cover them (`bin/manual-install.mjs:241`, `bin/cli.mjs:1334`), because
  names do not prove provenance. Remove links as links, never descend through a linked
  parent, and never select the config directory's `AGENTS.md`
  (`bin/manual-install.mjs:230`), because neither target content nor a product mention
  belongs to this deletion scope. Keep all manual items when the packaged corpus is
  unreadable, because missing evidence cannot establish ownership.
- Require a separate yes on an interactive terminal for edited or incomplete same-named
  copies; `--force` and noninteractive runs keep them (`bin/cli.mjs:1298`,
  `bin/cli.mjs:1302`), because deliberate consent must not be inferred from a scripted
  first confirmation. Remove a confirmed item whole — for a skill directory, every file
  in it — once the gate has matched the identity and file list read at the scan
  (`bin/manual-install.mjs:275`, `bin/ownership-gate.mjs:11`), because consent, not byte
  identity, is the removal authority for a differing item, and a directory that changed
  after the scan is no longer the one that was offered. Use the uniform statement that
  kept same-named items may load instead of, or alongside, packaged items
  (`bin/cli.mjs:1238`), because frontmatter identity, version-dependent discovery and
  undetermined precedence prevent definitive per-copy predictions.
- Make migration validate and render first, rename selected items into a private
  migration folder, `.corvus-ai-migration`, inside the config directory, each under its
  original relative path, commit the config, then purge in a fixed order
  (`bin/migration-transaction.mjs:213`), because rename preserves a reversible copy until
  the config commit succeeds. Prove each item to the gate at the move and again, where
  it lies in the folder, immediately before its deletion
  (`bin/migration-transaction.mjs:235`, `bin/migration-transaction.mjs:264`), because
  scan-time evidence may be stale by then. Re-read global config bytes and link state
  after each answered confirmation (`bin/cli.mjs:428`, `bin/cli.mjs:1407`), because the
  preview must still describe the files about to be changed. On failure before the
  config commit point, undo config writes and put moved items back in reverse order
  without overwriting occupied originals; report any restoration failure and remaining
  path, because a failed undo must not masquerade as unchanged state. After the commit
  point, keep the saved config and report purge leftovers with nonzero exit, because
  deletion cannot be reversed. Remove an emptied location directory only when the scan
  listed it and it is still that directory (`bin/migration-transaction.mjs:186`),
  because another directory under the same name is not one the run inspected. With no
  selected manual item, perform the ordinary install commit without a migration folder,
  because there is nothing to set aside.
- Create the migration folder only in the run that uses it, refuse before moving
  anything when it already exists, and remove it only in that run, because a folder
  found at the start is an earlier run's state. Report an existing folder in every flow
  from its physical contents (`bin/migration-transaction.mjs:293`, `bin/cli.mjs:728`):
  each entry by the relative path found, its kind, file count and link target, whether
  it is identical to the packaged item, differs from it or is not a packaged name
  (`bin/manual-install.mjs:284`), and whether the pinned entry is in the global config;
  present those labels as found, not as verified origins, because the folder holds no
  record of where its entries came from. Install and uninstall report the folder as a
  warning and continue; `--migrate` and its dry-run refuse identically while it exists
  (`bin/cli.mjs:1329`), because a new migration needs the folder and must not mix its
  items with the ones already there. Print a delete command for the folder only when
  that run has checked that every entry is a link, an empty directory or holds only
  files identical to packaged ones, the protected set does not cover it and no source is
  in doubt, and never print a move or copy command, because a command derived from the
  folder's contents would make the user carry out an unverified record.
- Run the same read-only refusal checks before a dry-run's preview as before a real
  migration (`bin/cli.mjs:1355`), because a preview must not promise a migration that its
  inspected state already prevents. Leave write-time permission and I/O failures to the
  real commit, because a dry-run changes nothing.
- Route untrusted paths, specs, tokens and arguments through JSON-quoted printable
  ASCII, retaining only trusted formatting (`bin/output.mjs:1`), because terminal
  controls and bidirectional text can forge readable output. Emit a pasteable,
  shell-quoted delete command only under the package and migration-folder rules above,
  and the advisory commands for a found backup under theirs; use escaped-path review
  guidance for kept, failed or unverified content (`bin/cli.mjs:686`), because a removal
  hint must not encourage the deletion the installer itself declined. Fall back to
  manual guidance for non-ASCII shell paths, because display escaping is not a pasteable
  pathname.
- Inject a filesystem facade into importable modules (`bin/fs-facade.mjs:3`), because
  deterministic failures must reach every transaction step without a shipped fault
  hook. Let the first confirmation accept piped input and treat end-of-input as an
  unanswered refusal (`bin/prompt.mjs:4`), because unattended scripts need an explicit
  nonzero outcome rather than an unresolved prompt. Let `--force` answer only that
  first question, because differing-copy consent is intentionally interactive.

## Consequences

**Good**: a config edit changes only `plugins` entries and is checked before the write,
and the write keeps the file itself, with its owner, group, mode, access-control
entries, extended attributes and links. No run acts on what an earlier run left behind.
Every deletion and move passes one test of physical ownership, so a checkout used as the
config directory, a configured local plugin and a config reached through a manual-install
link are kept. Migration removes verified links without deleting their targets and keeps
a set-aside copy until the config commit. Uninstall changes nothing outside the config
files. Results state the verified write, and loading is reported as a prediction with
its basis named.

**Bad**: the config write is not atomic. A reader can see a partly written config for
the duration of one write, and a kill inside it can leave a damaged config with the
backup beside it; every run then refuses until the user deletes the backup or copies it
back. There is no automatic recovery: after a killed migration the user moves the
entries back or deletes the folder, and `--migrate` refuses until then. A backup found
by a later run may be partial or not the installer's own; the commands are still printed,
beside the statement that completeness cannot be verified. In a directory with an
inheritable access-control entry the backup is readable by whoever that entry names for
as long as it exists, despite its `0600` mode; only macOS on APFS was observed. Packages
are left behind for the user to delete. Predictions can be wrong: a plugin under another
package name, a plugin directory or a system-managed configuration that the installer
does not inspect can load Corvus or displace the pin, and a registry spec that cannot be
installed, or a local directory identified only by its package name, is still predicted
to load. Any spec that starts with `corvus-ai@`, including `corvus-ai@file:…` and
`corvus-ai@npm:…`, is edited as a Corvus registry spec. The separate question lists a
differing skill directory by path, not the files a yes removes, and a location directory
emptied by migration is not listed in the preview. `--migrate` keeps every manual item
when a plugin source is in doubt, even where none of them is a plugin. Every package
install gains another runtime dependency, even when the installer is unused. Editing is
stricter than host loading for malformed or ambiguous documents. Older or edited manual
copies are not removed automatically and may load instead of, or alongside, the packaged
items until the user removes them; the installer cannot say which. Non-ASCII paths are
less readable when escaped. Two simultaneous installer processes can interfere because
there is no lock. A read-only config directory may be discovered only when a write is
attempted. An undo can itself fail; remaining paths require user attention rather than a
claim of unconditional all-or-nothing completion. Hostile concurrent writers and
writable descriptors held across verification are outside the preservation guarantee.
The in-place write and what it preserves were exercised on macOS only; Linux, Windows
locking and ACL behavior, and power loss are untested, and host behavior with a relative
`HOME` was not verified on OpenCode 2.0.20. Node 18 compatibility is based on the APIs
used, not an executed Node 18 run. npm `npx` is the exercised package-runner path; Bun,
pnpm and Yarn runners need their own validation. Uninstall does not inspect OpenCode 2's
own `npm/corvus-ai@<version>/…` plugin cache; removing config entries prevents those
cached packages from being selected by those entries, not by every possible source.

**Neutral**: manual scanning matches file and directory names, not frontmatter identities
at unrelated paths. Spacing is not tidied: a removed entry can leave an empty line, and
an appended entry can land before a comment that ended the previous line. A package left
in place or not inspected does not change uninstall's exit code, unlike an incomplete
migration purge or a backup that could not be removed. When the installer cannot read its
own package version it falls back to `corvus-ai@latest` and prints an unqualified command
with a warning. No new flag, project-local install mode, legacy-key rewrite or host
loader change is introduced.

## Verification

Run `bun run build`, then `bun test`. The installer coverage is divided by boundary:

- `src/__tests__/installer-config-document.test.ts`: real top-level properties, compact
  deletions, comments, trailing commas, BOM/line endings, refused shapes, options, the
  emptied key and raw versus expanded substitution checks.
- `src/__tests__/installer-config-locations.test.ts`: override precedence, empty and
  relative roots, both global names, ancestor ordering, uninspected-source names and the
  project-discovery variables.
- `src/__tests__/installer-plugin-effects.test.ts`: entry forms and local identities,
  first-ID and exact-target order, directives, qualifications, the loadable kept entry,
  placement and alias plans.
- `src/__tests__/installer-config-commit.test.ts`: the write sequence and its states at
  every filesystem call, backups before the first write, a taken backup name, stale
  checks, physical aliases, hard-link/special-target refusals, restoration, new files
  under the umask, two-document commits and the single-writer source check.
- `src/__tests__/installer-ownership-gate.test.ts`: each proof, the protected set by
  physical identity, local plugin spellings, doubt, refusals and the check that no other
  module deletes, renames, truncates or overwrites.
- `src/__tests__/installer-manual-install.test.ts`: complete bundled inventory, link
  boundaries, exact copies, incomplete live skills, consent, `AGENTS.md`, unreadable
  evidence, the proof each item offers and comparison of found entries with packaged
  items.
- `src/__tests__/installer-migration-transaction.test.ts`: setting items aside, each move
  and commit, the re-check before deletion, restoration, purge failures, emptied
  location directories, the folder listing and interrupted states.
- `src/__tests__/installer-package-report.test.ts`: manifests and dependency lines,
  identity, links and their targets, failed inspections and read-only calls.
- `src/__tests__/installer-output.test.ts`: ASCII quoting, shell-safe/manual removal
  hints, source-free parse diagnostics, levels, streams and terminal color.
- `src/__tests__/installer-prompt.test.ts`: piped answers, unanswered input, force and
  separate interactive consent.
- `src/__tests__/installer-install.test.ts`: full-process editing, substitutions,
  discovery, local identities, kills at each write call, the backup report and its
  commands, preserved file attributes and prediction wording.
- `src/__tests__/installer-uninstall.test.ts`: global-only writes, retained legacy/local
  and project entries, the emptied key, package reports that change nothing,
  interruptions, consent and truthful dry-runs.
- `src/__tests__/installer-migrate.test.ts`: checkout preservation, items the protected
  set covers, separate consent, post-prompt revalidation, refusal parity, fault
  injection, migration folders left by earlier runs and non-definitive statements about
  kept user content.
- `src/__tests__/installer-docs.test.ts`: pinned recommended installer commands.
- `src/__tests__/cli-v2.test.ts`: compatibility notices at mutation boundaries, all-flow
  config cases, exhaustive retained-entry guidance, unchanged files while a prompt
  waits, ordered output and isolated fixture roots
  (`src/__tests__/fixtures/installer-sandbox.ts`).

For host conformance, run the installer in isolated HOME/XDG/config directories against
OpenCode 2.0.20, 2.0.32 and 2.6.5, then inspect config diagnostics and plugin state to
check that produced configs load as predicted. Include both files and keys, object and
tuple forms, directives, trailing commas, substitutions and local paths; interrupt a
migration and a config write and confirm that neither the migration folder nor a
leftover backup contributes anything the host loads. These are load-level checks, not
model-driven sessions or a power-loss durability test.
