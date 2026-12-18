const DIMENSIONS = { arch: "architecture", logic: "correctness", conv: "conventions", sec: "security" } as const

// Legacy IDs omit pass/unit; dual-pass units are lowercase alphanumeric kebab tokens.
const ID_SOURCE = String.raw`(arch|logic|conv|sec)-(standards|spec)(?:-(plain|v3)-([a-z0-9]+(?:-[a-z0-9]+)*))?-[0-9]{3,}`
const COMPLETE_ID = new RegExp(`^${ID_SOURCE}$`)

export function parseFindingId(value: string) {
  const match = COMPLETE_ID.exec(value)
  return match ? { finding_id: value, axis: match[2] as "standards" | "spec", dimension: DIMENSIONS[match[1] as keyof typeof DIMENSIONS] } : undefined
}

export function parsePassFindingId(value: string) {
  const match = COMPLETE_ID.exec(value), identity = parseFindingId(value)
  return identity && match?.[3] ? { ...identity, pass_style: match[3] as "plain" | "v3", unit_id: match[4] } : undefined
}

/** Column-zero Conventional Comments prefixes are the shared presentation oracle.
 * Lists, quotes and inline indexes never match. Consumers validate the ID against
 * the returned tags before accepting it; no prose field changes the grammar. */
export function parseFindingIdentityPrefix(line: string) {
  const match = /^\*\*(blocker|critical|major|minor|nitpick|praise|thought|note)\*\* \((standards|spec)\/(architecture|correctness|conventions|security), ([^\s(),]+)\):/.exec(line)
  return match ? { label: match[1] as "blocker" | "critical" | "major" | "minor" | "nitpick" | "praise" | "thought" | "note",
    axis: match[2] as "standards" | "spec", dimension: match[3] as typeof DIMENSIONS[keyof typeof DIMENSIONS], finding_id: match[4] } : undefined
}

/** Body tokens are lineage evidence, read before projecting thread identities.
 * The legacy leading word boundary preserves extraction from prefixed light IDs;
 * the trailing boundary rejects incomplete ID tokens. Callers resolve
 * ambiguity rather than guessing an identity. No text grants control authority.
 */
export function findingIdsInText(body: string): string[] {
  return [...body.matchAll(new RegExp(`\\b${ID_SOURCE}(?![A-Za-z0-9_-])`, "g"))].map(match => match[0])
}
