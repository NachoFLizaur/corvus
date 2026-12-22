import { basename, isAbsolute, relative, sep } from "node:path"
import { isReviewHead, isReviewUuid as uuid } from "./review-state-io"

export const LIGHT_REVIEW_DIRECTORY = ".light"
const REVIEW_STAGING_DIRECTORY = ".staging"
export const ROUND_ENTRY_PREFIX = "round-"
export const GENERATION_DIRECTORY_PREFIX = "generation-"
export const GENERATION_TEMPORARY_SUFFIX = ".tmp"
export const GENERATION_POINTER_FILE = "current.json"
export const GENERATION_MANIFEST_FILE = "manifest.json"
export const ROUND_DELIVERY_FILE = "delivery.json"
export const REVIEW_ATTEMPTS_FILE = "attempts.json"
export const UNIT_PLAN_REJECTION_FILE = "unit-plan-rejection.json"
export const GENERATION_MEMBER_NAMES = Object.freeze({
  candidate: "candidate.json", controls: "controls.json", plan: "unit-plan.json", evidence: "evidence.json", verdict: "verdict.json",
} as const)
export type GenerationMemberName = typeof GENERATION_MEMBER_NAMES[keyof typeof GENERATION_MEMBER_NAMES]
export type ReviewStorageKind = "namespace-root" | "head-directory" | "legacy-head-record" | "round-entry"
  | "staged-plan-input" | "auxiliary-head-record" | "attempt-state"
  | "generation-directory" | "generation-member" | "manifest" | "pointer" | "delivery-record" | "staging"
  | "root-candidate" | "root-delivery-artifact" | "reference-input" | "facts" | "lock" | "light" | "legacy-root" | "other" | "outside"
type ReviewStorageClass = {
  kind: ReviewStorageKind
  path: string | null
  namespace: string | null
  namespaceRelative: string | null
  reviewPath: boolean
  legacyReviewPath: boolean
}
const NAMESPACE = /^(?:reviews|tasks\/(?!\.{1,2}\/)[A-Za-z0-9._-]+\/reviews)\/(?:pr[1-9][0-9]*|local-[A-Za-z0-9._-]+)(?=\/|$)/
const REVIEW_PATH = /^(?:reviews|tasks\/[^/]+\/reviews)\/[^/]+(?:\/.*)?$/
const LEGACY_PATH = /(?:^|\/)reviews\/(?:local__[^/]+|[^/]+__[^/]+__pr[1-9][0-9]*)(?:\/|$)/
const positive = (value: number): boolean => Number.isSafeInteger(value) && value > 0
const memberNames: readonly string[] = Object.values(GENERATION_MEMBER_NAMES)
const headRecords = new Map<string, ReviewStorageKind>([
  ...["REVIEW_DOCUMENT.md", "meta.yaml", "verdict.yaml"].map(name => [name, "legacy-head-record"] as [string, ReviewStorageKind]),
  ["unit-plan.yaml", "staged-plan-input"],
  ...["decision.yaml", "completion.yaml", "authorization.yaml", "review-action.yaml"]
    .map(name => [name, "auxiliary-head-record"] as [string, ReviewStorageKind]),
])
const rootRecords = new Map<string, ReviewStorageKind>([["candidate.json", "root-candidate"], ["post-request.json", "root-delivery-artifact"],
  [REVIEW_ATTEMPTS_FILE, "attempt-state"],
  [UNIT_PLAN_REJECTION_FILE, "staged-plan-input"],
  ["review-input.json", "reference-input"], ["verified_facts.yaml", "facts"], ["lock.yaml", "lock"], [".lock", "lock"]])

export function roundEntryName(round: number, allocationId: string): string {
  if (!positive(round) || !uuid(allocationId)) throw new Error("Invalid round entry")
  return `${ROUND_ENTRY_PREFIX}${round}-${allocationId}`
}
export function parseRoundEntryName(name: string): { round: number; allocationId: string } | null {
  const match = /^round-([1-9][0-9]*)-(.+)$/.exec(name)
  return match && positive(Number(match[1])) && uuid(match[2]) ? { round: Number(match[1]), allocationId: match[2] } : null
}
export function generationDirectoryName(generationId: string): string {
  if (!uuid(generationId)) throw new Error("Invalid generation")
  return GENERATION_DIRECTORY_PREFIX + generationId
}
export function parseGenerationDirectoryName(name: string): string | null {
  const id = name.startsWith(GENERATION_DIRECTORY_PREFIX) ? name.slice(GENERATION_DIRECTORY_PREFIX.length) : ""
  return uuid(id) ? id : null
}
export function generationTemporaryName(targetName: string, temporaryId: string): string {
  if (!uuid(temporaryId) || !(targetName === GENERATION_POINTER_FILE || parseRoundEntryName(targetName) || parseGenerationDirectoryName(targetName))) {
    throw new Error("Invalid generation temporary")
  }
  return `.${targetName}.${temporaryId}${GENERATION_TEMPORARY_SUFFIX}`
}
export function parseGenerationTemporaryName(name: string): { targetName: string; temporaryId: string } | null {
  if (!name.startsWith(".") || !name.endsWith(GENERATION_TEMPORARY_SUFFIX)) return null
  const body = name.slice(1, -GENERATION_TEMPORARY_SUFFIX.length)
  const split = body.lastIndexOf(".")
  const targetName = body.slice(0, split), temporaryId = body.slice(split + 1)
  return uuid(temporaryId) && (targetName === GENERATION_POINTER_FILE || parseRoundEntryName(targetName) || parseGenerationDirectoryName(targetName))
    ? { targetName, temporaryId } : null
}

