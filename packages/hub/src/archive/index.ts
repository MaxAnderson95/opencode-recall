/**
 * The Archive module: the only code that knows the hub's SQL schema.
 *
 * Every statement lives behind this interface. Callers hand it validated
 * protocol values and get plain results back.
 */
import { Database } from "bun:sqlite"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import {
  transcriptBlock,
  type Expand,
  type Inspect,
  type Manifest,
  type Message,
  type Part,
  type Responses,
  type Search,
  type SearchHit,
  type SearchResult,
  type Snapshot,
  type SpaceRecipe,
  type SummaryGet,
  type SummaryPut,
  type Tombstone,
  type Transcript,
  type WindowMessage,
} from "@opencode-recall/protocol"
import { Context, Effect, Layer, Option, Schema, type Scope } from "effect"
import { Embedder, type EmbeddingModel } from "../embedder.ts"
import { DEFAULT_CHUNKING, RENDERING_VERSION, renderChunks, type ChunkParams, type ChunkSource } from "./chunks.ts"
import { SEGMENTED, migrations } from "./migrations.ts"
import { clean, cut, ftsQuery, fuse, makeSnippet, middleOut, queryTokens, segments } from "./text.ts"
import { createMatrix, loadCapacity, type Matrix, type MatrixStats, type VectorRow } from "./vectors.ts"

export const SCHEMA_VERSION = migrations.length

const TOKEN_PREFIX = "opencode-recall_"

/** One host. Outlives any single token, so rotating tokens never changes attribution. */
export type Source = { id: number; name: string }

/** The vector matrix's {@link MatrixStats}, with the dimension of its rows. */
export type VectorStats = MatrixStats & { dims: number }

export type TokenInfo = { id: number; source: string; timeCreated: number }

/** How `putSnapshot` resolved a snapshot against the copy the archive holds (§5 acceptance). */
export type PutResult = "archived" | "rewound" | "unchanged" | "stale_revision" | "hash_divergence" | "tombstoned"

/** Whether `putSummary` cached a summary, or refused it because the archive moved past its content. */
export type SummaryPutResult = "stored" | "stale_revision"

/** The archive was migrated by a newer binary; it was left untouched. */
export class NewerSchema extends Schema.TaggedError<NewerSchema>()("Archive.NewerSchema", {
  message: Schema.String,
  found: Schema.Number,
}) {}

/** The embedder answered with the wrong number of vectors or the wrong dimensions; nothing was stored. */
export class BadVectors extends Schema.TaggedError<BadVectors>()("Archive.BadVectors", { message: Schema.String }) {}

/** The active space's vectors were made by another model than this hub's embedder runs. */
class ModelMismatch extends Schema.TaggedError<ModelMismatch>()("Archive.ModelMismatch", { message: Schema.String }) {}

/** A rebuilt space was asked to activate with chunks still unembedded; nothing changed. */
export class Incomplete extends Schema.TaggedError<Incomplete>()("Archive.Incomplete", {
  message: Schema.String,
  pending: Schema.Number,
}) {}

/**
 * A new vector space of the configured recipe, chunked from every held session and not yet
 * searched. Until `activate` succeeds the active space is untouched, and an abandoned rebuild is
 * dropped by the next `reclaim` or `rebuild`.
 */
export interface Rebuild {
  readonly recipe: SpaceRecipe
  /** Chunks in the new space, every one waiting to be embedded when the rebuild starts. */
  readonly chunks: number
  /** Embed up to `limit` of the new space's unembedded chunks and return how many; 0 once none are left. */
  readonly embedNext: (limit: number) => Effect.Effect<number, Embedder.Failed | BadVectors>
  /**
   * In one transaction, make the new space the active one and drop the superseded space with its
   * chunks and vectors. Fails with {@link Incomplete}, changing nothing, while any chunk is unembedded.
   */
  readonly activate: Effect.Effect<void, Incomplete>
}

export interface Interface {
  /** Schema versions before and after the migrations applied by this open. */
  readonly migration: { from: number; to: number }
  /**
   * Resolve the snapshot against the held copy by position `(lastActivity, revision)` and, when it
   * is accepted, make the archive hold exactly the snapshot in one transaction, attributing it to
   * `sourceId`. The snapshot is applied as a diff: a held message it repeats unchanged keeps its
   * parts, segments, and FTS rows, a held chunk that renders again unchanged keeps its id and vector,
   * and only the rest is deleted or written. Acceptance drops the session's cached summaries and
   * divergences. A matching content hash is `unchanged` at any position and moves nothing.
   *
   * A tombstoned session is `tombstoned` unless the snapshot's last activity is after the deletion
   * time, or the tombstone is an exclusion `sourceId` recorded; such a snapshot is archived and
   * clears the tombstone.
   *
   * A `rewound` acceptance is recorded, and a `hash_divergence` is kept as a condition of the
   * session until a copy of it is accepted, it is deleted, or the refused source sends the held
   * content; see `status`.
   */
  readonly putSnapshot: (snapshot: Snapshot, sourceId: number) => Effect.Effect<PutResult>
  /**
   * Delete the session and its transcript, and record a tombstone so no snapshot active at or
   * before the deletion time can bring it back. Of two tombstones for one session the later
   * deletion is kept. A held copy active after the deletion time wins and the tombstone is a
   * no-op, so a retried old deletion cannot remove a later re-import. `removed` is whether a copy
   * was deleted.
   */
  readonly putTombstone: (tombstone: Tombstone, sourceId: number) => Effect.Effect<{ removed: boolean }>
  /**
   * Every held session's position and hash, and every tombstone, across all sources. A tombstone
   * is `excludedByCaller` when it is an exclusion `callerSourceId` recorded.
   */
  readonly manifest: (callerSourceId: number) => Effect.Effect<Manifest>
  /**
   * Sessions across every source ranked by fusing a BM25 branch and a cosine branch over the
   * active space (or by one alone, per `mode`), each with its best hits. Every filter is applied
   * before either branch's candidate cut. The query's tokens must all match (each quoted as a
   * phrase); when none do and there are several tokens, any may match. `ownSource` compares each
   * session's source against `callerSourceId`.
   *
   * The query is embedded first, in the request. If that fails, or the embedder cannot produce
   * vectors for the active space, the lexical branch still runs and `semanticUnavailable` says why.
   */
  readonly search: (search: Search, callerSourceId: number) => Effect.Effect<Responses["search"]>
  /**
   * Look inside the session `inspect.session` names: an exact id, else the most recently updated
   * session with that slug. With a non-blank query, both branches run as `search` runs them,
   * restricted to that session, and are fused per message; in hybrid mode semantic hits below 0.55
   * cosine are dropped first, since within one session nothing else competes to bury a weak one.
   * Without a query, its user turns.
   */
  readonly inspect: (inspect: Inspect, callerSourceId: number) => Effect.Effect<Responses["inspect"]>
  /** A window of the named session's messages, centered on `expand.messageId` or ending the session. */
  readonly expand: (expand: Expand, callerSourceId: number) => Effect.Effect<Responses["expand"]>
  /**
   * The named session rendered whole, one block per message with its text cut to
   * `transcript.maxChars`, then middle-out truncated to `transcript.budget` characters, with the
   * content hash it was read at and counts of what was cut.
   */
  readonly transcript: (transcript: Transcript, callerSourceId: number) => Effect.Effect<Responses["transcript"]>
  /** The summary cached under the key for the content the archive holds now for the named session. */
  readonly getSummary: (key: SummaryGet, callerSourceId: number) => Effect.Effect<Responses["summary.get"]>
  /**
   * Cache a summary under its key, recording the held revision. `stale_revision`, storing nothing,
   * unless the archive holds exactly `summary.contentHash` for the session. Accepting a snapshot or
   * a tombstone for a session drops every summary cached for it.
   */
  readonly putSummary: (summary: SummaryPut) => Effect.Effect<SummaryPutResult>
  /**
   * Embed up to `limit` chunks waiting in the active space's queue, oldest first, and return how
   * many were taken from it (0 once it is empty, or when the embedder does not match the active
   * space). Fails, embedding nothing, when the embedder fails; the chunks stay queued.
   */
  readonly embedPending: (limit: number) => Effect.Effect<number, Embedder.Failed | BadVectors>
  /**
   * Drop every inactive space with its chunk set and vectors: what an interrupted rebuild left.
   * Returns how many chunks went with them. Only the process holding the archive (`serve` or
   * `reindex`) may call it, since an inactive space may be a rebuild in progress.
   */
  readonly reclaim: () => Effect.Effect<number>
  /**
   * Start building a space of the configured recipe, reclaiming any abandoned one first, or
   * nothing when the active space already has that recipe. Chunking every held session runs in
   * one transaction, so this blocks for as long as that takes. Nothing else may write meanwhile:
   * a snapshot accepted during a rebuild is chunked only into the active space.
   */
  readonly rebuild: () => Effect.Effect<Option.Option<Rebuild>>
  /**
   * Mint a token for the named source, creating the source if it is new.
   * The returned value is the only copy; the archive keeps just its hash.
   */
  readonly issueToken: (source: string) => Effect.Effect<string>
  readonly listTokens: () => Effect.Effect<TokenInfo[]>
  /** Delete the token so the next request presenting it fails. False if no such token. */
  readonly revokeToken: (id: number) => Effect.Effect<boolean>
  /** The source a presented token maps to. Compares against every live token in constant time. */
  readonly authenticate: (token: string) => Effect.Effect<Option.Option<Source>>
  /** Counts, the active space, and the recorded rewinds and standing divergences, in one read. */
  readonly status: () => Effect.Effect<Responses["status"]>
  /**
   * Load the active space's vectors into memory now rather than on the first semantic search,
   * which would otherwise wait for them: 27 s from a cold disk at 77,000 vectors.
   */
  readonly loadVectors: () => Effect.Effect<void>
  /** The in-memory vector matrix's size, or none while it is not loaded. */
  readonly vectorStats: () => Effect.Effect<Option.Option<VectorStats>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode-recall/hub/Archive") {}

/**
 * Open (creating if needed) and migrate the archive at `path`, or `:memory:`, closing it with the
 * scope. Fails with {@link NewerSchema}, without touching the database, when it was migrated by a
 * newer binary.
 *
 * `configured` is the recipe this hub is set to build, by default the embedder's model with the
 * default chunking. An archive with no active vector space gets one of that recipe, and every held
 * session is chunked into it. An existing active space is kept even when it differs (see
 * `status().activeSpace.matchesConfigured`); only a `rebuild` replaces it. The embedder answers
 * queries and fills the queue only while it runs the active space's model; `rebuild` needs it to
 * run the configured one.
 */
export const make = Effect.fn("Archive.make")(function* (
  path: string,
  configured?: SpaceRecipe,
): Effect.fn.Return<Interface, NewerSchema, Embedder.Service | Scope.Scope> {
  const embedder = yield* Embedder.Service
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new Database(path, { create: true, strict: true })),
    (db) => Effect.sync(() => db.close()),
  )
  db.run("PRAGMA foreign_keys = ON")
  // `token` subcommands write while `serve` holds the same file.
  db.run("PRAGMA busy_timeout = 5000")
  if (path !== ":memory:") db.run("PRAGMA journal_mode = WAL")
  const migration = yield* migrate(db)
  return bind(db, migration, embedder, configured ?? recipeFor(embedder.model, DEFAULT_CHUNKING))
})

