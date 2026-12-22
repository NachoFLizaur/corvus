import { Buffer } from "node:buffer"
import type { Identity } from "./review-document-shape"
import { inspectGenerations, readCurrentGeneration, receiptsFromDigest, type GenerationOptions } from "./review-generation-store"
import { submittedHere, type AuthenticatedHistory } from "./review-history"
import { deliveredReview, roundDigestOf } from "./review-payload"
import { parseReviewMarker, postedReviews, type PrOptions } from "./review-pr"
import { splitReview } from "./review-split"
import type { PublicationReceipt, ReceiptIdentity } from "./review-receipts"
import { parseRoundEntryName } from "./review-storage-class"

const plain = (text: string) => text.replace(/\r\n/g, "\n").trimEnd()

/** Receipts, for this call only, for rounds without one here that an unedited review by a trusted account proves: the review names the round
 * and its manifest digest, and its text is exactly the last (or only) post of what freeze writes for the saved candidate. Files and posts are untrusted until then.
 * A mismatch or an unreadable round leaves that round unproven; a failed GitHub read rejects, which the caller treats as nothing proven. */
export async function provenReceipts(reviewRoot: string, identity: Identity, receiptIdentity: ReceiptIdentity,
  history: Extract<AuthenticatedHistory, { ok: true }>, opts: GenerationOptions, prOptions: PrOptions): Promise<PublicationReceipt[]> {
  const inventory = inspectGenerations({ reviewRoot, identity: receiptIdentity }, opts)
  if (!inventory.ok || identity.mode !== "pr") return []
  const digestFor = (body: string, codeHead: string, round: number) => parseReviewMarker(body)?.marker
    === `<!-- corvus-review v2 path=.corvus/${receiptIdentity.namespace} head=${codeHead} round=${round} -->` ? roundDigestOf(body) : undefined
  const possible = inventory.recordLocations.flatMap(({ path, round }) => {
    const [codeHead, entry] = path.split("/"), query = { reviewRoot, identity: receiptIdentity, codeHead, round, allocationId: parseRoundEntryName(entry)!.allocationId }
    const posts = history.reviews.filter(review => review.commit_id === codeHead && submittedHere(review, identity) && digestFor(review.body, codeHead, round))
    return posts.length ? [{ query, posts }] : []
  })
  if (!possible.length) return []
  const { viewer, trusted, bodies } = await postedReviews(identity.owner, identity.repo, identity.pr_number, prOptions)
  if (viewer !== history.author.toLowerCase()) return []
  return possible.flatMap(({ query, posts }) => {
    for (const { id, user } of posts.reverse()) {
      const body = bodies.get(String(id)) ?? "", digest = digestFor(body, query.codeHead, query.round)
      if (!digest || !user || ![viewer, ...trusted].includes(user.toLowerCase())) continue
      try {
        const proven = receiptsFromDigest(query, digest, opts)
        const saved = readCurrentGeneration(query, { ...opts, receipts: { ...opts.receipts, proven } })
        if (saved.ok && saved.manifestDigest === digest
          && plain(splitReview(deliveredReview(JSON.parse(Buffer.from(saved.members["candidate.json"]).toString("utf8")), digest).request).at(-1)!.body) === plain(body)) return proven
      } catch {}
    }
    return []
  })
}
