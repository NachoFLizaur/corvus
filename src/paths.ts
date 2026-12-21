import { realpathSync } from "node:fs"
import { resolve } from "node:path"

/**
 * Package-relative paths for the plugin entry (`src/server.ts`).
 *
 * Resolution is relative to this module's own directory: sources sit at
 * `src/` depth and the built bundle sits at `dist/` depth, so the package
 * root is always one level up. Resolution uses portable
 * `import.meta.dirname` rather than the Bun-only variant, so the built
 * bundle also runs under plain Node.
 */
export const root = realpathSync(resolve(import.meta.dirname, ".."))

export const agentDir = resolve(root, "agent")

export const commandDir = resolve(root, "command")

export const skillDir = resolve(root, "skill")
