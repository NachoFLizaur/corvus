import { existsSync, statSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { Database } from "bun:sqlite"

type RecordValue = Record<string, unknown>
export type StoredModel = { providerID: string; modelID: string; variant?: string }
export type StoredSession = { id: string; agent: string; parentID: string; parts: RecordValue[]; models: { messageID: string; agent?: string; model?: StoredModel }[] }
export type SessionStoreResult =
  | { available: true; schema: "v2"; parent: StoredSession; descendants: StoredSession[] }
  | { available: false; reason: string }

function record(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid stored object")
  return value as RecordValue
}
const text = (value: unknown) => typeof value === "string" ? value : ""

function storedModel(value: unknown): StoredModel | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const model = value as RecordValue
  if (![model.providerID, model.id].every(item => typeof item === "string" && item.length > 0 && !/[\s\x00-\x1f\x7f=#]/.test(item))
    || text(model.providerID).includes("/") || model.variant !== undefined && (typeof model.variant !== "string" || !model.variant || /[\s\x00-\x1f\x7f=#]/.test(model.variant))) return undefined
  return { providerID: text(model.providerID), modelID: text(model.id), ...(typeof model.variant === "string" ? { variant: model.variant } : {}) }
}

function outputText(name: string, content: unknown): string {
  if (!Array.isArray(content)) throw new Error("missing stored tool content")
  const blocks = content.map(record)
  if (blocks.some(block => typeof block.type !== "string" || block.type === "text" && typeof block.text !== "string")) {
    throw new Error("invalid stored tool content")
  }
  const texts = blocks.filter(block => block.type === "text").map(block => text(block.text))
  if (name === "shell" || name === "bash") return texts[0] ?? ""
  const joined = texts.filter(Boolean).join("\n")
  if (name !== "read" || !joined.startsWith("{")) return joined
  let page: RecordValue
  try { page = record(JSON.parse(joined)) } catch { return joined }
  if (typeof page.content === "string" && (page.type === "text-page" || page.encoding === "utf8")) return page.content
  if (!Array.isArray(page.entries)) return joined
  return page.entries.flatMap(entry => typeof entry === "string" ? [entry]
    : entry && typeof entry === "object" && "path" in entry && typeof entry.path === "string" ? [entry.path] : []).join("\n")
}

function validatePart(part: RecordValue, sessionID: string): RecordValue {
  if (!text(part.type) || part.sessionID !== undefined && part.sessionID !== sessionID) throw new Error("invalid stored part identity")
  if (part.type === "tool") {
    const state = record(part.state)
    if (!text(part.tool) || !text(state.status)) throw new Error("invalid stored tool")
    record(state.input)
    if (state.status === "error" && typeof state.error !== "string"
      && typeof record(state.error).message !== "string") throw new Error("invalid stored tool error")
  }
  if (part.type === "text" && typeof part.text !== "string") throw new Error("invalid stored text")
  return { ...part, sessionID }
}

/** Only the host's own result row settles a background child, at the position where it reached the parent. The tag is anchored because
 * child text follows it; a tag disagreeing with the row's state (`running`) is partial. Descriptions tell continuations of one child apart. */
function settleBackground(parts: RecordValue[], result: RecordValue) {
  const { source, childID, state } = record(result.metadata ?? {})
  if (source !== "subagent" || !["completed", "error", "cancelled"].includes(text(state))
    || !text(result.text).startsWith(`<background-result kind="subagent" sessionID="${childID}" state="${state}" `)) return
  const call = parts.find(part => part.settled === null && record(record(part.state).metadata).sessionID === childID
    && record(record(part.state).input).description === result.description)
  if (!call) return
  const stored = record(call.state)
  Object.assign(call, { settled: parts.length - 1, state: { ...stored, metadata: { ...record(stored.metadata), status: state } } })
}

/** Read stopped-host v2 evidence atomically and read-only before scoring; missing/invalid evidence returns unavailable, never empty success.
 * Hard audits fail and bookkeeping requires disclosure; no host/disclosure bypass or invented CLI events. */
export function readSessionStore(dbPath: string | undefined, parentID: string, includeDescendants = true): SessionStoreResult {
  let db: Database | undefined
  try {
    if (!dbPath || !existsSync(dbPath) || !parentID) throw new Error("host DB and parent session required")
    const wal = dbPath + "-wal", immutable = !existsSync(wal) || statSync(wal).size === 0
    db = new Database(pathToFileURL(dbPath).href + `?mode=ro${immutable ? "&immutable=1" : ""}`, { readonly: true })
    const connection = db
    return connection.transaction((): SessionStoreResult => {
      const tables = new Set((connection.query("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map(row => row.name))
      if (!tables.has("session_v2") || !tables.has("session_message")) {
        throw new Error("unknown/incomplete session storage schema")
      }
      type SessionRow = { id: string; agent: string | null; parent_id: string | null }
      const readSession = (row: SessionRow): StoredSession => {
        if (!text(row.id)) throw new Error("invalid stored session")
        const messages = connection.query("select id, type, data from session_message where session_id = ? order by seq, id").all(row.id) as { id: string; type: string; data: string }[]
        const models: StoredSession["models"] = [], parts: RecordValue[] = [], contents = new Map<string, RecordValue[]>()
        // Newer hosts keep parts in their own table; both foreign keys must name this session, so a misplaced row cannot supply content.
        type PartRow = { message_id: string; session_id: string; ordinal: number; type: string; call_id: string | null; data: string; owner: string | null; message_type: string | null }
        const rows = !tables.has("session_part") ? [] : connection.query(`select p.*, m.session_id as owner, m.type as message_type from session_part p
          left join session_message m on m.id = p.message_id where p.session_id = ? or m.session_id = ? order by p.message_id, p.ordinal`).all(row.id, row.id) as PartRow[]
        for (const part of rows) {
          const data = record(JSON.parse(part.data)), own = contents.get(part.message_id) ?? []
          if (part.owner !== part.session_id || part.message_type !== "assistant" || part.ordinal !== own.length || part.type !== data.type
            || part.call_id !== (data.type === "tool" ? data.id : null)) throw new Error("missing or misplaced stored part")
          contents.set(part.message_id, [...own, data])
        }
        for (const message of messages) {
          const data = record(JSON.parse(message.data))
          if (!text(message.type)) throw new Error("invalid stored message type")
          if (message.type === "synthetic") settleBackground(parts, data)
          if (message.type !== "assistant") continue
          models.push({ messageID: message.id, ...(text(data.agent) ? { agent: text(data.agent) } : {}), model: storedModel(data.model) })
          if (!Array.isArray(data.content)) throw new Error("invalid assistant content")
          parts.push(...[...contents.get(message.id) ?? [], ...data.content].map(value => {
            const item = record(value)
            if (!["text", "reasoning", "tool"].includes(text(item.type))) throw new Error("invalid assistant content type")
            if (item.type !== "tool") return validatePart({ ...item, messageID: message.id }, row.id)
            if (!text(item.id) || !text(item.name)) throw new Error("invalid v2 tool identity")
            const state = record(item.state)
            // Failed CLI tool_use events omit output, even when storage retains partial content.
            const projected = { ...state, ...(state.status === "completed" ? { output: outputText(text(item.name), state.content) } : {}) }
            const background = state.status === "completed" && (state.metadata as RecordValue | undefined)?.status === "running"
            return validatePart({ ...item, tool: item.name, callID: item.id, messageID: message.id, state: projected,
              ...(background && ["subagent", "task"].includes(text(item.name)) ? { settled: null } : {}) }, row.id)
          }))
        }
        if (!parts.length) throw new Error(`missing session parts: ${row.id}`)
        return { id: row.id, agent: text(row.agent), parentID: text(row.parent_id), parts, models }
      }
      const root = connection.query("select id, agent, parent_id from session_v2 where id = ?").get(parentID) as SessionRow | null
      if (!root) throw new Error(`missing parent session: ${parentID}`)
      const parent = readSession(root), descendants: StoredSession[] = [], seen = new Set([parentID])
      const pending = [parentID]
      while (includeDescendants && pending.length) {
        const rows = connection.query("select id, agent, parent_id from session_v2 where parent_id = ? order by time_created, id").all(pending.shift()!) as SessionRow[]
        for (const row of rows) {
          if (seen.has(row.id)) throw new Error("cyclic child session tree")
          seen.add(row.id)
          descendants.push(readSession(row))
          pending.push(row.id)
        }
      }
      return { available: true, schema: "v2", parent, descendants }
    })()
  } catch (error) {
    return { available: false, reason: `unavailable session evidence: ${String(error)}` }
  } finally { db?.close() }
}