/** The archive at `path` as the {@link Service}, closed when the layer is released. */
export const layer = (path: string, configured?: SpaceRecipe) => Layer.effect(Service, make(path, configured))

/**
 * The recipe of the active space in the archive at `path`, read without opening it for writing or
 * migrating it: none when there is no such file or it has no active space yet.
 */
export const activeRecipe = Effect.fn("Archive.activeRecipe")(function* (path: string) {
  if (path === ":memory:" || !(yield* Effect.promise(() => Bun.file(path).exists()))) return Option.none<SpaceRecipe>()
  const db = new Database(path, { readonly: true })
  try {
    const hasSpaces = db.query("SELECT 1 FROM sqlite_master WHERE name = 'vector_spaces'").get()
    const row = hasSpaces
      ? (db.query("SELECT recipe FROM vector_spaces WHERE active = 1").get() as { recipe: string } | null)
      : null
    return row ? Option.some(JSON.parse(row.recipe) as SpaceRecipe) : Option.none<SpaceRecipe>()
  } finally {
    db.close()
  }
})

function migrate(db: Database): Effect.Effect<{ from: number; to: number }, NewerSchema> {
  return Effect.suspend(() => {
    const result = db
      .transaction(() => {
        const { user_version: from } = db.query("PRAGMA user_version").get() as { user_version: number }
        if (from > SCHEMA_VERSION)
          return new NewerSchema({
            found: from,
            message: `archive schema version ${from} is newer than this binary supports (${SCHEMA_VERSION}); refusing to start`,
          })
        for (const sql of migrations.slice(from)) db.run(sql)
        if (from > 0 && from < SEGMENTED) {
          const segment = segmenter(db)
          // Streamed: every searchable part at once is hundreds of megabytes. The loop writes only
          // segments and fts, never parts, so the open read is unaffected by it.
          const rows = db.query<{ id: number; text: string }, []>("SELECT id, text FROM parts WHERE searchable = 1")
          for (const { id, text } of rows.iterate()) segment(id, text)
        }
        // PRAGMA takes no bound parameters; SCHEMA_VERSION is a compile-time integer.
        db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`)
        return { from, to: SCHEMA_VERSION }
      })
      .immediate()
    return result instanceof NewerSchema ? Effect.fail(result) : Effect.succeed(result)
  })
}

/** Sessions per source that are archived, searchable, and fully embedded in space `$spaceId`. */
export const SOURCE_COUNTS = `SELECT coalesce(src.name, '') AS source, count(*) AS archived,
       coalesce(sum(EXISTS (SELECT 1 FROM messages m JOIN parts p ON p.message_id = m.id JOIN segments seg ON seg.part_id = p.id
         WHERE m.session_id = s.id)), 0) AS searchable,
       coalesce(sum(EXISTS (SELECT 1 FROM chunks c WHERE c.session_id = s.id AND c.chunk_set_id = $setId)
         AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.session_id = s.id AND c.chunk_set_id = $setId
           AND NOT EXISTS (SELECT 1 FROM vectors v WHERE v.chunk_id = c.id AND v.space_id = $spaceId))), 0) AS embedded
     FROM sessions s LEFT JOIN sources src ON src.id = s.source_id
     GROUP BY s.source_id ORDER BY source`

/** Every vector of space `?` with its chunk's provenance, in chunk order. */
export const SPACE_VECTORS = `SELECT c.id AS chunkId, c.session_id AS sessionId, c.message_id AS messageId, c.time_created AS time, c.scope,
       v.embedding
     FROM vectors v JOIN chunks c ON c.id = v.chunk_id WHERE v.space_id = ? ORDER BY v.chunk_id`

/** At most this many characters (UTF-16 code units) per FTS row. */
const SEGMENT_CHARS = 8_000
/** Candidates each branch ranks before fusion. */
const CANDIDATES = 60
const RRF_K = 60
/** Cosine below which a hybrid inspect drops a semantic hit. */
const INSPECT_SEMANTIC_MIN = 0.55
const OUTLINE_CHARS = 120
const TOOL_TITLE_CHARS = 80
const TOOL_ERROR_CHARS = 200
const RECENT_REWINDS = 5

/** The space this binary builds for `model` and `chunking`. Key order is fixed, since the JSON is the identity. */
export function recipeFor(model: EmbeddingModel, chunking: ChunkParams): SpaceRecipe {
  return {
    model: model.model,
    revision: model.revision,
    dtype: model.dtype,
    dims: model.dims,
    runtime: model.runtime,
    pooling: model.pooling,
    normalize: model.normalize,
    queryPrefix: model.queryPrefix,
    chunkChars: chunking.chunkChars,
    chunkOverlap: chunking.chunkOverlap,
    turnChars: chunking.turnChars,
    rendering: RENDERING_VERSION,
  }
}

/** Whether vectors of one recipe answer queries embedded by another's model. */
const sameModel = (a: EmbeddingModel, b: EmbeddingModel) =>
  a.model === b.model &&
  a.revision === b.revision &&
  a.dtype === b.dtype &&
  a.dims === b.dims &&
  a.runtime === b.runtime &&
  a.pooling === b.pooling &&
  a.normalize === b.normalize &&
  a.queryPrefix === b.queryPrefix

const blobOf = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
/**
 * What `putSnapshot` compares a held message by. Internal to the hub: changing it costs each session
 * one full rewrite of its messages on the next accepted snapshot, and changes no result.
 */
const messageHash = (m: Message) => sha256(JSON.stringify({ type: m.type, timeCreated: m.timeCreated, parts: m.parts }))

/** Index the slices already in memory so SQLite need not read the part back for each segment. */
function segmenter(db: Database) {
  const insertSegment = db.prepare("INSERT INTO segments (part_id, start, length) VALUES (?, ?, ?)")
  const indexSegment = db.prepare("INSERT INTO fts (rowid, text) VALUES (?, ?)")
  return (partId: number, text: string) => {
    for (const segment of segments(text, SEGMENT_CHARS)) {
      const { lastInsertRowid } = insertSegment.run(partId, segment.start, segment.length)
      indexSegment.run(lastInsertRowid, segment.text)
    }
  }
}

type Candidate = { sessionId: string } & (
  | (Omit<Extract<SearchHit, { branch: "lexical" }>, "snippet"> & { segmentId: number })
  | (Omit<Extract<SearchHit, { branch: "semantic" }>, "snippet"> & { chunkId: number })
)

const likeSubstring = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`

/** What narrows both branches' candidates. */
type Filters = Omit<Search, "query" | "mode" | "limit">

/** The ids of sessions passing the session-level filters, or `null` when none is set. */
function sessionFilterQuery(f: Filters): { sql: string; args: string[] } | null {
  const where: string[] = []
  const args: string[] = []
  if (f.directory !== undefined) {
    where.push("s.directory LIKE ? ESCAPE '\\'")
    args.push(likeSubstring(f.directory))
  }
  if (f.source !== undefined) {
    where.push("src.name = ?")
    args.push(f.source)
  }
  if (!where.length) return null
  if (f.sessionId !== undefined) {
    where.push("s.id = ?")
    args.push(f.sessionId)
  }
  return {
    sql: `SELECT s.id FROM sessions s LEFT JOIN sources src ON src.id = s.source_id WHERE ${where.join(" AND ")}`,
    args,
  }
}

const SESSION_SEGMENTS = `SELECT seg.id FROM segments seg JOIN parts p ON p.id = seg.part_id
  JOIN messages m ON m.id = p.message_id WHERE m.session_id = ?`

/** The lexical branch's statement and arguments. Every filter is a condition here, never a post-filter. */
function lexicalQuery(match: string, f: Filters): { sql: string; args: (string | number)[] } {
  const where = ["fts MATCH ?"]
  const args: (string | number)[] = [match]
  const add = (condition: string, ...values: (string | number)[]) => {
    where.push(condition)
    args.push(...values)
  }
  // The unary + keeps SQLite from running MATCH once per segment. Walk the postings once
  // and check membership before loading a hit's part and message.
  if (f.sessionId !== undefined) add(`+fts.rowid IN (${SESSION_SEGMENTS})`, f.sessionId)
  if (f.directory !== undefined) add("s.directory LIKE ? ESCAPE '\\'", likeSubstring(f.directory))
  if (f.source !== undefined) add("src.name = ?", f.source)
  if (f.includeTools === false) add("p.kind <> 'tool'")
  if (f.scope === "user-messages") add("m.type = 'user' AND p.kind = 'text' AND s.parent_id IS NULL")
  if (f.since !== undefined) add("m.time_created >= ?", f.since)
  if (f.until !== undefined) add("m.time_created <= ?", f.until)
  if (f.exclude) add("NOT (s.id = ? AND m.time_created >= ?)", f.exclude.sessionId, f.exclude.before)
  // ORDER BY rank alone asks FTS5 to sort every match in the archive. For one session,
  // make SQLite rank only the survivors, breaking ties in the same rowid order.
  const order = f.sessionId === undefined ? "rank" : "rank, fts.rowid"
  const sql = `SELECT 'lexical' AS branch, s.id AS sessionId, m.id AS messageId, m.type AS messageType, p.kind,
      m.time_created AS time, seg.id AS segmentId
    FROM fts
    JOIN segments seg ON seg.id = fts.rowid
    JOIN parts p ON p.id = seg.part_id
    JOIN messages m ON m.id = p.message_id
    JOIN sessions s ON s.id = m.session_id
    LEFT JOIN sources src ON src.id = s.source_id
    WHERE ${where.join(" AND ")}
    ORDER BY ${order} LIMIT ${CANDIDATES}`
  return { sql, args }
}

type Space = {
  id: number
  setId: number
  recipe: SpaceRecipe
  /**
   * No chunk of the set below this id waits to be embedded, so finding the next batch skips the
   * embedded ones. Held in memory only and 0 at open. It moves only past chunks that have a vector
   * or no longer exist, a vector is deleted only with its chunk or its space, and a new chunk gets
   * a higher id than any before it (AUTOINCREMENT), so no waiting chunk is ever below it.
   */
  pendingFrom: number
}
/** A vector already in the space, carried over to the new chunk with the same text. */
type Reused = { row: VectorRow; embedding: Uint8Array }

function bind(
  db: Database,
  migration: { from: number; to: number },
  embedder: Embedder.Interface,
  configured: SpaceRecipe,
): Interface {
  const segment = segmenter(db)
  const insertChunk = db.prepare(
    `INSERT INTO chunks (chunk_set_id, session_id, message_id, window_index, scope, time_created, hash, text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  // A chunk deleted while its batch was being embedded gets no vector. Chunk ids are never reused
  // (AUTOINCREMENT), so an id that still exists names the very text that was embedded.
  const insertVector = db.prepare(
    `INSERT OR IGNORE INTO vectors (chunk_id, space_id, embedding)
     SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM chunks WHERE id = ?)`,
  )
  const selectChunkSource = db.prepare(
    `SELECT m.id, m.type, m.time_created AS timeCreated, p.text FROM messages m
     LEFT JOIN parts p ON p.message_id = m.id AND p.kind = 'text'
     WHERE m.session_id = ? ORDER BY m.ordinal, p.ordinal`,
  )

  const selectSessionChunks = db.prepare(
    `SELECT id, message_id AS messageId, scope, window_index AS window, time_created AS time, hash FROM chunks
     WHERE session_id = ? AND chunk_set_id = ?`,
  )
  const deleteChunk = db.prepare("DELETE FROM chunks WHERE id = ?")
  const chunkKey = (c: { messageId: string; scope: string; window: number; time: number }, hash: string) =>
    JSON.stringify([c.messageId, c.scope, c.window, c.time, hash])

  /**
   * Bring the session's chunks in the space's set in line with `source`: a held chunk that renders
   * again unchanged is kept with its id and vector, the others are deleted, and each new chunk is
   * inserted, reusing a `prior` vector by chunk hash or joining the queue. Returns the reused vectors
   * and the ids of the held chunks kept.
   */
  function writeChunks(space: Space, sessionId: string, source: ChunkSource, prior: Map<string, Uint8Array>) {
    type HeldChunk = { id: number; messageId: string; scope: string; window: number; time: number; hash: string }
    const held = new Map(
      (selectSessionChunks.all(sessionId, space.setId) as HeldChunk[]).map((c) => [chunkKey(c, c.hash), c.id]),
    )
    const kept = new Set<number>()
    const reused: Reused[] = []
    for (const chunk of renderChunks(source, space.recipe)) {
      const hash = sha256(chunk.text)
      const key = chunkKey(chunk, hash)
      const same = held.get(key)
      if (same !== undefined) {
        kept.add(same)
        held.delete(key)
        continue
      }
      const { lastInsertRowid } = insertChunk.run(
        space.setId,
        sessionId,
        chunk.messageId,
        chunk.window,
        chunk.scope,
        chunk.time,
        hash,
        chunk.text,
      )
      const embedding = prior.get(hash)
      if (!embedding) continue
      const chunkId = Number(lastInsertRowid)
      insertVector.run(chunkId, space.id, embedding, chunkId)
      const row = { chunkId, sessionId, messageId: chunk.messageId, time: chunk.time, scope: chunk.scope }
      reused.push({ row, embedding })
    }
    // Their vectors go with them by the cascade; no vector is deleted while its chunk is kept.
    for (const id of held.values()) deleteChunk.run(id)
    return { reused, kept }
  }

  /** A held session's chunking input, read back from its stored messages and text parts. */
  function readChunkSource(sessionId: string, parentId: string | null): ChunkSource {
    type Row = { id: string; type: Message["type"]; timeCreated: number; text: string | null }
    const messages: (Omit<Row, "text"> & { parts: { kind: "text"; text: string }[] })[] = []
    for (const { text, ...message } of selectChunkSource.all(sessionId) as Row[]) {
      if (messages.at(-1)?.id !== message.id) messages.push({ ...message, parts: [] })
      if (text !== null) messages.at(-1)!.parts.push({ kind: "text", text })
    }
    return { parentId, messages }
  }

  /** A new space of `recipe` with one chunk set holding every held session's chunks, all unembedded. */
  function createSpace(recipe: SpaceRecipe, active: boolean): Space {
    const { id } = db
      .query("INSERT INTO vector_spaces (recipe, active, time_created) VALUES (?, ?, ?) RETURNING id")
      .get(JSON.stringify(recipe), active, Date.now()) as { id: number }
    const { id: setId } = db
      .query("INSERT INTO chunk_sets (space_id, time_created) VALUES (?, ?) RETURNING id")
      .get(id, Date.now()) as { id: number }
    const created = { id, setId, recipe, pendingFrom: 0 }
    const held = db.query("SELECT id, parent_id AS parentId FROM sessions").all() as { id: string; parentId: string | null }[]
    for (const s of held) writeChunks(created, s.id, readChunkSource(s.id, s.parentId), new Map())
    return created
  }

  const sameRecipe = (a: SpaceRecipe, b: SpaceRecipe) => JSON.stringify(a) === JSON.stringify(b)

  let space = db
    .transaction((): Space => {
      const held = db
        .query(
          `SELECT s.id, c.id AS setId, s.recipe FROM vector_spaces s JOIN chunk_sets c ON c.space_id = s.id
           WHERE s.active = 1`,
        )
        .get() as { id: number; setId: number; recipe: string } | null
      if (held) return { ...held, recipe: JSON.parse(held.recipe) as SpaceRecipe, pendingFrom: 0 }
      // Sessions archived before vector spaces existed are chunked into the first one.
      return createSpace(configured, true)
    })
    .immediate()
  let matchesConfigured = sameRecipe(space.recipe, configured)
  let embedderFits = sameModel(space.recipe, embedder.model)

  const selectPriorVectors = db.prepare(
    `SELECT c.hash, v.embedding FROM chunks c JOIN vectors v ON v.chunk_id = c.id AND v.space_id = ?
     WHERE c.session_id = ?`,
  )
  const selectPending = db.prepare(
    `SELECT c.id AS chunkId, c.session_id AS sessionId, c.message_id AS messageId, c.time_created AS time, c.scope, c.text
     FROM chunks c
     WHERE c.chunk_set_id = ? AND c.id >= ?
       AND NOT EXISTS (SELECT 1 FROM vectors v WHERE v.chunk_id = c.id AND v.space_id = ?)
     ORDER BY c.id LIMIT ?`,
  )
  const selectLastChunkId = db.prepare("SELECT coalesce(max(id), 0) AS id FROM chunks WHERE chunk_set_id = ?")
  const selectSpaceVectors = db.prepare(SPACE_VECTORS)
  const selectChunkText = db.prepare("SELECT text FROM chunks WHERE id = ?")
  const countChunks = db.prepare("SELECT count(*) AS n FROM chunks WHERE chunk_set_id = ?")
  const countVectors = db.prepare("SELECT count(*) AS n FROM vectors WHERE space_id = ?")

  /** Loaded on the first semantic search, then kept in step with every write. */
  let matrix: Matrix | null = null
  function vectors(): Matrix {
    if (matrix) return matrix
    const loaded = createMatrix(space.recipe.dims, loadCapacity((countVectors.get(space.id) as { n: number }).n))
    for (const { embedding, ...row } of selectSpaceVectors.iterate(space.id) as Iterable<VectorRow & { embedding: Uint8Array }>)
      loaded.add(row, embedding)
    return (matrix = loaded)
  }

  const storeVectors = db.transaction((target: Space, rows: VectorRow[], embedded: Float32Array[]): Reused[] =>
    rows.flatMap((row, i) => {
      const embedding = blobOf(embedded[i]!)
      return insertVector.run(row.chunkId, target.id, embedding, row.chunkId).changes ? [{ row, embedding }] : []
    }),
  )

  /** Embed up to `limit` of `target`'s unembedded chunks, oldest first; `stored` are the vectors written. */
  const embedInto = Effect.fnUntraced(function* (target: Space, limit: number) {
    type Pending = VectorRow & { text: string }
    // LIMIT 0 finds no rows even with chunks waiting, which would pass the cursor over them.
    if (limit === 0) return { taken: 0, stored: [] }
    const pending = (selectPending.all(target.setId, target.pendingFrom, target.id, limit) as Pending[]).map(
      ({ text, ...row }) => ({ row, text }),
    )
    // Overlapping calls on one space may finish out of order, so the cursor only ever moves up.
    const advance = (to: number) => void (target.pendingFrom = Math.max(target.pendingFrom, to))
    if (!pending.length) {
      // Nothing waits now, and any chunk written later gets a higher id than every one held.
      advance((selectLastChunkId.get(target.setId) as { id: number }).id + 1)
      return { taken: 0, stored: [] }
    }
    const embedded = yield* embedder.embed(pending.map((p) => p.text))
    if (embedded.length !== pending.length || embedded.some((v) => v.length !== target.recipe.dims))
      return yield* new BadVectors({
        message: `embedder returned ${embedded.length} vectors for ${pending.length} chunks, or the wrong dimensions`,
      })
    const stored = storeVectors.immediate(target, pending.map((p) => p.row), embedded)
    // Only once the batch commits: every chunk it took now has a vector or was deleted meanwhile.
    advance(pending.at(-1)!.row.chunkId + 1)
    return { taken: pending.length, stored }
  })

  const embedPending = Effect.fn("Archive.embedPending")(function* (limit: number) {
    if (!embedderFits) return 0
    const { taken, stored } = yield* embedInto(space, limit)
    for (const { row, embedding } of stored) matrix?.add(row, embedding)
    return taken
  })

  const countPending = db.prepare(
    `SELECT count(*) AS n FROM chunks c
     WHERE c.chunk_set_id = ? AND NOT EXISTS (SELECT 1 FROM vectors v WHERE v.chunk_id = c.id AND v.space_id = ?)`,
  )
  const countInactiveChunks = db.prepare(
    `SELECT count(*) AS n FROM chunks WHERE chunk_set_id IN
       (SELECT c.id FROM chunk_sets c JOIN vector_spaces s ON s.id = c.space_id WHERE s.active = 0)`,
  )
  // Cascades to each space's chunk sets, their chunks, and the space's vectors.
  const deleteInactiveSpaces = db.prepare("DELETE FROM vector_spaces WHERE active = 0")

  const reclaimTx = db.transaction(() => {
    const { n } = countInactiveChunks.get() as { n: number }
    deleteInactiveSpaces.run()
    return n
  })

  const activateTx = db.transaction((next: Space) => {
    const { n: pending } = countPending.get(next.setId, next.id) as { n: number }
    if (pending) return new Incomplete({ pending, message: `${pending} chunks of the new vector space are not embedded` })
    // At most one space is active at a time, so the old one steps down before the new one steps up.
    db.query("UPDATE vector_spaces SET active = 0 WHERE id = ?").run(space.id)
    db.query("UPDATE vector_spaces SET active = 1 WHERE id = ?").run(next.id)
    deleteInactiveSpaces.run()
    return undefined
  })

  const rebuild = Effect.fn("Archive.rebuild")(function* () {
    const next = db
      .transaction(() => {
        reclaimTx()
        return sameRecipe(space.recipe, configured) ? undefined : createSpace(configured, false)
      })
      .immediate()
    if (!next) return Option.none<Rebuild>()
    return Option.some<Rebuild>({
      recipe: next.recipe,
      chunks: (countChunks.get(next.setId) as { n: number }).n,
      embedNext: (limit) => Effect.map(embedInto(next, limit), ({ taken }) => taken),
      activate: Effect.suspend(() => {
        const refused = activateTx.immediate(next)
        if (refused) return Effect.fail(refused)
        space = next
        matrix = null
        matchesConfigured = true
        embedderFits = sameModel(next.recipe, embedder.model)
        return Effect.void
      }),
    })
  })

  const embedQuery = Effect.fnUntraced(function* (query: string) {
    if (!embedderFits)
      return yield* new ModelMismatch({
        message:
          `the active vector space was embedded by ${space.recipe.model}@${space.recipe.revision}, ` +
          `but this hub embeds with ${embedder.model.model}@${embedder.model.revision}; run reindex`,
      })
    const [vector] = yield* embedder.embed([space.recipe.queryPrefix + query])
    if (vector?.length !== space.recipe.dims)
      return yield* new BadVectors({ message: "embedder returned no vector of the space's dimensions" })
    return vector
  })

  /** The cosine branch. Every filter is applied before the candidate cut, as the lexical branch does. */
  function semantic(query: Float32Array, f: Filters): Candidate[] {
    const filter = sessionFilterQuery(f)
    const sessions = filter
      ? db.query<{ id: string }, string[]>(filter.sql).all(...filter.args).map((r) => r.id)
      : f.sessionId === undefined ? undefined : [f.sessionId]
    const scope = f.scope ?? "all"
    const accept = (r: VectorRow) =>
      r.scope === scope &&
      (f.since === undefined || r.time >= f.since) &&
      (f.until === undefined || r.time <= f.until) &&
      !(f.exclude && r.sessionId === f.exclude.sessionId && r.time >= f.exclude.before)
    return vectors()
      .scan(query, accept, CANDIDATES, sessions)
      .map(({ row, score }) => ({
        branch: "semantic",
        sessionId: row.sessionId,
        messageId: row.messageId,
        time: row.time,
        score,
        chunkId: row.chunkId,
      }))
  }

  // FTS rows first: their rowids are segment ids, and the cascade deletes the segments that name them.
  const unindexSession = db.prepare(`DELETE FROM fts WHERE rowid IN (${SESSION_SEGMENTS})`)
  const deleteSessionRow = db.prepare("DELETE FROM sessions WHERE id = ?")
  /** Cascades to messages, parts, segments, chunks, vectors, summaries, and divergences. */
  const deleteSession = (id: string) => {
    unindexSession.run(id)
    return deleteSessionRow.run(id).changes > 0
  }
  const unindexMessages = db.prepare(
    `DELETE FROM fts WHERE rowid IN (SELECT seg.id FROM segments seg JOIN parts p ON p.id = seg.part_id
       WHERE p.message_id IN (SELECT value FROM json_each(?)))`,
  )
  const deleteMessageRows = db.prepare("DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))")
  /**
   * Cascades to the messages' parts, segments, and the chunks anchored on them, with their vectors.
   * One statement each, before any insert: FTS5 flushes its pending writes whenever a rowid arrives
   * below the last one written, so deleting message by message between inserts wrote an index
   * segment per message. Replacing every message of a 1,826-message session took 8.4 s that way
   * on a copy of the production archive, and 1.9 s batched.
   */
  const deleteMessages = (ids: readonly string[]) => {
    if (!ids.length) return
    const json = JSON.stringify(ids)
    unindexMessages.run(json)
    deleteMessageRows.run(json)
  }
  const selectHeldMessages = db.prepare("SELECT id, ordinal, hash FROM messages WHERE session_id = ?")
  const updateOrdinal = db.prepare("UPDATE messages SET ordinal = ? WHERE id = ?")
  const selectSessionChunkIds = db.prepare("SELECT id FROM chunks WHERE session_id = ? AND chunk_set_id = ?")
  const deleteSummaries = db.prepare("DELETE FROM summaries WHERE session_id = ?")
  const deleteDivergences = db.prepare("DELETE FROM divergences WHERE session_id = ?")
  const selectHeld = db.prepare(
    `SELECT revision, last_activity AS lastActivity, extractor_version AS extractorVersion, content_hash AS contentHash
     FROM sessions WHERE id = ?`,
  )
  const upsertSession = db.prepare(
    `INSERT INTO sessions (id, source_id, slug, title, directory, parent_id, time_created, time_updated,
       revision, last_activity, extractor_version, content_hash)
     VALUES ($id, $sourceId, $slug, $title, $directory, $parentId, $timeCreated, $timeUpdated,
       $revision, $lastActivity, $extractorVersion, $contentHash)
     ON CONFLICT (id) DO UPDATE SET source_id = excluded.source_id, slug = excluded.slug, title = excluded.title,
       directory = excluded.directory, parent_id = excluded.parent_id, time_created = excluded.time_created,
       time_updated = excluded.time_updated, revision = excluded.revision, last_activity = excluded.last_activity,
       extractor_version = excluded.extractor_version, content_hash = excluded.content_hash`,
  )
  const insertMessage = db.prepare(
    `INSERT INTO messages (id, session_id, ordinal, type, time_created, hash)
     VALUES ($id, $sessionId, $ordinal, $type, $timeCreated, $hash)`,
  )
  const insertPart = db.prepare(
    `INSERT INTO parts (message_id, ordinal, kind, text, tool_name, tool_title, status, error, searchable)
     VALUES ($messageId, $ordinal, $kind, $text, $toolName, $toolTitle, $status, $error, $searchable)`,
  )
  const selectResultSession = db.prepare(
    `SELECT s.id AS sessionId, s.slug, s.title, s.directory, s.parent_id AS parentId, s.time_updated AS timeUpdated,
       coalesce(src.name, '') AS source, s.source_id IS ? AS ownSource, s.revision
     FROM sessions s LEFT JOIN sources src ON src.id = s.source_id WHERE s.id = ?`,
  )
  // Combining id and slug with OR forces a table scan even when the primary key matches.
  const sessionFields = `SELECT s.id AS sessionId, s.slug, s.title, s.directory, s.parent_id AS parentId, s.time_created AS timeCreated,
       s.time_updated AS timeUpdated, coalesce(src.name, '') AS source, s.source_id IS ? AS ownSource, s.revision
     FROM sessions s LEFT JOIN sources src ON src.id = s.source_id`
  const selectSessionById = db.prepare(`${sessionFields} WHERE s.id = ?`)
  const selectSessionsBySlug = db.prepare(`${sessionFields} WHERE s.slug = ? ORDER BY s.time_updated DESC LIMIT 5`)
  const messageFields = "SELECT id AS messageId, type, time_created AS time FROM messages WHERE session_id = ?"
  const selectMessages = db.prepare(`${messageFields} ORDER BY ordinal`)
  const selectWindow = db.prepare(`${messageFields} AND ordinal >= ? ORDER BY ordinal LIMIT ?`)
  const selectOrdinal = db.prepare("SELECT ordinal FROM messages WHERE session_id = ? AND id = ?")
  // Snapshot ordinals are contiguous and zero-based, including after replacements and reorders.
  const countMessages = db.prepare("SELECT coalesce(max(ordinal) + 1, 0) AS n FROM messages WHERE session_id = ?")
  const selectUserTurns = db.prepare(
    `SELECT m.id AS messageId, m.time_created AS time, p.text FROM messages m
     JOIN parts p ON p.message_id = m.id AND p.kind = 'text'
     WHERE m.session_id = ? AND m.type = 'user' ORDER BY m.ordinal, p.ordinal`,
  )
  // Reading renders only a text part's text. A tool part's text is its output, up to 16,000
  // characters, and reasoning is never shown, so neither is loaded.
  const selectWindowParts = db.prepare(
    `SELECT kind, CASE WHEN kind = 'text' THEN text END AS text, tool_name AS tool, tool_title AS title, status, error FROM parts
     WHERE message_id = ? ORDER BY ordinal`,
  )
  const selectSummary = db.prepare(
    `SELECT summary, time_created AS timeCreated, omitted, clipped FROM summaries
     WHERE session_id = $sessionId AND content_hash = (SELECT content_hash FROM sessions WHERE id = $sessionId)
       AND provider = $provider AND model = $model AND variant = $variant AND focus = $focus AND recipe = $recipe`,
  )
  const upsertSummary = db.prepare(
    `INSERT INTO summaries (session_id, content_hash, provider, model, variant, focus, recipe, revision, summary, omitted, clipped, time_created)
     VALUES ($sessionId, $contentHash, $provider, $model, $variant, $focus, $recipe, $revision, $summary, $omitted, $clipped, $timeCreated)
     ON CONFLICT DO UPDATE SET revision = excluded.revision, summary = excluded.summary, omitted = excluded.omitted,
       clipped = excluded.clipped, time_created = excluded.time_created`,
  )
  const selectSegmentText = db.prepare("SELECT text FROM segment_text WHERE id = ?")
  const countSessions = db.prepare("SELECT count(*) AS n FROM sessions")
  const countSummaries = db.prepare("SELECT count(*) AS n FROM summaries")
  const selectSourceCounts = db.prepare(SOURCE_COUNTS)
  const upsertDivergence = db.prepare(
    `INSERT INTO divergences (session_id, source_id, content_hash, time_first, time_last)
     VALUES ($sessionId, $sourceId, $contentHash, $time, $time)
     ON CONFLICT DO UPDATE SET content_hash = excluded.content_hash, time_last = excluded.time_last`,
  )
  const deleteDivergence = db.prepare("DELETE FROM divergences WHERE session_id = ? AND source_id = ?")
  const selectDivergences = db.prepare(
    `SELECT d.session_id AS sessionId, s.title, coalesce(held.name, '') AS heldFrom, refused.name AS refusedFrom,
       d.time_first AS timeFirst, d.time_last AS timeLast
     FROM divergences d JOIN sessions s ON s.id = d.session_id
     LEFT JOIN sources held ON held.id = s.source_id JOIN sources refused ON refused.id = d.source_id
     ORDER BY d.time_first, d.session_id`,
  )
  const insertRewind = db.prepare(
    `INSERT INTO rewinds (session_id, source_id, from_revision, to_revision, time)
     VALUES ($sessionId, $sourceId, $from, $to, $time)`,
  )
  const countRewinds = db.prepare("SELECT count(*) AS n FROM rewinds")
  const selectRecentRewinds = db.prepare(
    `SELECT r.session_id AS sessionId, src.name AS source, r.from_revision AS fromRevision, r.to_revision AS toRevision, r.time
     FROM rewinds r JOIN sources src ON src.id = r.source_id ORDER BY r.id DESC LIMIT ${RECENT_REWINDS}`,
  )
  const selectTombstone = db.prepare(
    "SELECT time_deleted AS timeDeleted, source_id AS sourceId, reason FROM tombstones WHERE session_id = ?",
  )
  const deleteTombstone = db.prepare("DELETE FROM tombstones WHERE session_id = ?")
  // A deletion outranks an exclusion whichever comes first, since only an exclusion can be lifted. It
  // keeps the later time, so nothing the exclusion already blocked returns.
  const upsertTombstone = db.prepare(
    `INSERT INTO tombstones (session_id, source_id, revision, time_deleted, reason)
     VALUES ($sessionId, $sourceId, $revision, $timeDeleted, $reason)
     ON CONFLICT (session_id) DO UPDATE SET source_id = excluded.source_id, revision = excluded.revision,
       time_deleted = max(excluded.time_deleted, tombstones.time_deleted), reason = excluded.reason
     WHERE CASE WHEN excluded.reason = tombstones.reason THEN excluded.time_deleted > tombstones.time_deleted
       ELSE excluded.reason = 'deleted' END`,
  )
  const selectManifestSessions = db.prepare(
    `SELECT id AS sessionId, revision, last_activity AS lastActivity, content_hash AS contentHash,
       extractor_version AS extractorVersion
     FROM sessions ORDER BY id`,
  )
  const selectManifestTombstones = db.prepare(
    `SELECT session_id AS sessionId, time_deleted AS timeDeleted,
       (reason = 'excluded' AND source_id = ?) AS excludedByCaller
     FROM tombstones ORDER BY session_id`,
  )
  const upsertSource = db.prepare(
    `INSERT INTO sources (name, time_created) VALUES (?, ?)
     ON CONFLICT (name) DO UPDATE SET name = excluded.name RETURNING id`,
  )
  const insertToken = db.prepare("INSERT INTO tokens (source_id, hash, time_created) VALUES (?, ?, ?)")
  const selectTokens = db.prepare(
    `SELECT tokens.id, sources.name AS source, tokens.time_created AS timeCreated
     FROM tokens JOIN sources ON sources.id = tokens.source_id ORDER BY sources.name, tokens.id`,
  )
  const deleteToken = db.prepare("DELETE FROM tokens WHERE id = ?")
  const selectTokenHashes = db.prepare(
    "SELECT tokens.hash, sources.id, sources.name FROM tokens JOIN sources ON sources.id = tokens.source_id",
  )

  const issueTokenTx = db.transaction((source: string) => {
    const { id } = upsertSource.get(source, Date.now()) as { id: number }
    const token = TOKEN_PREFIX + randomBytes(32).toString("base64url")
    insertToken.run(id, hashToken(token), Date.now())
    return token
  })

  function authenticate(token: string): Option.Option<Source> {
    const presented = hashToken(token)
    const rows = selectTokenHashes.all() as { hash: Uint8Array; id: number; name: string }[]
    let match: Option.Option<Source> = Option.none()
    // No early exit, so response time does not depend on which row matched.
    for (const row of rows) if (timingSafeEqual(row.hash, presented)) match = Option.some({ id: row.id, name: row.name })
    return match
  }

  type Applied = { result: PutResult; reused: Reused[]; removed: number[] }

  const putSnapshotTx = db.transaction((snapshot: Snapshot, sourceId: number): Applied => {
    const { session } = snapshot
    const unapplied = (result: PutResult): Applied => ({ result, reused: [], removed: [] })
    const tombstone = selectTombstone.get(session.id) as (Pick<Tombstone, "timeDeleted" | "reason"> & { sourceId: number }) | null
    // The host that excluded the session uploading it again means its exclusion was lifted.
    const lifted = tombstone?.reason === "excluded" && tombstone.sourceId === sourceId
    // Revisions are not compared: a delete-then-reimport restarts the counter below the tombstone's.
    if (tombstone && !lifted && snapshot.lastActivity <= tombstone.timeDeleted) return unapplied("tombstoned")
    const held = selectHeld.get(session.id) as Held | null
    const result = held ? resolve(snapshot, held) : "archived"
    if (result === "hash_divergence")
      upsertDivergence.run({ sessionId: session.id, sourceId, contentHash: snapshot.contentHash, time: Date.now() })
    // This source now holds the archived content, so it no longer diverges.
    if (result === "unchanged") deleteDivergence.run(session.id, sourceId)
    if (result !== "archived" && result !== "rewound") return unapplied(result)

    if (result === "rewound" && held)
      insertRewind.run({ sessionId: session.id, sourceId, from: held.revision, to: snapshot.revision, time: Date.now() })
    if (tombstone) deleteTombstone.run(session.id)
    // Read before any chunk goes: a changed message's chunks often render again with the same text.
    const prior = new Map(
      (selectPriorVectors.all(space.id, session.id) as { hash: string; embedding: Uint8Array }[]).map((r) => [
        r.hash,
        r.embedding,
      ]),
    )
    const chunksBefore = (selectSessionChunkIds.all(session.id, space.setId) as { id: number }[]).map((c) => c.id)
    upsertSession.run({
      id: session.id,
      sourceId,
      slug: session.slug,
      title: session.title,
      directory: session.directory,
      parentId: session.parentId,
      timeCreated: session.timeCreated,
      timeUpdated: session.timeUpdated,
      revision: snapshot.revision,
      lastActivity: snapshot.lastActivity,
      extractorVersion: snapshot.extractorVersion,
      contentHash: snapshot.contentHash,
    })
    // Both describe content the archive no longer holds; the session row stays, so no cascade drops them.
    deleteSummaries.run(session.id)
    deleteDivergences.run(session.id)

    const heldMessages = new Map(
      (selectHeldMessages.all(session.id) as { id: string; ordinal: number; hash: string }[]).map((m) => [m.id, m]),
    )
    const hashes = session.messages.map(messageHash)
    /**
     * Held messages the snapshot repeats unchanged, by id: the snapshot position of the one
     * occurrence kept, and the held ordinal. Any other occurrence of a kept id is inserted, so a
     * snapshot repeating an id fails on the primary key and rolls back, as a fresh ingest does.
     */
    const kept = new Map<string, { at: number; ordinal: number }>()
    session.messages.forEach((m, i) => {
      const was = heldMessages.get(m.id)
      if (was && was.hash === hashes[i] && !kept.has(m.id)) kept.set(m.id, { at: i, ordinal: was.ordinal })
    })
    deleteMessages([...heldMessages.keys()].filter((id) => !kept.has(id)))
    session.messages.forEach((message, ordinal) => {
      const hash = hashes[ordinal]!
      const unchanged = kept.get(message.id)
      if (unchanged?.at === ordinal) {
        if (unchanged.ordinal !== ordinal) updateOrdinal.run(ordinal, message.id)
        return
      }
      insertMessage.run({
        id: message.id,
        sessionId: session.id,
        ordinal,
        type: message.type,
        timeCreated: message.timeCreated,
        hash,
      })
      message.parts.forEach((part, partOrdinal) => {
        const tool = part.kind === "tool" ? part : undefined
        const searchable = tool?.searchable ?? true
        const { lastInsertRowid } = insertPart.run({
          messageId: message.id,
          ordinal: partOrdinal,
          kind: part.kind,
          text: part.text,
          toolName: tool?.tool ?? null,
          toolTitle: tool?.title ?? null,
          status: tool?.status ?? null,
          error: tool?.error ?? null,
          searchable,
        })
        if (searchable) segment(Number(lastInsertRowid), part.text)
      })
    })
    const chunks = writeChunks(space, session.id, session, prior)
    return { result, reused: chunks.reused, removed: chunksBefore.filter((id) => !chunks.kept.has(id)) }
  })

  const putTombstoneTx = db.transaction((tombstone: Tombstone, sourceId: number) => {
    // A copy active after the deletion already superseded it, as it would have cleared the tombstone.
    const held = selectHeld.get(tombstone.sessionId) as Held | null
    if (held && held.lastActivity > tombstone.timeDeleted) return { removed: false }
    upsertTombstone.run({ ...tombstone, sourceId })
    return { removed: deleteSession(tombstone.sessionId) }
  })

  const lexical = (match: string, f: Filters): Candidate[] => {
    const { sql, args } = lexicalQuery(match, f)
    // `query` caches the compiled statement per distinct filter combination.
    return db.query(sql).all(...args) as Candidate[]
  }

  /** Each branch's candidates, best first. `vector` is absent when semantic is not run. */
  function branches(query: string, f: Filters, lexicalToo: boolean, vector: Float32Array | undefined) {
    const tokens = queryTokens(query)
    let lex: Candidate[] = []
    if (lexicalToo && tokens.length) {
      lex = lexical(ftsQuery(query, "AND")!, f)
      if (!lex.length && tokens.length > 1) lex = lexical(ftsQuery(query, "OR")!, f)
    }
    return { tokens, lex, sem: vector ? semantic(vector, f) : [] }
  }

  function toHit(c: Candidate, tokens: string[]): SearchHit {
    if (c.branch === "lexical") {
      const { sessionId: _, segmentId, ...rest } = c
      return { ...rest, snippet: makeSnippet((selectSegmentText.get(segmentId) as { text: string }).text, tokens) }
    }
    const { sessionId: _, chunkId, ...rest } = c
    return { ...rest, snippet: makeSnippet((selectChunkText.get(chunkId) as { text: string }).text, tokens) }
  }

  /** Both branches and the fusion, over one consistent read. */
  const rank = db.transaction((f: Search, lexicalToo: boolean, vector: Float32Array | undefined, callerSourceId: number) => {
    const { tokens, lex, sem } = branches(f.query, f, lexicalToo, vector)
    const groups = fuse(
      [
        { hits: lex, which: "lex" },
        { hits: sem, which: "sem" },
      ],
      (h) => h.sessionId,
      { rrfK: RRF_K, perBranchCap: 3, hitsPerKey: 2 },
    )
    return groups.slice(0, f.limit).map((g): SearchResult => {
      type Row = Omit<SearchResult, "lexicalMatches" | "semanticMatches" | "hits" | "ownSource"> & { ownSource: number }
      const row = selectResultSession.get(callerSourceId, g.key) as Row
      return {
        ...row,
        ownSource: row.ownSource === 1,
        lexicalMatches: g.nLex,
        semanticMatches: g.nSem,
        hits: g.hits.map((h) => toHit(h, tokens)),
      }
    })
  })

  /** The query's vector, or why the semantic branch cannot run; nothing when `mode` does not ask for it. */
  const embedFor = (mode: Search["mode"], query: string) =>
    mode === "lexical" ? Effect.succeed(undefined) : Effect.result(embedQuery(query))

  const search = Effect.fn("Archive.search")(function* (f: Search, callerSourceId: number) {
    if (!f.query.trim()) return { sessions: [] }
    const mode = f.mode ?? "hybrid"
    const embedded = yield* embedFor(mode, f.query)
    const vector = embedded?._tag === "Success" ? embedded.success : undefined
    const sessions = rank(f, mode !== "semantic", vector, callerSourceId)
    return embedded?._tag === "Failure" ? { sessions, semanticUnavailable: embedded.failure.message } : { sessions }
  })

  type Resolved = Pick<Extract<Responses["expand"], { kind: "window" }>, "session" | "sameSlug">

  /** The session `ref` names, as an id first, then as the newest session with that slug. */
  function resolveSession(ref: string, callerSourceId: number): Resolved | undefined {
    type Row = Omit<Resolved["session"], "ownSource"> & { ownSource: number }
    const exact = selectSessionById.get(callerSourceId, ref) as Row | null
    const rows = exact ? [] : (selectSessionsBySlug.all(callerSourceId, ref) as Row[])
    const first = exact ?? rows[0]
    if (!first) return undefined
    const sameSlug = rows.slice(1).map(({ sessionId, title, timeUpdated }) => ({ sessionId, title, timeUpdated }))
    return { session: { ...first, ownSource: first.ownSource === 1 }, sameSlug }
  }

  const outlineTx = db.transaction((ref: string, callerSourceId: number): Responses["inspect"] => {
    const resolved = resolveSession(ref, callerSourceId)
    if (!resolved) return { kind: "missing" }
    const { sessionId } = resolved.session
    const turns = (selectUserTurns.all(sessionId) as { messageId: string; time: number; text: string }[]).map((t) => ({
      ...t,
      text: clean(t.text, OUTLINE_CHARS),
    }))
    return { kind: "outline", ...resolved, messages: (countMessages.get(sessionId) as { n: number }).n, turns }
  })

  const matchesTx = db.transaction(
    (f: Inspect, query: string, vector: Float32Array | undefined, callerSourceId: number): Responses["inspect"] => {
      const resolved = resolveSession(f.session, callerSourceId)
      if (!resolved) return { kind: "missing" }
      const mode = f.mode ?? "hybrid"
      const filters: Filters = {
        sessionId: resolved.session.sessionId,
        scope: f.scope,
        includeTools: f.includeTools,
        exclude: f.exclude,
      }
      const { tokens, lex, sem } = branches(query, filters, mode !== "semantic", vector)
      // Cosine always ranks something, even for an unrelated query; explicit semantic mode keeps the raw ranking.
      const kept = mode === "hybrid" ? sem.filter((c) => c.branch === "semantic" && c.score >= INSPECT_SEMANTIC_MIN) : sem
      const fused = fuse(
        [
          { hits: lex, which: "lex" },
          { hits: kept, which: "sem" },
        ],
        (h) => h.messageId,
        { rrfK: RRF_K },
      )
      const top = fused.slice(0, f.limit).map((g) => g.hits[0]!)
      top.sort((a, b) => a.time - b.time)
      return { kind: "matches", ...resolved, total: fused.length, hits: top.map((c) => toHit(c, tokens)) }
    },
  )

  const inspect = Effect.fn("Archive.inspect")(function* (f: Inspect, callerSourceId: number) {
    const query = f.query?.trim() ? f.query : undefined
    if (query === undefined) return outlineTx(f.session, callerSourceId)
    const embedded = yield* embedFor(f.mode ?? "hybrid", query)
    const result = matchesTx(f, query, embedded?._tag === "Success" ? embedded.success : undefined, callerSourceId)
    return result.kind === "matches" && embedded?._tag === "Failure"
      ? { ...result, semanticUnavailable: embedded.failure.message }
      : result
  })

  type MessageRow = { messageId: string; type: Message["type"]; time: number }

  /** A stored message cut down for reading; `clipped` when its text was longer than `maxChars`. */
  function readMessage(m: MessageRow, maxChars: number): { message: WindowMessage; clipped: boolean } {
    type PartRow = { tool: string | null; title: string | null; status: string | null; error: string | null } & (
      | { kind: "text"; text: string }
      | { kind: Exclude<Part["kind"], "text">; text: null }
    )
    const parts = selectWindowParts.all(m.messageId) as PartRow[]
    const texts = parts.flatMap((p) => (p.kind === "text" ? [p.text] : []))
    const tools = parts.flatMap((p) =>
      p.kind === "tool" && p.tool !== null
        ? [
            {
              tool: p.tool,
              title: clean(p.title ?? "", TOOL_TITLE_CHARS),
              status: p.status ?? "unknown",
              ...(p.error !== null && { error: clean(p.error, TOOL_ERROR_CHARS) }),
            },
          ]
        : [],
    )
    const text = texts.length ? cut(texts.join("\n"), maxChars) : { text: "", cut: false }
    return { message: { ...m, text: text.text, tools }, clipped: text.cut }
  }

  const expandTx = db.transaction((f: Expand, callerSourceId: number): Responses["expand"] => {
    const resolved = resolveSession(f.session, callerSourceId)
    if (!resolved) return { kind: "missing" }
    const { sessionId } = resolved.session
    const { n: total } = countMessages.get(sessionId) as { n: number }
    const found = f.messageId === undefined ? null : (selectOrdinal.get(sessionId, f.messageId) as { ordinal: number } | null)
    const center = found?.ordinal ?? total - 1
    const start = Math.max(0, Math.min(center - Math.floor(f.window / 2), total - f.window))
    const rows = selectWindow.all(sessionId, start, f.window) as MessageRow[]
    return { kind: "window", ...resolved, total, start, messages: rows.map((m) => readMessage(m, f.maxChars).message) }
  })

  const transcriptTx = db.transaction((f: Transcript, callerSourceId: number): Responses["transcript"] => {
    const resolved = resolveSession(f.session, callerSourceId)
    if (!resolved) return { kind: "missing" }
    const { sessionId } = resolved.session
    const messages = selectMessages.all(sessionId) as MessageRow[]
    const blocks: { text: string; clipped: boolean }[] = []
    for (const m of messages) {
      const { message, clipped } = readMessage(m, f.maxChars)
      const text = transcriptBlock(message, `${new Date(message.time).toISOString().slice(0, 16).replace("T", " ")}Z`)
      if (text !== null) blocks.push({ text, clipped })
    }
    const { text, dropped } = middleOut(
      blocks.map((b) => b.text),
      f.budget,
      (omitted, total) => `[... ${omitted} of ${total} messages omitted ...]`,
    )
    const kept = blocks.filter((_, i) => i < dropped.from || i >= dropped.to)
    return {
      kind: "transcript",
      ...resolved,
      contentHash: (selectHeld.get(sessionId) as Held).contentHash,
      messages: messages.length,
      omitted: dropped.to - dropped.from,
      clipped: kept.filter((b) => b.clipped).length,
      text,
    }
  })

  const summaryKey = (f: SummaryGet | SummaryPut) => ({
    provider: f.provider,
    model: f.model,
    variant: f.variant ?? "",
    focus: f.focus,
    recipe: f.recipe,
  })

  const summaryGetTx = db.transaction((f: SummaryGet, callerSourceId: number): Responses["summary.get"] => {
    const resolved = resolveSession(f.session, callerSourceId)
    if (!resolved) return { kind: "missing" }
    const cached = selectSummary.get({ sessionId: resolved.session.sessionId, ...summaryKey(f) }) as {
      summary: string
      timeCreated: number
      omitted: number
      clipped: number
    } | null
    return cached ? { kind: "cached", ...resolved, ...cached } : { kind: "absent", ...resolved }
  })

  const summaryPutTx = db.transaction((f: SummaryPut): SummaryPutResult => {
    const held = selectHeld.get(f.sessionId) as Held | null
    if (held?.contentHash !== f.contentHash) return "stale_revision"
    upsertSummary.run({
      sessionId: f.sessionId,
      contentHash: f.contentHash,
      ...summaryKey(f),
      revision: held.revision,
      summary: f.summary,
      omitted: f.omitted,
      clipped: f.clipped,
      timeCreated: Date.now(),
    })
    return "stored"
  })

  const putSnapshot = Effect.fn("Archive.putSnapshot")(function* (snapshot: Snapshot, sourceId: number) {
    // Immediate: the read-then-write must not race a `token` subcommand writing the same file.
    const { result, reused, removed } = putSnapshotTx.immediate(snapshot, sourceId)
    if (matrix) {
      matrix.removeChunks(snapshot.session.id, removed)
      for (const { row, embedding } of reused) matrix.add(row, embedding)
    }
    return result
  })

  const putTombstone = Effect.fn("Archive.putTombstone")(function* (tombstone: Tombstone, sourceId: number) {
    const result = putTombstoneTx.immediate(tombstone, sourceId)
    if (result.removed) matrix?.removeSession(tombstone.sessionId)
    return result
  })

  const manifestTx = db.transaction(
    (callerSourceId: number): Manifest => ({
      sessions: selectManifestSessions.all() as Manifest["sessions"],
      tombstones: (selectManifestTombstones.all(callerSourceId) as { sessionId: string; timeDeleted: number; excludedByCaller: number }[]).map(
        (t) => ({ ...t, excludedByCaller: t.excludedByCaller === 1 }),
      ),
    }),
  )
  const statusTx = db.transaction(
    (): Responses["status"] => ({
      sessions: (countSessions.get() as { n: number }).n,
      chunks: (countChunks.get(space.setId) as { n: number }).n,
      embeddedChunks: (countVectors.get(space.id) as { n: number }).n,
      activeSpace: { recipe: space.recipe, matchesConfigured },
      sources: selectSourceCounts.all({ setId: space.setId, spaceId: space.id }) as Responses["status"]["sources"],
      summaries: (countSummaries.get() as { n: number }).n,
      divergences: selectDivergences.all() as Responses["status"]["divergences"],
      rewinds: {
        total: (countRewinds.get() as { n: number }).n,
        recent: selectRecentRewinds.all() as Responses["status"]["rewinds"]["recent"],
      },
    }),
  )

  return Service.of({
    migration,
    putSnapshot,
    putTombstone,
    manifest: Effect.fn("Archive.manifest")(function* (callerSourceId: number) {
      return manifestTx(callerSourceId)
    }),
    search,
    inspect,
    expand: Effect.fn("Archive.expand")(function* (f: Expand, callerSourceId: number) {
      return expandTx(f, callerSourceId)
    }),
    transcript: Effect.fn("Archive.transcript")(function* (f: Transcript, callerSourceId: number) {
      return transcriptTx(f, callerSourceId)
    }),
    getSummary: Effect.fn("Archive.getSummary")(function* (f: SummaryGet, callerSourceId: number) {
      return summaryGetTx(f, callerSourceId)
    }),
    putSummary: Effect.fn("Archive.putSummary")(function* (f: SummaryPut) {
      return summaryPutTx.immediate(f)
    }),
    embedPending,
    reclaim: Effect.fn("Archive.reclaim")(function* () {
      return reclaimTx.immediate()
    }),
    rebuild,
    issueToken: Effect.fn("Archive.issueToken")(function* (source: string) {
      return issueTokenTx(source)
    }),
    listTokens: Effect.fn("Archive.listTokens")(function* () {
      return selectTokens.all() as TokenInfo[]
    }),
    revokeToken: Effect.fn("Archive.revokeToken")(function* (id: number) {
      return deleteToken.run(id).changes > 0
    }),
    authenticate: Effect.fn("Archive.authenticate")(function* (token: string) {
      return authenticate(token)
    }),
    status: Effect.fn("Archive.status")(function* () {
      return statusTx()
    }),
    loadVectors: Effect.fn("Archive.loadVectors")(function* () {
      vectors()
    }),
    vectorStats: Effect.fn("Archive.vectorStats")(function* () {
      return Option.fromNullishOr(matrix).pipe(Option.map((m) => ({ ...m.stats(), dims: space.recipe.dims })))
    }),
  })
}

type Held = Pick<Snapshot, "revision" | "lastActivity" | "extractorVersion" | "contentHash">

/**
 * The §5 acceptance rules. Last activity leads the comparison so that a rewound copy, once
 * accepted, is never displaced by a stale copy still holding the pre-rewind revision.
 */
function resolve(incoming: Snapshot, held: Held): PutResult {
  if (incoming.contentHash === held.contentHash) return "unchanged"
  const order = Math.sign(incoming.lastActivity - held.lastActivity) || Math.sign(incoming.revision - held.revision)
  if (order > 0) return incoming.revision > held.revision ? "archived" : "rewound"
  if (order < 0) return "stale_revision"
  // Equal position, different content: only a newer extractor may re-extract unchanged history.
  return incoming.extractorVersion > held.extractorVersion ? "archived" : "hash_divergence"
}

const hashToken = (token: string): Buffer => createHash("sha256").update(token).digest()

export * as Archive from "./index.ts"
