# V2 Session-Store Fixtures

The `v2` directory contains a redacted real OpenCode 2.0.20 capture: one parent
session and one `explore` child. These are storage/CLI adapter inputs, not a
complete Corvus review or evidence that the review gate passes.

## Files And Materialization

| File | Contents |
| --- | --- |
| `v2/schema.sql` | Exact stopped-host table/index DDL for `session_v2` and `session_message` |
| `v2/data.sql` | All selected-table rows: 2 sessions and 10 messages |
| `v2/run.jsonl` | Paired parent CLI stream: 9 events |

No credential, project, instruction-blob or unrelated host tables are exported.
Both session tables are required; synthetic cases cover unrelated legacy tables
and explicit unavailability when either required table is missing.

Materialize into a new database, never a live host store:

```typescript
import { Database } from "bun:sqlite"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const directory = "src/__tests__/fixtures/session-store/v2"
const db = new Database(":memory:")
db.exec("PRAGMA foreign_keys = OFF;")
db.exec(readFileSync(join(directory, "schema.sql"), "utf8"))
db.exec(readFileSync(join(directory, "data.sql"), "utf8"))
db.close()
```

Foreign keys are disabled because the exact host DDL references the deliberately
omitted `project` table. The checker uses a file-backed copy opened read-only
after the materializer closes it; no database helper is added to product code.

## Observed Shapes And Linkage

- The parent reads `sample.txt`, attempts the absent `missing-sample.txt`, runs
  `pwd` through `shell`, and delegates a successful read to `explore`.
- The child's `session_v2.parent_id` equals the parent session ID. It is a column,
  not linkage inferred from assistant prose. Both sessions have `idle_outcome:
  "succeeded"`.
- The parent `subagent` call also records child identity/status in stored
  `state.metadata`; CLI JSONL nests these under `part.state.metadata.metadata`.
- `session_message.type` and `id` are columns, not fields of `data`. Read assistant
  `data.content[]` in `seq` order, then content-array order. Sequence gaps are
  retained; the parent's four tools share one assistant message.
- Stored tools use `type: "tool"`, `name` and `id`; CLI events use `type:
  "tool_use"`, `part.tool` and `part.id`. `part.partID` is a different identifier.
  Stored completed results are text blocks in `state.content`; CLI exposes
  `state.output`.
- The failed read has a structured stored `state.error` with `type:
  "tool.execution"` and `message: "File not found: missing-sample.txt"`; CLI uses
  the diagnostic string directly. Neither carries a successful output.
- The CLI contains parent events only; the child's read exists in the store.
  The CLI ends with terminal text and has no second `step_finish`. No completion
  event is synthesized, and usage sums only emitted `step_finish` events rather
  than substituting stored totals. Terminal text retains the host-catalog update
  response instead of being rewritten to match the requested one-line reply.

The selected-table records and paired CLI events are the fixture oracle. The
upstream storage/CLI shapes can also be inspected at commit
`84c9be93a56304a108f1a22df0c5d62c26d5b6ca`:
[session/sql.ts](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/core/src/session/sql.ts)
and [run/noninteractive.ts](https://github.com/anomalyco/opencode/blob/84c9be93a56304a108f1a22df0c5d62c26d5b6ca/packages/cli/src/run/noninteractive.ts).

## OpenCode 2.6.7 Capture

`v2.6/data.sql` adds the `session_part` table and one real 2.6.7 parent with two background children; apply it after `v2/schema.sql`. `v2.6/run.jsonl` holds only the parent's five paired tool events. Assistant `content` is empty and parts live in `session_part`. Each child's result is a later `synthetic` message, absent from the CLI stream. Unused rows and columns are dropped, and trimmed text is marked `[trimmed]`; IDs, order and times are unchanged.

## Redaction And Preservation

Capture project paths are replaced consistently with `/fixture/v2/project` in
SQL JSON and CLI strings, including tool inputs, results, metadata and raw inputs.
Checkout/home placeholders are `/fixture/corvus` and `/home/fixture-user` where
present. Prompt text was redacted: the sample greeting and missing-file name use
neutral wording throughout paired inputs, outputs, errors and assistant text.
One tool namespace in the closing assistant text is renamed to `search` in both files.
The parent system-message text at sequence 29 retains only its first 120
characters plus an explicit truncation marker.

Session/message/tool IDs, timestamps, models, state/status, ordering, SQL NULLs,
cost/token values and all selected rows/events are preserved. Only the documented
text substitutions and system-text truncation differ from the capture. SQL string
quoting doubles apostrophes; embedded JSON remains text. Credential and personal
path checks were applied before export, but are not a general secret-detection
guarantee. Raw host stores and sandboxes must remain private.

## Synthetic Fixtures

`synthetic-fixtures.ts` provides explicitly synthetic audit inputs, not additional
host observations. Its materializer loads the captured DDL/data into a fresh
file-backed database. Without a tool argument, it returns after loading that
capture; with a tool argument, it adds a separate parent/child/grandchild tree.
It does not edit the capture files and contains no assertions, checker calls or test runner.

Cases cover bookkeeping success, disclosed failure and contradiction; structured
errors paired with CLI diagnostics; shell discipline; native patch sources and
move destinations; malformed inputs; write/edit targets; and missing or corrupted
evidence. Failed child calls, descendant shells, writes and nested grandchildren
are synthetic, because they were not observed in the real capture. Missing CLI
terminal text is not replaced with DB prose to invent a disclosure.
