import { rmSync } from "node:fs"
import { join } from "node:path"
import { unitRows, type UnitTuple } from "./review-document-shape"
import type { CaptureFile } from "./review-evidence-capture"
import { resolveCoordinate, type CaptureHunk } from "./review-evidence-coordinates"
import { aggregateCaptures, COVERAGE_RESULT_MAX_BYTES, DELIVERY_MAX_REQUEST_BYTES, entries, identityCaptures, indexedPages, publish, readJson } from "./review-evidence-coverage"
import { readFrozenContext } from "./review-evidence-context"
import { captured, resolveEvidenceRecord, size } from "./review-evidence-ops"
import { cacheRoot, locateCaptureArea, locateIdentityArea, repositoryKey } from "./review-run-area"

const GROUP_MAX_CODE_LINES = 800, GROUP_MAX_LINES = 3_200, GROUP_FULL_CODE_LINES = 600, GROUP_FULL_LINES = 2_000
const WHOLE_SCOPE = ["std", "sec", "security"]
const TEST_PATH = /(^|\/)(__tests__|tests?|spec|fixtures|test-utils)\/|[._-](test|spec)\.[^/]+$|(^|\/)(test_[^/]*|conftest)\.py$/i
const CODE_PATH = /\.([cm]?[jt]sx?|vue|svelte|astro|pyi?|rb|go|rs|java|kts?|scala|groovy|clj[cs]?|cs|fs|vb|swift|php|c(c|pp|xx)?|h(h|pp|xx|s)?|mm?|dart|exs?|erl|jl|r|zig|lua|p[lm]|t|(ba|z)?sh|ps1|sql)$/i
// A helper in a test folder is code: a wrong one lets tests pass that should fail. Only a test's or fixture's own name, a fixture folder or a place where the runner takes every file keeps it a test.
const TEST_NAME = /[._-](tests?|spec|cy|e2e|fixtures?)\.[^/]+$|(^|\/)((conf)?tests?\.\w+|test_(?!(helper|util)s?\.)[^/]+)$|\.t$|(^|\/)((__)?fixtures(__)?|testdata)\//i
const TEST_CLASS = /(\w(Tests?|Spec)|[a-z\d]IT)\.\w+$/, TEST_PLACE = /(^|\/)(__tests__\/[^/]+|tests\/[^/]+\.rs)$/i
const HELPER_NAME = /(\b|_|(?=[A-Z]))([Hh]elper|[Uu]til|[Ff]ake|[Mm]ock|[Ss]tub|[Ss]etup|[Cc]ontext|[Hh]arness|[Ss]upport)(e?s)?(?![a-z])[^/]*$/
const DATA_PATH = /(^|\/)docs\/|\.(mdx?|txt|rst|lock|snap|csv|svg|example)$|lock\.(json|ya?ml)$/i
export type PlanRequest = { unit_plan: UnitTuple[]; passes?: Record<string, boolean>; groups?: Record<string, string[]>; final?: boolean; delta_base?: string; focus?: Record<string, string>; exclusions?: PlanExclusion[] }
export type PlanExclusion = { pattern: string; dimensions: string[] }
export type PlanReport = { delta_base: string | null; items: Record<string, unknown>[]; total_items: number; groups: number; suggested: number; whole_scope?: "code"; dispatch?: { unit: string; agent: string; prompt: string }[] }
export type CheckedPlan = { evidence_id: string; captures: string[]; unit_plan: UnitTuple[]; delta_base: string | null; assigned: Record<string, { capture: string; coordinates: string[] }[]>; whole_scope?: "code"; review_root: string } & Pick<PlanRequest, "focus" | "exclusions">
type Part = { capture: string; coordinate: string; path: string; lines: number }

