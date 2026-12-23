export const FINDING_LABELS = { blocker: 5, critical: 4, major: 3, minor: 2, nitpick: 1, praise: 0, thought: 0, note: 0 }
export const FINDING_PREFIXES = { architecture: "arch", correctness: "logic", conventions: "conv", security: "sec" } as const
const DIMENSIONS = { arch: "architecture", logic: "correctness", conv: "conventions", sec: "security" } as const

// Legacy IDs omit pass/unit; dual-pass units are lowercase alphanumeric kebab tokens.
const ID_SOURCE = String.raw`(arch|logic|conv|sec)-(standards|spec)(?:-(?:plain|v3)-[a-z0-9]+(?:-[a-z0-9]+)*)?-[0-9]{3,}`
const COMPLETE_ID = new RegExp(`^${ID_SOURCE}$`)

export function parseFindingId(value: string) {
  const match = COMPLETE_ID.exec(value)
  return match ? { finding_id: value, axis: match[2] as "standards" | "spec", dimension: DIMENSIONS[match[1] as keyof typeof DIMENSIONS] } : undefined
}

export function parsePassFindingId(value: string) {
  const identity = parseFindingId(value)
  const match = /^(?:arch|logic|conv|sec)-(?:standards|spec)-(plain|v3)-(.+)-[0-9]{3,}$/.exec(value)
  return identity && match ? { ...identity, pass_style: match[1] as "plain" | "v3", unit_id: match[2] } : undefined
}

export function parseFindingIdentityPrefix(line: string) {
  const match = /^\*\*(blocker|critical|major|minor|nitpick|praise|thought|note)\*\* \((standards|spec)\/(architecture|correctness|conventions|security), ([^\s(),]+)\):/.exec(line)
  if (!match) return undefined
  const identity = parseFindingId(match[4])
  return identity?.axis === match[2] && identity.dimension === match[3]
    ? { ...identity, label: match[1] as "blocker" | "critical" | "major" | "minor" | "nitpick" | "praise" | "thought" | "note" } : undefined
}

/** Body tokens are lineage evidence, read before projecting thread identities.
 * The legacy leading word boundary preserves extraction from prefixed light IDs;
 * the trailing boundary rejects incomplete ID tokens. Callers resolve
 * ambiguity rather than guessing an identity. No text grants control authority.
 */
export function findingIdsInText(body: string): string[] {
  return [...body.matchAll(new RegExp(`\\b${ID_SOURCE}(?![A-Za-z0-9_-])`, "g"))].map(match => match[0])
}
