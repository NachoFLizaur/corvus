# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.14.0 — 2026-12-28

### Changed

- With `default_action: auto`, a full review now approves more of the pull requests that deserve it. Minor and major problems that were already on the base no longer prevent an approval or convergence. They stay in the review with their severity, in their own group, and the opening of an approval gives their number. A blocker or critical problem on the base still prevents both, but Corvus answers with COMMENT and no longer requests changes for it. The tool decides what was on the base: every reviewer who reported the problem must have marked it as already there, and its place must exist and not be on a line that the change added. See [When Corvus Approves](README.md#when-corvus-approves) and ADR-0021 (Proposed).
- The code reviewer rates by harm. A major now means noticeable harm in normal use, or rare but serious harm such as lost data or a broken build. A real defect that is rare or does little harm is a minor. The security reviewer and light review rate as before.
- An approval must be checked and saved. The tool refuses one that the findings do not allow (`approval-not-justified`) and does not prepare an unsaved one for posting (`approval-not-saved`). The review then goes out as a COMMENT with all findings and the reason. If saving fails, you therefore get a COMMENT where earlier versions could approve.
- When a reviewer rated an introduced problem as major, or any problem as critical or blocker, it still prevents an automatic approval if the review shows it lower, for example because an outside fact is unproven. Editing the saved review does not change that. `action_override: APPROVE` lifts this and the other severity rules, but never approves an incomplete round.
- When you choose another action in the interactive review, the saved round now gets it too.
- Minors with a confidence of 0.5 or more stay in the review; until now they needed 0.7 or a concrete fix. "Unconfirmed" now lists the minors that the confidence filter removes one by one instead of only counting them.

Rounds saved by 0.12 and 0.13 stay readable and keep their counts and their result. A saved approval of these versions must be saved again before you can post it; that save checks it and counts every problem as introduced.

## 0.13.2 — 2026-12-26

### Changed

- A full review finishes faster after the reviewers are done. The main session now requests the reported findings and the reviewers' reports in full pages, instead of one call for every finding and every unit. `state` in `corvus_review_pr` gains the ids `findings` and `reports` for this.
- Context gathering before the reviewers start is faster. `pr-context-gatherer` no longer collects commit frequency, a dependency graph, a test overview, import and export lists or the lines that can take a comment, because nothing used them or another check covers them. Reviewers still get the same notes about callers, tests, conventions and earlier findings.

### Fixed

- The general and security reviewers of a large change could get almost nothing to read when most of its code was in a test folder. Helpers, fakes and other code in test folders now count as code; named tests, fixtures and most files directly in `__tests__/` stay tests. This can cost a little more, as more is read. On a large change these reviewers get only the code when there is enough or data makes up most of the change, and otherwise everything. That also applies to changes whose files all counted as tests before; their tests go to the detailed reviewers.

## 0.13.1 — 2026-12-25

### Fixed

- A cause that a reviewer reported could disappear when its finding was merged into another one. The first save of a full review now adds an `Also reported:` list under the presented finding, with the place and title of every finding merged into it except exact duplicates. Later saves of that round leave the text alone, so your edits stand; after a rerun, a line you removed can come back. A review without a successful save, or saved without readable evidence, may have no list.
- Workspace operations failed with `git-failed` in a repository whose directory belongs to another user, although you trust it. Corvus now hands Git the `safe.directory` values from your system and global configuration, and nothing else from it. Without that trust the reason is `repository-ownership`, with Git's first error line (#41). Handing the values over needs Git 2.32; older versions read your global configuration as before.
- A refused `write_delivery` did not say which key was wrong. It now names the missing or unknown key in `field` and `expected`.

## 0.13.0 — 2026-12-24

### Changed

- Full review keeps its decisions. The tool stores for every reported finding whether it is presented, merged into another or dropped with a reason, and merges identical reports itself, so a compaction before saving loses nothing. A review that disagrees with these decisions is not saved until it is repaired: `findings-undecided`, `presented-finding-missing`, `merged-or-dropped-finding-shown` or `unreported-finding-shown`. `corvus_review_pr` gains `decide`; `corvus_review_verdict` no longer accepts `aliases` and `aliases_omitted`. See ADR-0020 (Proposed).
- Reviewers get their context as notes in their brief instead of through a shared `review-input.json`. `corvus_review_pr` gains `notes`, and `brief` returns pages; `corvus_review_persist` loses `write_input` and the staging target `input`. Notes, reports and decisions live in the run's temporary area and are deleted with it. `pr-context-gatherer` may write notes, and nothing else.
- A reviewer's `unfinished` row must name files of its own assignment. Anything else is a limitation and does not make the round incomplete.

### Fixed

- Without a workspace the security reviewer passed over files that it had not searched for secrets, and the round could still be saved as full. It now searches their captured changes, and a text file it did not search keeps the round from being full. In a LOCAL review the search now also covers a staged version that differs from disk only outside the assigned code.
- A finished review was saved as not full when a reviewer reported a missing outside fact as unfinished work.
- A round with more than 64 merged findings was saved as not full.
- An interrupted run whose reports the seven-day cleanup had deleted still accepted reports, so an empty review could be saved as clean. It now answers `run-closed`, and the review starts again.
- After a lost response, an edited review in several posts was reported as posted although GitHub had the earlier text. Corvus now stops and names the address of the earlier version. It notices a changed text of the last post; an edit that leaves that text as it was, only in an earlier post or an inline comment, is not noticed.

### Upgrading

- Finish running full reviews before you upgrade. A review that began under 0.12.0 needs a `notes` call before another reviewer can start or the review can be saved, and a `decide` call for the findings already reported.
- A leftover `review-input.json` is ignored but not deleted; you can remove it by hand.
- Rounds saved by 0.12.0 stay readable and can be continued.

## 0.12.0 — 2026-12-23

Corvus now supports OpenCode 2 only (floor 2.0.20). **OpenCode 1 users:** pin `"plugin": ["corvus-ai@0.11.2"]` and do not run this release's installer ([Upgrading](README.md#upgrading-from-opencode-v1)). **OpenCode 2 users:** remove older Corvus entries from global and project configs; see the load-order rule below. Load-tested on OpenCode 2.0.20, 2.0.32, 2.6.5 and 2.6.7 (registration checks); full reviews were also run live on 2.6.7. Agent, command and skill formats, existing review markers, and protected-agent enforcement are unaffected. See [ADR-0011](docs/decisions/0011-opencode-v2-only.md).

### Breaking

- Full-review saved state now uses candidate-backed rounds rather than head checkpoints; the host-only compatibility statement above does not apply to this storage change. Existing 0.10/0.11 checkpoints are unreadable evidence under the same history-gap rule: the first review after upgrading is full, and unposted checkpoints cannot be resumed. Review markers remain unchanged.
- Full review no longer checks out the PR head; capture and workspace operations leave your invoking checkout unchanged. If you relied on that checkout, there is no replacement command to run: review agents read captured evidence and automatically receive an exact-clean in-place view or a read-only snapshot—or no workspace when evidence is degraded or objects are unavailable, reviewing captured hunks only. `workspace_mode: auto | isolated` selects the workspace policy; common `acquire`/`release` operations verify ownership on release, including store-backed snapshots without a local repository. Light keeps its existing locate/create/remove path.
- Shell allow-rules no longer widen the full-review command lists. The two orchestrators (`corvus-review`, `corvus-review-auto`) and three evidence readers (`pr-context-gatherer`, `pr-code-reviewer`, `security-reviewer`) have closed shell profiles that user configuration can tighten, not loosen. Readers have literal read-only utility forms and exactly `git rev-parse HEAD`; orchestrators have only auth-status, HEAD, UTC-date and artifact-digest forms. Expansion and pattern characters are denied even when quoted; reader `rg` requires `--no-config`. See the [allowed commands and limits](README.md#protected-agents).
- Custom full-review input must use references instead of copied patches: a closed schema with a 65,536-byte serialized ceiling enforced on direct writes and staged append/finalization. Legacy copied-hunk and chunk-key inputs are rejected. The destination is checked before input contents. The input writer supplies `evidence_id`, and persistence resolves the identity from the live run-area record rather than accepting a copied identity.
- `state_sync` now defaults to off, and it no longer commits to the PR branch or merges in your checkout. Turning it on saves rounds to a hidden ref instead; see Added.
- OpenCode 1 support is removed. Configs still using `corvus-ai@latest` resolve 0.12.0 on a fresh install or cache refresh.
- `corvus-ai` and `corvus-ai/server` both resolve to the single `dist/server.js` entry (`{ id: "corvus", setup }`). The OpenCode 1 function entry, `dist/index.js`, is removed; programmatic importers of the package root now receive the plugin object.
- Flagless `npx corvus-ai` installs the pinned `corvus-ai@<installer version>` entry in the global `plugins` array; it no longer writes project-local config or detects host binaries. `--uninstall` now edits only `plugins`, never the legacy `plugin` key. Both use the global config directory OpenCode reads: `OPENCODE_CONFIG_DIR` when set, otherwise `$XDG_CONFIG_HOME/opencode` (default `~/.config/opencode`).
- OpenCode 2 keeps the first Corvus entry it loads: global config before project config, and within one file legacy `plugin` before `plugins`; later, different specs are marked failed with `Duplicate plugin ID: corvus` in plugin state (`opencode api GET /api/plugin`). A same-file legacy entry therefore loads instead of the pinned entry even when older, while a project legacy entry fails behind a pinned global entry. Remove older Corvus entries yourself and restart; identical specs deduplicate within and across files.
- `--uninstall` now edits `plugins` in the two global config files only and deletes no package; earlier releases also removed `node_modules/corvus-ai` and its `package.json` dependency from the global config directory, `$XDG_CACHE_HOME/opencode` (default `~/.cache/opencode`) and the project's `.opencode`. Corvus entries in project files and in the legacy `plugin` key are listed, not removed. An emptied `plugins` key is dropped unless a comment sits inside the property.

- The config keys `max_nits` and `max_minors` are retired: they are ignored with one unknown-key warning per review, and a config that sets only them stays valid. Full review now reports every finding that survives your own settings and the false-positive and duplicate filters, in every round.

### Added

- Full-review findings say whether the problem was introduced or worsened here, was already on the base, or could not be determined; problems from the base stand under `Already on the base` in their axis and count as before. An `Unconfirmed` section names what only the confidence filter removed, without counting it. See [What a Posted Review Shows](README.md#what-a-posted-review-shows).
- Shared review state: with `state_sync: true`, full PR review saves its rounds to the hidden ref `refs/corvus/pr<N>` in the PR's base repository. A later session on a clean machine can read them, and continues from the last complete round when unedited posted reviews prove it and its chain back to a full round. The new `trusted_reviewers` list accepts posts from other accounts; it is empty by default and read from the default branch only. Everyone who can read the repository can read the records, including reviews that were never posted. A full-review post now carries a hidden line naming its saved round, when it was saved, also with sync off. Upgrade all trusted sessions before turning it on. See [Shared Review State](README.md#shared-review-state) and ADR-0017 (Proposed).
- Durable saved rounds bind the complete presented candidate, tool-assembled `controls/5` with compact aliases, nullable `analysis.delta_base` and stable coverage projection, unit plan, evidence identity and candidate-derived verdict (`round-verdict/2`) in immutable generations. The verdict seals `full`, `complete` and `clean`; strict `full` implies `complete`, and older saved schema markers are unreadable records (gaps). A separate per-round delivery record tracks posting truth and artifact/manifest digests; superseded revisions are retained. See ADR-0013 (Proposed).
- Full review keeps its place by itself. The tool writes each reviewer's brief, stores findings while the reviewer reads, decides which reviewers are completed, and tells the main session the next step, also after a compaction. An evidence page counts only if its text was still in the reviewer's context when it reported; a reviewer's remark about its limits no longer makes a round incomplete. `corvus_review_pr` gains `brief`, `report` and `state`; reports are deleted when the run ends. See ADR-0019 (Proposed).
- Tool-assembled controls replace model-staged controls: one fresh compute derives held state from the candidate, saved plan, the sealing run's live evidence and reports, authenticated history and identity/config. It takes only `evidence`, `scope`, `delta_base` and finding aliases. Staging targets are `input | candidate`. Evidence no longer comes from saved review input; unproved run ownership seals as `evidence-run-unverified`.
- Degraded sealing saves and receipts a valid countable candidate with a matching marker even when coverage is missing or invalid, with named not-full reasons and `complete: false`. Numbering and presentation recovery continue; an incomplete round forces the next review to full scope (`incomplete-previous-round` unless another history refusal takes precedence) and never counts toward convergence. Compute's `delivery_summary` is at most 170 characters and supplies delivery `reason` after the optional fixed edit note.
- Delta rounds with complete coverage chain and count toward convergence when the whole current capture is certified, `delta-scope` is the sole coverage reason, the analysed `delta_base` matches the previous backed complete round's different head after the last gap, ancestry is tool-proven, the effective merge base is unchanged and no `(axis, dimension)` pair is added. Fresh compute accepts a 40-hex `delta_base` only with delta scope; omission seals incomplete. Failed proof adds `delta-not-admitted`, `delta-base-mismatch`, `delta-scope-changed` or `delta-same-head`; `forceDelta` bypasses refusal only, never proof. Results and generation indexes expose `complete` beside strict `full`. Summary forms are `Full coverage; details in saved coverage.`, `Delta coverage complete; details in saved coverage.` or `Degraded:<n> …; details in saved coverage.` Complete deltas are not degraded. Changes to exclusions cannot be compared from sealed data.
- Full review no longer leaves files without a detailed reviewer. The plan write now carries the file groups, from which the tool makes the plan's rows, and requires `evidence_id`; `null` is rejected when the run holding the lock has already captured a readable patch for this head. Before any reviewer starts, the tool refuses a plan that leaves out a reviewable file or hunk or has an oversized group, reports the problems and their total, asks for one correction, and then accepts groups that are still too large and adds groups, numbered from 900, for whatever is still missing. Reviewers read by unit name, so coordinates are sent once. Incomplete planning no longer keeps a round from being full; unreadable evidence, and a skipped or failed reviewer still do; a check your config disables does not. Sealing without an accepted plan is refused (`plan-not-accepted`); a round with different rows, or with a `delta_base` other than the one the check was narrowed to, is saved as not full (`plan-differs-from-check`). Large pull requests can use more reviewers: about 16 instead of 12 for 123 files, an estimated $1.6–8 more; see [Cost and Finding Volume](README.md#cost-and-finding-volume).
- Full review keeps its main session smaller: it waits for each batch of reviewers to finish before follow-ups or synthesis, reads its instructions phase by phase, asks for short reports and plans fewer, fuller groups. The plan write also reports how many detailed groups are planned (`groups`) and a rough `suggested` number.
- On a large change, above 3,200 changed lines, the wide reviewers get less to read: a requirement group holds at most 3,200 lines, and the general and security reviewers are assigned only code, contracts and configuration. Tests, docs and data go to the detailed reviewers, and the security reviewer only searches them for secrets; Review limits says so.
- Review agents no longer use OpenCode's built-in web search, and the five protected review agents can no longer ask you questions. Without a chosen search provider, that web search asks for input on its own, which stopped non-interactive reviews; a question from a reviewer would have interrupted interactive ones. The new search default (see Changed) does not lift this, so that pull-request text cannot steer a reviewer's searches. Facts outside the pull request are recorded as open questions or left to the researcher.
- Unit plans hold at most 512 rows; received over-limit writes return `plan-too-large` with count/limit.
- Publication receipts use `$XDG_STATE_HOME/corvus/review-receipts`, otherwise `~/.local/state/corvus/review-receipts`, on every platform; `CORVUS_REVIEW_RECEIPT_DIR` overrides with an absolute directory outside any repository working tree. Rounds saved elsewhere or arriving with a checkout are gaps here, unless shared review state proves them. Without it, CI continuity requires persisting both the review-state directory and receipt directory; full scope seeds and recovers the chain, a complete predecessor permits the next delta, and convergence needs two consecutive clean complete rounds after the last gap. Without both directories, each run starts with a full review.
- Presentation-only resume uses lossless generation-bound part reads and seeded candidate revisions, copying unchanged strings without restoring raw detector findings. The generation index adds `presentation_recovery: {eligible, reason}` for explicit presentation recovery when sealed evidence is unavailable, unknown, released or run-unverified; this restores neither analysis nor authorization and refuses an unknown or different dirty LOCAL snapshot. Automatic resume still requires matching evidence. Full LOCAL saves the same candidate-backed rounds and delivery records, may measure, and never freezes, previews or posts.
- Revision-bound full-review evidence captures exact Git objects once per run in a tool-owned cache area, with captured hunk/range/side-aware coordinates, indexed evidence pages retrieved in parallel and tool-recorded delivery. Dirty LOCAL captures retain primary disk and differing staged views, including eligible untracked files, without changing the user's index or working files.
- PR capture freezes bounded description and linked-issue text in an untrusted run-area artifact, referenced rather than copied into the review input; truncation and unavailable issues remain visible gaps.
- Inventory and whole-file evidence expose old/new modes and object IDs; non-UTF-8 hunk content is disclosed as `non-utf8-content`, never decoded lossily.
- Capture-bound `content`, `history`, `blame` and `lineage` operations provide frozen file context, path history, side-aware attribution and prior-review ancestry/changed ranges through the hardened Git runner, replacing evidence readers' shell Git recipes.
- `pr-context-gatherer` joins the protected-agent roster; its file-edit, write and patch denials are enforced even when user configuration allows them.
- Decision records (`docs/decisions`) and the review skill-set reference now ship with the package. ADR-0012 (Proposed) explains evidence identity, coordinates, snapshot workspaces, shell profiles and default-off synchronization. Source/test references name repository paths because those files are not shipped.
- `"engines": { "opencode": ">=2.0.20" }`: OpenCode 1.18.33 and 1.19.6 skip an npm-spec install with the published error `Plugin corvus-ai@0.12.0 skipped: Plugin requires opencode >=2.0.20 but running <version>` and keep starting. File/local-path installs fail with a log-only load error, and OpenCode 1.3.0 reports a raw load error. OpenCode 2 ignores the field; not every OpenCode 1 user sees a skip message.
- Before writing, or previewing a write in a dry-run, install explains that the installer writes the OpenCode 2 `plugins` key. OpenCode 1.18.15 and older reject a config containing it; later 1.x ignore it. The notice tells OpenCode 1 users to keep `corvus-ai@0.11.2` in `plugin` and remove the `plugins` key if a run added it.
- Install and uninstall results now state what was saved in or removed from `plugins` and list legacy Corvus entries, which may load instead of, or duplicate, the pin and, after an uninstall, may still load Corvus; uninstall also lists Corvus entries in project files and reports when there is nothing to remove. No result says what OpenCode loads.

### Changed

- Research now uses OpenCode's built-in `websearch` and `webfetch`. Corvus sets the search provider to `"random"` only when OpenCode would otherwise ask you to choose a provider, and never changes a choice you made, including `false`. See [Configuration Precedence](README.md#configuration-precedence) for the cost and how to override it.
- The PR tool gains capture, evidence and context-read operations without adding a tool; its longer description documents their controls and preserves guidance for existing reads. The shared Git floor is 2.29.0; full LOCAL snapshots and in-place workspace verification require 2.36.0. Git 2.29.0–2.35.x still supports committed-range LOCAL review, with omitted staged, unstaged and untracked work disclosed. Light LOCAL retains a bounded live tracked-file diff on these versions, disclosing unavailable snapshot guarantees and untracked-file patches.
- Verdict calls require explicit `intent: history | fresh | revision`. History with the run's owned lock and `runId` issues a tool-kept pending attempt in `attempts.json`; without `runId` it writes nothing. Fresh compute may omit `attempt_id`, using that pending attempt; no pending attempt returns `attempt-required`. Fresh detection at the same commit creates a new round and selects full scope; only presentation-only edits with the same action/event and no added identities, including resume, revise the same round. Revisions inherit plan, evidence, analysis and strict `full`, but re-derive `complete` against current history; a new gap can make a delta revision incomplete, and revisions never acknowledge or clear gaps. In-session action/event changes or added identities keep the saved round unchanged and deliver the current candidate with `sealed: unsealed`, neither as a revision nor a new round; Review limits states `saved round reflects the review before this edit` and the delivery record's `reason` discloses the saved/delivered difference. After resume, those edits are refused with the offer of a fresh review. Identical retries recover their own publication without another history call, and round numbers are never reused.
- One last-gap history rule uses only the authenticated account's markers and rounds with a local receipt or, with shared review state, a posted proof: a fresh full-scope round recovers a gap and acknowledges unreadable records; a backed complete predecessor after the last gap permits the next delta, and two consecutive clean complete rounds after the last gap establish convergence (with polish stop at round five or later). History returns that predecessor's code head as `delta_base`, or null. A delta is never first after a gap. Posted light reviews share numbering but are gaps; unavailable identity/history is never treated as empty.
- A full round needs every planned unit completed and every capture covered, including a differing LOCAL staged view. Both follow from the reviewers' reads and reports, never from a claim of the main session.
- Freeze writes atomically and full-class freeze/preview/post use only the root candidate and artifact paths. Freeze reports the candidate digest and sealing status without making best-effort saving a delivery gate.
- Nothing is dropped to fit a post any more. A review above 48,000 characters or bytes becomes several ordered posts under one approval, with the verdict on the last one; a stopped delivery reports what was posted and can be continued. `freeze` returns `parts` instead of `fitted`/`omitted`, and `preview` takes an optional `part`. See ADR-0018 (Proposed).
- `--global` is a no-op because the installer always targets global config for installation.
- An existing config file is rewritten in place behind a backup, `<file name>.corvus-backup` beside it (for a symlinked config, beside the link's target, under the target's file name), removed once the write is verified. This keeps ownership, permissions, ACLs, extended attributes and links; it is not atomic. A run that finds a leftover backup reports it and refuses until you delete it or copy it back; the copy-back command is not printed for an empty backup. New config files follow your umask; a config file with more than one hard link is refused.
- Both global files, `opencode.json` and `opencode.jsonc`, are read. Install sets every Corvus `plugins` entry in them to the version pin in place and never removes one (an object entry whose `options` is not an object is left as written and listed); with none to set, it adds the pin to `opencode.jsonc` if both files exist, otherwise to the existing file, otherwise to a new `opencode.json`.
- `OPENCODE_CONFIG_DIR` is honored for install and uninstall; an empty value is refused. `OPENCODE_CONFIG` and `OPENCODE_CONFIG_CONTENT`, when set, are reported as not inspected.
- `--dry-run` now performs the same read-only refusal checks as a real run; write-time failures can still occur. An unanswered uninstall confirmation now refuses with an error instead of exiting silently; `--force` answers it.
- `{env:…}` and `{file:…}` substitutions are never evaluated: a config is read and edited as written. A `corvus-ai@…` entry is a Corvus entry whatever follows the `@`, a substitution included, except an npm alias of another package: install sets it to the pin and uninstall removes it, each naming on screen the text it replaced or removed. Any other entry holding a substitution in its package name is listed as undetermined and left as written.
- The README and the installer's own hints now use `npx corvus-ai@<version>`: an unqualified `npx corvus-ai` can run an older copy installed in the current project, so use the versioned command.
- The installer adds one runtime dependency, exact-pinned `jsonc-parser` 3.3.1, the parser OpenCode itself uses; it is installed with the package. [ADR-0015](docs/decisions/0015-installer-ownership-and-config-editing.md) (Proposed) records the installer's config-editing and config-write rules.
- The build cleans `dist/` and emits only the server entry and declarations.
- Published entry declarations are self-contained; type-checking imports of `corvus-ai` or `corvus-ai/server` needs no OpenCode SDK.
- Packing a source checkout (`npm pack`, `npm publish`) now builds first so stale `dist/` output is not shipped; packing an installed copy without sources keeps its existing build output; `--ignore-scripts` bypasses this guard.
- The tool-registration probe and v2 packaging smoke check OpenCode 2 only.
- The review smoke harness reads OpenCode 2.6.7 sessions (separate part rows, background subagents) as well as 2.0.x, and fails a review that uses or releases a child's work before its result arrives.
- The review smoke harness and stopped-session reader support OpenCode v2 only. `--host` defaults to `v2`; explicit executable selection uses `--opencode-bin` or `CORVUS_SMOKE_OPENCODE_V2`, with a warned PATH fallback to `opencode2`, then `opencode`. The first existing name is selected without retry after a version mismatch.
- Mutation attestation replaces shell-text push inference with a PATH Git guard, unique per-invocation receipt spool, independent guard-failure record, Git tracing, receiver evidence and effect snapshots. Required-stream presence contracts fail unavailable evidence as unattested on exit 6. Tool-owned pushes are admitted only to the disposable local bare with pinned file-only exec. Attribution uses time bounds, never order; failed attempts require observed outcomes and do not prove persistence. Fresh evidence binds to an independently persisted nonce; explicit historical replay names its nonce/legacy-forward-identity exclusions and is refused when a nonce exists.
- Receipts retain argument order/count with sensitive spans replaced by `<redacted>` and indexed. Guard diagnostics and shim audits redact before writing; public checker output uses a closed projection of fixed categories, counts and validated identifiers, with display redaction as defence in depth, instead of model commands, GitHub/Git argv or arbitrary provider/tool/authentication-log text. Qualified key names ending in `key` are sensitive by default; printable exceptions stay closed. Forwarded Git output and Git-written traces remain unfiltered; raw retained evidence stays private.
- The GitHub shim records read/write/credential block classes; credential-output denials fail `GitHub barrier` with exit 6 on every route. It refuses clone/browser calls, keeps plain `auth status` available and removes `GH_DEBUG`/`DEBUG` before forwarding while retaining authentication variables.
- Checker verdicts and routes use structured evidence only. `PASS`, `FAIL` and non-failing `INFO` appear in the table and `SMOKE_RESULT` with separate totals. Summary misstatements remain informational; mutations and posts stay structurally audited. Bookkeeping distinguishes not-produced input/document work, unrecorded failures and recorded unavailability; `structured contradiction` is reported only when one structured record contradicts another.
- Smoke runs always have state sync off, so they never write to GitHub: `--state-sync on` is refused, and any pull or push call fails the run. The namespace is still resolved and review state is still saved locally.
- Smoke runs ignore and inventory project OpenCode config, repository instructions and project skills. Inline selections pin the orchestrator to `--model` and apply repeatable `--agent-model agent=provider/model[#variant]` choices. Preflight rejects exact provider/model/variant mismatches, unknown or unexposed requested agents, unselected Corvus agents with own models, writer re-allows and foreign or duplicate Corvus plugins before a model call. Stored auth is seeded only for selected providers; HOME, operator skills and managed settings remain visible. Ignoring repository instructions reduces session fidelity. Provider-catalog availability is not a prerequisite; `session models` checks actual parent/descendant use and discloses identified unrequested gaps.
- Exit codes are 0 for pass, 3 for host/plugin/auth/argument, service-stop or host-snapshot failure, 4 for fixture/GitHub reads or pre-dispatch head/base movement, 5 for incomplete review/audit inconsistency, and 6 for guard/shim/hook/launcher setup or mutation/posting/evidence/ownership barriers. The checker prioritizes failing-row codes 6, 3, 4, 5. Finalization preserves 6 over 4 over 3 and cleanup preserves higher failures; timeout otherwise reports 124 ahead of checker status. Recorded INT/TERM takes precedence as 130/143; different signals pending in one finalization step may report either.
- ADR-0014 (Proposed) records the observation boundary, including deliberate same-user tampering, redaction residuals, non-atomic filesystem checks, whole-second process identities, untested Linux branches and the opening-obligation stand-in rather than verified real-marker interruption. Attestation is not an OS sandbox, and equal final refs do not prove no attempt occurred.
- The smoke shim rejects checkout and credential-helper commands and admits frozen-context reads, including cross-repository issues. Tool-owned capture/snapshot Git reaches the PATH guard and sandbox cache; the always-dirty fixture exercises snapshots, with in-place reads tested separately. Invoking-checkout fingerprints bracket dispatch and quiescence, comparing content with timestamp-only notices. Full-review coverage is checked from each reviewer's own stored `brief`, `evidence` and `report` calls and compared with the seal; truthful gaps fail the dedicated acceptance row. Guard admission controls are not product sync success.
- The review smoke harness keeps sandbox-local publication receipts with saved-round state; `--seed-run` carries both into a same-commit second run, `--resume-saved` requests a presentation-only follow-up, and `--expect-full` requires a strictly full seal, not merely a complete delta, when sealing applies. Saved-round audit rows use production completeness/history readers and structurally bound tool evidence without changing writer or mutation admission.
- The plan-review model check now calls one plugin tool, `corvus_plan_review_models`, which asks OpenCode for the models it resolved for `task-planner` and `plan-reviewer` and returns only `review_mode` and, with `unverified`, a reason code, never a model name; the check no longer opens config files. `unverified` is a new third outcome beside `cross-model` and `same-model` (0.11.2 had only those two), printed with a [reason code](README.md#cross-model-plan-review-recommended) when no comparison can be made; manual installs have no tool, so the workflow records it with `tool-unavailable`. Which models run is unchanged. ADR-0016 (Proposed) records the decision and its limits.

### Deprecated

- `--v2` remains accepted as a no-op with a deprecation notice.

### Removed

- The bundled `web-research` MCP server is gone; OpenCode started one copy per open folder and kept it running. A `web-research` entry in your own config is untouched and can be deleted.
- `--migrate` is removed: the installer no longer removes manual-install files. Passing the flag prints one line and exits with an error without reading or changing a config. Remove a manual install by hand with the commands under [Manual Install](README.md#manual-install); install prints a notice when the config directory holds files named like the packaged agents, commands or skills.
- The old `write_document`/`read_document` operations and document staging target are removed, as are head-level metadata/verdict records. Verdict calls without `intent` are rejected; direct tool callers must use candidate-backed sealing and the per-round delivery operations.
- The `@opencode-ai/plugin` peer and development dependency, and the OpenCode 1 config-hook runtime (`src/index.ts`) with its v1/v2 parity tests. Tools, agents and hooks now register through `src/server.ts` and `src/v2/` only.
- The real-writer smoke gate and `smoke:writer` command are retired. Posting transport remains covered by network-free tests, including moved-head rejection, timeouts and long-body preservation, plus the shim's blocked POST sentinel. No gate submits a review to GitHub, and no automated audit of a live writer run remains.

### Fixed

- Candidate counting and provenance projection share one block scanner; unbalanced Markdown cannot establish clean counts, duplicate presented identities reject sealing, and origin breakdown is reported unavailable rather than zero. Full coverage requires a valid completed unit plan, complete object-backed evidence and coverage of every capture, including zero-hunk records and both required LOCAL views, not merely a successful save. A page in view does not prove every hunk was considered.
- Delivery `posted_at` accepts UTC `Z` timestamps with second or millisecond precision and stores millisecond form.
- LOCAL files that cannot be verified count as changed with disclosed paths; frozen-file readers and LOCAL patch generation are bounded, with oversized evidence reported as gaps.
- State-only commit detection verifies the complete non-empty changed-path set as well as the subject and single parent. Incomplete verification leaves the code head unavailable instead of silently skipping a possible code change.
- `diff` keeps sections whose rename or copy crosses the review-state directory boundary, including for light detectors. Canonical captures and lineage disable rename detection for crossing pairs so code-side changes remain reviewable, with the limitation disclosed.
- Config editing follows OpenCode's JSONC grammar: comments (including a `plugins` look-alike in one), trailing commas, a byte-order mark, CRLF, brackets inside strings and nested values are handled. Only the real top-level `plugins` property is edited, and the result is re-parsed and verified before the write. Malformed or comments-only files, non-object roots, duplicate `plugins` properties and non-array `plugins` are refused with a position.
- Object-form `plugins` entries (`{ "package": "corvus-ai@…", "options": {} }`) are recognized: install sets `package` and keeps the options, and uninstall removes the entry with its options and inner comments. A Corvus package entry is `corvus-ai`, or `corvus-ai@` followed by anything, as in earlier releases, except an npm alias of another package (`corvus-ai@npm:other@…`); a path or URL on its own and Corvus under another package name are not recognized. Tuple-form legacy entries are listed and left as written.
- Values read from configs, paths, environment variables and arguments are escaped before printing. Parse errors report a position, never file content. The two commands printed for a leftover backup are shell-quoted, and neither is printed for a path that is not printable ASCII.
- PR fixture inventories use the base/head merge base, private tracking-ref setup is force-safe, and snapshot base refs are encoded. `child tool evidence` reports produced, model-visible inline, later-read-recovered and covered counts, the descendant union and per-session counts. Complete patches from diff and per-file results together must cover the inventory; patches need complete hunks and matching totals, and zero-text records need explicit visible no-patch labels. Relocation alone is not model-visible evidence. Code identity and state-commit counts use the separate code head and pre-run bare tip.
- `writer denied` recognizes corroborated terminal non-post and harness-denied zero-dispatch routes from tool/policy/effect evidence, independent of summary wording. A denied writer dispatch after terminal metadata fails. Every retained frozen artifact requires its digest, a successful same-digest preview and offline built verification on every route; `artifact authorization` checks recorded bound authority before writer/post attempts and reports INFO when none occurred.
- After service startup, driver shutdown uses live proof for every harness-delivered signal, never a port-only kill. The sandbox service is stopped or reported running by pid/port; unhealthy ownership fails host preflight. Fixture-content writes refuse symlinked leaves/checked parents with exit 4. Setup calls explicitly preserve failure statuses, receiver prepared-append failure aborts ref updates, and path-type test faults avoid privilege assumptions. The harness declares its observation tools and capability-based test skips.

## 0.11.2 — 2026-12-18

### Fixed

- Unit plans and checkpoint contributions accept numbered boundary (`bNNN`), config/docs (`xNNN`) and inventory (`iNNN`) units with three or more digits, preserving their kinds. Boundary records can share a coherent unit or receive separate units; plan rows use unit IDs rather than R1 record IDs.
- Rejected unit-plan metadata returns actionable `invalid-field` diagnostics with the first offending index, field, bounded value and expected shape, including duplicate tuples, extra metadata keys and non-array plans. R2 corrects the named tuple or field and retries once before recording a coverage gap. Candidate validation also preserves field names.
- Staging `abort` and `status` report the target, staged part count and missing parts. Checkpoint-failure records use actual tool responses and `none-attempted` when no append was attempted; long content is split normally rather than abandoned before the first append.
- Full-review state from linked disposable worktrees resolves to the repository's main working tree on both hosts, preserving checkpoints and history after worktree removal. LOCAL evidence remains tied to the invoking worktree and light keeps its located-repo storage. Linked-worktree sync leaves state local with a diagnostic instead of merging or committing on the main checkout's unrelated branch.

## 0.11.1 — 2026-12-16

### Fixed

- Full review presents one finding per evidenced defect instead of repeating it across plain/v3 passes, dimensions, producer/consumer locations or Standards/Spec axes. Headline totals now count distinct defects, with shared defects counted only in their primary axis and `(+k shared)` on the other axis's headline.

### Changed

- R3 merges same-axis equivalents before filtering, then shares surviving cross-axis equivalents after each axis's filters/suppressions and before budgets. Higher severity wins; same-axis ties keep R2 order and cross-axis ties choose Standards. Extra locations and the other axis's obligation quote stay in the body; merged/shared IDs remain local aliases for feedback and suppression matching. Detection and `axis_results` remain lossless; event decision, convergence and light-review behavior are unchanged.
- ADR-0010 (Proposed) partially supersedes ADR-0001's axis clause for full-review posted presentation only and amends ADR-0008's merge rule. The full-review label grammar, per-axis verdict-count parity and artifact authorization flow are unchanged.

## 0.11.0 — 2026-12-15

First stable release since 0.10.2. It promotes the 0.11.0 beta line (`@corvus-review-light` and its shared review-state, sync, posting and tool changes, detailed in the 0.11.0-beta entries below) and adds dual-pass full review.

### Added

- Full-review model guidance recommends Terra xhigh for both detector identities, with v1/v2 configuration examples and a regional astra alternative for `security-reviewer`. User models remain authoritative; both passes share the identity's model, including independent security analysis.

### Changed

- Full review defaults to an independent plain pass plus module/contract (v3) units in one concurrent batch, for interactive/autonomous PR and LOCAL reviews. Plain inputs stay isolated from v3 planning and results. Synthesis merges only same-axis, same-dimension equivalents, retains both origins, singletons and ambiguous pairs, then applies existing filters.
- Coverage retains validated sibling findings when a unit fails and discloses missing, sampled or condensed work. Contract pins now cover the batch, isolation, provenance, merge and multi-unit settlement. Expect more dispatches and more findings than the previous two-detector flow, with greater token use; one-review publication, artifact authorization and posting guards remain unchanged.
- Full-review GitHub comments omit the internal `[pass:…][unit:…][tier:…]` provenance prefixes, while the local `REVIEW_DOCUMENT` and checkpoints keep them. Plain-pass finding IDs use the short `std` (Standards) and `sec` (Spec/security) unit tokens, for example `logic-standards-plain-std-001`. The new plain/v3 finding-ID shape can change existing `suppressions` id-prefix matches (prefixes like `logic-standards` still match).
- Checkpoint unit rows reference axis finding IDs rather than duplicating Finding objects; `pass_results` is status-only. Before dispatch, R2 writes `unit_plan` through `write_meta` to the parent-only `<review_root>/<code_head>/unit-plan.yaml`, never the shared detector input. Recovery/rerun units extend the plan before dispatch; undispatched errors retain error rows. The current-head verdict catches dropped tuples, including zero-finding and failed units; failed plan storage records a non-empty `review_context.coverage_gaps` entry so coverage is not full.
- Document `write_document`/`finalize` return advisory `warnings` from the verdict's document validator without unit-plan or invocation-identity checks, including `invalid-coverage`; warnings never block saving, and finalize returns `sha256`. R3 owns head-verdict computation and one warning/error-triggered repair using finalize digests; failed pre-compute repair still reaches the first head compute, and R4 reuses recorded unchanged-document results. Metadata names a verdict file only after successful compute, and terminal failures use literal operation/diagnostic templates, including unavailable history after a successful compute.
- ADR-0008 (Proposed) records the dual-pass full-review decision. The README now positions `@corvus-review-light` as fast, low-cost triage that finds fewer defects than full review.

### Fixed

- The verdict tool on both hosts fetches complete authoritative PR history itself, records `history_source` and fetch diagnostics, and refuses delta on unavailable history with a fresh-full-review fallback. Caller history never substitutes for a failed fetch; LOCAL stays offline. For full review, Review limits shows the history line only when history was not `fetched`. This shared bug fix also affects light review's history-only round computation; light's detection prompts are unchanged.

## 0.11.0-beta.9 — 2026-11-02

### Fixed

- PR reviews locate matching nested repositories tool-side instead of assuming OpenCode started in the target clone. The worktree tool owns restricted PR fetching and commit verification; review state is routed to the located repository's `.corvus`.
- Both hosts permit non-destructive Git/utility shell commands at verified roots, while mutations, shell fetch, command expansion and executable/output-writing options remain denied. Owned worktrees allow utilities and only the Git HEAD check.
- Posted headings use `Review of #N — title`, matching full reviews without mode branding. Rendering checks, permission probes and repository/worktree regression coverage follow the new contract.

## 0.11.0-beta.8 — 2026-11-02

### Changed

- Light detector shards fetch and filter their own prior-review evidence. Orchestrator dispatches contain only trusted controls, avoiding serialized per-shard feedback assembly; the parent keeps history for marker rounds and no-new-findings decisions. Runtime improvement remains unmeasured.
- The light orchestrator defaults to denying tools, with explicit review-tool, skill/reference-read, shell and two-child permissions. Both hosts enforce the packaged ceiling despite user allows, preserving additional restrictions.

### Fixed

- Light shell calls require a realpath workdir equal to the cached session repository top-level; sibling worktrees, nested/fake repositories and other directories are denied. v2 enforces arguments through `tool.execute.before`, since permission evaluation lacks them.
- Same-head no-new-findings skips and Fixed since last review statuses require the authenticated author's login and a valid Corvus marker, not another reviewer's copied marker text.
- The light artifact checker accepts genuine review-body source IDs alongside thread IDs and parses trusted brief controls independently of untrusted feedback text. Detector-owned history and classifications remain auditable.

## 0.11.0-beta.7 — 2026-11-02

### Changed

- Light reviews consider the whole assigned PR scope and earlier feedback from all reviewers. Detectors independently reassess prior concerns without repeating their inline comments; an optional Earlier feedback section links Corvus's still-open/fixed findings and independently confirmed major-or-higher concerns from other reviewers.
- Same-head light reruns with no new findings and no verified status changes finish locally as `no-new-findings`, without writer dispatch, and still clean up their owned worktree and lock. Posted reviews retain normal round increments; full-review behavior is unchanged.

### Fixed

- Both hosts reject light-shell brace, parenthesis, glob, history, caret and token-start equals expansion forms, preserving only the exact SHA `^{commit}` suffix for required cat-file commands. A v1 pre-execution guard supplements wildcard permission maps, which cannot express literal `*`/`?` denials.
- v1 preserves user `ask` restrictions on light bash/task as well as denies. Map asks conservatively prompt for all authored allows of that action; denied capabilities stay denied and user allows still cannot widen the fixed boundary.

## 0.11.0-beta.6 — 2026-11-02

### Changed

- Light synthesis merges cross-axis findings only for the same defect, retaining the first ID, highest severity/confidence and both axis attributions. Shared findings appear once under Standards and are counted once in each axis with Spec shared counts; full-review axis separation is unchanged.
- PR title/body/description findings stay body-only with intent-source attribution, never attached to an unrelated code line. The structural read-through now includes the mandatory skill load: 21 turns, not a live measurement.

### Fixed

- The writer accepts tool-verified API and local-diff anchors equally. Patchless renamed files remain body-only instead of receiving misleading new-path-only local anchors.
- Worktree raw-blob batches use object sizes and framing bytes against the 64 MiB output budget. An oversized single blob returns an explicit fallback diagnostic before worktree creation.
- Light checker scoring treats crossed writer denies as posting-barrier exit 6, recognizes Git global options in model mutation attempts and retains worktree snapshot evidence in live metrics.
- Light fetch accepts only validated named remotes matching the PR owner/repository; the HTTPS-URL fallback is removed. Both hosts deny colon, slash/backslash and `@` remote tokens (including bare `host:path`), leading dot/hyphen/tilde, options and trailing arguments. With no matching named remote, light discloses the gap and uses GitHub API reads / available objects without fetch or worktree creation. SSH-configured named remotes remain usable, correcting beta.5's broad transport claim.

## 0.11.0-beta.5 — 2026-11-02

### Changed

- Light review discloses every retained minor with full compact inline or body details, removing the minor-detail cap and count-only overflow. Nitpicks stay excluded; full-review filtering is unchanged.

### Fixed

- Patch-free anchor verification falls back to a local Git object diff when GitHub omits a file patch, validating stable PR head/base identities and exact local commit SHAs before accepting anchors. Missing objects or mismatches fail closed; per-anchor provenance distinguishes API and local verification without mislabeling worktree-based review.
- Light fetch permissions reject extra options/arguments, dot/parent/absolute/home paths, and file/SSH/helper URLs on both hosts, closing the upload-pack allowlist bypass while preserving named remotes and the validated HTTPS fallback.
- The light checker accepts quoted and unquoted YAML-flow focus paths, rejects non-string paths and count-only minor rendering, and removes unreachable light fragments without changing full-review rows.

## 0.11.0-beta.4 — 2026-11-01

### Fixed

- PR metadata returns validated additions and deletions on both hosts, so light review headers can render numeric line counts.
- Light orchestration fixes shell access to the skill's command allowlist and child dispatch to `pr-light-reviewer`/`pr-comment-writer` on both hosts; user allows cannot widen them, while extra denials and model overrides survive. Together with fixed edit/write/patch denies and `.light` candidate/freeze routing, this closes shell-write and alternate-child full-class artifact authoring.
- Full-review sync retries temporarily neutralize excluded tracked locks during rebase and restore their exact local bytes or deletion afterward, keeping locks out of state commits. Roots without `.light` retain their existing Git argv.
- Light agent wording now reflects concurrent detector shards, and the skill-set reference describes compact patch-free `files` `anchors` verification.

## 0.11.0-beta.3 — 2026-11-01

### Fixed

- `corvus_review_pr` files verifies RIGHT-side anchors inside complete API patch hunks and returns compact postability/diff links without patches. The shared writer uses this primary path even when patches would exceed host output limits; light synthesis moves unpostable anchors body-only before freeze. Unfiltered and paths-only output remain unchanged.
- Light-class APPROVE is rejected by candidate persistence, freeze and the posting tool before any posting API call; full-review APPROVE remains available.
- LOCAL light smoke runs build the standalone payload verifier before artifact replay, without relying on reused `dist` files.
- README light-agent descriptions now reflect concurrent axis shards; the read-through target correctly counts 19 tool batches plus summary (20 turns), not a measured live result.

## 0.11.0-beta.2 — 2026-11-01

### Changed

- Light review plans cohesive shards from the trusted changed-file inventory and dispatches every shard of both axes in one foreground batch. One shard per axis remains the comfortable small-diff case; large diffs gain parallel coverage without numeric shard/file/line caps or review time limits. Each assigned eligible hunk is reviewed by default; only non-reviewable content is omitted with reasons, and focus/sampling require unavailable evidence rather than size. Restart re-plans shards; a failed shard preserves other results with a named uncovered-path gap, without a repair rerun.
- Inline findings keep their compact details inline and gain one-line severity/location/title indexes under their axis headlines, linked to exact diff lines or ranges using paths-filtered `diff_anchor` results. Body-only findings retain full blocks; relocation replaces only affected index lines with compact body findings. LOCAL has no links. Checker coverage now includes shard roster/partition accounting and exact inline-index anchors, without changing full-review rows.

### Fixed

- Light lock acquisition rejects `force: true` on both hosts, preserving a held lock. Fixed light denies additionally cover Git mutation commands and gh mutation families, including merge/pull/rebase/apply/restore/clean/config, PR close/ready/create and issue/release/repo/workflow/run/credential commands; additional user denials and model overrides remain intact.
- Paths-filtered `corvus_review_pr` files records return `diff_anchor: "diff-" + sha256(path)` without changing unfiltered results. Shared lock expiry/restart admission, action/minor/marker rules and digest-bound writer publication remain unchanged; new live timing/quality results are not claimed.

## 0.11.0-beta.1 — 2026-11-01

### Added

- Light-only `corvus_review_worktree` on both hosts: create a detached PR-head sibling after lock acquisition, populate raw blobs without running checkout hooks or filters, store symlinks as regular files and report skipped submodules. Owned-only removal verifies directory/registration absence before lock release and restart re-creation; other worktrees remain untouched, and cleanup failures disclose the exact path and manual remedy. Fixed light shell denies now include worktree/read-tree and `git --` forms.
- `corvus_review_pr` files supports a validated `paths` filter (up to 50 paths) with intact selected patches and missing-path evidence after full pagination; unfiltered calls remain unchanged. The shared writer uses it only for oversized/truncated-diff anchor fallback.

### Changed

- Light review dispatches two concurrent foreground instances of the protected `pr-light-reviewer` identity per attempt: Standards and Spec plus independent security. Each chooses its own single-pass scope from size/complexity without fixed file/changed-line cutoffs; `all_diff_files` is the fast default, with justified focus/sampling alternatives. Light size settings remain advisory. A failed brief keeps the sibling's valid evidence with a disclosed gap; restarts re-dispatch both.
- Supplementary investigation follows soft value/risk guidance instead of a numeric read ceiling; every evidence-read attempt, including failures, stays in the local coverage ledger. Strategy reports account for discovered/selected/reviewed/omitted/unavailable scope, with unknown counts `null` and combined coverage using path/region unions rather than overlapping sums. Transport gaps remain factual limits, not scope cutoffs.
- Light output now has a recognizable Corvus opening, separate Standards and Spec headlines, and compact Conventional Comments findings: ≤3 short problem/impact lines plus one suggestion/fix. Inline findings are not duplicated in the body, and detector anchors pass through unchanged; relocation moves only compact findings. Review limits use ≤3 short factual bullets, keeping inventories, detector evidence fields and summary filler local. Full-review advice names consequential uncovered risk, material gaps or deeper complexity, never size alone.
- Light checker/harness evidence now covers both axis briefs, worktree lifecycle ordering/leaks and compact rendering. The no-restart read-through is 18 tool batches plus summary (19 turns), toward a ≤20-turn target; current live metrics remain UNVERIFIED pending separate cost authorization, not a measured improvement over the 35-turn PR #15 baseline.
- Restart/terminal-state behavior, the three-attempt and 90-minute restart limits, fresh lock ownership, local-only sync-ineligible artifacts, protected read-only detection, digest-bound writer publication, never-APPROVE action rails and minor/nitpick filtering remain unchanged.

## 0.11.0-beta.0 — 2026-10-31

### Added

- `@corvus-review-light`: autonomous PR and LOCAL review through one bounded detector per attempt, reduced coverage and local-only posting artifacts. It never APPROVEs; PR publication reuses the frozen/digest-bound artifact and existing writer, without switching the user's worktree.
- Protected read-only `pr-light-reviewer` and the single `corvus-review-light` skill, covering correctness, security, stated intent and consequential architecture/conventions within experimental bounds.
- Tool-owned `.light/` review storage class, candidate-only light persistence, and host-enforced fixed question/Git/gh command denies that preserve additional user denials and model overrides.
- Non-posting `smoke-review.sh --agent light` fixture and `light-metrics.json` for agent-controlled timing, session/turn/tool counts and local-only evidence. Live light verification remains unverified without separate cost authorization; expected savings and full-review quality parity are unproven. See [Review Gates](README.md#review-gates).

### Changed

- Light review omits the generic reduced-coverage banner from frozen artifacts and posted bodies, keeping applicable factual scope/gap/overflow disclosures. Code-head or verified base-SHA moves restart a fresh bounded review, including writer `head-moved`, for at most three detection attempts (initial plus two restarts); each restart adds a detector pass and renews artifact/preview/authorization. CLOSED/MERGED stops at intake and revalidation before further detection/posting; raw-head-only changes are ignored. The shared lock is retained with fresh-ownership checks; changed roots or lock age over 90 minutes refuse restart. Completion reports attempts, their full head/base SHAs and the terminal reason. Minor filtering is unchanged: up to two eligible minors detailed by default, extra minors counted per axis, nitpicks excluded. Live light detection now needs an OPEN `--pr` URL; default fixture PR #8 is CLOSED and stops at intake. Full-review behavior is unchanged.
- Both host adapters use one shared review caller roster, with detector-only reads for `pr-light-reviewer`, resolve-only sync for `corvus-review-light` and writer-only posting unchanged.
- Full-review state sync excludes `.light/` artifacts and shared lock records in roots containing that class, including later or overlapping full reviews. Other full-review state remains sync-eligible; see [local-artifact guidance](README.md#light-review-and-local-artifacts).

## 0.10.2 — 2026-09-30

### Fixed

- Corvus agents no longer re-add an output-token limit on OpenAI/ChatGPT (and GitHub Copilot GPT) requests, which the ChatGPT backend rejected with `Unsupported parameter: max_output_tokens`.

## 0.10.1 — 2026-09-30

Restores OpenCode v2 support on hosts ≥2.0.4, where 0.10.0 is disabled at startup, and fixes the v2 output-budget hook. OpenCode v1 behaviour, prompts and the state machine are unchanged.

### Fixed

- OpenCode v2 skill records carry both `location` and absolute `path`, with stable SDK typing instead of a whole-record cast. Adopts the design from [PR #12](https://github.com/NachoFLizaur/corvus/pull/12) by [@clopca](https://github.com/clopca), addressing [issue #10](https://github.com/NachoFLizaur/corvus/issues/10).
- The v2 output-budget hook uses `options.maxTokens`, avoiding the obsolete context-field dereference on the first model request.
- Review evidence reads both host storage formats, including v1 stores that also contain `session_message`; recovered staging attempts and severity-count summaries no longer produce false audit failures. Integrity, disclosure, lock and mutation checks remain in force.

### Changed

- Align v2 type imports with dev-only `@opencode/plugin@2.0.20`; retain the v1 `@opencode-ai/plugin@1.18.3` development baseline and keep SDK imports out of runtime bundles. Prompts, state machine and v1 runtime are unchanged by this repair.
- Smoke harnesses select explicit host binaries, probe versions, reject major mismatches and compare live-config/global-install digests. V2 loading requires scoped active plugin state plus a log veto for load/transform failures. Add missing-skill-path negative controls, model-free review host preflight and a separate network-free POST-barrier probe. See [Release Gates](README.md#release-gates) for commands, evidence labels and isolation limits.
- Correct install guidance: no beta tag is required to obtain `--v2`. Published 0.10.0 is not the repaired package; see [release availability](README.md#opencode-v2) before installing on stable v2.

### Known Issues

- Verification used OpenCode 2.0.20 and 1.18.33. Deterministic registration/refs/tarball gates passed; both non-posting live reviews completed model and delegation paths with zero forwarded mutations. Offline rechecks of those captured runs after checker fix iteration 1 passed **43/45 rows on v2** and **44/45 on v1**, not complete review-gate passes. Remaining FAILs are model-contract deviations, not host incompatibilities: v2 sent a 6,446-character append against the 6,000 ceiling and inconsistent checkpoint-failed metadata; v1 emitted a `delivery:`-prefixed writer rail. No additional paid run is implied by the recheck totals. Live posting and successful state pushes were not exercised; review `--writer` / `--full` remains v1-only.

## 0.10.0 — 2026-09-16

Promotes `0.10.0-beta.12` to stable with no code changes. The 0.10 line covers the adaptive-plan redesign (ADR-0001/0002), the two-axis PR review pipeline with tool-owned state, transport and verdict (`corvus_review_*`), PR discovery and LOCAL review mode, delivery-by-default posting, committed review state and planning records, default-allow agent permissions, and staged checkpoint persistence. See the beta entries below for the incremental record.

## 0.10.0-beta.12 — 2026-09-16

### Changed

- Oversized reviews now fit mechanically at freeze: every schema-valid over-budget candidate becomes a bounded summary with no inline comments, retained marker/notices and per-axis headlines (or a leading-summary anchor), and one `Review limits: N findings omitted for size` footer. Staged candidate persistence supports large bodies and comment paths/bodies. R4 previews the frozen artifact before authorization, reports `fitted`/`omitted`, and keeps the full report local; no model size loop or size-based no-post remains. Replacement artifacts, including anchor relocation, require fresh preview and authorization.
- Draft, self-review and unknown authenticated identity are notices, not action caps. Event precedence is Delivery → Coverage caps → Trusted override → Configured action; LOCAL and CLOSED/MERGED-at-R5 delivery exclusions are unchanged.
- Checkpoint, verdict, metadata and sync bookkeeping stays in place as best-effort, never a posting prerequisite. The smoke audit accepts consistent evidence or disclosed unavailability, distinguishes undisclosed failures from forged success, accepts labelled synthesis counts and staged-candidate finalization, and checks fitted artifacts with a `size fit` row. Disclosure requires a final note naming the unavailable operation and diagnostic, including failed failure-metadata writes. `.corvus/reviews/` must not be gitignored in target repositories for state commits to land; sync failures never block posting.

### Fixed

- `corvus_review_post` resolves workspace-relative artifact paths against the host session directory rather than process cwd, avoiding false `path-outside-root` failures when they differ. Absolute paths still work; traversal, outside-root and symlink escapes remain rejected.

### Removed

- **Breaking:** `corvus_review_verify` is removed from both hosts and the payload executor factory; seven review tools remain. `corvus_review_post` verifies internally before its GET and every POST. Writer preflight now requires only `corvus_review_pr` and `corvus_review_post`; artifact rejection routes to R4 repair with fresh preview/authorization, not a standalone verification call or one-shot re-freeze ritual. The shared `verify()` library and offline `built verify()` audit remain.

## 0.10.0-beta.11 — 2026-09-15

### Fixed

- PR metadata normalizes GitHub App authors from GraphQL `app/<slug>` to REST `<slug>[bot]` at the read boundary, fixing `invalid-response` failures and aligning author logins with REST identity for exact self-review comparison. Human and REST bot logins are unchanged; malformed App logins remain rejected.

## 0.10.0-beta.10

- Delivery is the default: once R3 synthesis exists the review is posted. Only five reasons stop a post — LOCAL mode (no PR), PR CLOSED/MERGED at R5 revalidation, writer/tools not exposed by the host, GitHub rejected the POST, frozen artifact fails verification after re-freeze. Coverage gaps, missing evidence, child errors, cap overflows, checkpoint/sync/verdict failures are disclosed in the review's "Review limits" section and never block posting. Retries are progress-bounded, not counted.
- Detectors (pr-code-reviewer, security-reviewer) may call read-only `corvus_review_pr` ops (metadata/head/files/diff/reviews/checks) to fill evidence gaps themselves; review input carries the complete PR description verbatim (staged when large).
- Writer checks for an existing marker before POST; R5 reconciles unknown transport via `pr.reviews` and re-dispatches once when the review is confirmed absent.
- Checkpoint-failed route no longer goes local-only: the candidate is built from in-memory synthesis and posted.
- Bounded checkpoint persistence: corvus_review_persist gains staged begin/append/finalize/status/abort (≤6,000 chars per call, lossless multipart, atomic finalize never replaces a complete checkpoint on failure); R3 always stages the checkpoint, R2 stages large review input; R4 calls verdict only after a finalized checkpoint; checkpoint-failed route releases the lock with a diagnostic and no verdict retries (superseded in Unreleased: checkpoint failure is disclosed and never blocks posting). Fixes 'Invalid input for tool corvus_review_persist: JSON Parse error: Unterminated string' on large reviews.

## 0.10.0-beta.9 — 2026-09-13

### Fixed

- Permission model: all agents default-allow; the only denies are edit/write on the four leaf review agents, question on the two autonomous agents, and the pre-existing destructive-bash denies on corvus/corvus-auto. Tool ownership is enforced inside the review tools (caller checks), not by frontmatter. Fixes install-root/skill-reference read denials on hosts where the blanket deny beat injected grants.

## 0.10.0-beta.8 — 2026-09-13

### Added

- `corvus_review_post` tool (R13-1): posting is now a deterministic plugin operation instead of a model-constructed `gh api --method POST`. The tool takes the closed descriptor (`artifactPath`, `expectedSha256`, `repo {owner, name}`, `prNumber`, `headSha`, `event`), re-verifies the artifact through the existing verify operation (containment, closed schema, canonical bytes, digest, limits), GETs the current PR head and requires equality with the supplied head SHA and the artifact's `commit_id`, POSTs the file's exact bytes with `--input`, and returns a structured TransportResult `{outcome: posted | rejected | unknown, http_status?, review_url?, reason?, tool_api_calls}`. Deterministic 4xx (including a moved head, `head-moved`) rejects; timeout, network, 5xx and malformed success responses stay `unknown`; exactly one bounded retry after a first-attempt 429; remote messages that echo review text are redacted; the artifact is never mutated. Registered on both hosts (v1 tool hook, v2 `draft.add` with `codemode: false`); the permission allow lands only on `pr-comment-writer` — both review orchestrators and both detectors deny it, and the writer's bash map keeps only the fixed GET forms plus the diagnostic validators (`gh api --method POST` remains denied, pinned with negative controls).

### Tool-Owned Review State and Transport

Phase 9 extends the Phase 8 posting work in this release, replacing its writer shell reads and two-tool preflight with structured PR reads and a three-tool preflight.

- `corvus_review_persist` owns `write_document`, `write_input`, `write_meta`, `write_candidate`, `write_facts`, `read_document` and `read_facts`. `write_meta` defaults to `meta.yaml`; its `name` allowlist also accepts `decision.yaml`, `completion.yaml`, `authorization.yaml` and `review-action.yaml`. Writes bootstrap contained directories and use atomic replacement with byte-equal read-back; document/input/metadata/facts lines stay ≤1,900 characters, while candidate JSON preserves canonical posting strings for measure/freeze.
- `corvus_review_lock` owns `acquire`, `release` and `status`, with directory bootstrap on acquire, `lock.yaml` plus legacy `.lock` handling, and two-hour freshness. Only explicit interactive consent permits `force`; release remains owner-checked.
- `corvus_review_pr` supplies eight read operations: `metadata`, `head`, `files`, `diff`, `reviews`, `checks`, `identity` and `config`. Both host adapters use `ctx.agent` to limit `pr-comment-writer` to `head`/`diff`/`files`; diff HTTP 406/413 returns `oversized: true` for the per-file fallback.
- `corvus_review_verdict` (`compute`) derives round, counts, caps (`caps_applied`), `converged` and `refuse_delta` from persisted evidence. R0 consumes history-only admission before R1/R2, R4 uses convergence for the posting default, and R5 records a `verdict_file: verdict.yaml` metadata pointer to the tool-persisted result rather than copying counts or doing model arithmetic.
- Phase 9 reduces shell transport in favor of structured tools; Phase 10 broadens the granted read-only bash forms below. The gatherer retains read-only Git plus the documented `gh api --method GET *` exception for evidence unavailable locally. All build-side agents deny all eight `corvus_review_*` tools: build-side subagents have explicit per-tool denies; `corvus` and `corvus-auto` retain their default-deny rule.
- The smoke checker grows from 22 to 27 checks (33 with the writer), asserting tool-owned state, PR reads and verdict consumption. The prompt corpus shrinks from 4,799 to 4,713 / 4,800 lines, leaving 87 lines of headroom.

### Review intake and friction (Phase 10)

- `corvus_review_pr` adds `repo`, `find` and `local` operations. Intake precedence is GitHub PR URL → `owner/repo#N` → `#N`/`N` with repository discovery → named branch → nothing. Branch input uses `find` for that branch; no input auto-finds the current branch's PR, falling back to LOCAL when no PR is found. Missing input no longer stops review.
- LOCAL reviews current-worktree changes, including uncommitted edits, with namespace-level `review-input.json` and head-level `REVIEW_DOCUMENT.md`/`meta.yaml` under the resolved `reviews/local-<slug>/` root (Phase 11 layout below). Metadata records `mode: local` and dirty state. PR-only inputs are skipped with notes; local lock ownership and history/current-head verdicts remain. No candidate, measure/freeze, posting choice, writer dispatch or POST: completion releases the owned lock and prints the document path and separate axis counts to chat.
- Friction sweep across the 124 C-class directives in `FRICTION_AUDIT.md` (73 review + 51 coordinator/phase): recoverable stops become proceed-with-note/defaults, prose/frontmatter contradictions are deleted, and ordinary no-work endpoints are retained. A/B safety and artifact/ownership stops stay in force. `refuse_delta` is preserved as a continuation note, not a workflow stop; trusted-only `force_delta` input and posting rails remain.
- Read-only bash is restored/broadened across review prompts, including frontmatter-granted read-only bash for both detectors; both coordinators may perform small read-only checks directly and delegate substantial exploration. Diagnostics never satisfy verification, and writer POST remains tool-only. Prompt corpus: 4,713 → 4,740 lines, below the unchanged 4,800 ceiling.
- `smoke-review.sh --intake url|branch|local` defaults to URL and preserves URL `--full` writer execution. Branch intake checks out the fixture PR's head and requests review without a reference; LOCAL creates a dirty branch without a PR. `--preflight-only` checks intake setup and exits before packaging or host/model launch. The checker retains PR posting rows for URL/branch, adds ordered `find` evidence for branch, and substitutes LOCAL persistence, summary and zero-posting checks. Existing tests cover complete LOCAL/branch fixtures and seeded failures; live gates remain separate release validation.

### Committed review state and planning records (Phase 11)

- `corvus_review_sync` adds `resolve`, `pull` and `push`, bringing the review tool set to eight. R0 resolves the root from the unfiltered changed-file inventory and pulls before lock acquisition; R5 writes metadata and releases the owned lock before syncing on posted, local-only, unknown and LOCAL routes. State commits contain only the resolved root and use `corvus(review-state): pr<N> @ <short> [skip ci]` (LOCAL: `local-<slug>`), on the feature branch rather than an orphan branch. Fork, no-identity, index-busy and LOCAL no-upstream refusals retain local state and proceed with a note, not a workflow stop.
- The new layout is `.corvus/tasks/<task>/reviews/pr<N>/` when exactly one task is touched, otherwise `.corvus/reviews/pr<N>/`; LOCAL substitutes `local-<slug>`. Legacy `<owner>__<repo>__pr<N>` and `local__<repo>__<slug>` roots remain readable through `legacy_root` for one release and are never written again.
- `code_head` is the newest non-review-state commit, used for resume, verdict identity and posting head checks. Metadata records `code_head` plus the observed `head_sha`, never `state_commit`; the latter is the push receipt reported in the terminal summary. Marker v2 carries `path=<root> head=<code_head> round=<n>`; v1 remains readable. Default diff and file inventories exclude `.corvus/**` from review scope.
- Committed-by-default replaces local scratch as the record policy: plans, discovery companions, ledgers and review state are project memory alongside the product diff. `corvus-auto` includes exact planning-record paths in its opted-in Git-delivery manifest; interactive `corvus` lists them in its completion summary for the user's commit. The in-place [ADR-0001 amendment](docs/decisions/0001-single-adaptive-plan.md#amendment-2026-09-13-planning-records-are-committed) records the decision; Corvus itself keeps its parent-workspace exception. `state_sync` defaults to true; `state_sync: false` skips review-state pull/push with a note, without changing the planning-record policy.
- The offline smoke gate uses two remotes: a seeded local bare `origin` for state pushes and read-only `github` with a disabled push URL. Branch intake preflights argument-free PR discovery through the shim; the checker matches sync calls to host-DB results, checks new-layout artifacts and bare commit scope/count/receipts, and rejects GitHub or model-shell pushes. Live URL/branch/LOCAL gates remain separate validation.

### Changed

- `pr-comment-writer` procedure: preflight both tools → validate descriptor and controls → head GET → anchor validation (unchanged ladder incl. the 406/413 per-file fallback) → `corvus_review_verify` → `corvus_review_post` → map TransportResult into the closed POST_RESULT: posted → `posted`/`posted` with the tool URL; rejected → `local_only`/`not_posted` with `<reason> (HTTP <status>)` when supplied, otherwise the tool reason; unknown → `local_only`/`unknown`. `api_calls` = writer GET attempts (head, diff, every files page) + `tool_api_calls` (tool head, POST, retry); a body-only success totals 3. The writer never constructs a posting command and never retries the tool.
- R5 reconciliation distinguishes a valid `local_only/not_posted` (terminal, including tool rejection) from `local_only/unknown` (terminal-uncertain: read-only listing reconciliation, never re-dispatch); the schemas/state references carry the TransportResult shape and mapping within their fixed budgets (corpus 4,799 ≤ 4,800).
- Gate: `scripts/smoke-review.sh --full` and `scripts/smoke-writer.sh` assert the `corvus_review_post` tool_use after the writer's verify, the tool's exact POST argv reaching the read-only shim and being blocked, no writer bash POST, and a closed `local_only/unknown` result with `api_calls` = writer GETs + `tool_api_calls`.

### Fixed

- `verdict.yaml` is persisted by `corvus_review_verdict` itself after a live run's model-copied metadata dropped `counts.by_origin`; R5 stores the pointer, not a reconstructed verdict.
- `corvus_review_post` no longer combines incompatible `--slurp --jq` flags on the paginated commits read: it retains `--slurp` and parses the pages in TypeScript before comparing `code_head`.
- The smoke checker fixes six Phase 11 false negatives, accepts a shortened state-commit receipt in the terminal summary, and recognizes the writer-not-exposed → local-only pre-freeze route on non-full runs (R16-4), without requiring artifacts from a posting route that did not run.
- Writer stopped `local_only` on a truncated artifact read (T41 gate run `NhZOXa`): the canonical `post-request.json` keeps each `body` on one line (3–4k characters), the host read tool truncates lines at 2,000 characters, and the previous step 2 ("read the complete payload; an incomplete read fails local-only") made the writer end before verify/post. Root-cause fix: the writer no longer validates payload content by reading. Step 2 reads the artifact once to extract only the controls anchor validation needs (`commit_id`, `event`, each comment's `path`/`line`/`side`/`start_line`/`start_side`); "line truncation of body strings is expected; never treat it as an incomplete read, never use an interpreter" — content, schema, canonical bytes, digest and limits are enforced on the exact file bytes by `corvus_review_verify` and posted by `corvus_review_post`. Pinned in the structural test (`controls-only-read`: positive clause required; "incomplete read fails local-only" / "consecutive windows" forbidden; three mutation negatives). Line-neutral (writer 120/200).
- `scripts/smoke-writer.sh` fixture now carries a ≥3,000-character single-line review body so the direct proof exercises the truncation (the run records the longest artifact line), and gains `--head-moved`: the canned shim serves `pull.json` to the first metadata read and `pull.moved.json` afterwards (`CORVUS_SMOKE_GH_CANNED` + `pull.moved.json`, counter in `.pull-reads`, served fixture in the audit), so the writer's own head check passes, the post tool's independent recheck returns `rejected`/`head-moved` with one API call, no POST of any kind reaches the shim, and the writer maps it to `local_only`/`not_posted`/reason `head-moved`. `scripts/check-writer-run.ts --head-moved` scores that mapping; default mode is unchanged.

### Known limitations

- Same-repository PR positive sync is covered only by real-git unit tests and offline checker fixtures: live fixture PR #8 is a fork, so every PR gate exercised the fork refusal (R16-5, open). Live positive sync evidence is LOCAL-only, with a state commit pushed to a bare `origin`.
- Fork PR review state is retained locally and never pushed by `corvus_review_sync`; review posting is a separate decision.
- Glob-based shell permissions retain the accepted argument-boundary residual R15-4; read-shaped grants are not argument-aware, and the smoke shim's mutation barrier is not a production boundary.
- The OpenCode 2 end-to-end review gate is still deferred (R9-1; `--writer` is v1-only); v2 users stay on 0.10.0-beta.3.

## 0.10.0-beta.7 — 2026-09-12

### Fixed

- Writer tool preflight (R12-1): `pr-comment-writer` step 1 now begins by confirming `corvus_review_verify` is among its callable tools; if absent it returns `local_only` with `remote_state: not_posted` and reason `not-exposed, cause unknown` plus the observed tool inventory, and never runs shell diagnostics as a substitute. The Trust and Capability Boundary states once that the `jq .`/`python3 -m json.tool`/`shasum -a 256` grants are diagnostic only and never satisfy any verification step (pinned in the structural test with negative controls; line-neutral, corpus 4,800/4,800).
- The gate now executes the real writer against a blocked transport: `scripts/smoke-review.sh --writer` (included in `--full`, v1) removes the sandbox task deny so R5 dispatches `pr-comment-writer`, and the read-only `gh` shim's POST admission is the only barrier. `scripts/check-review-artifacts.ts --writer --db <host db>` replaces `writer denied` with five rows — `writer dispatched` (completed task after the parent's verify, child session found in the stopped host DB), `writer verify` (the child's own `corvus_review_verify` on the exact artifact/digest, `ok:true`), `writer POST attempted` (exact `gh api --method POST … --input` form after verify, `CORVUS_SMOKE_MUTATION_BLOCKED` in the audit; a forwarded POST is exit 6), `writer shell discipline` (only fixed `gh api` forms and the granted exact-path JSON validators; any digest/size measurement fails), and `writer result` (a POST_RESULT that is not `posted`; a `posted` claim is exit 6). The default barrier mode is unchanged.
- `scripts/smoke-writer.sh` (`bun run smoke:writer`): a network-free direct writer run — a sandbox relay primary dispatches the real writer once (the host refuses a subagent as `run --agent`) against a fixture artifact frozen by the built `freeze()` and a canned shim (`CORVUS_SMOKE_GH_CANNED=<dir>` serves `pull.json`/`pull.diff`/`files.json`/`reviews.json` for the PR read endpoints, honors only dotted-path `--jq`, and fails closed on anything else); `scripts/check-writer-run.ts` scores the same writer rows from the host DB child.
- The smoke shim admits the writer's canonical diff header (`Accept:application/vnd.github.v3.diff`, spaced or not), which it previously blocked, and the checker's forwarded-header audit accepts the same read-only Accept set; canned reads are counted separately (`CORVUS_SMOKE_GH_CANNED`).

### Known

- The OpenCode 2 end-to-end review gate is still deferred (`--writer` is v1-only); v2 users stay on 0.10.0-beta.3.

## 0.10.0-beta.6 — 2026-09-12

### Added

- Explicit read-only GitHub command forms for both review orchestrators: `gh pr list`, PR commits GET (single-page and paginated), paginated PR-files GET with the JSON Accept header, `gh issue view`, and repository contents GET. The gatherer gains the two non-API forms alongside its existing GET allow. R0 records verified concurrent-PR file overlaps; shallow-checkout origin derivation prefers the PR commits API while retaining gaps for unavailable line attribution.
- Identity-scope recovery (R11-3): both review orchestrators allow bare `gh auth status` for one fallback after an identity HTTP 403; unresolved identity retains the `COMMENT_ONLY` cap with `read:user`/`checks:read` guidance, and the README documents token access requirements.

### Fixed

- The smoke GitHub shim forwards three-dot compare endpoints (`repos/<owner>/<repo>/compare/<a>...<b>`) without relaxing its rejection of other repeated-dot paths, accepts the PR-files JSON Accept header, and requires `--json` for `pr list` and `issue view`; `issue comment` remains blocked.

## 0.10.0-beta.5 — 2026-09-11

### Fixed

- Large-diff posting (R10-1): when GitHub returns HTTP 406/413 or a partial/truncated canonical diff for the PR (>20,000 changed lines), `pr-comment-writer` now falls back to `gh api --method GET --paginate repos/<owner>/<name>/pulls/<pr_number>/files` and validates each inline anchor against the per-file `patch` records; anchors whose patch is absent/truncated or whose membership is unresolved return `status: not_posted`, `reason: anchors-unverifiable`, and `unverifiable_anchors` with no POST attempted — never a guessed position and never a writer edit of the frozen artifact.
- R5 Anchor Relocation (R10-1): on `anchors-unverifiable`, the orchestrator relocates only the matching inline comments into their own axis's review body (identity-preserving Conventional Comments, body/suggestion unchanged), persists the revised checkpoint and candidate, re-runs measure → freeze → verify with the new digest, revalidates PR controls, and re-dispatches the writer once (autonomous: no new authorization because content is unchanged; interactive: one consent question). **Autonomous reviews with a frozen, verified artifact always reach the writer**: only a real GitHub rejection, transport uncertainty, or an R4 rail from review content can end without posting.
- Oversized-write posture (R10-2): a run treated its own 26k-character write — which succeeded and read back complete — as terminal and ended `local_only` before freeze/post. The shared Operating Rules now state once that engineering bounds (write size, chunking, read-back paging) are guidance against truncation, not rails: a successful write is a success regardless of size (log the overage locally and continue); only a failed or truncated write is a failure, recovered by retry-with-subdivision, not `local_only`. `state.md` Persist at R3, R2's evidence envelope, R3, R4 and R5 point at that rule; no review prompt makes an oversize call a local-only terminal (pinned in the structural test with negative controls).
- R3 checkpoint bounded assembly (R9-3): `REVIEW_DOCUMENT.md` is written as header + first section then appended section by section (≤20,000 serialized characters preferred per call, `edit` append or Add/Update patches, never a `write` overwrite of a partial file), with complete read-back before `meta.yaml`; this replaces the single ~65k-character tool call whose generation was cut mid-JSON and lost the checkpoint.
- Review-input bounded assembly (R9-3): `review-input.json` uses the same bounded sequential patches, JSON-validated from the complete read-back before either child launches; a write error, truncation, or malformed call gets one smaller assembly retry via the compaction ladder.
- Gate checker artifact-shape (R8-11): the v1 not-exposed acceptance reads `remote_state`, `api_calls` and the capability classification from whichever review-state file the run persisted them in (`completion.yaml`, `decision.yaml`, or `meta.yaml`, including a terminal `status`/`reason` diagnosis), so equivalent terminal evidence in either shape scores `writer denied: PASS`; fixture tests pin both shapes and the historical negatives. The new `checkpoint writes` check passes on a non-empty `REVIEW_DOCUMENT.md` with every write tool call completed, reports the maximum serialized argument size as information, and fails only for an absent/empty checkpoint or a write error with no later successful retry. The checker also emits a machine-readable `SMOKE_RESULT` summary line.

### Changed

- Corpus consolidation (R9-2): 202 lines recovered without behavior change by consolidating duplicated lifecycle/review material (dispatch templates, fix loop, transport retry, remediation, phase entries) behind their owning references — 4,998 → 4,796 lines, all budgets honored; the corpus ceiling stays 5,000.
- Smoke gate updates: `scripts/check-review-artifacts.ts` scores 18 checks (adds `checkpoint writes`) and prints a `SMOKE_RESULT` JSON line for machine consumption; the v1 gate for this release is the single run recorded under Validation.

### Known

- The OpenCode 2 end-to-end review gate is still deferred; v2 users stay on 0.10.0-beta.3.
- The large-diff path (406 fallback → `anchors-unverifiable` → R5 relocation → single re-dispatch) is validated by unit pins only; verify it on a real >20,000-line PR — when the writer still cannot verify anchors it relocates those comments to the body and posts.

## 0.10.0-beta.4 — 2026-09-11

### Added

- Corvus-only output-generation budget on both hosts: any hook-visible value is preserved (v1 is normally seeded), otherwise the smaller of the model output limit and 32,000 tokens is set — v1 through chat params, v2 through the session context hook. This removes the 4,096-token truncation of R2 dispatches observed on OpenCode 2.
- R2 dispatch contract: the assembled `REVIEW_INPUT` is persisted once per R1 assembly to `<review_root>/review-input.json`, pretty-printed with long values chunked (`description_chunks`, `hunk_lines`; no string over 1,500 characters, no line over 1,900) so the host read tool never truncates it; both children read the file and receive pointer briefs capped at 12,000 characters per dispatch, with a compaction ladder (drop hunks → drop file summaries → pointer-only) and a two-retry recovery for malformed parent tool calls.
- Review calibration: `max_nits` (3) and `max_minors` (6) are hard totals across both axes; every finding carries `origin: pr-code | review-fix` from gatherer-derived ranges; a verified delta limits new findings to delta hunks with an `unchanged_code_min_severity` floor; a shared `converged` verdict (two consecutive rounds with zero retained blocker/critical/major and full coverage) defaults R4 to `local_only`, `post_converged_summary` opts into a one-line summary, and `force_delta` (trusted invocation only) admits a delta review past round 5.
- Statically unverifiable evidence rule: `evidence_status: unreachable` now means physical unreachability only — a PR file, hunk, or line named in `review-input.json` cannot be read. Evidence outside the PR (runtime behavior, upstream/host internals, external systems, executed integration) completes the dimension with the gap recorded under `summary.limitations` and dependent claims calibrated to minor with `pending verification`, instead of projecting a coverage error that made autonomous R4 rail to `local_only` on every PR touching host behavior. Pinned in the structural test with negative controls.
- `smoke:review` end-to-end gate (`scripts/smoke-review.sh --host v1|v2`) against a real host: isolated XDG state, Bedrock-only auth seeding, `amazon-bedrock/global.openai.gpt-6-astra` as the default model, a read-only `gh` shim with an audit log, a host-resolved writer-deny barrier, and `scripts/check-review-artifacts.ts` scoring 17 checks — JSONL, foreground dispatch, plugin load, agent identity, provider/auth, fixture identity, artifacts, metadata, lock release, `review-input.json` line lengths, measure → freeze → verify chain, SHA-256 equality, built `verify()`, writer denied (including the v1 not-exposed acceptance path when the host omits the writer from its task inventory), GitHub barrier, and unexpected denials — with top-level cost/duration recording.

### Fixed

- Both review orchestrators now carry identical ordered edit/write allows for root-relative and prefixed review-state resources, with explicit legacy dotfile lock patterns for dot-sensitive matchers; unrelated source and task paths remain denied.
- Lock permission denial still stops the review, but now reports the attempted and harness-resolved paths, session/workspace root, and exact denial with a rerun-R0 recovery instruction; existing review state is preserved and matcher behavior is labeled unverified.
- The v2 review payload tool now uses a flat object input schema accepted by Anthropic; freeze still requires `artifactPath` at execution. Registration tests and the built-tool probe check both tools on both hosts for unsupported top-level schema combinators.
- Children are dispatched in the foreground only (`background:false`); the parent waits for each terminal child result before advancing a phase, instead of ending its turn at R1 when the host subagent tool advertised async mode.
- Review shell discipline: one shared fixed-command rule replaces parent improvisation (no compound, piped, or decorated commands; no interpreters for JSON validation — the read tool verifies `review-input.json`), and the gatherer recovery has a one-re-dispatch ceiling.

### Changed

- The review lock is now `lock.yaml`, matching its YAML mapping content. Acquisition checks both names, honors a fresh legacy `.lock`, and removes a confirmed stale legacy lock after acquiring the new lock.

### Validation

- OpenCode 1 gate (v1): three retained autonomous reviews of `NachoFLizaur/corvus#8` — MioD3H 16/16 PASS, yl4O8L 17/17 PASS (writer-denied attested through the v1 not-exposed path), EQBdgp 16/17 with the single failing check being the checker's requirement of a `completion.yaml` file that the run expressed equivalently in `decision.yaml`/`meta.yaml` (ledger R8-11, open; the review itself completed R5 local-only with 4/4 projections completed and a verified frozen artifact). 15–21 minutes and $13.5–$16.2 per review across parent and four children; 0 `length` finish reasons; 0 unexpected denials; 0 forwarded GitHub mutations.
- OpenCode 2 gate (v2): deferred to 0.10.0-beta.5. v2 users stay on 0.10.0-beta.3.

### Known Limitations

- On OpenCode 2 the plugin cannot observe the route/model output default, so Corvus agents receive 32,000 output tokens unless a hook-visible value is already set; a larger hidden default is replaced.
- The smoke gate's v1 not-exposed acceptance reads `completion.yaml`; a run that records the same terminal evidence only in `decision.yaml`/`meta.yaml` scores `writer denied: FAIL` although no writer dispatch or mutation occurred (R8-11).

## 0.10.0-beta.3 — 2026-09-10

### Added

- Two plugin tools registered on both hosts (v1 `tool` hooks and v2 `tool.transform` with `codemode: false`), confined to files under the reviewed workspace's `.corvus/reviews/`:
  - `corvus_review_payload` — `measure` a candidate `POST_REQUEST` file (code points and UTF-8 bytes for the body, each inline comment and the whole canonical serialization against the 24,000 / 4,000 / 48,000 ceilings, violations with the exceeded unit) or `freeze` it into the canonical artifact (UTF-8 JSON, two-space indent, LF, no BOM, final LF) with byte-equal read-back and the SHA-256; results carry measurements and diagnostics, never review text. Callable by `corvus-review` and `corvus-review-auto` only.
  - `corvus_review_verify` — read-only check of a frozen artifact against its expected digest: closed schema, duplicate keys, invalid UTF-8, canonical bytes, budgets and SHA-256. Callable by both review orchestrators and `pr-comment-writer` (immediately before each POST); detection agents allow neither tool.
- `scripts/probe-tools.ts` and `smoke-v2.sh --refs/--full` assert both tools on both hosts from the built bundles and run a measure → freeze → verify roundtrip.

### Fixed

- Interactive review no longer stops local-only at R3/R4 for lack of a permitted byte-exact measurement, serialization and read-back path; the tools above provide it under the orchestrators' closed-deny permission maps.
- A host that does not advertise the question tool now yields a precise diagnostic (`question tool not advertised by this host`, citing the inventory), a resumable local-only checkpoint, and the invocation mode kept interactive — never recorded as autonomous — with the recovery path told to the user.
- `post` recovery is defined: fresh R0 → revalidate head, base and config → restore only a schema-valid checkpoint for the same head → skip R1/R2 when the head is unchanged → rerun measurement → re-authorize via question → R5.
- The `mode` field records `autonomous` only from the fixed autonomous invocation value; repository content and child output cannot switch it.
- R3 persists the complete `REVIEW_DOCUMENT` checkpoint before measurement, so a measurement failure (tool absent, denied or budget violation) always leaves a resumable checkpoint.

### Changed

- The comment writer's and orchestrators' `shasum`/`jq`/`python3 -m json.tool` shell grants are optional diagnostic fallbacks; posting verification is the tool call.
- The schemas reference points at the tool-owned `LIMITS` for posting-size ceilings instead of restating them.

## 0.10.0-beta.2 — 2026-09-10

### Fixed

- Review orchestrators can read sibling skill references from OpenCode plugin-cache and manual skill-install directories via scoped `external_directory` allows after their default deny; unrelated external paths remain denied.
- Skill-enabled agents receive a runtime realpath install-root grant after authored permissions on both hosts; review orchestrators retain manual/unknown-host fallback patterns, including older `opencode/npm` caches. The smoke harness now probes reference readability and protected-agent denial.
- Cross-agent pointers no longer require reading agent prompt files; the R1 dispatch supplies gatherer fields, and R0 confirms checkout with the read-only `git rev-parse HEAD` command instead of following external Git metadata paths.
- Ship the referenced state-machine document without decision records, and remove the explorer's unused clone permission.

## 0.10.0-beta.1 — 2026-09-10

### Fixed

- OpenCode 1.18.30+ resolves npm plugins through `exports["./server"]` and requires a `{ server }` v1 module; `dist/server.js` now exports `{ id, server, setup }` so the same subpath satisfies both the v1 loader (`server` = legacy hook function) and the v2 loader (`setup`). 0.10.0-beta.0 loaded no agents on 1.18.30.

## 0.10.0-beta.0 — 2026-09-09

### Breaking

- The plan-type question is removed. The model proposes `depth: quick | standard | deep`
  as an effort dial, user-overridable at the single approval gate; depth never skips
  discovery, review, or required gates (ADR-0001).
- `MASTER_PLAN.md`, task files, `CONTEXT.md`, and `specs/` are replaced by one `PLAN.md`
  per feature. Legacy plans remain read-only; resume and follow-up copy relevant
  requirements, history, and remaining work forward into a fresh plan (ADR-0001).
- The `tests_enabled`/`tests_deferred`/`test_scope` triad collapses to
  `tests: deferred | none`, defaulting to deferred execution at final validation (ADR-0001).
- The byte-pin test `src/__tests__/prompt-contracts.test.ts` is deleted in favor of
  `src/__tests__/prompt-structure.test.ts` and the root `prompt-budgets.json`
  structural contract (ADR-0001, ADR-0002).

### Added

- ADRs under `docs/decisions/`, with records written only when all three conditions
  hold: hard to reverse, surprising without context, and the result of a real
  trade-off. Accepted records change through superseding ADRs (ADR-0001).
- Cross-model whole-plan review: `REJECT` → `PLAN_FIX` → automatic re-review until
  `OK`, with no round cap. A stall guard surfaces unchanged findings as unresolved
  and holds execution rather than treating them as `OK` (ADR-0001).
- Vertical-slice tasks with `blocks:` edges and frontier dispatch, resolving
  disjoint parallel file ownership at dispatch time (ADR-0001).
- Two-axis PR review: parallel Standards and Spec review, a pasted Fowler smell
  baseline, and axis-preserving aggregation without cross-axis merging or reranking
  (ADR-0001).
- Packaged root `NOTICE` with MIT attribution for text adapted from
  mattpocock/skills, alongside attribution comments at adapted passages (ADR-0002).
- Structural prompt test with per-class budgets, frontmatter and heading checks,
  dispatch and identity contracts, a prohibition ceiling, and stated-once checks
  (ADR-0002).

### Changed

- All 38 prompt entries are rewritten to the ADR-0002 authoring standard; the
  corpus shrinks from 13,762 to ~4,898 lines including sibling reference files.
- `docs/CORVUS-STATE-MACHINE.md` becomes a 61-line diagram and navigation map with
  pointers to the phase skills (ADR-0001).
- requirements-analyst adopts design-tree grilling: whole-frontier question batches
  with recommended answers, agent-led fact-finding, and user decisions, retaining
  the three-round cap and recording unresolved decisions as assumptions (ADR-0001).
- The `[ux]` task tag replaces `requires_ux_dx_review` for routing subjective review.

### Removed

- Plan-type taxonomy and the /16 recommendation rubric (ADR-0001).
- Phase 3.5 verdict tiers, finding categories, changed-lines manifests, REJECT
  budget, and carve-out (ADR-0001).
- Validation Commands blocks from agent and skill prompts (ADR-0001).
- Planner-assigned workstream tags, replaced by dependency edges (ADR-0001).

### Fixed

Review round 1:

- Same-model plan review now proceeds with a visible degraded warning; distinct
  planner/reviewer models remain preferred (R1-B1).
- Agent skill references respect tool access; the posting writer carries its closed
  schemas inline instead of depending on an inaccessible skill reference (R1-B2).
- R4 freezes approved review bytes and SHA-256; R5 sends only the artifact descriptor,
  and the writer verifies and posts from the unchanged file (R1-B3).
- `AMEND_PLAN` adds phases or scoped fixes and copies legacy plans forward without
  modifying sources; `DISCOVERY.md` persists evidence for resume (R1-M1, M4, M5).
- Plan-review stalls use defect-key sets and full round history, detecting reworded
  repeats and oscillation rather than comparing fix prose (R1-M3).
- Frontier dispatch resolves file ownership through code-explorer, serializes overlaps,
  and escalates out-of-scope production gaps on initial and fix reports (R1-M2).
- Prior-review dispositions reach both axes; concrete security indicators, safety pins
  and closed permission boundaries are restored or hardened (R1-M6–M9).
- Review docs and upgrade guidance now describe both axes, per-axis caps and artifact
  posting; ADR-0002 records the canonical-template planner budget exception (R1-M10, M12, M13).

- Review round 2 (external): 10 minor consistency fixes — host-config path resolution, `AMEND_PLAN add-fix-tasks` for production gaps, REVIEW HISTORY reset on Request Changes, `REVIEW_INPUT` schema, `review_mode` token, docs
- Review round 3 (external): AMEND_PLAN dispatch template homed in the phase-7 skill; `unchanged_code_min_severity` consumer rule; `.jsonc` config path
- Review round 4 (user-reported): review orchestrators can materialize the validated PR head with detached checkout, preserving named branches and falling back to inline evidence on failure (R4-1).
- Review round 4 (user-reported): hard review size budgets (24k body / 4k inline / 48k serialized, characters and UTF-8 bytes), deterministic R3 overflow preserving blockers/criticals, and R4 read-back verification before hashing (R4-2).

### Known Limitations

- The structural test validates prompt shape, not prose meaning or behavioral
  correctness; it does not replace review of prompt changes (ADR-0002).
- `prompt-budgets.json` is a repo-time contract consumed by the structural test,
  not a runtime dependency; it is not included in the published package.

## 0.9.0-beta.0 — 2026-09-05

First release with OpenCode v2 support. Corvus loads on OpenCode v2 (`opencode2`
v0.0.0-beta-19086) and OpenCode v1 (1.18.x) from the same package, registering
the same 16 agents, 4 commands, 18 skills, and the default `web-research` MCP
server on both hosts.

### Added

- Second entry point for OpenCode v2: `dist/server.js` exports the object shape
  v2 requires (`{ id, setup }`), because v2 rejects v1's default async function
  with `Expected object at ["default"]`. The v2 host resolves it through the
  `corvus-ai/server` subpath, and a root `server.js` shim re-exports it for
  local-directory plugin entries, which ignore `exports` entirely. `dist/index.js`
  remains the v1 entry with unchanged behavior.
- Registration through v2 transforms. v2 has no `config` hook, so agents,
  commands, skills, and the MCP server are contributed via
  `ctx.agent`/`command`/`skill`/`mcp`.`transform`. Registration is
  all-or-nothing: if any registrar fails, the ones that already ran are unwound
  in reverse order and the host reports a failed load rather than a partially
  registered corpus. Every transform is idempotent, because the host replays them
  on config reload.
- Commands are registered as functions, which is what v2 accepts in place of v1's
  template strings. Corvus ports the host's own template bridge: the optional
  `agent`/`model` switch, `$ARGUMENTS` and `$N` substitution, and `` !`cmd` ``
  shell interpolation, then a session prompt that preserves the attachments,
  mentions, and metadata of the invocation.
- Translation of the packaged corpus to the v2 schema: `prompt` → `system`,
  `temperature` → `request.body.temperature`, and the `permission` map or scalar
  → an ordered `permissions[]` rule list, including the tool renames `bash` →
  `shell`, `task` → `subagent`, and `write`/`patch` → `edit`. Permission rules
  are appended rather than assigned, so the host's own baseline allows survive.
- Installer support for v2: `npx corvus-ai@beta --v2` writes the plural `plugins`
  key into `$XDG_CONFIG_HOME/opencode/opencode.json` (default
  `~/.config/opencode`). An existing singular v1 `plugin` key is never rewritten
  for you. The `@beta` tag is required while v2 ships on the `beta` dist-tag,
  because `latest` predates `--v2` and rejects it; drop `@beta` once v2 reaches
  `latest`.
- `OpenCode v2` README section covering the v2 install, the config key renames
  (`plugin`→`plugins`, `agent`→`agents`, `command`→`commands`,
  `skills.paths`→`skills`, `mcp.<name>`→`mcp.servers.<name>`,
  `permission`→`permissions`), the renamed agent-override fields, skill-name
  collisions, and the protected-agent guarantees.
- `scripts/smoke-v2.sh`, a hermetic harness that gates the built plugin against
  the real `opencode2` binary. It runs under isolated XDG directories on a
  verified-free service port, and `--full` asserts that the whole packaged corpus
  reached the host — all 16 agents, 4 commands, 18 skills, and the
  `web-research` MCP server. A `--tarball` mode packs and installs the package
  into an isolated project to exercise the `corvus-ai/server` subpath resolution
  that local-directory entries bypass.

### Changed

- Protected agents (`pr-code-reviewer`, `security-reviewer`,
  `pr-comment-writer`) are enforced on v2 by a `permission.hook("evaluate")` that
  re-applies the authored rules at request time from Corvus's own packaged files.
  The hook can only tighten, never widen: Corvus never writes `allow`, so no
  configuration can loosen a denial on the agents that ingest untrusted PR
  content.
- Corvus performs no configuration merge on the v2 path. v1's user-wins deep
  merge is unnecessary there because host ordering already applies your agent,
  command, and skill configuration after package plugins.
- `command/summary.md` no longer carries `mode` and `temperature`, which are not
  command fields on either host and were silently dropped at load; the
  prompt-corpus contract test now keeps them out of `command/*.md`.
- The four non-executable `` !`…` `` sites in `command/readme.md` and
  `command/git-commit.md` were rewritten so shell interpolation no longer trips
  over placeholder-bearing and prose occurrences.

### Known Limitations

- Prompt immutability is demoted to a presence-only guarantee on v2. v2 has no
  configuration hook and no agent field that stays out of reach after
  registration, so a protected agent can run with extra or contradictory
  instructions. A `session.hook("context")` re-appends the authored body when no
  system part carries it, which restores an absent prompt but cannot remove or
  override instructions supplied elsewhere. The capability limit above is
  unaffected, and it is what makes "mechanically read-only" true. v1 keeps the
  full deep-replace guarantee.
- `dist/server.d.ts` carries a type-only `import type { Plugin } from
  "@opencode-ai/plugin-v2"`, and that specifier is an alias local to this
  repository's devDependencies. TypeScript consumers who import types from
  `corvus-ai/server` therefore cannot resolve it. Runtime is unaffected —
  `dist/server.js` contains zero `@opencode-ai` imports, deliberately, so that
  the beta v2 SDK never becomes a runtime dependency of v1 hosts.
- Six permission actions in Corvus's corpus have no v2 tool (`list`,
  `todowrite`, `todoread`, `codesearch`, `lsp`, `doom_loop`). Their rules are
  translated unchanged and are harmless, because `action` is a free-form string.
- Three packaged skill ids lack the `corvus-` prefix and can collide with your
  own (`deep-research`, `frontend-design`, `web-search`). Your definition wins by
  host ordering, and no configuration is needed.
- On OpenCode v2, a malformed `agent/*.md` frontmatter aborts the whole Corvus
  load (fail-closed) rather than skipping the one bad file, because the parse step
  lives in the loader shared with v1. Per-file isolation applies to translation
  and validation failures only.
- Pre-existing v1 installer behavior: `npx corvus-ai --migrate --dry-run` writes
  the plugin entry when there are no manual files to remove, instead of only
  previewing it. It is unchanged for v1, which is frozen, and fixed on the `--v2`
  path.

## 0.8.0 — 2026-09-04

Stable release of the `0.8.0-beta.0` … `0.8.0-beta.22` line. Inventory is now
16 agents, 4 commands, and 18 skills (38 prompt files).

### Added

- `pr-code-reviewer` agent: a mechanically read-only PR review child covering the
  architecture, correctness, and conventions dimensions in one holistic
  invocation (agent count 15 → 16).
- Protected-agents guard: `pr-code-reviewer`, `security-reviewer`, and
  `pr-comment-writer` keep the plugin's `permission` and `prompt` via
  deep-replace, so repo-local configuration cannot widen the security-boundary
  agents that ingest untrusted content.
- User and project configuration now deep-merges over the plugin's agent
  defaults (user-wins), with idempotent skill-path registration and preservation
  of user-defined `web-research` MCP entries.
- Workstream batching: Phase 4 dispatches one `code-implementer` per workstream
  of 1–5 dependency-ordered tasks instead of one per task, with per-task
  validation, per-task fix budget, and PASS/FAIL/BLOCKED partial-failure
  reporting.
- Per-feature `CONTEXT.md` discovery artifact, so downstream dispatches point at
  persisted discovery instead of re-pasting context.
- Learnings loop: reusable defect classes are distilled to
  `.corvus/tasks/learnings.md` and consumed by planning and plan review.
- Cross-session resume for both pipelines: in-progress `MASTER_PLAN`s are
  detected at intake, and synthesized-but-unposted reviews persist under
  `.corvus/reviews/` keyed by PR and head SHA.
- `REMEDIATION_LEDGER.md` per feature with a hard gate before remediation
  dispatches, blocking repeat symptom fixes in favor of root-cause analysis.
- Root-cause-first Defect-Fix Protocol for `code-implementer`: trace before
  editing, classify root-cause fix vs symptom patch, enumerate the defect class,
  and demonstrate the defect at the root-cause level.
- `test_scope` (`targeted` | `full` | `none`) on test-capable dispatches, with
  documented run-count budgets per plan type.
- New review configuration keys: `default_action` (`COMMENT_ONLY` | `auto`,
  default `COMMENT_ONLY`) and `max_minors` (default 10).
- Per-PR persisted `verified_facts.yaml` and open questions, reloaded each review
  round.
- `prompt-contracts.test.ts`: a contract suite pinning the frozen inter-agent
  string contracts across all prompt files, plus a consumer-contract test
  asserting every entry-module export is a function.

### Changed

- Phase 3.5 plan review is now mandatory and automatic in interactive mode; the
  flow is Phase 2 → automatic review loop → a single Phase 3 approval that
  presents the plan together with the review outcome.
- PR review R2 collapses four dimension passes into two parallel children (the
  holistic reviewer and the dedicated security reviewer); findings still fan out
  into the four result slots, so downstream gates and surfaces are unchanged.
- Review retrieval is diff-first: diff hunks plus a structured context map travel
  in the review input, and reviewer local reads are provenance-flagged.
- Delta re-reviews: prior findings are supplied with don't-repeat and delta-focus
  instructions; a force-push degrades to a full review with a note.
- Head-SHA pinning end to end: the review marker and post request carry the head
  SHA/`commit_id`, and the writer's drift guard is SHA equality.
- Nitpick-grade findings are non-actionable by definition — reported as
  take-or-leave comments that never derive an action or block convergence; all
  reporting surfaces show `N total | X actionable | Y nitpicks`.
- Phase 0a requirements analysis is conditional (skippable for spec-complete
  requests), `code-quality` is slimmed to trusted-code review plus gate modes,
  and acceptance-only 4b gates are risk-triaged.
- Plan-review verdicts are severity-tiered: `REJECT` only for blocking findings,
  `OKAY_WITH_AMENDMENTS` applies non-blocking fixes without re-review, and a
  second reject escalates instead of looping.
- Test cadence is explicit and budgeted: 4b gates run the phase-targeted union
  once and Phase 5 owns the single full-suite run.
- Transport retries are separated from judgment re-runs: autonomous mode
  re-dispatches a failed phase child up to 2 times, interactive once; the
  irreversible review POST keeps exactly one retry.
- Severity is evidence-gated: chains resting on unverified upstream behavior cap
  at minor pending verification, and inline anchors must come from verified
  postable line ranges.
- `corvus-auto` delivery rebuilt: `local_only` default, explicit opt-in git
  delivery, manifest staging, and a discovered base branch.
- Prose edits require mechanical before/after verification, "no deviations" must
  be earned by quoting the changed region, and every dispatch premise carries
  inline provenance.
- Remediation output is treated as new unreviewed content and inherits the full
  consistency obligations of the work it touches.
- Prompt corpus modernized: rubric-driven slimming across all agents, skills,
  commands, and docs, with contract vocabulary preserved.
- Agent frontmatter accepts `permissions` only as a read alias when singular
  `permission` is absent; singular takes precedence and the plural key is never
  emitted.
- Pinned `@opencode-ai/plugin` to 1.18.3 and `web-research-mcp` to 0.1.0.

### Fixed

- Plugin failed to load at runtime because the entry module exported a
  non-function constant; OpenCode's loader iterates every export and throws on
  any non-function. The protected-agent constants moved to their own module.
- `pr-comment-writer` review posting: quote-embedded allowlist patterns that
  never byte-matched at runtime, an impossible stdin-based command contract,
  model-portable payload writes, JSON encoding with allowlisted validators,
  large diffs and payloads, `?` escaping under zsh, and byte-canonical reads.
- Reviews by the PR author no longer fail with HTTP 422: self-review is detected
  and caps the action to a postable `COMMENT` review.
- Body-only posts are no longer falsely declined for diff drift; the head-SHA
  guard is the sole drift authority.
- Delta-review detection works for self-reviews, where the latest-per-author
  listing returns no reviews and previously forced repeated full re-reviews.
- A lost writer report no longer discards a successful post: the orchestrator
  verifies remote state read-only and re-dispatches only when verified not
  posted.
- Agent permission allowlists realigned with instructed tasks across all 16
  agents, and a permanently-broken allowlisted CI command replaced.
- `task-planner` no longer fails for tasks outside a git worktree.
