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
(`bin/config-document.mjs:32`), physical-file replacement (`bin/config-commit.mjs:279`),
ordered plugin effects (`bin/plugin-effects.mjs:90`), manual ownership
(`bin/manual-install.mjs:121`) and reversible migration
(`bin/migration-transaction.mjs:329`). These boundaries need a common contract rather
than independent best-effort cleanup rules.

Host facts that constrain that contract, from OpenCode 2.0.20's pinned source:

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
  Raw environment expansion can therefore introduce a later `plugins` property.
- Relative local plugin paths resolve against their config document's directory;
  configured files are ignored because a local plugin must be a directory
  ([plugin source](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config/plugin/source.ts#L113-L159)).
- `OPENCODE_CONFIG_DIR` replaces the XDG-derived config directory
  ([override](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/util/src/global.ts#L77-L80),
  [XDG roots](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/util/src/global-roots.ts#L4-L18)).

Filesystem and execution constraints matter independently of the host grammar:

- [POSIX rename](https://pubs.opengroup.org/onlinepubs/9799919799/functions/rename.html)
  supplies atomic replacement visibility, not a multi-file transaction or power-loss
  guarantee. [Node 18 filesystem APIs](https://nodejs.org/download/release/v18.20.8/docs/api/fs.html#fsopensyncpath-flags-mode)
  provide exclusive creation, mode setting, syncing and rename, but pathname checks do
  not exclude a hostile concurrent writer.
- [npm exec's version matching](https://github.com/npm/cli/blob/v11.0.0/docs/lib/content/commands/npm-exec.md#L22-L38)
  permits an unqualified package name to select a local executable. The installer derives
  its pin and rerun command from its own package version (`bin/cli.mjs:35`), not from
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
- **Truncate in place, replace a config symlink, or refuse every symlink** — rejected
  because truncation exposes partial bytes, replacing the link breaks dotfile managers,
  and blanket refusal blocks a common configuration layout. A cross-filesystem
  copy/delete fallback is rejected because it abandons atomic placement.
- **Treat global filenames independently** — rejected because aliases need one consistent
  replacement and one rollback snapshot; the second stale check would otherwise fail
  only after the first write.
- **Edit one global file and warn, or refuse whenever both contain Corvus** — rejected
  because a stale first entry can defeat the pin, while two editable files can be safely
  reconciled without asking the user to do the same edit manually.
- **Resolve and execute plugins to discover their exported IDs** — rejected because
  installation must not execute configured packages merely to classify them; local
  `package.json` inspection provides narrower read-only evidence.
- **Expand uninstall to project files** — rejected because uninstall should not write
  where this installer never installs; per-project confirmation adds a new scope rather
  than making global removal safer.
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
- **Copy backups or add a power-loss crash journal** — rejected because copying must
  reconstruct links and metadata, while certified crash durability exceeds the
  interrupted-process recovery contract.
- **Trust recorded ownership, absence flags or config digests during recovery** —
  rejected because a writable record cannot grant ownership of user content or an
  external config referent. Matching digests cannot prove a usable installation.
  Documenting the risk instead of preventing it was rejected because recovery must
  never destroy user content.
- **Predict whether each kept manual copy loads or overrides a packaged item** —
  rejected because frontmatter identity, version-dependent discovery and undetermined
  precedence among same-named items cannot be inferred from a filename scan. Parsing
  frontmatter would emulate only part of a changing host discovery algorithm.
- **Ignore substitutions outside plugin fields** — rejected because raw environment
  expansion can inject properties; **refuse every environment token** was rejected
  because ordinary provider-key configurations remain safely editable. Reading
  `{file:…}` targets was rejected because it reads files the user did not ask the
  installer to inspect.
- **Report directives without computing their effect** — rejected because a saved pin
  followed by `-corvus` is not an installed, enabled plugin.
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
  line-ending styles before any write (`bin/config-document.mjs:194`), because a valid
  original document does not prove a valid or correctly targeted replacement.
- Refuse malformed, comments-only or non-object documents, duplicate top-level
  `plugins` and non-array `plugins` (`bin/config-document.mjs:46`), because loading's
  last-wins or skip behavior is too ambiguous for editing user files. Treat absent,
  empty or whitespace-only targets as empty objects, because installation needs a
  defined creation case; report an untouched blank sibling as ignored by the host
  (`bin/cli.mjs:996`), because the host rejects an empty document instead of reading it
  as an empty config. Report syntax positions without source excerpts, because config
  text can contain credentials (`bin/output.mjs:31`).
- Replace an existing physical config referent through an exclusive, same-directory
  temporary, initially private, with the original mode and synced bytes; recheck path
  resolution, metadata and original bytes immediately before rename
  (`bin/config-commit.mjs:233`, `bin/config-commit.mjs:279`), because partial writes,
  lost permissions and overwriting changed files are unacceptable. Place a new target
  by exclusive hard-link creation from that temporary, then unlink the temporary,
  because rename could overwrite a file created since the absence check. Keep a config
  symlink and replace its referent; group aliased global names into one edit while
  retaining both host-load observations, because dotfile links and repeated reads have
  different identities. Refuse hard-linked, dangling, non-regular or unresolvable
  targets (`bin/config-commit.mjs:48`), because replacement cannot preserve their
  intended relationship safely.
- Keep one recognized Corvus package-spec entry across the distinct global `plugins`
  documents: update the first existing entry in host order, changing only `package`
  in object form, and remove the other package-spec entries
  (`bin/plugin-effects.mjs:245`), because leaving a stale entry earlier in host order
  can defeat the pin. With none, append to the last existing global file in host order
  (`opencode.jsonc` if both exist, otherwise the existing file), because the host's own
  config updater edits that file
  ([update](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/config.ts#L331-L333));
  with neither, create `opencode.json` as the previous installer did
  ([target](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L242-L249)),
  where the host's updater would create `opencode.jsonc`. Preserve object options and
  comments outside removed values, because their bytes are not part of the package
  change.
- Recognize `corvus-ai` and `corvus-ai@…` strings in either key, native package objects
  and legacy tuples (`bin/plugin-effects.mjs:14`), because these are positive package
  identities in the host's supported forms. Resolve direct local paths relative to
  their config file and inspect their own regular `package.json` read-only
  (`bin/plugin-effects.mjs:25`, `bin/cli.mjs:354`), because the package name can identify
  Corvus without executing it. Leave local-path entries and their directories unchanged;
  qualify dependent results when a local entry cannot be identified, because inability
  to inspect is not evidence that it is another plugin. Do not recognize `npm:` aliases,
  because alias resolution is outside this narrow identity rule. Edit only package-spec
  entries in global `plugins`, never legacy keys, directives or project files, because
  recognition grants reporting evidence, not ownership of every configured source.
- Compute effects in document order, legacy before native, with exact-target
  replacement, first-ID-wins, removal and enable directives
  (`bin/plugin-effects.mjs:98`), because entry presence alone cannot establish loading.
  Report every Corvus entry's position, form and active, deduplicated, failed-duplicate,
  disabled or unresolved effect, because conflicts must not disappear behind the first
  match. Claim installation only when the pinned spec is predicted active with no
  unresolved dependency (`bin/plugin-effects.mjs:168`, `bin/cli.mjs:562`), because a
  disabled pin or an earlier winner is only a saved entry. Qualify predictions as based
  on inspected sources, because remote, managed and auto-discovered sources are not
  exhaustively inspected.
- Separate substitution editability from effect certainty
  (`bin/config-document.mjs:86`, `bin/config-document.mjs:109`), because the raw document
  and host-expanded document can differ. Block editing when a token is in a plugin
  entry or top-level property name, refusing install and migration when the document
  is global, because the installer cannot identify what that entry or name expands to;
  elsewhere preserve the raw token and permit span edits, because unrelated token text
  need not be rewritten. Evaluate environment
  substitutions in memory only, before and after edits, and require identical top-level
  names and plugin operations, because raw expansion can add or replace properties;
  never print or persist expanded values or read referenced files, because secrets and
  user-selected file access must stay outside this operation.
  Qualify matching evaluations for the installer's environment; mark unset variables,
  changed structure or plugin operations, and plugin-field file tokens unresolved,
  because OpenCode may start with different values. Use only saved/removed wording for
  unresolved effects, and refuse migration before setting anything aside if global
  plugin operations remain unresolved (`bin/cli.mjs:1434`), because removing manual
  files requires a determined global replacement. Unresolved other-scope sources qualify
  the result rather than refuse migration, because those sources are not mutated.
- Resolve all flows through `OPENCODE_CONFIG_DIR ?? <XDG config home>/opencode`, with
  the home fallback `.config/opencode` (`bin/config-locations.mjs:8`), because that is
  the directory the host reads. Refuse an explicitly empty override and warn about
  relative roots (`bin/cli.mjs:1571`, `bin/cli.mjs:259`), because an ambiguous current
  directory is not a safe implicit global target. Note nonempty `OPENCODE_CONFIG` and
  `OPENCODE_CONFIG_CONTENT` by name without inspecting their values, because global
  edits cannot establish the effect of those additional sources.
- Uninstall edits global files only and reports other-scope entries with predicted
  effects and remaining-removal guidance (`bin/cli.mjs:1037`), because project
  configuration belongs to the project. Leave substitution-blocked global documents
  unchanged while removing package specs from editable global files, because a token
  must not be mistaken for an owned literal. Limit package cleanup to the global config
  directory and `$XDG_CACHE_HOME/opencode` (home fallback `.cache/opencode`), checking
  real directory containers and package identity, unlinking package links without
  following them (`bin/package-cleanup.mjs:61`), because a package name alone cannot
  authorize recursive deletion through linked parents. Keep cleanup locations used by
  local plugin paths (`bin/cli.mjs:1126`), because configuration removal must not delete
  a user's local plugin. Report project packages without cleaning them, because that
  follows the same global-only boundary.
- Derive the manual inventory from bundled agent, command and skill files and inspect
  singular and plural locations (`bin/manual-install.mjs:39`, `bin/manual-install.mjs:175`),
  because a fixed name list becomes incomplete as the corpus grows. Automatically
  select only links into a matching Corvus checkout/package layout or byte-identical
  copies, including every nested skill file with no extras, because names do not prove
  provenance. Remove links as links, never descend through a linked parent, and never
  select `AGENTS.md` (`bin/manual-install.mjs:220`), because neither target content nor
  a product mention belongs to this deletion scope. Keep all manual items when the
  packaged corpus is unreadable, because missing evidence cannot establish ownership.
- Require a separate yes on an interactive terminal for edited or incomplete same-named
  copies; `--force` and noninteractive runs keep them
  (`bin/cli.mjs:1367`), because deliberate consent must not be inferred from a scripted
  first confirmation. Use the uniform statement that kept same-named items may load
  instead of, or alongside, packaged items (`bin/cli.mjs:1308`), because frontmatter
  identity, version-dependent discovery and undetermined precedence prevent definitive
  per-copy predictions. Recheck fingerprints before moving and re-prove automatic
  ownership on the set-aside item (`bin/migration-transaction.mjs:346`,
  `bin/manual-install.mjs:243`), because scan-time evidence may become stale. Separately
  consented differing items need no corpus comparison, because consent, not byte
  identity, is their removal authority.
- Make migration validate/render first, rename selected items into a private migration
  folder, `.corvus-ai-migration`, inside the config directory, commit config, then purge
  (`bin/migration-transaction.mjs:329`), because rename preserves a reversible copy until
  the config commit succeeds. Re-read global config bytes and link state after each
  interactive confirmation (`bin/cli.mjs:380`, `bin/cli.mjs:1500`), because the preview
  must still describe the files about to be changed. On failure before the last config
  replacement, roll back earlier replacements and put moved items back in reverse order
  without overwriting occupied originals; report any restoration failure and remaining path,
  because recovery failure must not masquerade as unchanged state. After that commit
  point, keep the saved config and report purge leftovers with nonzero exit, because
  deletion cannot be reversed. With no selected manual item, perform the ordinary
  install commit without a migration folder, because there is nothing to set aside.
- Recover interrupted migrations only during a real `--migrate`; other flows and
  dry-runs report them (`bin/cli.mjs:1416`), because recovery itself mutates files.
  Recovery never writes, replaces or unlinks a config document, because a recovery record
  cannot authorize changes to its referent. Finish removal only after a fresh clean
  inspection finds that the pinned entry needs no config change and its predicted
  effects are not unresolved, and re-prove each set-aside item's ownership independently
  (`bin/cli.mjs:1407`, `bin/migration-transaction.mjs:412`), because recorded phase and
  verification flags are not ownership evidence. Permit an interrupted purge's remaining
  directory subset only when every remaining entry matches the bundled tree, with no
  extras, links or special files (`bin/manual-install.mjs:264`), because that narrow
  recovery case is not proof of ownership for a live incomplete copy. Otherwise put items
  back without overwriting, or keep and report blocked paths; then inspect and replan
  normally, because a partly updated pair of global files must converge from actual
  state rather than recorded config content.
- Record standalone commits spanning multiple physical config files in an update record,
  `.corvus-ai-commit.json`, in the global config directory, with paths,
  original/planned digests and existence metadata, but no config content
  (`bin/config-commit.mjs:368`), because a later run must distinguish an interrupted
  update from an ordinary mixed pair without copying secrets. Inspect and report
  completed, unapplied, mixed or changed states, clear the record on a real run and
  replan from actual files (`bin/cli.mjs:647`), because the record is diagnostic evidence,
  never authority to write or delete a config. Keep single-document commits record-free,
  because atomic placement already supplies one visible outcome.
- Run the same read-only refusal checks before a dry-run's preview as before a real
  migration (`bin/cli.mjs:1410`, `bin/cli.mjs:1453`), because a preview must not promise
  a migration that its inspected state already prevents. Leave write-time permission
  and I/O failures to the real commit, because a dry-run changes nothing.
- Route untrusted paths, specs, tokens and arguments through JSON-quoted printable
  ASCII, retaining only trusted formatting (`bin/output.mjs:1`), because terminal
  controls and bidirectional text can forge readable output. Use info for previews,
  ok for established success, warn for degraded outcomes and error for refusals,
  because saving a blocked pin is not an all-clear result. Emit a pasteable, shell-quoted
  delete command only through the ownership-aware hint helper for a proven package,
  package link or safe installer artifact; use escaped-path review guidance for kept,
  failed or unverified content (`bin/cli.mjs:711`), because a removal hint must not
  encourage the deletion the installer itself declined. Fall back to manual guidance
  for non-ASCII shell paths, because display escaping is not a pasteable pathname.
- Inject a filesystem facade into importable modules (`bin/fs-facade.mjs:3`), because
  deterministic failures must reach every transaction step without a shipped fault
  hook. Let the first confirmation accept piped input and treat end-of-input as an
  unanswered refusal (`bin/prompt.mjs:4`), because unattended scripts need an explicit
  nonzero outcome rather than an unresolved prompt. Let `--force` answer only that
  first question, because differing-copy consent is intentionally interactive.

## Consequences

**Good**: config edits preserve unrelated bytes and are checked before replacement.
Migration removes verified links without deleting their targets, and retains a reversible
set-aside copy until the config commit. Both global files, legacy/native forms, directives
and identifiable local entries contribute to reported effects. Ambiguous ownership and
unknown loading effects remain visible instead of becoming silent success.

**Bad**: every package install gains another runtime dependency, even when the installer
is unused. Editing is stricter than host loading for malformed or ambiguous documents.
Older or edited manual copies are not removed automatically and may load instead of, or
alongside, the packaged items until the user removes them; the installer cannot say which.
Non-ASCII paths are less readable when escaped. Two simultaneous migrations can interfere
because there is no lock. A read-only config directory may be discovered only when a write
is attempted. Rollback can itself fail; remaining paths require user attention rather than
a claim of unconditional all-or-nothing completion. An interrupted run can leave an update
record or a migration folder in the config directory, or a temporary copy of a config
file beside that file, until a later run or the user clears it. Hostile concurrent writers
and writable descriptors held across verification are outside the preservation guarantee.
Power loss and Windows locking/ACL behavior are untested, and host behavior with a relative
`HOME` was not verified on OpenCode 2.0.20. Node 18 compatibility is based on the APIs
used, not an executed Node 18 compatibility run. npm `npx` is the exercised package-runner
path; Bun, pnpm and Yarn runners need their own validation. Uninstall does not remove
OpenCode 2's own `npm/corvus-ai@<version>/…` plugin cache; removing config entries
prevents those cached packages from being selected by those entries, not by every
possible source.

**Neutral**: manual scanning matches file and directory names, not frontmatter identities
at unrelated paths. `npm:` aliases are not recognized. Package-cleanup failure preserves
the config outcome's exit code, unlike an incomplete migration purge. When the installer
cannot read its own package version it falls back to `corvus-ai@latest` and prints an
unqualified command with a warning. No new flag, project-local install mode, legacy-key
rewrite or host loader change is introduced.

## Verification

Run `bun run build`, then `bun test`. The installer coverage is divided by boundary:

- `src/__tests__/installer-config-document.test.ts`: real top-level properties, compact
  deletions, comments, trailing commas, BOM/line endings, refused shapes, options and
  raw versus expanded substitution checks.
- `src/__tests__/installer-config-locations.test.ts`: override precedence, empty and
  relative roots, both global names, ancestor ordering and uninspected-source names.
- `src/__tests__/installer-plugin-effects.test.ts`: entry forms and local identities,
  first-ID and exact-target order, directives, qualifications, placement and alias plans.
- `src/__tests__/installer-config-commit.test.ts`: exclusive temporaries, mode/byte
  preservation, stale checks, physical aliases, hard-link/special-target refusals,
  injected I/O failures, rollback and multi-document update records.
- `src/__tests__/installer-manual-install.test.ts`: complete bundled inventory, link
  boundaries, exact copies, incomplete live skills, consent, `AGENTS.md`, unreadable
  evidence and set-aside/recovered ownership verification.
- `src/__tests__/installer-migration-transaction.test.ts`: setting items aside, each move
  and commit, restoration, purge failures, interrupted states and forged recovery records.
- `src/__tests__/installer-package-cleanup.test.ts`: manifests, identity, link-safe
  traversal, independent cleanup failures and read-only previews.
- `src/__tests__/installer-output.test.ts`: ASCII quoting, shell-safe/manual removal
  hints, source-free parse diagnostics, levels, streams and terminal color.
- `src/__tests__/installer-prompt.test.ts`: piped answers, unanswered input, force and
  separate interactive consent.
- `src/__tests__/installer-install.test.ts`: full-process editing, substitutions,
  discovery, local identities, interrupted updates and qualified result guidance.
- `src/__tests__/installer-uninstall.test.ts`: global-only writes, retained legacy/local
  and project entries, cleanup scope/failures, records, consent and truthful dry-runs.
- `src/__tests__/installer-migrate.test.ts`: checkout preservation, separate consent,
  post-prompt revalidation, refusal parity, fault injection, recovery and non-definitive
  statements about kept user content.
- `src/__tests__/installer-docs.test.ts`: pinned recommended installer commands.
- `src/__tests__/cli-v2.test.ts`: compatibility notices at mutation boundaries, all-flow
  config cases, exhaustive retained-entry guidance, unchanged files while a prompt
  waits, ordered output and isolated fixture roots
  (`src/__tests__/fixtures/installer-sandbox.ts`).

For host conformance, run the installer in isolated HOME/XDG/config directories against
OpenCode 2.0.20, 2.0.32 and 2.6.5, then inspect config diagnostics and plugin state to
check that produced configs load as predicted. Include both files and keys, object and
tuple forms, directives, trailing commas, substitutions and local paths; interrupt a
migration and confirm the migration folder contributes no loaded manual items.
These are load-level checks, not model-driven sessions or a power-loss durability test.
