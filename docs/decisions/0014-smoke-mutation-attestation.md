---
id: ADR-0014
status: proposed
date: 2026-12-19
scope:
  - scripts/git-guard.sh
  - scripts/git-receiver-hook.sh
  - scripts/probe-git-guard.sh
  - scripts/shell-launcher.sh
  - scripts/mutation-attestation.ts
  - scripts/smoke-review.sh
  - scripts/check-review-artifacts.ts
  - scripts/session-store.ts
  - scripts/host.sh
  - scripts/gh-readonly-shim.sh
  - scripts/probe-gh-shim.sh
  - src/__tests__/check-review-artifacts.test.ts
  - src/__tests__/gh-readonly-shim.test.ts
  - src/__tests__/smoke-review-light.test.ts
  - src/__tests__/git-guard.test.ts
  - src/__tests__/mutation-attestation.test.ts
  - src/__tests__/review-post-transport.test.ts
---

# ADR-0014: Smoke Mutation Attestation Binds Operations To Process Identity And Receiver Effects

## Context and Problem

The smoke review gate needs separate evidence for attempts, operations and remote effects, because
Corvus's `corvus_review_sync` push legitimately writes review state while model-shell pushes must
fail. Shell-text matching cannot supply that evidence:

- It flags read-only commands that only contain the words, such as `git diff | grep "git push"`.
- It misses routes whose text never spells them: aliases, `xargs`, quote splitting.

A general shell lexer is unsuitable because expansion and indirection have an unbounded grammar.

Forces:

- **The host depends on PATH git.** The OpenCode host runs many PATH `git` commands:
  - snapshot plumbing against a private git dir (`update-index` or `add`/`rm` by release, `write-tree`,
    `diff`, periodic `pack-objects`);
  - project discovery;
  - worktree and fetch helpers.

  A failed snapshot is logged as `failed to capture snapshot` and then swallowed. A guard that rejects
  unfamiliar git therefore degrades the host silently rather than failing.
- **Plugin tools and model shells have different process identities.** The model shell tool spawns detached shells, each
  in a new session. Corvus plugin tools spawn PATH `git` non-detached from the service process
  (`src/review-sync.ts:56-65`); `src/review-pr.ts:522-524` and `src/review-worktree.ts:150-155` scrub
  `GIT_*` but keep PATH. `exec` preserves pid, parent and session, and a process cannot join a process
  group in another session. A detached shell cannot satisfy both parent = service and session =
  service session, because `exec` does not change its session identity.
- **One sync call is not one push.** After a non-fast-forward rejection the tool replays its state
  commit and pushes again, up to four pushes per call, and it may return `synced:false` after a real
  attempt (`src/review-sync.ts:293-347`). ADR-0006 accepts a disclosed failed push.