const isCode = (path: string) => path.startsWith(".github/") || CODE_PATH.test(path) && !TEST_NAME.test(path) && !TEST_CLASS.test(path) && (!TEST_PLACE.test(path) || HELPER_NAME.test(path))
const kindOf = (path: string) => TEST_PATH.test(path) ? isCode(path) ? "m" : "t" : DATA_PATH.test(path) ? "x" : "m"
export const pathOf = (selector: string) => selector.slice(0, selector.lastIndexOf("#"))
const version = (file?: CaptureFile) => JSON.stringify([file?.old_path, file?.new_mode, file?.new_oid])
const weight = (hunks: readonly CaptureHunk[]) => hunks.reduce((lines, hunk) => lines + hunk.old_count + hunk.new_count, 0)
const byCapture = (parts: Part[]) => [...Map.groupBy(parts, part => part.capture)].map(([capture, rows]) => ({ capture, coordinates: [...new Set(rows.map(row => row.coordinate))] }))
const codeOf = (parts: Part[]) => parts.filter(part => kindOf(part.path) === "m")
const canNarrow = (code: Part[], parts: Part[]) => code.length > 0 && code.length < parts.length && size(byCapture(code)) <= DELIVERY_MAX_REQUEST_BYTES
function sizeOf(parts: Part[]) {
  const files = new Set(parts.map(part => part.path)).size, code = codeOf(parts)
  const [code_lines, lines] = [code, parts].map(rows => rows.reduce((lines, part) => lines + part.lines, 0))
  return { files, code_lines, lines, oversized: files > 1 && (code_lines > GROUP_MAX_CODE_LINES || lines > GROUP_MAX_LINES) }
}

/** Finds the accepted plan by evidence or capture id; assignments are keyed by unit id. A refused or failed write and an unreadable area leave none. */
export function acceptedPlan(stateDirectory: string, id: string) {
  try {
    const directory = join((locateIdentityArea(stateDirectory, id) ?? locateCaptureArea(stateDirectory, id))!.root, "unit-plans")
    return entries(directory).map(name => readJson<CheckedPlan>(join(directory, name), COVERAGE_RESULT_MAX_BYTES)).find(plan => plan.evidence_id === id || plan.captures.includes(id))
  } catch { return undefined }
}

/** Finds evidence only for this head and with a readable patch to plan; such evidence never seals full without its accepted plan. */
export function planEvidence(stateDirectory: string, evidence_id: string, head: string) {
  try {
    const found = resolveEvidenceRecord(stateDirectory, evidence_id), identity = found.ok ? found.identity : undefined, area = locateIdentityArea(stateDirectory, evidence_id)
    if (!area || identity?.code_head !== head || !("id" in identity.patch) || "ok" in captured(stateDirectory, identity.patch.id)) return
    const scopes = identityCaptures(stateDirectory, identity, area), directory = join(area.root, "unit-plans"), name = `${evidence_id}.json`
    // Frozen description or issue text is a Spec source the tool knows of; any other one is the model's word.
    const context = readFrozenContext(stateDirectory, evidence_id), spec = context.ok && [context.record.description, ...context.record.issues].some(item => "text" in item && !!item.text.trim())
    return { identity, root: area.root, runKey: area.runKey, scopes, spec, withdraw: () => rmSync(join(directory, name), { force: true }),
      accept: (plan: CheckedPlan) => size(plan) <= COVERAGE_RESULT_MAX_BYTES && publish(directory, name, plan) }
  } catch { return undefined }
}

export const capturedByRun = (stateDirectory: string, runKey: string, head: string) => entries(join(cacheRoot(), repositoryKey(stateDirectory), runKey, "identities")).flatMap(name => planEvidence(stateDirectory, name.slice(0, -5), head) ?? [])

