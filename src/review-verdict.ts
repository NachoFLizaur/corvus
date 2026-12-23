import type { PrOptions } from "./review-pr"
import { identity as runningIdentity, reviews } from "./review-pr"
import { ReviewDirectoryError } from "./review-persist"
import { provenReceipts } from "./review-posted-proof"
import { computeHistory, computeRound, roundArguments, type RoundComputeOptions } from "./review-round-compute"
import { createHistoryProvider, historyLocation, markers, validateHistoryIdentity, type AuthenticatedHistory } from "./review-history"
import { reviewIoDiagnostic, unexpectedReviewIo } from "./review-state-io"
import { documentSnapshot as snapshot, VerdictError } from "./review-document-shape"

export type VerdictExecutorOptions = { round?: Omit<RoundComputeOptions, "reviewStateRoot"> }
type RecordValue = Record<string, unknown>
const mapping = (value: unknown): RecordValue => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new VerdictError("invalid-document")
  return value as RecordValue
}

/** Required intent and invocation identity are checked before I/O; unavailable authenticated history closes delta and convergence.
 * LOCAL skips fetching. Only trusted forceDelta overrides delta refusal, never intent or identity validation. */
export function createVerdictExecutor(reviewStateRoot: string, options: VerdictExecutorOptions = {}, prOptions: PrOptions = {}): (input: unknown, caller?: unknown) => Promise<string> {
  const fetchOptions = { cwd: prOptions.cwd, exec: prOptions.exec, timeoutMs: prOptions.timeoutMs }
  return async (input, caller) => {
    let intentDispatch = false
    try {
      const value = mapping(snapshot(input)), { op, ...args } = value
      if (op !== "compute") return JSON.stringify({ ok: false, reason: "invalid-op" })
      if (!Object.hasOwn(args, "intent")) return JSON.stringify({ ok: false, reason: "intent-required" })
      intentDispatch = true
      const validated = roundArguments(args), roundOptions = { ...options.round, reviewStateRoot }
      const identity = validateHistoryIdentity(validated, validated as unknown as RecordValue, roundOptions)
      const location = historyLocation(validated, identity, roundOptions)
      let remote: AuthenticatedHistory | undefined
      if (identity.mode === "pr") {
        const account = await runningIdentity(fetchOptions)
        if (!account.ok || !account.login) remote = { ok: false, reason: account.ok ? "identity-unavailable" : account.reason,
          api_calls: account.api_calls, ...(!account.ok && account.http_status !== undefined ? { http_status: account.http_status } : {}) }
        else {
          const fetched = await reviews({ owner: identity.owner, name: identity.repo, pr: identity.pr_number }, fetchOptions)
          remote = fetched.ok && fetched.complete_pagination && fetched.complete_threads
            ? { ok: true, author: account.login, reviews: fetched.reviews, api_calls: account.api_calls + fetched.api_calls }
            : { ok: false, reason: fetched.ok ? "incomplete-review-history" : fetched.reason, api_calls: account.api_calls + fetched.api_calls,
              ...(!fetched.ok && fetched.http_status !== undefined ? { http_status: fetched.http_status } : {}) }
        }
      }
      const proven = remote?.ok && validated.runId && validated.config.state_sync === true
        ? await provenReceipts(validated.reviewRoot, identity, location.identity, remote, roundOptions, fetchOptions).catch(() => []) : []
      const configured = { ...roundOptions, receipts: { ...roundOptions.receipts, proven }, caller,
        postedRounds: markers(remote, identity, location.identity.namespace).map(row => row.round), historyProvider: roundOptions.historyProvider ?? createHistoryProvider(remote) }
      return JSON.stringify(validated.intent === "history" ? await computeHistory(validated, configured) : await computeRound(validated, configured))
    } catch (error) {
      if (intentDispatch) return JSON.stringify({ ok: false, reason: unexpectedReviewIo(error) ? "history-read-error"
        : error instanceof ReviewDirectoryError ? error.reason : error instanceof VerdictError ? error.message : "history-read-error", ...reviewIoDiagnostic(error) })
      return JSON.stringify({ ok: false, reason: error instanceof ReviewDirectoryError ? error.reason : error instanceof VerdictError ? error.message : "invalid-arguments" })
    }
  }
}
