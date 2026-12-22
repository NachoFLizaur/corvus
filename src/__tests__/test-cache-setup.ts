import { afterAll } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const cache = realpathSync(mkdtempSync(join(tmpdir(), "corvus-test-cache-")))
process.env.XDG_CACHE_HOME = cache
process.env.CORVUS_TEST_CACHE_HOME = cache
const cleanup = () => rmSync(cache, { recursive: true, force: true })
// Bun's test runner can finish without emitting the process exit event.
afterAll(cleanup)
process.on("exit", cleanup)
