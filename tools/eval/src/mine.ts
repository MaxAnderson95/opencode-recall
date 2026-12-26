import { mkdirSync } from "node:fs"
import path from "node:path"
import { Database } from "bun:sqlite"

import { Effect } from "effect"
import { paths as evalPaths } from "./config.ts"
import type { Label } from "./score.ts"

type Row = { session_id: string; time_created: number; data: string }
type Part = {
  type: string
  name?: string
  state?: { status?: string; input?: Label["filters"] & { query?: unknown; session_id?: unknown } }
}

/** The ordered scan needs just the most recent search and its distinct clicks, never the tool outputs. */
export function mine(db: Database) {
  const rows = db.query<Row, []>(
    `select session_id, time_created, data from session_message
     where data like '%"recall_search"%' or data like '%"recall_expand"%' or data like '%"recall_inspect"%'
     order by session_id, seq`,
  )
  let messages = 0
  const byTool: Record<string, number> = {}
  const labels: Label[] = []
  let search: (Omit<Label, "relevant"> & { relevant: Set<string> }) | undefined
  const finish = () => {
    if (search?.relevant.size) labels.push({ ...search, relevant: [...search.relevant] })
    search = undefined
  }

  for (const row of rows.iterate()) {
    messages++
    if (search && search.from_session !== row.session_id) finish()
    let parsed: { content?: Part[] }
    try {
      parsed = JSON.parse(row.data)
    } catch {
      continue
    }
    for (const part of parsed.content ?? []) {
      if (part?.type !== "tool" || !part.name?.startsWith("recall_") || part.state?.status !== "completed") continue
      byTool[part.name] = (byTool[part.name] ?? 0) + 1
      const input = part.state.input ?? {}
      if (part.name === "recall_search") {
        finish()
        const query = typeof input.query === "string" ? input.query.trim() : ""
        if (!query) continue
        const { directory, since, until, mode, scope } = input
        search = {
          query,
          filters: { directory, since, until, mode, scope },
          relevant: new Set(),
          from_session: row.session_id,
          time: row.time_created,
        }
      } else if (search && typeof input.session_id === "string" && input.session_id.startsWith("ses_")) {
        search.relevant.add(input.session_id)
      }
    }
  }
  finish()

  // A frozen corpus can only hold OpenCode v2 sessions.
  const known = new Set<string>()
  for (const { id } of db.query<{ id: string }, []>("select id from session_v2").iterate()) known.add(id)
  const scoreable = labels
    .map((l) => ({ ...l, relevant: l.relevant.filter((s) => known.has(s)) }))
    .filter((l) => l.relevant.length > 0)
  return { messages, byTool, labels, scoreable }
}

if (import.meta.main) {
  const paths = await Effect.runPromise(evalPaths)
  using db = new Database(paths.opencodeDb, { readonly: true })
  const { messages, byTool, labels, scoreable } = mine(db)
  console.log(`messages mentioning a recall tool: ${messages}`)
  console.log("calls by tool:", byTool)
  console.log(`labeled queries (search followed by an expand/inspect): ${labels.length}`)
  const multi = labels.filter((l) => l.relevant.length > 1).length
  console.log(`  with >1 clicked session: ${multi}`)
  const filtered = labels.filter((l) => l.filters.directory || l.filters.since || l.filters.until).length
  console.log(`  carrying a directory/date filter: ${filtered}`)
  console.log(`scoreable against OpenCode's v2 sessions: ${scoreable.length}`)

  mkdirSync(path.dirname(paths.labels), { recursive: true })
  await Bun.write(paths.labels, JSON.stringify(scoreable, null, 1))
  console.log("\nsample queries:")
  for (const l of scoreable.slice(0, 12)) console.log(`  [${l.relevant.length}] ${l.query.slice(0, 95)}`)
}
