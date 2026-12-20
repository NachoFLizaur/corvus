import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

const cases: Array<{ name: string; hosts: Record<string, string>; selected: string; status: number }> = [
  { name: "both names", hosts: { opencode2: "2.0.20", opencode: "1.0.0" }, selected: "opencode2", status: 0 },
  { name: "only opencode", hosts: { opencode: "2.0.20" }, selected: "opencode", status: 0 },
  { name: "invalid first host", hosts: { opencode2: "1.0.0", opencode: "2.0.20" }, selected: "opencode2", status: 1 },
]

test.each(cases)("host PATH fallback uses the first existing name: $name", ({ hosts, selected, status }) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "corvus-smoke-host-")))
  directories.push(directory)
  const bin = join(directory, "bin")
  mkdirSync(bin)
  for (const name of ["bun", "perl", "mkdir", "mktemp"]) {
    const executable = Bun.which(name)
    if (!executable) throw new Error(`Missing executable: ${name}`)
    symlinkSync(executable, join(bin, name))
  }
  for (const [name, version] of Object.entries(hosts)) {
    writeFileSync(join(bin, name), `#!/bin/bash\n[[ "$#" == 1 && "$1" == --version ]] || exit 2\nprintf '%s\\n' '${version}'\n`)
    chmodSync(join(bin, name), 0o700)
  }
  const result = Bun.spawnSync(["/bin/bash", "-c", `
set -euo pipefail
source "$1"
unset CORVUS_SMOKE_OPENCODE_V2
for name in smoke_host_help smoke_row smoke_error smoke_rows smoke_live_digest smoke_live_assert smoke_v2_api_read smoke_v2_plugin_state smoke_free_port smoke_host_prepare; do
  declare -F "$name" >/dev/null
done
smoke_live_digest() { printf 'stub-digest\\n'; }
smoke_free_port() { printf '49152\\n'; }
smoke_host_help
status=0
smoke_host_prepare v2 || status=$?
[[ "$status" == "$SMOKE_EXPECTED_STATUS" && "$CLI" == "$SMOKE_EXPECTED_CLI" ]]
[[ "$SMOKE_HOST_VERSION" == "$SMOKE_EXPECTED_VERSION" && "$SMOKE_LIVE_BEFORE" == stub-digest && -d "$WORK" ]]
bun -e '
  const expected = {
    CLI: process.env.SMOKE_EXPECTED_CLI, SMOKE_ORIGINAL_CONFIG: process.env.HOME + "/.config",
    XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    TMPDIR: process.env.TMPDIR, SHELL: "/bin/bash", npm_config_cache: process.env.XDG_CACHE_HOME + "/npm-cache", SMOKE_PORT: "49152",
  }
  for (const [name, value] of Object.entries(expected)) {
    if (!value || process.env[name] !== value) throw new Error("Missing or invalid export: " + name)
    if ((name.startsWith("XDG_") || name === "TMPDIR") && !value.startsWith(process.env.CORVUS_SMOKE_TMP_ROOT + "/smoke-v2.")) throw new Error("Non-isolated export: " + name)
  }
  console.log("interface exports present")
'
printf 'selected=%s status=%s\\n' "$CLI" "$status"
`, "bash", resolve(import.meta.dirname, "../../scripts/host.sh")], {
    env: { ...process.env, HOME: directory, PATH: bin, XDG_CONFIG_HOME: "", CORVUS_SMOKE_TMP_ROOT: directory,
      SMOKE_EXPECTED_STATUS: String(status), SMOKE_EXPECTED_CLI: join(bin, selected), SMOKE_EXPECTED_VERSION: hosts[selected] },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stdout.toString()).toContain("unset: warned PATH lookup of opencode2, then opencode")
  expect(result.stdout.toString()).toContain("interface exports present")
  expect(result.stdout.toString()).toContain(`selected=${join(bin, selected)} status=${status}`)
  expect(result.stderr.toString()).toContain("falling back to PATH lookup of opencode2, then opencode")
  if (status) expect(result.stderr.toString()).toContain("host major-version mismatch")
})