/** Unavailable records and views are real gaps, never required, named or filled. Degraded captures are planned like any other. `suggested`: well-filled groups the required files need; information, never a refusal. */
export function checkPlan({ identity, root, scopes, spec }: NonNullable<ReturnType<typeof planEvidence>>, request: PlanRequest & Pick<CheckedPlan, "review_root">): { plan?: CheckedPlan; report: PlanReport } {
  const lineage = `${request.delta_base}-${identity.code_head}.json`, narrowed = identity.mode === "pr" && entries(join(root, "lineage")).includes(lineage)
  const changed = narrowed ? readJson<CaptureFile[]>(join(root, "lineage", lineage), COVERAGE_RESULT_MAX_BYTES).flatMap(file => [file.path, file.old_path]) : undefined
  const rows = unitRows([...request.unit_plan.map(row => row[1]), ...Object.keys(request.groups ?? {})], request.passes, spec || request.unit_plan.some(row => row[2] === "spec"))
  const checks = rows.filter(row => row[1] === "std").map(row => row[3]), units = new Set(rows.map(row => row[1])), detailed = new Set([...units].filter(unit => /^[mckbtxi]\d/.test(unit)))
  const selectors = Object.entries({ ...request.groups, std: ["#*"], sec: ["#*"], security: ["#*"] }).flatMap(([unit, list]) =>
    list.map(selector => ({ unit, selector, path: pathOf(selector), folder: selector.endsWith("/#*"), known: selector === "#*" && !detailed.has(unit) })))
  const assigned = new Map<string, Part[]>(rows.map(row => [row[1], []])), needed = new Map<string, CaptureFile>(), [primary] = scopes.values()
  /** Part of a file counts its share by hunk lines, so that size is an estimate. */
  const partOf = (capture: string, coordinate: string): Part | undefined => {
    const found = resolveCoordinate(scopes.get(capture)!.view, coordinate)
    if (!found.ok) return
    const { file, hunks } = found.files[0], lines = (file.additions ?? 0) + (file.deletions ?? 0) || 1
    return { capture, coordinate, path: file.path, lines: Math.ceil(lines * (weight(hunks) || 1) / (weight(file.hunks) || 1)) }
  }
  const inView = new Map([...scopes].flatMap(([capture, { view }]) => view.manifest.files.filter(file => !file.excluded && !file.unavailable
    && (view === primary.view || version(file) !== version(primary.view.get(file.path)))).map(file => [capture + file.path, partOf(capture, `${file.path}#*`)!] as const)))
  // A reviewer given more than GROUP_MAX_LINES loses evidence to compaction. On a larger change the whole-scope units read only the code if there is enough of it or data makes up most of the change, unless that list is too long to record; every other file then needs a detailed group, also in a delta round.
  const every = [...inView.values()], code = codeOf(every), { lines: total } = sizeOf(every), large = total > GROUP_MAX_LINES, both = sizeOf(every.filter(part => kindOf(part.path) !== "x"))
  const reduced = large && checks.length > 0 && canNarrow(code, every) && (both.code_lines >= Math.min(GROUP_FULL_CODE_LINES, both.lines / 4) || both.lines < total / 2)
  for (const [capture, scope] of scopes) {
    scopes.set(capture, { ...scope, view: { ...scope.view, manifest: { ...scope.view.manifest, source: "git-objects" } } })
    for (const row of selectors) if (row.selector === "#*" && row.known && !scope.unavailableReason) assigned.get(row.unit)?.push({ capture, coordinate: "#*", path: "", lines: 0 })
    for (const file of scope.view.manifest.files) {
      const matches = selectors.filter(row => assigned.has(row.unit) && (row.folder ? file.path.startsWith(row.path) : row.path === file.path))
      const shown = inView.has(capture + file.path), unreadElsewhere = reduced && kindOf(file.path) !== "m"
      const required = shown && checks.length > 0 && (!changed || unreadElsewhere || changed.includes(file.path) || changed.includes(file.old_path ?? file.path))
      if (required) needed.set(capture + file.path, file)
      // The narrowest detailed selector wins, so a folder takes only the required files no other detailed group names.
      const narrowest = Math.max(...matches.map(row => !detailed.has(row.unit) ? 0 : row.folder ? row.path.length : Infinity))
      for (const row of matches) {
        const part = partOf(capture, row.folder ? `${file.path}#*` : row.selector)
        row.known ||= row.folder || !!part || !!file.excluded || !!file.unavailable
        if (part && shown && !(row.folder && detailed.has(row.unit) && (!required || row.path.length < narrowest))) assigned.get(row.unit)!.push(part)
      }
    }
  }
  const missing = () => aggregateCaptures(scopes, [...detailed].map(unit => ({ status: "covered", assigned: byCapture(assigned.get(unit)!) }))).flatMap(({ capture, uncovered }) =>
    [...Map.groupBy(uncovered, row => pathOf(row.coordinate))].flatMap(([path, rows]) => {
      const file = needed.get(capture + path), hunks = [...new Set(rows.map(row => row.coordinate))]
      return file ? (file.kind === "text" && hunks.length < file.hunks.length ? hunks : [`${path}#*`]).map(coordinate => partOf(capture, coordinate)!) : []
    }))
  const open: Record<string, string> = {}, planned = [...rows]
  let next = 900
  for (const [path, parts] of request.final ? Map.groupBy(missing(), part => part.path) : []) {
    const kind = kindOf(path)
    if (!open[kind] || sizeOf([...assigned.get(open[kind])!, ...parts]).oversized) {
      // An empty 900 row is one the model copied from an earlier reply, so a repeated write gets the same ids back.
      while (assigned.get(kind + next)?.length) next++
      detailed.add(open[kind] = kind + next)
      if (!assigned.has(open[kind])) planned.push(...checks.map((check): UnitTuple => ["v3", open[kind], "standards", check]))
    }
    assigned.set(open[kind], [...assigned.get(open[kind]) ?? [], ...parts])
  }
  for (const unit of WHOLE_SCOPE) if (reduced && assigned.has(unit)) assigned.set(unit, code)
  // The fill makes good for any other group; a requirement that lost its files would leave the plan unseen.
  const items: PlanReport["items"] = [], left: PlanReport["items"] = [], listFor = (unit: string) => unit.startsWith("q") ? left : items
  for (const { unit, selector } of selectors.filter(row => !row.known && units.has(row.unit))) listFor(unit).push({ kind: "unresolved", unit, selector })
  for (const [unit, parts] of assigned) {
    const requirement = !detailed.has(unit) && !WHOLE_SCOPE.includes(unit), selected = requirement && parts.some(part => !part.path) ? every : parts
    const { oversized, ...size } = sizeOf(selected), kept = codeOf(selected)
    const tooLarge = detailed.has(unit) ? oversized : requirement && large && size.files > 1 && size.lines > GROUP_MAX_LINES
    const narrow = requirement && tooLarge && request.final && canNarrow(kept, selected)
    if (!units.has(unit)) items.push({ kind: "added", row: ["v3", unit, "standards", ...checks], ...size })
    else if (!parts.length) listFor(unit).push({ kind: "empty", unit })
    else if (tooLarge) items.push({ kind: "oversized", unit, ...size, ...(narrow ? { kept: "code" } : {}) })
    if (narrow) assigned.set(unit, kept)
  }
  left.push(...missing().map(({ capture, coordinate, lines }) => ({ kind: "missing", view: scopes.get(capture)!.binding.view, coordinate, lines })))
  for (const unit of units) if (/^q\d/.test(unit) && !request.focus?.[unit]) left.push({ kind: "no-focus", unit, expected: "focus: {<unit>: what to check, with the requirement quote}, or leave the unit out" })
  for (const [selector, list] of Object.entries({ focus: request.focus, groups: request.groups })) for (const unit of Object.keys(list ?? {})) if (!units.has(unit)) left.push({ kind: "unresolved", unit, selector })
  const { code_lines, lines } = sizeOf([...needed].flatMap(([key, file]) => partOf(key.slice(0, -file.path.length), `${file.path}#*`) ?? [])), suggested = Math.ceil(Math.max(code_lines / GROUP_FULL_CODE_LINES, lines / GROUP_FULL_LINES))
  const delta_base = narrowed ? request.delta_base! : null, report = { delta_base, items: indexedPages([...items, ...left], 4_096)[0], total_items: items.length + left.length, groups: detailed.size, suggested, ...(reduced ? { whole_scope: "code" as const } : {}) }
  if (left.length || items.length && !(request.final && request.groups)) return { report }
  return { report, plan: { evidence_id: identity.evidence_id, captures: [...scopes.keys()], unit_plan: planned.filter(row => assigned.get(row[1])!.length), delta_base, review_root: request.review_root, focus: request.focus, exclusions: request.exclusions, ...(reduced ? { whole_scope: "code" as const } : {}), assigned: Object.fromEntries([...assigned].map(([unit, parts]) => [unit, byCapture(parts)])) } }
}
