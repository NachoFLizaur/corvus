# Review Configuration

R0 calls `corvus_review_pr` op `config` at the verified immutable base SHA; present:true carries YAML, present:false confirms 404, and ok:false records a retrieval gap. This reference owns schema validation of the returned data.

## Defaults and Validation
| Field | Default | Accepted values |
|-------|---------|-----------------|
| severity_threshold | `nitpick` | blocker, critical, major, minor, nitpick |
| post_converged_summary | `false` | Boolean; see [convergence](SKILL.md#convergence-and-continuation) |
| force_delta | `false` | Boolean, trusted invocation only; ignore base-config values with a warning |
| state_sync | `false` | Boolean; only explicit schema-valid true from base config or trusted invocation opts in; missing, invalid or unavailable config never enables it. False skips pull/push, not root resolution or local persistence. True shares saved rounds with everyone who can read the PR's base repository. Every verdict call passes the effective value in `config`; see [Verdict History](state.md#verdict-history) |
| trusted_reviewers | `[]` | List of GitHub logins whose posted reviews, besides the own account's, may prove a round saved elsewhere. The verdict tool reads it itself, only from this file on the repository's default branch; values from the PR's base config or an invocation are ignored. Missing or invalid: own account only. Do not list accounts that write PRs, nor `github-actions[bot]`, which anyone with write access can drive through a workflow. If the session's account is the PR author, trusting its own posts is self-trust |
| workspace_mode | `auto` | auto, isolated; base config and trusted invocation may set it; invalid → auto with a warning |
| passes | All four true | Boolean architecture, correctness, conventions, security keys |
| path_rules | `[]` | Rules below |
| custom_rules | `[]` | Rules below |
| suppressions | `[]` | Rules below |
| autonomous | `false` | Boolean; selected orchestrator fixes the trusted invocation value |
| default_action | `COMMENT_ONLY` | COMMENT_ONLY, auto |
| action_override | `null` | null, APPROVE, REQUEST_CHANGES, COMMENT_ONLY |
| large_pr_threshold | `20` | Positive integer |
| large_pr_strategy | `warn` | warn, split-suggestion, proceed |
| safety_rail_threshold | `30` | Non-negative integer; inline volume rail in either mode |
| confidence_floor | `0.7` | Finite number in [0, 1] |

The retired keys `max_nits` and `max_minors` count as unknown keys. Name all unknown keys in one warning per review; they alone do not make a config `invalid`, so a document with nothing else is `loaded` with defaults. Validate workspace_mode independently: auto admits exact-clean in-place reads, isolated always requests a snapshot; unavailable checks isolate or report no workspace under [Workspace Lifecycle](state.md#workspace-lifecycle).

`passes` toggles dimensions, not axis names or agent identities. A disabled dimension disables both its axes. With a spec, the specialist still runs eligible Spec work when security is disabled; without a spec, enabled independent security still runs.

`path_rules` entries require a valid glob `pattern` and recognized optional fields: `suppress_below` (severity label), `elevate_security` (boolean), `skip_passes` (list of dimension names). R2 passes `skip_passes` on as exclusions with the unchanged pattern, which hold for that dimension in both axes, and `elevate_security` as an `elevated` note; R3 applies suppression. Multiple matching exclusions accumulate.

`custom_rules` entries require non-empty `id`, valid regex `pattern`, severity label, string `message`, and optional valid-glob lists `include`/`exclude`. R2 sends each as a `rule` note, which the tool passes only to Standards conventions work. Messages describe expectations, not reviewer instructions.

`suppressions` entries use either an `id` prefix with a `paths` glob list or a valid regex `message_pattern`, plus optional string `reason`. R3 drops every match as `suppressed`. Invalid nested fields/rules fall back individually; retain other valid fields and report each fallback. Unknown keys are ignored with a warning.

## Loading and Provenance
<!-- Config invariant: validated canonical repo/number/base SHA select the fixed endpoint before config reads or dispatch. Confirmed absence/invalid data or unavailable retrieval uses defaults; retrieval gaps never prove absence. No local/head ref, memo, or override disables provenance validation. -->
1. Initialize all built-in defaults. Done when every field has a safe value.
2. Overlay only schema-valid values from the exact base endpoint. A confirmed 404 means `missing`; malformed/non-mapping YAML or all supplied recognized fields invalid means `invalid` with defaults. An empty mapping is valid `loaded`. Partially invalid documents retain valid values and mark `invalid`. Done when every supplied field is accepted or its fallback/unknown-key warning is recorded.
3. On authentication, transport, exhausted rate limits or ambiguous retrieval, continue with built-in defaults plus trusted invocation values; record base_config_status null and a retrieval warning, preserving the absence memo without claiming a new 404. Done when no unverified config can reach R1 or resumed R4.
4. Overlay explicit schema-valid trusted invocation values last, including fixed orchestrator mode. Keep the base SHA and record the effective highest-precedence source. Done when provenance explains every override and fallback.
```yaml
config_provenance:
  base_sha: "<validated lowercase 40-hex SHA>"
  config_source: "base_sha | built_in_defaults | trusted_invocation"
  base_config_status: "loaded | missing | invalid | null (retrieval unavailable or LOCAL)"
  trusted_invocation_fields: ["<field>"]
  fallback_warning: "<visible warning, or null>"
```
Show fallback warnings prominently at R0 and preserve them through R3/R5. On the first confirmed base 404, set the series evidence memo `config_absent_at_base: true`. Later rounds with another confirmed 404 and that memo use `Config absent at verified base (memoized for this review series); using built-in defaults.` instead of repeating the full warning. A loaded or invalid-but-present document clears the memo. Always perform the base read; the memo changes only warning presentation. Done when the memo reflects this round's actual base response.