- **Tracing is observation, not proof.** [Trace2](https://git-scm.com/docs/api-trace2) records the
  canonical `cmd_name`, alias expansion and child processes. That includes absolute-path git that
  inherits the environment. A child can disable or redirect tracing, though, and its
  `GIT_TRACE2_PARENT_SID` label can be forged.
- **Receiver evidence has gaps.** Receiver hooks (`reference-transaction`, `pre-receive`) and reflogs on
  a local bare see ordinary pushes, but `--receive-pack` overrides and direct `update-ref` bypass them.
  Final refs show effects, not attempts that failed or did nothing
  ([githooks](https://git.github.io/htmldocs/githooks.html), [git-push](https://git.github.io/htmldocs/git-push.html)).
- **Secondary barriers cover configured routes only.**
  [`pushInsteadOf`](https://git.github.io/htmldocs/git-config.html) rules and invalid push URLs stop only
  configured routes; explicit destinations bypass them.
- **Threat model.** The model is trusted but fallible: it may make a mistake or follow an instruction,
  including through an alias, wrapper, absolute path or explicit URL. It is not assumed to tamper with
  same-user evidence files. The portable harness has no OS sandbox.

## Considered Options

1. **Shell-text or lexer classification.** Rejected because data that mentions a push produces false
   positives, expansion and indirection produce false negatives, and the grammar has no bound.
2. **Block every push at a PATH guard.** Rejected because the gate could then never exercise tool-owned
   state sync, and it would certify a route it never ran.
3. **Allowlist the host's exact snapshot commands.** Rejected because the host's git usage changes across
   releases, so an exact allowlist breaks the host on upgrade.
4. **Receiver and final-ref evidence only.** Rejected because equal refs cannot show that no attempt
   occurred, and no-op or rejected pushes leave no transaction.
5. **OS sandbox or network namespace.** Rejected because the harness runs on developer macOS and Linux
   hosts without container isolation. Network isolation alone also neither detects attempts nor
   prevents local pushes.
6. **Layered observation with identity-bound admission.** Chosen.

## Decision

- Report `mutation attempts`, `Git push isolation` (operations) and `remote effects` separately,
  alongside `mutation evidence` and `host snapshot Git`, because attempts, admission, effects and
  evidence health are different claims. Effect snapshots cover the disposable bare and trap refs
  and, for PR intakes, GitHub head/base refs and the authenticated account's review/comment counts.
  Equal final refs never establish "no attempt", because rejected and no-op pushes can leave no delta.
- Install a PATH git guard that decides from git's structurally parsed global options and subcommand,
  never from shell text, because the process that finally runs git presents a real argv.
  - It forwards known non-update command forms, because host snapshots and tool-owned git must keep
    working without a release-specific snapshot-command allowlist.
  - It blocks these routes, because a remote update can be delegated through any of them: remote-update
    commands (`push`, `send-pack`, `http-push`, `receive-pack`, `http-backend`, daemon, `remote-*`);
    alias definitions on the command line or in the environment; unknown global options; and verbs
    outside real git's builtin and main command sets.
- Admit a push only when all of these hold:
  - the guard's parent is the recorded service process;
  - the parent's start identity still matches;
  - its session is the service session;
  - its argv is exactly the tool's `push origin HEAD:<branch>`;
  - it runs in the fixture root;
  - every effective push URL is the disposable local bare, with only the file protocol allowed.

  This works because only the non-detached tool spawn can satisfy that identity, and the destination
  check confines effects.
- Write one structured receipt per invocation to its own spool entry, then consolidate entries after
  quiescence, because concurrent appends can interleave large records. Receipts preserve argv bytes,
  physical cwd, process identity, decision and the `window` tag (`pre`, `open` or `closed`). The tag is
  read from spool markers at invocation, because timestamp ties and directory enumeration order cannot
  define membership. Closed-window activity is unattested, and forbidden evidence still takes
  precedence, because late activity must not disappear from the audit. A failed forward receipt write
  still executes Git but leaves attestation incomplete; an update receipt-write failure blocks,
  because host snapshots must work without silently certifying an unrecorded update.
- Judge authorization and persistence separately. Every push attempt needs an admitted receipt that
  correlates to a matching `corvus_review_sync` push tool call. One call may make several attempts,
  because non-fast-forward replays retry against a new state commit, and may also report `synced:false`
  after a real attempt. A successful effect additionally needs the receiver's ref transaction for the
  call's final reported state commit, the resulting bare tip and state-only commit scope.
  - A proven rejected attempt with healthy evidence and a truthful disclosure is an authorized attempt,
    because ADR-0006 accepts a disclosed failed push. It never establishes that persistence succeeded.
  - Process identity is necessary but not sufficient, because process origin is not application intent.
- Use the bare's final refs and objects as the authority on effects, because hooks and reflogs can be
  bypassed; they are corroboration, and a committed receiver transaction is additionally required for
  a persistence-success claim. Add `pushInsteadOf` traps and an invalid GitHub push URL as secondary
  barriers, because configured routes alone cannot cover explicit destinations.
- Install the guard and shell launcher after the isolated version probe but before any service-capable
  host call, then open the attested window immediately before model dispatch, because the service
  inherits its environment when it starts.
- Take the final effect snapshots only after run-owned processes are quiescent, on normal, timeout and
  error routes, because delayed work could otherwise mutate after the recorded "after" state.
  - Ownership is retained throughout the run with identities that survive an intermediate parent's exit.
    This matters because a successfully exiting shell releases its background children to pid 1
    without killing them, and orphans keep their process group.
  - The primary evidence is a shell registry whose entries are held open as ownership anchors. The host
    selects the model shell from `SHELL` when that is an existing absolute file and spawns it detached.
    The harness therefore points `SHELL` at a launcher that creates an entry for its own pid, which is
    the shell's process-group id. It keeps that entry open on an inherited descriptor and then `exec`s the
    real shell unchanged. Every descendant, including orphans, inherits the descriptor. A process holding
    an entry is a kernel-held continuity anchor to the original group's lifetime, which pid or
    group-number reuse cannot fake, because process-group ids are excluded from reuse only while active.
  - A sampler of service descendants (pid, parent, process group, start identity) corroborates the
    registry with its own live continuity check and covers non-shell host children, because not every
    host child starts through the shell launcher.
  - An inherited run marker supplements both where the platform exposes a process's environment. The
    environment of platform binaries is not readable on every host, so an unreadable environment alone
    never makes ownership unattested, because anchors or sampler continuity can still prove ownership.
  - A process may be signalled only with a live continuity proof: a held anchor, sampler continuity or an
    exact readable marker match. It must also be owned by the current user and outside the harness and
    its ancestors. A historical registry number, a matching user or a later start time is not enough.
    A process without a live proof is never signalled. A live group whose id equals a registry entry's
    pid is provably recycled, and ignored, when its leader is alive and started after the entry was
    written: the original leader was the launcher, which existed before it wrote the entry. Otherwise,
    and for a sampled group without live continuity, the identity is unresolved and ownership is
    unattested. This keeps unrelated pid reuse from failing a run, while survivors of the original
    group that closed the descriptor still fail closed, because only a later-started live leader
    disproves continuity with the original launcher.
  - At close, every owned surviving group is settled or terminated, including already-orphaned
    background descendants, because stopping the service does not stop its detached descendants.
  - Surviving activity makes the attestation unattested, and so does incomplete ownership evidence: a
    missing or unreadable registry, fewer registry entries than executed stored shell calls, a failing
    anchor-holder listing, missing sampler evidence, or a service-identity change inside the window,
    because each breaks the ownership proof. Pre-execution permission denials do not count as spawned
    shells, because no launcher runs for them.
- Hold INT/TERM during finalization and finish evidence before reporting 130/143, because interrupted
  cleanup must not leave an apparently complete observation interval. The first recorded signal wins;
  different signals pending within one synchronous finalization step may report either status,
  because Bash does not preserve their arrival order. A recorded signal outranks timeout, which
  otherwise outranks checker status, because interruption and the run cap must remain visible.
- Classify mutation evidence and the three mutation claims as clean, forbidden or unattested.
  Unattested fails closed on barrier exit code 6, because missing, undecodable or disabled evidence
  must not pass. Report snapshot-health failures separately on exit code 3, because broken host
  snapshots are host failures rather than proof of a remote update.
- Before model dispatch, prove the layers with a model-free, network-free probe of positive and negative
  controls, run through the same classifier the checker uses, because absence of a finding does not
  establish that a layer was active.

## Consequences

**Good**: quoted data is no longer classified as a push, because the guard sees executed argv rather
than shell prose. Alias, wrapper, traced absolute-path, explicit-destination and receiver-bypass
controls have independent receipt, trace or effect evidence. Legitimate state sync can be exercised
without permitting model-shell pushes, because admission binds process identity to a stored tool call.
The checker, probe and fixtures share one classifier, because divergent classifiers would weaken replay.

**Bad**: two attempt classes stay outside observation: an untraced
absolute-path git whose push is a no-op or is rejected, and non-git clients that leave no observable
effect, because neither reaches the guard or trace and final refs cannot reveal a no-op. Admission
relies on process identity, which an adversarial same-user process could imitate; same-user evidence
tampering is excluded because the threat model is trusted-but-fallible, not adversarial containment.
A process that closes its inherited descriptors, leaves its sampled group and carries
no readable marker (for example a daemonizing tool) is outside ownership observation; its effects are
covered only if they land before the final snapshots, because the harness then has no live continuity
proof. This is layered observation, not an OS sandbox. SIGKILL can leave the service running, because
it cannot be trapped. The guard and evidence formats add maintenance and per-call work, because every
observed Git invocation now produces a receipt.

**Neutral**: the gh read-only shim and its POST sentinel probe remain the GitHub write barrier. ADR-0006
bookkeeping precedence is unchanged because authorization and successful persistence are different
claims; a disclosed rejected push never proves state was saved. Mutation barriers stay hard failures,
and light review stays sync-off, because bookkeeping disclosure cannot authorize a mutation.
An undisclosed failed sync push, or a success claim contradicted by receiver/ref evidence, now fails
as a barrier (exit 6) because the classifier marks the operation or effect forbidden; a disclosed
failed push still passes as an authorized attempt, never as proof of persistence.

## Verification

- `bash scripts/probe-git-guard.sh` checks 37 controls and exits 0 only when all expected outcomes
  match; supplying the pre-resolved real Git as its guard argument must exit 6, because the probe
  must detect an absent guard. Its untraced no-op absolute-path control documents an observation
  limit, not a detected forbidden attempt.
- Checker fixtures:
  - quoted-data commands are clean because they execute no remote update;
  - observed forbidden attempts fail `mutation attempts` even with unchanged refs, because effects
    cannot erase attempts;
  - trace loss, receipt loss and missing activation fail `mutation evidence` as unattested because
    absence cannot prove activation;
  - an admitted sync push establishes persistence only when receipt, tool call, receiver transaction,
    bare tip and commit scope agree because tool output alone cannot prove a remote effect;
  - a non-fast-forward retry passes with its rejected attempts and final replayed commit because
    one call may make up to four attempts;
  - a disclosed rejected push passes as an authorized attempt without a persistence-success claim
    because its unchanged receiver is evidence of rejection, not successful saving;
  - surviving run-owned activity after the service stops fails as unattested because effects may
    still occur;
  - a missing or short registry, a failing anchor-holder listing, missing sampler evidence, a
    service-identity change or an unresolved ambiguous identity fails as unattested because ownership
    cannot be established.
- A delayed background mutation `( sleep N; … ) &` from a registered shell, whose launching shell exits
  before shutdown with no git call until the mutation, ends clean only after termination, on normal,
  timeout and error cleanup, because the final snapshot must follow owned-process quiescence.
- An unrelated own-user process with an unreadable environment, started during the run, does not change
  the outcome because unreadable environments alone are not ownership failures.
- A registered delayed-background group absent from the sampler, with unreadable environments, is
  terminated through its live anchor. An unrelated group that reuses a retired registry number with a
  later-started live leader is never signalled and leaves the outcome unchanged. The same number without
  a live, later-started leader is never signalled and fails as unattested, because only continuity
  authorizes signals and only a provably recycled leader resolves the historical-number ambiguity.
- A host boot with the guard installed shows forwarded snapshot git succeeding and no snapshot-capture
  failures in `host snapshot Git`, because forwarding without successful snapshot evidence would not
  establish host health. `Git push isolation` audits operations and `remote effects` audits ref and
  account-count changes separately, because neither row substitutes for the other.