export function reviewStagingPath(target: "input" | "candidate"): string {
  return `${REVIEW_STAGING_DIRECTORY}/${target}`
}
export function completedStagingName(id: string): string { return `.completed-${id}` }

function temporarySegment(name: string): boolean {
  const match = /^\..+\.([^.]+)\.(?:tmp|ready|previous)$/.exec(name)
  return parseGenerationTemporaryName(name) !== null || (match !== null && uuid(match[1]))
}

/** Lexical host coordinates are read before guarded I/O; absolute aliases need a caller-read real root.
 * No filesystem is consulted. Consumers retain containment and reject invalid coordinates without a bypass.
 * Compatibility predicates retain raw lexical spelling when no host coordinates are supplied. */
export function classifyReviewPath(path: string, coordinates?: { hostRoot: string; realRoot?: string }): ReviewStorageClass {
  const hostRel = isAbsolute(path) ? coordinates ? hostRelativePath(coordinates.hostRoot, path, coordinates.realRoot) : null : path
  const namespace = hostRel === null ? null : NAMESPACE.exec(hostRel)?.[0] ?? null
  const suffix = namespace !== null && hostRel !== null ? hostRel.slice(namespace.length) : null
  const result: ReviewStorageClass = {
    kind: hostRel === null ? "outside" : "other", path: hostRel, namespace,
    namespaceRelative: suffix?.startsWith("/") ? suffix.slice(1) : null,
    reviewPath: hostRel !== null && REVIEW_PATH.test(hostRel) && !hostRel.split("/").some(part => part === ".." || part === "."),
    legacyReviewPath: LEGACY_PATH.test(coordinates && hostRel !== null ? hostRel : path),
  }
  if (hostRel === null || hostRel === ".." || hostRel.startsWith("../")) return { ...result, kind: "outside" }
  if (namespace === null) {
    if (LEGACY_PATH.test(hostRel)) result.kind = "legacy-root"
    return result
  }
  const parts = result.namespaceRelative?.split("/") ?? []
  if (suffix === "") result.kind = "namespace-root"
  else if (parts[0] === LIGHT_REVIEW_DIRECTORY) result.kind = "light"
  else if (parts.some(part => part === REVIEW_STAGING_DIRECTORY || part.startsWith(".completed-") || temporarySegment(part))) result.kind = "staging"
  else if (parts.length === 1) result.kind = rootRecords.get(parts[0]) ?? "other"
  if (result.kind !== "other" || !isReviewHead(parts[0])) return result
  if (parts.length === 1) result.kind = "head-directory"
  else if (parts.length === 2 && headRecords.has(parts[1])) result.kind = headRecords.get(parts[1])!
  else if (parseRoundEntryName(parts[1])) {
    if (parts.length === 2) result.kind = "round-entry"
    else if (parts.length === 3 && parts[2] === GENERATION_POINTER_FILE) result.kind = "pointer"
    else if (parts.length === 3 && parts[2] === ROUND_DELIVERY_FILE) result.kind = "delivery-record"
    else if (parseGenerationDirectoryName(parts[2])) {
      if (parts.length === 3) result.kind = "generation-directory"
      else if (parts.length === 4 && parts[3] === GENERATION_MANIFEST_FILE) result.kind = "manifest"
      else if (parts.length === 4 && memberNames.includes(parts[3])) result.kind = "generation-member"
    }
  }
  return result
}

/** Host-relative layout is the class oracle, read by consumers before guarded
 * I/O. Only the direct class child of a new PR/LOCAL namespace is private;
 * workspace ancestors, task names and deeper children never select it. Consumers
 * fail closed on invalid coordinates; containment remains a separate guard. */
export function reviewNamespaceOf(hostRel: string): string | null {
  return classifyReviewPath(hostRel).namespace
}

export function isLightClassPath(hostRel: string): boolean {
  return classifyReviewPath(hostRel).kind === "light"
}

/** Strict lexical descendants only; no normalization hides traversal. */
export function namespaceRelative(namespaceRoot: string, candidate: string): string[] | null {
  if (candidate.split("/").includes("..") || !candidate.startsWith(`${namespaceRoot}/`)) return null
  const rest = candidate.slice(namespaceRoot.length + 1).split("/")
  return rest.length > 0 && rest.every(part => part.length > 0) ? rest : null
}

/** The configured host root and its caller-read real spelling are the coordinate
 * oracle. Consumers read the real root before mutation and supply it explicitly
 * to keep classification filesystem-free. Outside/non-host roots return null;
 * no consumer may interpret null as light. Two arguments suffice for real roots. */
export function hostRelativePath(hostRoot: string, absolute: string, realRoot = hostRoot): string | null {
  if (!isAbsolute(hostRoot) || basename(hostRoot) !== ".corvus" || !isAbsolute(absolute)) return null
  for (const root of [hostRoot, realRoot]) {
    const suffix = relative(root, absolute)
    if (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)) return suffix
  }
  return null
}
