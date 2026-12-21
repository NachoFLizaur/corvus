---
id: ADR-0011
status: proposed
date: 2026-12-19
scope:
  - src/server.ts
  - src/fixed-denies.ts
  - src/protected-agents.ts
  - src/v2/*.ts
  - package.json
  - bin/cli.mjs
  - scripts/probe-tools.ts
  - scripts/smoke-v2.sh
  - src/__tests__/build.test.ts
  - src/__tests__/server-setup.test.ts
  - src/__tests__/prompt-structure.test.ts
  - src/__tests__/cli-v2.test.ts
  - README.md
  - AGENTS.md
  - CHANGELOG.md
supersedes: "ADR-0001 (v1/v2 agent-name parity clause, structural contract only)" # Partially supersedes ADR-0001 (v1/v2 agent-name parity clause, structural contract only)
---

# ADR-0011: Corvus Supports OpenCode 2 Only

Partially supersedes ADR-0001 (v1/v2 agent-name parity clause, structural contract only).
The rest of ADR-0001's structural contract is unchanged.

## Context and Problem

Corvus 0.11.2 shipped two runtimes in one package. `dist/index.js` was the OpenCode 1
function entry, built from a module importing its SDK and `zod` and keeping zod-typed
copies of all eight review tools ([index.ts at v0.11.2](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/src/index.ts#L153-L330);
SDK imports at [L3–L4](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/src/index.ts#L3-L4)).
`dist/server.js` exported `{ id, server, setup }`, where `server` re-imported the OpenCode 1
entry and `setup` served OpenCode 2 ([server.ts at v0.11.2](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/src/server.ts#L64-L94)).
The package root resolved to the OpenCode 1 entry and listed its SDK as an optional peer
([package.json at v0.11.2](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/package.json#L6-L21),
[peer and development dependencies](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/package.json#L58-L71)).
Separate host registrations and protection mechanisms required parity tests, and ADR-0001
made v1/v2 agent-name parity part of the retained structural contract
(`docs/decisions/0001-single-adaptive-plan.md`, Decision).

The 0.11.2 installer wrote the moving spec `corvus-ai@latest` for OpenCode 1 and pinned its own
version for OpenCode 2 ([cli.mjs at v0.11.2](https://github.com/NachoFLizaur/corvus/blob/v0.11.2/bin/cli.mjs#L32-L39)),
so an OpenCode 2-only release reaches OpenCode 1 users on their next fresh install or cache refresh.

Host facts that bound the options:

- OpenCode 2 resolves `<package>/server`, then `<package>`
  ([host.ts at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/plugin/src/host.ts#L17-L43)).
- OpenCode 2 still folds the legacy singular `plugin` key into `plugins` and migrates `agent` to
  `agents` ([normalize.ts at v2.0.20](https://github.com/anomalyco/opencode/blob/v2.0.20/packages/core/src/config/normalize.ts#L131-L190)),
  and still translates legacy agent frontmatter for manual installs
  ([v2 migration guide](https://opencode.ai/v2/docs/migrate-v1)).
- OpenCode 1 resolves `exports["./server"]`, then `main`
  ([shared.ts at v1.18.30](https://github.com/anomalyco/opencode/blob/v1.18.30/packages/opencode/src/plugin/shared.ts#L71-L114)).
- OpenCode 2.0.20, 2.0.32 and 2.6.5 load the packed plugin from an
  npm-spec install with 18 agents, 4 commands, 19 skills, 8 review tools and 1 MCP server.
  Local-directory installs also load on all three; 2.0.20 and 2.0.32 need the root
  `server.js` shim, while 2.6.5 also loads without it. Tool and reference probes passed
  on all three. These are load-level checks, not model-driven review runs.
- OpenCode 1.18.33 and 1.19.6 skip an npm-spec install with the published error
  "Plugin corvus-ai@0.12.0 skipped: Plugin requires opencode >=2.0.20 but running <version>"
  and keep starting. File/local-path specs fail with a log-only load error (seen on 1.14.17, 1.18.33 and 1.19.6), and OpenCode 1.3.0 reports a raw load error.
  The 1.14.17 npm-spec path was not tested. The OpenCode 2 hosts above ignore `engines`.
- OpenCode 1.18.15 and older reject a config containing the plural `plugins` key;
  1.18.16 and later 1.x ignore it (boundary tested on 1.18.15 and 1.18.16, plus ten older
  and four newer 1.x releases). Rejection is a configuration error naming `plugins`
  as an unrecognized key; its punctuation differs by version.
- OpenCode 2 keeps the first Corvus entry it loads: global config before project config,
  and within one file legacy `plugin` before `plugins`; later different specs fail with
  "Duplicate plugin ID: corvus" in plugin state (`opencode api GET /api/plugin`).
  Same-file checks on 2.0.20, 2.0.32 and 2.6.5 kept the legacy entry active even when older;
  cross-file checks on 2.0.20 and 2.6.5 kept a pinned global entry active and failed the
  project legacy entry. Identical specs dedupe within and across files.

## Considered Options

- **Keep both hosts** — rejected because every safety and tool change carries a second,
  differently enforced implementation and an OpenCode 1 SDK dependency. One supported host keeps
  the registration and protection boundaries maintainable.
- **Drop OpenCode 1 but keep a throwing `server` stub for one release** — rejected because the
  stub's message reached only the log file on 1.14.17, 1.18.33 and 1.19.6 and never ran
  on 1.3.0, so it adds a surface without informing users.
- **Drop OpenCode 1 and announce it through `engines.opencode`** — chosen because the tested
  OpenCode 1 hosts that check the field show a readable skip message for npm installs.
- **Raise the documented floor to a newer OpenCode 2** — rejected because 2.0.20 loads
  the package with its full corpus.
- **Expand the installer to project-local config** — rejected because it
  widens installer behaviour beyond the host removal.
- **Use a moving dist-tag for legacy guidance** — rejected because an exact version pin
  stays accurate independently of later tag changes.
- **Remove or rewrite the legacy Corvus entry** — rejected because the global config may
  still serve OpenCode 1, where that entry is the only working pin, and the installer
  cannot tell which host reads the file.
- **Keep binary-name host detection** — rejected because binary names do not establish
  host versions: OpenCode 2 also installs an `opencode` binary.

## Decision

- `dist/server.js` is the only runtime entry, and the package root and `./server` both
  resolve to it, because OpenCode 2 tries `<package>/server` before `<package>` and either spec
  must load the same object. Its default export is `{ id: "corvus", setup }`, satisfying
  `Plugin.Plugin` (`src/server.ts`), because OpenCode 2 needs no OpenCode 1 `server` handler or rejection stub.
- The bundle keeps zero runtime `@opencode/`, `@opencode-ai/` or `zod` references, because
  the OpenCode 2 SDK stays a development-only, type-only dependency and is not installed with the package.
  Published entry declarations are self-contained for the same reason.
- Keep the root `server.js` shim in the published files, because OpenCode 2.0.20 and 2.0.32 do not
  load a local-directory install without it.
- Declare `"engines": { "opencode": ">=2.0.20" }` with no upper bound, because the tested
  OpenCode 1 hosts that enforce it explain the skip for npm installs. Qualify that guidance
  because file/local-path specs fail with a log-only load error and OpenCode 1.3.0 reports a raw load error.
- Keep OpenCode 2.0.20 as the documented floor, because it was validated for this package
  shape. Keep `@opencode/plugin@2.0.20` as a development dependency for types
  (`package.json`), because it supplies the supported API without a runtime dependency.
  State the floor, SDK version and tested hosts separately, because support, type checking
  and observed loading are different claims.
- The installer targets the global OpenCode 2 `plugins` key, pinned to its own version,
  because installation should have one predictable target and match the running installer.
  `--v2` stays as a deprecated no-op and `--global` stays a no-op, because existing
  instructions and scripts pass them.
- The installer never edits the legacy singular `plugin` key, because the same file may
  still serve OpenCode 1. It warns when the config file it writes holds a legacy Corvus entry,
  because in the same file that entry loads first and a different pinned entry then fails as a
  duplicate plugin ID.
- Install and migration, including dry-runs, explain before writing that they write the
  OpenCode 2 `plugins` key and that OpenCode 1.18.15 and older reject a config containing
  it while later 1.x ignore it (`bin/cli.mjs`), because the shared config can otherwise
  stop an older host from starting. The notice tells OpenCode 1 users to keep
  `corvus-ai@0.11.2` in `plugin` and remove the `plugins` key if the run added it,
  because that restores a config their host can read.
- Uninstall and migrate edit only the `plugins` config key and use
  the global config directory OpenCode reads (`OPENCODE_CONFIG_DIR`, else
  `$XDG_CONFIG_HOME/opencode`) as their global config home, because the legacy key may
  still serve OpenCode 1. Migration validates parsing and the `plugins` array shape
  before removing manual-install files, because a refusal should precede that destructive
  step. Migration also validates the rendered edit and writes the config before deleting
  any manual-install file, restoring set-aside files if the config commit fails,
  because the original config alone cannot establish a safe replacement
  ([ADR-0015](0015-installer-ownership-and-config-editing.md)).
- Keep the authored-frontmatter translation and the `corvus-review v1` review marker,
  because the first is how the corpus is authored and the second is a marker-format
  version, not an OpenCode host version.
- Release this as 0.12.0, a breaking minor in 0.x, because it removes a supported runtime.
  OpenCode 1 users pin `corvus-ai@0.11.2`, because that is the last supported release.
- The structural contract's identity pin checks agent, command and skill names through
  the OpenCode 2 registration only (`src/__tests__/prompt-structure.test.ts`), because no OpenCode 1
  registration remains to compare against.

## Consequences

**Good**: one runtime, one registration path and one set of protections. The package
drops the OpenCode 1 SDK, and contributors stop writing parity code and tests.

**Bad**: OpenCode 1 users on `corvus-ai@latest` get 0.12.0 on their next fresh install or cache
refresh. Only some of them see the engines skip message; others see a raw load error or a
log entry until they pin 0.11.2. `npx corvus-ai` no longer writes project-local config.
Running this installer on a config shared with OpenCode 1.18.15 or older can prevent
that host from starting because it rejects `plugins`; later 1.x ignore the key
and do not load Corvus from it. A legacy `plugin` entry in the same file as a different pin
can keep an older version active; users must remove older Corvus entries themselves and restart.
A project legacy entry does not stop the pinned global entry, but leaves a failed duplicate row until removed.
Programmatic importers of the package root now receive the OpenCode 2 plugin object instead of
the OpenCode 1 function.

**Neutral**: agent, command and skill authoring is unchanged, manual installs behave as
before on OpenCode 2, and documented OpenCode 2 limitations (presence-only protected prompts,
fallback output budget) are neither introduced nor fixed here.
The public `setup` parameter is typed `object`, broader than the host context: it rejects `null` and primitives, so consumers type-check without the SDK but get no typing of the context's members.

## Verification

- `bun run build` cleans earlier output and builds only `src/server.ts` and its declarations.
- After building, `bun test src/__tests__/build.test.ts src/__tests__/server-setup.test.ts`
  checks package metadata, entry shape, SDK isolation and corpus registration.
- `bash scripts/smoke-v2.sh --full --opencode-bin <OpenCode 2 binary>` checks local-directory loading, corpus registration
  and reference/tool contracts on the selected OpenCode 2 host.
  `bash scripts/smoke-v2.sh --tarball` checks packed resolution of `corvus-ai` and
  `corvus-ai/server` without booting a host; it is not npm-spec load evidence.
- `bun test src/__tests__/cli-v2.test.ts` checks the installer notices, pinned global entry,
  legacy-key preservation, unrelated settings and dry-run behaviour.
- `bun test src/__tests__/prompt-structure.test.ts src/__tests__/review-documentation.test.ts`
  checks OpenCode 2 structural identity and the qualified partial supersession, including
  ADR-0001's missing `superseded_by` field.
