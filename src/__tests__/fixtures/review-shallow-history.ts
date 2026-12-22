import { createFixtureRepository, createShallowClone } from "./review-repo-preservation"

export function createBoundaryHistory() {
  const source = createFixtureRepository()
  let repo: ReturnType<typeof createShallowClone> | undefined
  try {
    const root = source.git(["rev-parse", "HEAD"]).toString().trim(), tree = source.git(["rev-parse", "HEAD^{tree}"]).toString().trim()
    let sequence = 0
    const commit = (...parents: string[]) => source.git(["commit-tree", tree, ...parents.flatMap(parent => ["-p", parent])], { input: `history ${++sequence}\n` }).toString().trim()
    const a = commit(root), b = commit(a), head = commit(a, b), base = commit(b, a)
    source.git(["update-ref", "refs/heads/main", head])
    source.git(["branch", "base", base])
    repo = createShallowClone(source, 2)
    repo.git(["fetch", "--depth=2", "origin", base])
    repo.git(["update-ref", "refs/heads/base", base])
    return { source, repo, a, b, head, base, cleanup() { repo!.cleanup(); source.cleanup() } }
  } catch (error) { repo?.cleanup(); source.cleanup(); throw error }
}
