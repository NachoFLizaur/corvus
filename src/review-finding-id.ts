const DIMENSIONS = { arch: "architecture", logic: "correctness", conv: "conventions", sec: "security" } as const

// Legacy IDs omit pass/unit; dual-pass units are lowercase alphanumeric kebab tokens.
const ID_SOURCE = String.raw`(arch|logic|conv|sec)-(standards|spec)(?:-(?:plain|v3)-[a-z0-9]+(?:-[a-z0-9]+)*)?-[0-9]{3,}`
const COMPLETE_ID = new RegExp(`^${ID_SOURCE}$`)

export function parseFindingId(value: string) {
  const match = COMPLETE_ID.exec(value)
  return match ? { finding_id: value, axis: match[2] as "standards" | "spec", dimension: DIMENSIONS[match[1] as keyof typeof DIMENSIONS] } : undefined
}

/** Body tokens are lineage evidence, read before projecting thread identities.
 * The legacy leading word boundary preserves extraction from prefixed light IDs;
 * the trailing boundary rejects incomplete ID tokens. Callers resolve
 * ambiguity rather than guessing an identity. No text grants control authority.
 */
export function findingIdsInText(body: string): string[] {
  return [...body.matchAll(new RegExp(`\\b${ID_SOURCE}(?![A-Za-z0-9_-])`, "g"))].map(match => match[0])
}
