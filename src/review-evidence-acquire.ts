import * as fs from "node:fs"
import { join } from "node:path"
import { gitCommitReader, resolveCodeHead, type CommitReader } from "./review-code-head"
import { type IdentityUnavailableReason, type PatchUnavailableReason } from "./review-evidence-identity"
import { checkGitFloor, mergeBaseOutcome, type GitProfile, type GitRunner } from "./review-git"
import { type EvidenceStore } from "./review-run-area"

export type PrHeadsApi = { heads(): Promise<{ ok: true; head: string; base: string } | { ok: false; reason: string; http_status?: number }> }
export type PrCompareApi = { compare(base: string, head: string): Promise<{ ok: true; merge_base: string } | { ok: false; reason: string; http_status?: number }> }
export const MERGE_BASE_UNVERIFIED_GAP = "The compare API selected this merge base; merge-base uniqueness is unverified."
export const MERGE_BASE_UNAVAILABLE_GAP = "The merge base is unavailable."
export type AcquireSource = { commonDir: string | null; fetchUrl: string | null }
export type AcquireResult =
  | { ok: true; rung: "local-objects" | "exact-fetch" | "pull-ref" | "api-compare"; code_head: string
      merge_base: string | null; merge_base_source: "local" | "api-compare" | null
      patch_unavailable?: PatchUnavailableReason; gaps: string[] }
  | { ok: false; route: "api-bracketed"; code_head: string | null; merge_base: string | null; merge_base_source: "api-compare" | null; gaps: string[] }
  | { ok: false; identity_unavailable: IdentityUnavailableReason; gaps: string[] }

const SHA = /^[a-f0-9]{40}$/
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/
const matches = (pattern: RegExp, value: string) => pattern.exec(value)?.[0] === value
const HEAD_REF = "refs/corvus-acquire/head"
const FETCH_CONFIG: readonly (readonly [string, string])[] = [
  ["protocol.allow", "never"], ["protocol.https.allow", "always"], ["protocol.ssh.allow", "always"],
  ["protocol.file.allow", "never"], ["protocol.ext.allow", "never"], ["core.sshCommand", "ssh"],
  ["core.askPass", "false"], ["credential.helper", ""], ["fetch.recurseSubmodules", "false"],
  ["core.alternateRefsCommand", "true"],
]

/** Only credential-free, exact GitHub repository URLs are admitted before any fetch; all other forms fail closed. */
export function githubFetchUrl(url: string, owner: string, name: string): string | null {
  if (!matches(OWNER, owner) || !matches(NAME, name)) return null
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/(?:git@)?github\.com\/|(?:git@)?github\.com:)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(url)
  return match && match[0] === url && match[1].toLowerCase() === owner.toLowerCase() && match[2].toLowerCase() === name.toLowerCase() ? url : null
}

