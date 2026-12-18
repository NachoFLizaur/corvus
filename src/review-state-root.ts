import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { basename, dirname, isAbsolute, resolve } from "node:path"
import { isLightClassPath } from "./review-storage-class"
import { lightReviewDirectory } from "./review-worktree"

export const REVIEW_LOCATION_ARGS = ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "--show-toplevel"]
type GitResult = { code: number; stdout: string; stderr: string }

/** Git's common/admin/top-level directories are read before registering state
 * executors or resolving namespaces. Linked trees use the parent of the common
 * .git directory; ordinary trees use their top-level. Non-repositories keep the
 * session fallback. Unknown/unsupported layouts return an empty root, so state
 * consumers reject rather than write ephemeral history. No tool/config disables
 * this derivation. This read does not protect against later external replacement. */
export async function reviewStateDirectory(cwd: string, read?: (args: string[]) => Promise<GitResult>): Promise<string> {
  if (typeof cwd !== "string" || !isAbsolute(cwd) || /[\0\r\n]/.test(cwd)) return ""
  try {
    const result = read ? await read([...REVIEW_LOCATION_ARGS]) : (() => {
      const child = spawnSync("git", REVIEW_LOCATION_ARGS, { cwd, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] })
      return { code: child.status ?? -1, stdout: child.stdout ?? "", stderr: child.stderr ?? "" }
    })()
    if (result.code !== 0) return /not a git repository/i.test(result.stderr) ? fs.realpathSync(cwd) : ""
    const paths = result.stdout.trimEnd().split("\n")
    if (paths.length !== 3 || paths.some(path => !isAbsolute(path) || /[\0\r]/.test(path))) return ""
    const [common, admin, top] = paths.map(path => fs.realpathSync(path))
    if (common === admin) return top
    // A separate external git-dir has no safe parent-as-main-tree inference.
    if (basename(common) !== ".git" || !fs.statSync(common).isDirectory()) return ""
    return dirname(common)
  } catch { return "" }
}

/** Host-derived full root and existing locate receipts select storage before
 * state I/O. Light retains its located-repo/session fallback; a writer selects
 * that fallback only for a light-class artifact. Full paths cannot widen the
 * host-derived main-tree boundary. Missing roots fail in each contained executor;
 * no evidence/config bypasses this routing or grants new locate authority. */
export function reviewStorageDirectory(session: string, full: string, input: unknown, caller: unknown): string {
  if (typeof session !== "string" || !isAbsolute(session)) return full
  const located = lightReviewDirectory(session, input, caller)
  if (located !== session || caller === "corvus-review-light") return located
  if (caller === "pr-comment-writer") {
    const path = input && typeof input === "object" ? Object.getOwnPropertyDescriptor(input, "artifactPath")?.value : undefined
    if (typeof path === "string") {
      const prefix = resolve(session, ".corvus") + "/"
      const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path.startsWith(".corvus/") ? path.slice(8) : ""
      if (isLightClassPath(relative)) return session
    }
  }
  return full
}