/** Filesystem hints are read before acquisition; unreadable metadata conservatively disables complete-history assumptions. */
export function describeSource(commonDir: string | null): { shallow: boolean; partial: boolean } {
  if (commonDir === null) return { shallow: false, partial: false }
  let shallow = false, partial = false
  try { shallow = fs.statSync(join(commonDir, "shallow")).size > 0 }
  catch (error) { shallow = (error as NodeJS.ErrnoException).code !== "ENOENT" }
  try {
    const config = fs.readFileSync(join(commonDir, "config"), "utf8")
    partial = /^[ \t]*partialclone[ \t]*(?:=|$)/im.test(config)
      || [...config.matchAll(/^[ \t]*promisor[ \t]*(?:=[ \t]*)?([^\r\n]*)/gim)]
        .some(match => !/^(?:"?(?:false|no|off|0)"?)[ \t]*(?:[#;].*)?$/i.test(match[1]))
  } catch { partial = true }
  try { partial ||= fs.readdirSync(join(commonDir, "objects", "pack")).some(name => name.endsWith(".promisor")) }
  catch (error) { partial ||= (error as NodeJS.ErrnoException).code !== "ENOENT" }
  return { shallow, partial }
}

type AcquireInput = {
  owner: string; name: string; pr: number; observed_head: string; requested_base: string
  store: EvidenceStore; runner: GitRunner; source: AcquireSource; apiCommitReader?: CommitReader
}

function fetchFailure(stderr: string): string {
  if (/(?:gh[^\n]*(?:not found|unavailable|not recognized)|(?:command not found|cannot run)[^\n]*\bgh\b)/i.test(stderr)) return "The GitHub credential helper is unavailable."
  if (/(?:authentication failed|could not read (?:Username|Password)|terminal prompts disabled|permission denied \(publickey\))/i.test(stderr)) return "Git fetch authentication is unavailable."
  return "Git fetch failed or the admitted objects are unavailable."
}

/** Exact admitted OIDs and store-only profiles gate every read/fetch; failures disclose gaps without substituting a live tip. */
export async function acquirePrObjects(input: AcquireInput, api: PrHeadsApi & PrCompareApi): Promise<AcquireResult> {
  const { runner, store, source, observed_head: observed, requested_base: base } = input
  if (!matches(OWNER, input.owner) || !matches(NAME, input.name) || !Number.isSafeInteger(input.pr) || input.pr < 1
    || !matches(SHA, observed) || !matches(SHA, base)) throw new TypeError("Invalid repository or admitted revision")
  const gaps: string[] = []
  const gap = (text: string) => { if (!gaps.includes(text)) gaps.push(text) }
  const withinDeadline = async <T>(request: () => Promise<T>): Promise<T> => {
    const remaining = runner.remainingMs()
    if (remaining <= 0) throw new Error("Acquisition deadline exhausted")
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([request(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Acquisition deadline exhausted")), remaining)
      })])
    } finally { if (timer !== undefined) clearTimeout(timer) }
  }
  const hints = describeSource(source.commonDir)
  const url = source.fetchUrl === null ? null : githubFetchUrl(source.fetchUrl, input.owner, input.name)
  const supported = (await checkGitFloor(runner, store.read.cwd)).ok
  const readable = async (sha: string) => {
    if (!supported) return false
    try { return (await runner.run(store.read, ["cat-file", "-e", `${sha}^{commit}`])).code === 0 }
    catch { return false }
  }
  const localReader = gitCommitReader(async args => {
    const result = await runner.run(store.read, args)
    return { code: result.code, stdout: result.stdout.toString("utf8") }
  })
  const codeHead = async (): Promise<string | null> => {
    if (await readable(observed)) {
      const local = await resolveCodeHead(observed, localReader)
      if (local.ok) return local.code_head.toLowerCase()
    }
    if (input.apiCommitReader) {
      const reader = input.apiCommitReader
      const remote = await resolveCodeHead(observed, {
        header: sha => withinDeadline(() => reader.header(sha)),
        paths: sha => withinDeadline(() => reader.paths(sha)),
      })
      if (remote.ok) return remote.code_head.toLowerCase()
    }
    return null
  }
  const degraded = async (code_head?: string | null, merge_base: string | null = null): Promise<AcquireResult> => {
    const code = code_head === undefined ? await codeHead() : code_head
    if (code === null) {
      gap("The admitted code head could not be verified.")
      return { ok: false, identity_unavailable: "code-head-unverified", gaps }
    }
    gap(merge_base === null ? MERGE_BASE_UNAVAILABLE_GAP : MERGE_BASE_UNVERIFIED_GAP)
    return { ok: false, route: "api-bracketed", code_head: code, merge_base, merge_base_source: merge_base === null ? null : "api-compare", gaps }
  }
  if (!supported) {
    gap("Git is below the supported version floor or unavailable.")
    return degraded()
  }
  const fetch = async (revisions: string[], depth = false): Promise<boolean> => {
    if (url === null) { gap("No usable credential-free GitHub fetch URL is available."); return false }
    const credential: readonly (readonly [string, string])[] = /^https:\/\/github\.com\//i.test(url)
      ? [["credential.https://github.com.helper", "!gh auth git-credential"]] : []
    const profile: GitProfile = { ...store.write, config: [...(store.write.config ?? []), ...FETCH_CONFIG, ...credential] }
    try {
      const result = await runner.run(profile, ["fetch", "--no-tags", "--refmap=", "--no-write-fetch-head", "--no-write-commit-graph",
        "--no-auto-maintenance", "--upload-pack=git-upload-pack", ...(depth ? ["--depth=1"] : []), url, ...new Set(revisions)])
      if (result.code === 0) return true
      gap(fetchFailure(result.stderr))
    } catch { gap("Git fetch could not complete within the available execution budget.") }
    return false
  }
  const compare = async (code: string | null): Promise<AcquireResult> => {
    if (code === null) return degraded(null)
    if (url === null) { gap("No usable credential-free GitHub fetch URL is available."); return degraded(code) }
    let result: Awaited<ReturnType<PrCompareApi["compare"]>>
    try { result = await withinDeadline(() => api.compare(base, code)) }
    catch { gap("The compare API merge base is unavailable."); return degraded(code) }
    if (!result.ok || !matches(SHA, result.merge_base)) {
      gap("The compare API merge base is unavailable.")
      return degraded(code)
    }
    if (!await fetch([result.merge_base, code], true) || !await readable(result.merge_base) || !await readable(code)) {
      gap("The exact compare-selected merge base and admitted code head could not be obtained.")
      return degraded(code, result.merge_base)
    }
    gap(MERGE_BASE_UNVERIFIED_GAP)
    return { ok: true, rung: "api-compare", code_head: code, merge_base: result.merge_base, merge_base_source: "api-compare", gaps }
  }
  let rung: "local-objects" | "exact-fetch" | "pull-ref" = "local-objects"
  let headPresent = await readable(observed), basePresent = await readable(base), fetchedComplete = false
  if (!headPresent || !basePresent) {
    const fetched = await fetch([observed, base])
    headPresent = await readable(observed)
    basePresent = await readable(base)
    fetchedComplete = fetched && headPresent && basePresent
    rung = "exact-fetch"
    if (!headPresent) {
      const pulled = await fetch([`+pull/${input.pr}/head:${HEAD_REF}`])
      let equal = false
      if (pulled) {
        try {
          const tip = await runner.read(store.write, ["rev-parse", "--verify", HEAD_REF])
          equal = tip.toString("utf8").trim() === observed
        } catch { equal = false }
      }
      headPresent = equal && await readable(observed)
      if (headPresent) rung = "pull-ref"
      else gap("The admitted head could not be obtained; a different PR ref tip is never substituted.")
      const fetchedBase = await fetch([base])
      basePresent = await readable(base)
      fetchedComplete = headPresent && basePresent && pulled && fetchedBase
    }
  }
  const code = await codeHead()
  if (code === null) return degraded(null)
  if (!headPresent || !basePresent || !await readable(code)) {
    gap("The exact admitted commits are not both readable in the evidence store.")
    return compare(code)
  }
  const storeHints = describeSource(store.gitDir)
  let outcome: Awaited<ReturnType<typeof mergeBaseOutcome>>
  try { outcome = await mergeBaseOutcome(runner, store.read, base, code) }
  catch { outcome = { ok: false, reason: "objects-unavailable" } }
  const incomplete = storeHints.shallow || storeHints.partial || (!fetchedComplete && (hints.shallow || hints.partial))
  if (incomplete || (!outcome.ok && outcome.reason === "history-shallow")) {
    gap("Local history is shallow, partial or unavailable; the compare API is required.")
    return compare(code)
  }
  if (!outcome.ok && outcome.reason === "multiple-merge-bases") {
    gap("Multiple local merge bases prevent a canonical patch.")
    return { ok: true, rung, code_head: code, merge_base: null, merge_base_source: null, patch_unavailable: outcome.reason, gaps }
  }
  if (outcome.ok) return { ok: true, rung, code_head: code, merge_base: outcome.merge_base, merge_base_source: "local", gaps }
  if (outcome.reason === "unrelated-histories") {
    gap("Unrelated histories prevent a canonical patch.")
    return { ok: true, rung, code_head: code, merge_base: null, merge_base_source: null, patch_unavailable: outcome.reason, gaps }
  }
  gap("Local merge-base history is unavailable.")
  return compare(code)
}
