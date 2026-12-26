import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  Expand,
  Inspect,
  Message,
  Part,
  Search,
  Snapshot,
  SummaryGet,
  SummaryPut,
  Transcript,
} from "@opencode-recall/protocol"
import { Effect, Exit, Option, Scope, type Types } from "effect"
import { Embedder } from "../embedder.ts"
import { fakeEmbedder } from "../fake-embedder.ts"
import { DEFAULT_CHUNKING, type ChunkParams } from "./chunks.ts"
import { Archive, SCHEMA_VERSION, SOURCE_COUNTS, SPACE_VECTORS } from "./index.ts"
import { SEGMENTED, migrations } from "./migrations.ts"

/** The first schema version with vector spaces. */
const SPACES = 7
/** The first schema version whose vectors are a rowid table. */
const ROWID_VECTORS = 12
/** The first schema version whose FTS index is contentless-delete. */
const CONTENTLESS_FTS = 13
/** The first schema version with a hash per message. */
const MESSAGE_HASHES = 14

/** An in-memory database at the schema the last release before `version` left. */
function migratedBefore(version: number): Database {
  const db = new Database(":memory:")
  for (const sql of migrations.slice(0, version - 1)) db.run(sql)
  return db
}
const schema = (db: Database) => db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all()
const ddl = (db: Database, name: string) => (db.query("SELECT sql FROM sqlite_master WHERE name = ?").get(name) as { sql: string }).sql

/** Put back the external-content FTS index of the releases before {@link CONTENTLESS_FTS}, built from the view. */
function restoreExternalFts(db: Database) {
  const previous = migratedBefore(CONTENTLESS_FTS)
  db.run("DROP TABLE fts")
  db.run(ddl(previous, "fts"))
  db.run("INSERT INTO fts (fts) VALUES ('rebuild')")
  previous.close()
}

/** Drop the message hashes the releases before {@link MESSAGE_HASHES} did not store. */
const restoreUnhashedMessages = (db: Database) => db.run("ALTER TABLE messages DROP COLUMN hash")

const dirs: string[] = []
const scopes: Scope.Closeable[] = []

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "recall-archive-"))
  dirs.push(dir)
  return join(dir, "archive.db")
}

/**
 * The archive with each operation run to completion: synchronously where it never waits, as a
 * promise where it may wait on the embedder, so assertions read like the rules they check.
 */
function handle(archive: Archive.Interface, scope: Scope.Closeable) {
  return {
    migration: archive.migration,
    putSnapshot: (snapshot: Snapshot, sourceId: number) => Effect.runSync(archive.putSnapshot(snapshot, sourceId)),
    putTombstone: (...args: Parameters<Archive.Interface["putTombstone"]>) => Effect.runSync(archive.putTombstone(...args)),
    manifest: (callerSourceId = 0) => Effect.runSync(archive.manifest(callerSourceId)),
    search: (search: Search, callerSourceId: number) => Effect.runPromise(archive.search(search, callerSourceId)),
    inspect: (inspect: Inspect, callerSourceId = 0) => Effect.runPromise(archive.inspect(inspect, callerSourceId)),
    expand: (expand: Expand, callerSourceId = 0) => Effect.runSync(archive.expand(expand, callerSourceId)),
    transcript: (transcript: Transcript, callerSourceId = 0) => Effect.runSync(archive.transcript(transcript, callerSourceId)),
    getSummary: (key: SummaryGet, callerSourceId = 0) => Effect.runSync(archive.getSummary(key, callerSourceId)),
    putSummary: (summary: SummaryPut) => Effect.runSync(archive.putSummary(summary)),
    embedPending: (limit: number) => Effect.runPromise(archive.embedPending(limit)),
    loadVectors: () => Effect.runSync(archive.loadVectors()),
    vectorStats: () => Option.getOrThrow(Effect.runSync(archive.vectorStats())),
    reclaim: () => Effect.runSync(archive.reclaim()),
    rebuild: () => Option.getOrNull(Effect.runSync(archive.rebuild())),
    issueToken: (source: string) => Effect.runSync(archive.issueToken(source)),
    listTokens: () => Effect.runSync(archive.listTokens()),
    revokeToken: (id: number) => Effect.runSync(archive.revokeToken(id)),
    authenticate: (token: string) => Option.getOrNull(Effect.runSync(archive.authenticate(token))),
    status: () => Effect.runSync(archive.status()),
    close: () => Effect.runSync(Scope.close(scope, Exit.void)),
  }
}
type Handle = ReturnType<typeof handle>

/**
 * Open the archive at `path` with `embedder`, set to build `chunking` with the embedder's model;
 * it is closed after the test unless closed before.
 */
function open(path: string, embedder: Embedder.Interface = fakeEmbedder(), chunking?: ChunkParams): Handle {
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const configured = chunking && Archive.recipeFor(embedder.model, chunking)
  const archive = Effect.runSync(
    Archive.make(path, configured).pipe(Effect.provideService(Embedder.Service, embedder), Scope.provide(scope)),
  )
  return handle(archive, scope)
}

afterEach(() => {
  for (const scope of scopes.splice(0)) Effect.runSync(Scope.close(scope, Exit.void))
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Draft = Types.DeepMutable<Snapshot>

/** A snapshot whose position defaults to one past its last message and whose hash names its texts. */
function session(id: string, texts: string[], fields: Partial<Omit<Snapshot, "session">> = {}): Draft {
  return {
    session: {
      id,
      slug: "slug",
      title: "title",
      directory: "/work",
      parentId: null,
      timeCreated: 1,
      timeUpdated: 2,
      messages: texts.map((text, i) => ({
        id: `${id}_msg_${i}`,
        type: i % 2 ? "assistant" : "user",
        timeCreated: 10 + i,
        parts: [{ kind: "text", text }],
      })),
    },
    revision: texts.length,
    lastActivity: 10 + texts.length,
    contentHash: texts.join("|"),
    extractorVersion: 1,
    ...fields,
  }
}

type Shape = { directory?: string; type?: Message["type"]; part?: Part; time?: number }

/** A one-message session whose message is shaped by `shape`, for search tests. */
function single(id: string, text: string, { directory = "/work", type = "user", part, time = 10 }: Shape = {}): Draft {
  const snapshot = session(id, [text])
  snapshot.session.directory = directory
  snapshot.session.messages[0] = { id: `${id}_msg_0`, type, timeCreated: time, parts: [part ?? { kind: "text", text }] }
  return snapshot
}

/** Lexical unless `filters` says otherwise, so ranking tests are not perturbed by the fake embedder. */
const search = async (archive: Handle, query: string, filters: Partial<Search> = {}, caller = 0) =>
  (await archive.search({ query, limit: 25, mode: "lexical", ...filters }, caller)).sessions

const ids = (results: readonly { sessionId: string }[]) => results.map((r) => r.sessionId).sort()

/** The id of the source `name`, issuing it a token (and creating it) if needed. */
const sourceOf = (archive: Handle, name = "laptop") => archive.authenticate(archive.issueToken(name))!.id

const backends = [
  { name: ":memory:", path: () => ":memory:" },
  { name: "file-backed", path: tempPath },
]

describe.each(backends)("archive ($name)", ({ path }) => {
  test("a fresh archive is migrated to the current schema and holds nothing", async () => {
    const archive = open(path())
    expect(archive.migration).toEqual({ from: 0, to: SCHEMA_VERSION })
    expect(archive.status()).toMatchObject({ sessions: 0 })
  })

  test("snapshots are counted once per session and replacing one does not duplicate it", async () => {
    const archive = open(path())
    archive.putSnapshot(session("ses_a", ["hello", "hi"]), sourceOf(archive))
    archive.putSnapshot(session("ses_b", ["other"]), sourceOf(archive))
    archive.putSnapshot(session("ses_a", ["hello", "hi", "more"]), sourceOf(archive))
    expect(archive.status()).toMatchObject({ sessions: 2 })
  })

  test("a later position replaces the held copy; an earlier one is stale and changes nothing", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    expect(archive.putSnapshot(session("ses_a", ["one"]), laptop)).toBe("archived")
    expect(archive.putSnapshot(session("ses_a", ["one", "two"]), laptop)).toBe("archived")
    expect(archive.putSnapshot(session("ses_a", ["one"]), laptop)).toBe("stale_revision")
    expect(archive.putSnapshot(session("ses_a", ["one", "two", "x"], { revision: 1, lastActivity: 12 }), laptop)).toBe(
      "stale_revision",
    )
    expect(archive.putSnapshot(session("ses_a", ["one", "two"]), laptop)).toBe("unchanged")
  })

  test("a matching hash is a no-op at any position", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putSnapshot(session("ses_a", ["one", "two"]), laptop)
    expect(archive.putSnapshot(session("ses_a", ["one", "two"]), laptop)).toBe("unchanged")
    expect(archive.putSnapshot(session("ses_a", ["one", "two"], { revision: 9, lastActivity: 99 }), laptop)).toBe(
      "unchanged",
    )
    expect(archive.putSnapshot(session("ses_a", ["one", "two"], { revision: 0, lastActivity: 0 }), laptop)).toBe(
      "unchanged",
    )
  })

  test("an equal position with different content diverges unless the extractor is newer", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putSnapshot(session("ses_a", ["one", "two"], { extractorVersion: 2 }), laptop)
    const differing = { revision: 2, lastActivity: 12, contentHash: "re-extracted" }
    expect(archive.putSnapshot(session("ses_a", ["one", "two"], { ...differing, extractorVersion: 2 }), laptop)).toBe(
      "hash_divergence",
    )
    expect(archive.putSnapshot(session("ses_a", ["one", "two"], { ...differing, extractorVersion: 1 }), laptop)).toBe(
      "hash_divergence",
    )
    expect(archive.putSnapshot(session("ses_a", ["one", "two"], { ...differing, extractorVersion: 3 }), laptop)).toBe(
      "archived",
    )
  })

  test("a rewind with newer activity is accepted and the stale pre-rewind copy never displaces it", async () => {
    const archive = open(path())
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    const preRewind = session("ses_a", ["x1", "x2"], { revision: 9, lastActivity: 50 })
    const rewound = session("ses_a", ["y1"], { revision: 6, lastActivity: 60 })
    archive.putSnapshot(preRewind, desktop)
    expect(archive.putSnapshot(rewound, laptop)).toBe("rewound")
    for (let sweep = 0; sweep < 3; sweep++) {
      expect(archive.putSnapshot(preRewind, desktop)).toBe("stale_revision")
      expect(archive.putSnapshot(rewound, laptop)).toBe("unchanged")
    }
    expect(archive.status().rewinds).toEqual({
      total: 1,
      recent: [{ sessionId: "ses_a", source: "laptop", fromRevision: 9, toRevision: 6, time: expect.any(Number) }],
    })
  })

  test("a hash_divergence stays in status until a copy is accepted or the refused host sends the held content", async () => {
    const archive = open(path())
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    const held = session("ses_a", ["one", "two"])
    const other = session("ses_a", ["one", "deux"], { revision: held.revision, lastActivity: held.lastActivity })
    archive.putSnapshot(held, laptop)
    expect(archive.status().divergences).toEqual([])

    expect(archive.putSnapshot(other, desktop)).toBe("hash_divergence")
    expect(archive.putSnapshot(other, desktop)).toBe("hash_divergence")
    const [divergence] = archive.status().divergences
    expect(divergence).toMatchObject({ sessionId: "ses_a", title: "title", heldFrom: "laptop", refusedFrom: "desktop" })
    expect(divergence!.timeLast).toBeGreaterThanOrEqual(divergence!.timeFirst)
    // Another host's no-op says nothing about the refused copy.
    expect(archive.putSnapshot(held, laptop)).toBe("unchanged")
    expect(archive.status().divergences).toHaveLength(1)

    expect(archive.putSnapshot(held, desktop)).toBe("unchanged")
    expect(archive.status().divergences).toEqual([])

    archive.putSnapshot(other, desktop)
    // The remedy: a rename on the host whose copy is kept moves its activity past the held position.
    const renamed = { ...other, revision: other.revision + 1, lastActivity: other.lastActivity + 1, contentHash: "renamed" }
    expect(archive.putSnapshot(renamed, desktop)).toBe("archived")
    expect(archive.status().divergences).toEqual([])

    archive.putSnapshot(held, laptop)
    archive.putTombstone({ sessionId: "ses_a", revision: 9, timeDeleted: 99, reason: "deleted" }, laptop)
    expect(archive.status().divergences).toEqual([])
  })

  test("status counts sessions per source as archived, searchable, and embedded, and counts cached summaries", async () => {
    const archive = open(path())
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    archive.putSnapshot(session("ses_a", ["one"]), laptop)
    archive.putSnapshot(session("ses_b", ["two"]), laptop)
    const toolOnly = single("ses_c", "", { part: { kind: "tool", tool: "bash", title: "ls", status: "running", text: "", searchable: false } })
    archive.putSnapshot({ ...toolOnly, contentHash: "tool-only" }, desktop)
    expect(archive.status().sources).toEqual([
      { source: "desktop", archived: 1, searchable: 0, embedded: 0 },
      { source: "laptop", archived: 2, searchable: 2, embedded: 0 },
    ])
    while (await archive.embedPending(1));
    expect(archive.status().sources).toContainEqual({ source: "laptop", archived: 2, searchable: 2, embedded: 2 })

    const key = { provider: "p", model: "m", focus: "", recipe: 1 }
    archive.putSummary({ ...key, sessionId: "ses_a", contentHash: "one", summary: "s", omitted: 0, clipped: 0 })
    expect(archive.status().summaries).toBe(1)
  })

  test("a tombstone deletes the session and rejects snapshots active at or before the deletion", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putSnapshot(session("ses_a", ["one", "two"]), laptop)
    expect(archive.putTombstone({ sessionId: "ses_a", revision: 3, timeDeleted: 20, reason: "deleted" }, laptop)).toEqual({ removed: true })
    expect(archive.status()).toMatchObject({ sessions: 0 })

    expect(archive.putSnapshot(session("ses_a", ["one", "two"]), laptop)).toBe("tombstoned")
    // The deletion time decides, not the revision.
    expect(archive.putSnapshot(session("ses_a", ["one", "two", "x"], { revision: 99, lastActivity: 20 }), laptop)).toBe(
      "tombstoned",
    )
    expect(archive.status()).toMatchObject({ sessions: 0 })
  })

  test("a snapshot active after the deletion is archived and clears the tombstone", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putSnapshot(session("ses_a", ["one", "two"], { revision: 9 }), laptop)
    archive.putTombstone({ sessionId: "ses_a", revision: 10, timeDeleted: 20, reason: "deleted" }, laptop)
    // A re-import restarts the counter below the tombstone's revision.
    expect(archive.putSnapshot(session("ses_a", ["one"], { revision: 2, lastActivity: 30 }), laptop)).toBe("archived")
    expect(archive.manifest().tombstones).toEqual([])
    expect(archive.putSnapshot(session("ses_a", ["one"], { revision: 1, lastActivity: 15 }), laptop)).toBe("unchanged")
  })

  test("a tombstone for a session never archived is still recorded, and the later deletion wins", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    expect(archive.putTombstone({ sessionId: "ses_a", revision: 3, timeDeleted: 50, reason: "deleted" }, laptop)).toEqual({ removed: false })
    archive.putTombstone({ sessionId: "ses_a", revision: 2, timeDeleted: 40, reason: "deleted" }, laptop)
    expect(archive.manifest().tombstones).toEqual([{ sessionId: "ses_a", timeDeleted: 50, excludedByCaller: false }])
    expect(archive.putSnapshot(session("ses_a", ["one"], { lastActivity: 45 }), laptop)).toBe("tombstoned")
  })

  test("a retried deletion older than the held copy's activity leaves the re-import archived", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putTombstone({ sessionId: "ses_a", revision: 3, timeDeleted: 200, reason: "deleted" }, laptop)
    expect(archive.putSnapshot(session("ses_a", ["one"], { lastActivity: 300 }), laptop)).toBe("archived")
    expect(archive.putTombstone({ sessionId: "ses_a", revision: 3, timeDeleted: 200, reason: "deleted" }, laptop)).toEqual({ removed: false })
    expect(archive.status()).toMatchObject({ sessions: 1 })
    expect(archive.manifest().tombstones).toEqual([])
    expect(archive.putTombstone({ sessionId: "ses_a", revision: 5, timeDeleted: 400, reason: "deleted" }, laptop)).toEqual({ removed: true })
  })

  test("an exclusion drops cached summaries and is lifted only by the excluding source's snapshot", async () => {
    const archive = open(path())
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    archive.putSnapshot(session("ses_a", ["one"], { lastActivity: 10 }), laptop)
    const key = { provider: "p", model: "m", focus: "", recipe: 1 }
    archive.putSummary({ ...key, sessionId: "ses_a", contentHash: "one", summary: "s", omitted: 0, clipped: 0 })
    expect(archive.putTombstone({ sessionId: "ses_a", revision: 1, timeDeleted: 50, reason: "excluded" }, laptop)).toEqual({
      removed: true,
    })
    expect(archive.status()).toMatchObject({ sessions: 0, summaries: 0 })
    expect(archive.manifest(laptop).tombstones).toEqual([{ sessionId: "ses_a", timeDeleted: 50, excludedByCaller: true }])
    expect(archive.manifest(desktop).tombstones).toEqual([{ sessionId: "ses_a", timeDeleted: 50, excludedByCaller: false }])

    // Another host's copy from before the exclusion stays out; the excluding host's comes back.
    expect(archive.putSnapshot(session("ses_a", ["one"], { lastActivity: 10 }), desktop)).toBe("tombstoned")
    expect(archive.putSnapshot(session("ses_a", ["one"], { lastActivity: 10 }), laptop)).toBe("archived")
    expect(archive.manifest(laptop).tombstones).toEqual([])
  })

  test("a deletion outranks an exclusion in either order, so lifting the exclusion does not restore the session", async () => {
    const archive = open(path())
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    const deleted = (sessionId: string, timeDeleted: number) =>
      archive.putTombstone({ sessionId, revision: 1, timeDeleted, reason: "deleted" }, desktop)
    const excluded = (sessionId: string, timeDeleted: number) =>
      archive.putTombstone({ sessionId, revision: 1, timeDeleted, reason: "excluded" }, laptop)
    deleted("ses_a", 40)
    excluded("ses_a", 50)
    excluded("ses_b", 50)
    deleted("ses_b", 40)
    expect(archive.manifest(laptop).tombstones).toEqual([
      { sessionId: "ses_a", timeDeleted: 40, excludedByCaller: false },
      { sessionId: "ses_b", timeDeleted: 50, excludedByCaller: false },
    ])
    for (const id of ["ses_a", "ses_b"])
      expect(archive.putSnapshot(session(id, ["one"], { lastActivity: 10 }), laptop)).toBe("tombstoned")
  })

  test("the manifest spans every source and lists tombstones", async () => {
    const archive = open(path())
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    archive.putSnapshot(session("ses_a", ["one"]), laptop)
    archive.putSnapshot(session("ses_b", ["two", "three"], { extractorVersion: 2 }), desktop)
    archive.putSnapshot(session("ses_c", ["gone"]), desktop)
    archive.putTombstone({ sessionId: "ses_c", revision: 2, timeDeleted: 99, reason: "deleted" }, desktop)
    expect(archive.manifest()).toEqual({
      sessions: [
        { sessionId: "ses_a", revision: 1, lastActivity: 11, contentHash: "one", extractorVersion: 1 },
        { sessionId: "ses_b", revision: 2, lastActivity: 12, contentHash: "two|three", extractorVersion: 2 },
      ],
      tombstones: [{ sessionId: "ses_c", timeDeleted: 99, excludedByCaller: false }],
    })
  })

  test("an issued token authenticates as its source and has the documented shape", async () => {
    const archive = open(path())
    const token = archive.issueToken("laptop")
    expect(token).toMatch(/^opencode-recall_[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(token.slice("opencode-recall_".length), "base64url")).toHaveLength(32)
    expect(archive.authenticate(token)).toMatchObject({ name: "laptop" })
    expect(archive.authenticate(`${token}x`)).toBeNull()
    expect(archive.authenticate("opencode-recall_nope")).toBeNull()
  })

  test("several tokens for one source share its identity; other sources get their own", async () => {
    const archive = open(path())
    const [a, b, c] = [archive.issueToken("laptop"), archive.issueToken("laptop"), archive.issueToken("desktop")]
    expect(a).not.toBe(b)
    expect(archive.authenticate(a)!.id).toBe(archive.authenticate(b)!.id)
    expect(archive.authenticate(c)!.id).not.toBe(archive.authenticate(a)!.id)
  })

  test("listing shows tokens by source without their values, and revoking one fails it at once", async () => {
    const archive = open(path())
    const old = archive.issueToken("laptop")
    const fresh = archive.issueToken("laptop")
    const tokens = archive.listTokens()
    const listed = { id: expect.any(Number), source: "laptop", timeCreated: expect.any(Number) }
    expect(tokens).toEqual([listed, listed])

    expect(archive.revokeToken(tokens[0]!.id)).toBe(true)
    expect(archive.authenticate(old)).toBeNull()
    expect(archive.authenticate(fresh)).toMatchObject({ name: "laptop" })
    expect(archive.revokeToken(tokens[0]!.id)).toBe(false)
  })

  test("a revoked token's id is never reused, so repeating the revoke cannot hit a newer token", async () => {
    const archive = open(path())
    archive.issueToken("laptop")
    const [revoked] = archive.listTokens()
    archive.revokeToken(revoked!.id)

    const desktop = archive.issueToken("desktop")
    expect(archive.listTokens()[0]!.id).not.toBe(revoked!.id)
    expect(archive.revokeToken(revoked!.id)).toBe(false)
    expect(archive.authenticate(desktop)).toMatchObject({ name: "desktop" })
  })

  test("search ranks sessions from every source with snippets, origin, own-source flag, and revision", async () => {
    const archive = open(path())
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    archive.putSnapshot(single("ses_a", "the deploy failed on the ingress controller"), laptop)
    archive.putSnapshot(
      single("ses_b", "a long note about the deploy of many unrelated things, eventually mentioning failed once"),
      desktop,
    )
    archive.putSnapshot(single("ses_c", "nothing relevant"), desktop)

    const results = await search(archive, "deploy failed", {}, laptop)
    expect(results.map((r) => [r.sessionId, r.source, r.ownSource, r.revision])).toEqual([
      ["ses_a", "laptop", true, 1],
      ["ses_b", "desktop", false, 1],
    ])
    expect(results[0]!.hits).toEqual([
      {
        branch: "lexical",
        messageId: "ses_a_msg_0",
        messageType: "user",
        kind: "text",
        time: 10,
        snippet: "the «deploy» «failed» on the ingress controller",
      },
    ])
    expect(results[0]).toMatchObject({ title: "title", directory: "/work", lexicalMatches: 1 })
  })

  test("all tokens must match unless none do, and then any may", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putSnapshot(single("ses_both", "alpha beta"), laptop)
    archive.putSnapshot(single("ses_one", "alpha only"), laptop)
    expect(ids(await search(archive, "alpha beta"))).toEqual(["ses_both"])
    expect(ids(await search(archive, "alpha gamma"))).toEqual(["ses_both", "ses_one"])
    expect(await search(archive, "gamma")).toEqual([])
    // Operators and quotes are matched as text, never parsed.
    expect(ids(await search(archive, 'alpha" OR "x'))).toEqual(["ses_both", "ses_one"])
    expect(await search(archive, "  ")).toEqual([])
  })

  test("every filter narrows inside the query, even when the crowd fills every candidate slot", async () => {
    const archive = open(path())
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    // 70 short, top-ranked matches that each filter rejects: a post-filter over the top 60 finds nothing.
    for (let i = 0; i < 70; i++) {
      const part: Part = { kind: "tool", tool: "bash", title: "run", status: "completed", text: "bash run\nneedle", searchable: true }
      archive.putSnapshot(single(`ses_crowd_${i}`, "", { directory: "/crowd", type: "assistant", part, time: 1000 }), laptop)
    }
    const long = `needle ${"filler ".repeat(200)}`
    archive.putSnapshot(single("ses_early", long, { directory: "/target", time: 1 }), desktop)
    archive.putSnapshot(single("ses_late", long, { directory: "/target", time: 5000 }), desktop)

    expect(ids(await search(archive, "needle"))).not.toContain("ses_early")
    expect(ids(await search(archive, "needle", { directory: "targ" }))).toEqual(["ses_early", "ses_late"])
    expect(ids(await search(archive, "needle", { source: "desktop" }))).toEqual(["ses_early", "ses_late"])
    expect(ids(await search(archive, "needle", { sessionId: "ses_late" }))).toEqual(["ses_late"])
    expect(ids(await search(archive, "needle", { includeTools: false }))).toEqual(["ses_early", "ses_late"])
    expect(ids(await search(archive, "needle", { scope: "user-messages" }))).toEqual(["ses_early", "ses_late"])
    expect(ids(await search(archive, "needle", { since: 2000 }))).toEqual(["ses_late"])
    expect(ids(await search(archive, "needle", { until: 100 }))).toEqual(["ses_early"])
    // LIKE wildcards in the directory filter are literal.
    expect(await search(archive, "needle", { directory: "t_rget" })).toEqual([])
  })

  test("user-messages scope skips synthetic context and child sessions' user messages", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putSnapshot(single("ses_user", "needle"), laptop)
    archive.putSnapshot(single("ses_synthetic", "needle", { type: "synthetic" }), laptop)
    const child = single("ses_child", "needle")
    child.session.parentId = "ses_user"
    archive.putSnapshot(child, laptop)
    expect(ids(await search(archive, "needle", { scope: "user-messages" }))).toEqual(["ses_user"])
    expect(ids(await search(archive, "needle"))).toEqual(["ses_child", "ses_synthetic", "ses_user"])
  })

  test("a query is matched on its first 64 terms, so thousands of them cannot hold the hub", async () => {
    const archive = open(":memory:")
    archive.putSnapshot(single("ses_a", "needle"), sourceOf(archive))
    expect(ids(await search(archive, `${"absent ".repeat(63)} needle`))).toEqual(["ses_a"])
    expect(await search(archive, `${"absent ".repeat(64)} needle`)).toEqual([])
  })

  test("the calling session is searched only before its last compaction", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putSnapshot(session("ses_self", ["needle early", "needle late"]), laptop)
    archive.putSnapshot(single("ses_other", "needle"), laptop)

    const excluding = (before: number) => search(archive, "needle", { exclude: { sessionId: "ses_self", before } })
    expect((await excluding(11)).find((r) => r.sessionId === "ses_self")!.hits.map((h) => h.messageId)).toEqual(["ses_self_msg_0"])
    // Never compacted: all of it is already in the caller's context.
    expect(ids(await excluding(0))).toEqual(["ses_other"])
  })

  test("failed tool error text is searchable; parts flagged not searchable are not", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    const snapshot = session("ses_a", ["x"])
    snapshot.session.messages[0]!.parts = [
      { kind: "tool", tool: "bash", title: "git push", status: "error", error: "rejected", text: "bash git push\nrejected", searchable: true },
      { kind: "tool", tool: "recall_search", title: "q", status: "completed", text: "recall_search q\nechoed", searchable: false },
    ]
    archive.putSnapshot(snapshot, laptop)
    expect((await search(archive, "rejected"))[0]!.hits[0]).toMatchObject({ kind: "tool", snippet: "bash git push «rejected»" })
    expect(await search(archive, "echoed")).toEqual([])
  })

  test("replacing or deleting a session leaves no stale postings behind", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putSnapshot(session("ses_a", ["removedword"]), laptop)
    expect(ids(await search(archive, "removedword"))).toEqual(["ses_a"])

    // The new segment reuses the old row id, so a posting left behind would match it.
    archive.putSnapshot(session("ses_a", ["freshword"], { revision: 2, lastActivity: 20 }), laptop)
    expect(await search(archive, "removedword")).toEqual([])
    expect(ids(await search(archive, "freshword"))).toEqual(["ses_a"])

    archive.putTombstone({ sessionId: "ses_a", revision: 3, timeDeleted: 30, reason: "deleted" }, laptop)
    archive.putSnapshot(session("ses_b", ["other"]), laptop)
    expect(await search(archive, "freshword")).toEqual([])
    expect(ids(await search(archive, "other"))).toEqual(["ses_b"])
  })

  test("a long non-ASCII part is split on encoded positions and its snippets are exact", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    // Astral characters are two UTF-16 units but four UTF-8 bytes, so any unit/byte mix-up
    // shifts every later segment.
    const text = `${"😀 ".repeat(3000)}résumé needle 東京 ${"🎉".repeat(9000)} tail`
    archive.putSnapshot(single("ses_a", text), laptop)
    const [hit] = (await search(archive, "needle"))[0]!.hits
    expect(hit!.snippet).toContain("😀 résumé «needle» 東京 🎉")
    expect((await search(archive, "tail"))[0]!.hits[0]!.snippet).toEndWith("🎉 «tail»")
  })

  test("text after an embedded NUL stays searchable, in its own segment and in later ones", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    // Shell output such as `find -print0` carries NULs, and SQLite's text functions stop at one.
    archive.putSnapshot(single("ses_short", "prefix\u0000needle"), laptop)
    archive.putSnapshot(single("ses_long", `a\u0000 ${"word ".repeat(2000)}latertoken`), laptop)
    expect((await search(archive, "needle"))[0]!.hits[0]!.snippet).toBe("prefix\u0000«needle»")
    expect(ids(await search(archive, "latertoken"))).toEqual(["ses_long"])
  })

  test("a skipped whitespace segment advances the stored byte offset without adding an FTS row", async () => {
    const archive = open(path())
    const text = "é".repeat(8000) + " ".repeat(8000) + "東京 laterword"
    archive.putSnapshot(single("ses_a", text), sourceOf(archive))
    const [result] = await search(archive, "laterword")
    expect(result!.hits[0]!.snippet).toBe("東京 «laterword»")
    expect(result!.lexicalMatches).toBe(1)
  })

  test("hybrid fuses both branches; semantic finds by meaning what BM25 misses, and each mode runs one branch", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putSnapshot(single("ses_meaning", "the deployment kept failing overnight"), laptop)
    archive.putSnapshot(single("ses_words", "deploying needs a green build"), laptop)
    archive.putSnapshot(single("ses_other", "lunch plans for friday"), laptop)
    while ((await archive.embedPending(2)) > 0);

    const run = (mode: Search["mode"]) => archive.search({ query: "deploying failing", limit: 25, mode }, laptop)
    const lexical = await run("lexical")
    expect(ids(lexical.sessions)).toEqual(["ses_meaning", "ses_words"])
    expect(lexical.sessions.every((s) => s.semanticMatches === 0 && s.hits.every((h) => h.branch === "lexical"))).toBe(true)

    const semantic = await run("semantic")
    expect(semantic.sessions[0]!.sessionId).toBe("ses_meaning")
    expect(semantic.sessions[0]!.lexicalMatches).toBe(0)
    expect(semantic.sessions[0]!.hits[0]).toEqual({
      branch: "semantic",
      messageId: "ses_meaning_msg_0",
      time: 10,
      score: expect.any(Number),
      snippet: "USER: the deployment kept «failing» overnight",
    })

    const hybrid = await run("hybrid")
    expect(hybrid.semanticUnavailable).toBeUndefined()
    expect(hybrid.sessions[0]).toMatchObject({ sessionId: "ses_meaning", lexicalMatches: 1, semanticMatches: 1 })
    expect(await run(undefined)).toEqual(hybrid)
  })

  test("a snapshot is lexically searchable before its chunks are embedded", async () => {
    const embedder = fakeEmbedder()
    const archive = open(path(), embedder)
    archive.putSnapshot(session("ses_a", ["where is the needle", "in the haystack"]), sourceOf(archive))
    expect(archive.status()).toMatchObject({ sessions: 1, chunks: 2, embeddedChunks: 0 })

    const { sessions, semanticUnavailable } = await archive.search({ query: "needle", limit: 8 }, 0)
    expect(semanticUnavailable).toBeUndefined()
    expect(sessions.map((s) => [s.sessionId, s.lexicalMatches, s.semanticMatches])).toEqual([["ses_a", 1, 0]])

    expect(await archive.embedPending(32)).toBe(2)
    expect(archive.status()).toMatchObject({ chunks: 2, embeddedChunks: 2 })
    // Only the `all`-scope chunk competes; the `user-messages` one answers that scope alone.
    expect((await archive.search({ query: "needle", limit: 8 }, 0)).sessions[0]!.semanticMatches).toBe(1)
    expect(await archive.embedPending(32)).toBe(0)
  })

  test("with the embedder down, hybrid returns lexical results and says the semantic branch was unavailable", async () => {
    const embedder = fakeEmbedder()
    const archive = open(path(), embedder)
    archive.putSnapshot(single("ses_a", "the needle"), sourceOf(archive))
    await archive.embedPending(32)
    embedder.down = true

    const hybrid = await archive.search({ query: "needle", limit: 8 }, 0)
    expect(hybrid.semanticUnavailable).toBe("embedding model unavailable")
    expect(hybrid.sessions.map((s) => [s.sessionId, s.lexicalMatches, s.semanticMatches])).toEqual([["ses_a", 1, 0]])
    expect(await archive.search({ query: "needle", limit: 8, mode: "semantic" }, 0)).toEqual({
      sessions: [],
      semanticUnavailable: "embedding model unavailable",
    })
    // Lexical mode never asks the embedder.
    expect(await archive.search({ query: "needle", limit: 8, mode: "lexical" }, 0)).not.toHaveProperty("semanticUnavailable")
  })

  test("embedding rejects and leaves the batch queued while the embedder fails or answers short, then retries it", async () => {
    const embedder = fakeEmbedder()
    let short = false
    const archive = open(path(), { ...embedder, embed: (texts) => (short ? Effect.succeed([]) : embedder.embed(texts)) })
    const laptop = sourceOf(archive)
    archive.putSnapshot(single("ses_a", "the needle"), laptop)
    archive.putSnapshot(single("ses_b", "the haystack"), laptop)
    expect(archive.status()).toMatchObject({ chunks: 4, embeddedChunks: 0 })
    // One batch embedded first, so the retried batch is not the first the archive ever took.
    expect(await archive.embedPending(1)).toBe(1)

    embedder.down = true
    await expect(archive.embedPending(1)).rejects.toThrow("embedding model unavailable")
    embedder.down = false
    short = true
    await expect(archive.embedPending(1)).rejects.toBeInstanceOf(Archive.BadVectors)
    expect(archive.status()).toMatchObject({ chunks: 4, embeddedChunks: 1 })

    short = false
    expect(await archive.embedPending(32)).toBe(3)
    expect(archive.status()).toMatchObject({ chunks: 4, embeddedChunks: 4 })
  })

  test("a batch of zero chunks takes nothing and skips none of the queue", async () => {
    const archive = open(path())
    archive.putSnapshot(single("ses_a", "the needle"), sourceOf(archive))
    expect(await archive.embedPending(0)).toBe(0)
    expect(await archive.embedPending(8)).toBe(2)
    expect(archive.status()).toMatchObject({ chunks: 2, embeddedChunks: 2 })
  })

  test("chunks written after earlier batches are embedded, including those written while a batch is embedding", async () => {
    const fake = fakeEmbedder()
    let gate = Promise.resolve()
    const archive = open(path(), { ...fake, embed: (texts) => Effect.promise(() => gate).pipe(Effect.andThen(fake.embed(texts))) })
    const laptop = sourceOf(archive)
    archive.putSnapshot(single("ses_a", "zebra stripes"), laptop)
    let release = () => {}
    gate = new Promise<void>((resolve) => (release = resolve))
    const inFlight = archive.embedPending(1)
    archive.putSnapshot(single("ses_b", "walrus tusks"), laptop)
    release()
    expect(await inFlight).toBe(1)

    expect(await archive.embedPending(32)).toBe(3)
    expect(await archive.embedPending(32)).toBe(0)
    archive.putSnapshot(single("ses_c", "yak fur"), laptop)
    expect(await archive.embedPending(32)).toBe(2)
    expect(archive.status()).toMatchObject({ chunks: 6, embeddedChunks: 6 })
  })

  test.each(["replaced", "deleted"])(
    "a session %s while its batch is being embedded gives the batch's vectors to no other chunk",
    async (how) => {
      const fake = fakeEmbedder()
      let gate = Promise.resolve()
      const archive = open(path(), {
        ...fake,
        embed: (texts) => Effect.promise(() => gate).pipe(Effect.andThen(fake.embed(texts))),
      })
      const laptop = sourceOf(archive)
      archive.putSnapshot(single("ses_a", "zebra stripes"), laptop)
      // Load the matrix, so a stale vector would also reach it.
      await archive.search({ query: "zebra", limit: 8, mode: "semantic" }, 0)
      let release = () => {}
      gate = new Promise<void>((resolve) => (release = resolve))
      const inFlight = archive.embedPending(32)

      if (how === "replaced") archive.putSnapshot(session("ses_a", ["walrus tusks"], { revision: 2, lastActivity: 20 }), laptop)
      else {
        archive.putTombstone({ sessionId: "ses_a", revision: 2, timeDeleted: 20, reason: "deleted" }, laptop)
        archive.putSnapshot(single("ses_b", "walrus tusks"), laptop)
      }
      release()
      await inFlight

      expect(archive.status()).toMatchObject({ chunks: 2, embeddedChunks: 0 })
      expect(await archive.embedPending(32)).toBe(2)
      const { sessions } = await archive.search({ query: "walrus", limit: 8, mode: "semantic" }, 0)
      expect(sessions.map((s) => s.hits[0]!.snippet)).toEqual(["USER: «walrus» tusks"])
    },
  )

  test("a grown session keeps the vectors of its unchanged chunks and embeds only the new ones", async () => {
    const embedder = fakeEmbedder()
    const archive = open(path(), embedder)
    const laptop = sourceOf(archive)
    archive.putSnapshot(session("ses_a", ["first question", "first answer"]), laptop)
    await archive.embedPending(32)
    embedder.calls.length = 0

    archive.putSnapshot(session("ses_a", ["first question", "first answer", "second question"]), laptop)
    expect(archive.status()).toMatchObject({ chunks: 4, embeddedChunks: 2 })
    await archive.embedPending(32)
    expect(embedder.calls).toEqual([["USER: second question", "second question"]])
    const { sessions } = await archive.search({ query: "first answer", limit: 8, mode: "semantic" }, 0)
    expect(sessions[0]!.hits[0]).toMatchObject({ messageId: "ses_a_msg_0", snippet: "USER: «first» question ASSISTANT: «first» «answer»" })
  })

  test("a replaced or deleted session's chunks leave the semantic results", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    const semantic = async (query: string) =>
      ids((await archive.search({ query, limit: 8, mode: "semantic" }, 0)).sessions)
    archive.putSnapshot(single("ses_a", "zebra"), laptop)
    archive.putSnapshot(single("ses_b", "yak"), laptop)
    await archive.embedPending(32)
    expect(await semantic("zebra")).toEqual(["ses_a", "ses_b"])

    archive.putSnapshot(session("ses_a", ["walrus"], { revision: 2, lastActivity: 20 }), laptop)
    await archive.embedPending(32)
    const zebra = await archive.search({ query: "zebra", limit: 8, mode: "semantic" }, 0)
    expect(zebra.sessions.flatMap((s) => s.hits.map((h) => h.snippet))).not.toContain("USER: zebra")

    archive.putTombstone({ sessionId: "ses_a", revision: 3, timeDeleted: 30, reason: "deleted" }, laptop)
    expect(await semantic("walrus")).toEqual(["ses_b"])
  })

  test("sessions holding identical text rank the lower chunkId first, even when the later one reuses lower slots", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    archive.putSnapshot(single("ses_filler", "walrus"), laptop)
    await archive.embedPending(32)
    archive.loadVectors()
    archive.putSnapshot(single("ses_first", "zebra"), laptop)
    await archive.embedPending(32)
    // Deleting the filler frees the matrix's lowest slots, which the second session's chunks then take.
    archive.putTombstone({ sessionId: "ses_filler", revision: 3, timeDeleted: 30, reason: "deleted" }, laptop)
    archive.putSnapshot(single("ses_second", "zebra"), laptop)
    await archive.embedPending(32)

    const { sessions } = await archive.search({ query: "zebra", limit: 8, mode: "semantic" }, 0)
    expect(sessions.map((s) => s.sessionId)).toEqual(["ses_first", "ses_second"])
    const [first, second] = sessions.map((s) => s.hits[0]!)
    if (first?.branch !== "semantic" || second?.branch !== "semantic") throw new Error("expected semantic hits")
    expect(first.score).toBe(second.score)
  })

  test("every filter narrows the semantic branch before its candidate cut", async () => {
    const archive = open(path())
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    // 70 exact matches that each filter rejects, so a post-filter over the top 60 would find nothing.
    for (let i = 0; i < 70; i++)
      archive.putSnapshot(single(`ses_crowd_${i}`, "needle", { directory: "/crowd", type: "synthetic", time: 1000 }), laptop)
    archive.putSnapshot(single("ses_early", "needle and more words", { directory: "/target", time: 1 }), desktop)
    archive.putSnapshot(single("ses_late", "needle and more words", { directory: "/target", time: 5000 }), desktop)
    const child = single("ses_child", "needle and more words", { directory: "/target", time: 5000 })
    child.session.parentId = "ses_early"
    archive.putSnapshot(child, desktop)
    while ((await archive.embedPending(64)) > 0);

    const semantic = async (filters: Partial<Search>) =>
      ids((await archive.search({ query: "needle", limit: 25, mode: "semantic", ...filters }, 0)).sessions)
    expect(await semantic({})).not.toContain("ses_early")
    expect(await semantic({ directory: "targ" })).toEqual(["ses_child", "ses_early", "ses_late"])
    expect(await semantic({ source: "desktop" })).toEqual(["ses_child", "ses_early", "ses_late"])
    expect(await semantic({ sessionId: "ses_late" })).toEqual(["ses_late"])
    expect(await semantic({ sessionId: "ses_late", directory: "target", source: "desktop" })).toEqual(["ses_late"])
    expect(await semantic({ sessionId: "ses_late", directory: "crowd" })).toEqual([])
    expect(await semantic({ sessionId: "ses_late", source: "laptop" })).toEqual([])
    expect(await semantic({ directory: "absent" })).toEqual([])
    expect(await semantic({ scope: "user-messages" })).toEqual(["ses_early", "ses_late"])
    expect(await semantic({ directory: "/target", since: 2000 })).toEqual(["ses_child", "ses_late"])
    expect(await semantic({ directory: "/target", until: 100 })).toEqual(["ses_early"])
    expect(await semantic({ directory: "/target", exclude: { sessionId: "ses_late", before: 0 } })).toEqual([
      "ses_child",
      "ses_early",
    ])
  })

  test("inspect ranks one session's messages by message, returned chronologically, with ids expand accepts", async () => {
    const archive = open(path())
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    archive.putSnapshot(session("ses_a", ["needle one", "no match", "needle needle two", "needle three"]), desktop)
    archive.putSnapshot(session("ses_b", ["needle elsewhere"]), desktop)

    const answer = await archive.inspect({ session: "ses_a", query: "needle", mode: "lexical", limit: 2 }, laptop)
    if (answer.kind !== "matches") throw new Error(`expected matches, got ${answer.kind}`)
    expect(answer.session).toMatchObject({ sessionId: "ses_a", source: "desktop", ownSource: false, revision: 4 })
    expect(answer.total).toBe(3)
    // The best two by BM25, then put in transcript order.
    const ids = answer.hits.map((h) => h.messageId)
    expect(ids).toHaveLength(2)
    expect(ids).toContain("ses_a_msg_2")
    expect(answer.hits.map((h) => h.time)).toEqual([...answer.hits.map((h) => h.time)].sort((a, b) => a - b))
    expect(answer.hits.find((h) => h.messageId === "ses_a_msg_2")!.snippet).toBe("«needle» «needle» two")

    const window = archive.expand({ session: "ses_a", messageId: ids[0]!, window: 2, maxChars: 800 })
    if (window.kind !== "window") throw new Error(`expected a window, got ${window.kind}`)
    expect(window.messages.map((m) => m.messageId)).toContain(ids[0]!)

    const excluded = await archive.inspect(
      { session: "ses_a", query: "needle", mode: "lexical", limit: 30, exclude: { sessionId: "ses_a", before: 12 } },
      laptop,
    )
    expect(excluded).toMatchObject({ kind: "matches", total: 1, hits: [{ messageId: "ses_a_msg_0" }] })
  })

  test("lexical inspect ranks interleaved segments in the requested session before cutting candidates", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    const repeated = Array.from({ length: 65 }, () => "common term")
    archive.putSnapshot(session("ses_a", repeated), laptop)
    archive.putSnapshot(session("ses_b", repeated), laptop)
    archive.putSnapshot(session("ses_a", [...repeated, "common common common term"]), laptop)
    const request = { session: "ses_a", mode: "lexical", query: "common missing", limit: 3 } as const
    const result = await archive.inspect(request)
    if (result.kind !== "matches") throw new Error("expected matches")
    expect(result.total).toBe(60)
    expect(result.hits.map((h) => h.messageId)).toEqual(["ses_a_msg_0", "ses_a_msg_1", "ses_a_msg_65"])
    const users = await archive.inspect({ ...request, scope: "user-messages" })
    if (users.kind !== "matches") throw new Error("expected matches")
    expect(users.total).toBe(33)
    expect(users.hits.map((h) => h.messageId)).toEqual(["ses_a_msg_0", "ses_a_msg_2", "ses_a_msg_4"])
  })

  test("inspect without a query outlines the session's user turns", async () => {
    const archive = open(path())
    const draft = session("ses_a", ["first  question\n\nwith newlines", "answer", "x".repeat(200), "answer"])
    draft.session.messages.push({ id: "ses_a_synthetic", type: "synthetic", timeCreated: 20, parts: [{ kind: "text", text: "injected" }] })
    archive.putSnapshot(draft, sourceOf(archive))

    const outline = await archive.inspect({ session: "ses_a", query: "  ", limit: 12 })
    expect(outline).toMatchObject({
      kind: "outline",
      messages: 5,
      turns: [
        { messageId: "ses_a_msg_0", time: 10, text: "first question with newlines" },
        { messageId: "ses_a_msg_2", time: 12, text: "x".repeat(120) + "…" },
      ],
    })
  })

  test("a hybrid inspect drops semantic hits below 0.55 cosine; semantic mode keeps them", async () => {
    const archive = open(path())
    archive.putSnapshot(session("ses_a", ["walrus tusks walrus tusks", "ok", "zebra stripes", "fine"]), sourceOf(archive))
    while ((await archive.embedPending(64)) > 0);

    const semantic = await archive.inspect({ session: "ses_a", query: "walrus tusks", mode: "semantic", limit: 30 })
    if (semantic.kind !== "matches") throw new Error(`expected matches, got ${semantic.kind}`)
    const scores = new Map(semantic.hits.map((h) => [h.messageId, h.branch === "semantic" ? h.score : NaN]))
    expect(scores.get("ses_a_msg_0")).toBeGreaterThanOrEqual(0.55)
    expect(scores.get("ses_a_msg_2")).toBeLessThan(0.55)

    const hybrid = await archive.inspect({ session: "ses_a", query: "walrus tusks", limit: 30 })
    expect(hybrid).toMatchObject({ kind: "matches", total: 1, hits: [{ messageId: "ses_a_msg_0" }] })
  })

  test("expand returns a window around a message, or the session's end, capping each message's text", async () => {
    const archive = open(path())
    const draft = session("ses_a", Array.from({ length: 10 }, (_, i) => `message ${i} ` + "word ".repeat(100)))
    draft.session.messages[9]!.parts.push(
      { kind: "reasoning", text: "hidden thoughts" },
      { kind: "tool", tool: "bash", title: "git   push", status: "error", error: "rejected:\n non-fast-forward", text: "bash git push\nrejected", searchable: true },
      { kind: "tool", tool: "bash", title: "sleep 9", status: "running", text: "", searchable: false },
    )
    archive.putSnapshot(draft, sourceOf(archive))

    const at = (f: Omit<Expand, "session">) => {
      const answer = archive.expand({ session: "ses_a", ...f })
      if (answer.kind !== "window") throw new Error(`expected a window, got ${answer.kind}`)
      return answer
    }
    const end = at({ window: 4, maxChars: 100 })
    expect([end.total, end.start]).toEqual([10, 6])
    expect(end.messages.map((m) => m.messageId)).toEqual(["ses_a_msg_6", "ses_a_msg_7", "ses_a_msg_8", "ses_a_msg_9"])
    const last = end.messages.at(-1)!
    expect(last.text).toBe(("message 9 " + "word ".repeat(100)).slice(0, 100) + "…")
    expect(last.tools).toEqual([
      { tool: "bash", title: "git push", status: "error", error: "rejected: non-fast-forward" },
      { tool: "bash", title: "sleep 9", status: "running" },
    ])

    expect(at({ messageId: "ses_a_msg_4", window: 3, maxChars: 4000 }).start).toBe(3)
    expect(at({ messageId: "ses_a_msg_0", window: 4, maxChars: 4000 }).start).toBe(0)
    expect(at({ messageId: "msg_not_here", window: 4, maxChars: 4000 }).start).toBe(6)
    expect(at({ window: 60, maxChars: 4000 }).messages).toHaveLength(10)
  })

  test("expand uses the current ordinals, ignores another session's center and prefers ids over slugs", () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    const draft = session("ses_a", ["a", "b", "c", "d", "e", "f"])
    archive.putSnapshot(draft, laptop)
    const other = session("ses_b", ["other"])
    other.session.slug = "ses_a"
    other.session.timeUpdated = 1000
    archive.putSnapshot(other, laptop)
    draft.session.messages.reverse().splice(1, 1)
    archive.putSnapshot({ ...draft, revision: 7, lastActivity: 20, contentHash: "reordered" }, laptop)
    const expand = (messageId: string) => archive.expand({ session: "ses_a", messageId, window: 3, maxChars: 100 })
    expect(expand("ses_a_msg_2")).toMatchObject({
      sameSlug: [], total: 5, start: 1, messages: [{ text: "d" }, { text: "c" }, { text: "b" }],
    })
    expect(expand("ses_b_msg_0")).toMatchObject({ start: 2, messages: [{ text: "c" }, { text: "b" }, { text: "a" }] })
    archive.putSnapshot(session("ses_a", [], { revision: 8, lastActivity: 21, contentHash: "empty" }), laptop)
    expect(expand("ses_a_msg_0")).toMatchObject({ total: 0, start: 0, messages: [] })
  })

  test("a transcript renders every message, keeps the head and tail within its budget, and reports what it cut", async () => {
    const archive = open(path())
    const draft = session("ses_a", Array.from({ length: 10 }, (_, i) => `message ${i} ` + "word ".repeat(100)))
    draft.session.messages[9]!.parts.push(
      { kind: "reasoning", text: "hidden thoughts" },
      { kind: "tool", tool: "bash", title: "git push", status: "error", error: "rejected", text: "bash git push\nrejected", searchable: true },
      { kind: "text", text: "and after" },
    )
    draft.session.messages.push(
      { id: "ses_a_msg_10", type: "assistant", timeCreated: 20, parts: [{ kind: "reasoning", text: "only thoughts" }] },
      { id: "ses_a_msg_11", type: "assistant", timeCreated: 21, parts: [] },
    )
    archive.putSnapshot(draft, sourceOf(archive))

    const whole = archive.transcript({ session: "slug", budget: 100_000, maxChars: 4_000 })
    if (whole.kind !== "transcript") throw new Error(`expected a transcript, got ${whole.kind}`)
    expect(whole).toMatchObject({ session: { sessionId: "ses_a" }, contentHash: draft.contentHash, messages: 12, omitted: 0, clipped: 0 })
    expect(whole.text).toStartWith(`── user @ 1970-01-01 00:00Z (ses_a_msg_0)\n> message 0 word`)
    expect(whole.text).toContain("(ses_a_msg_9)\n[tool bash] git push (failed: rejected)\n> message 9 word")
    expect(whole.text).toEndWith("word and after")
    expect(whole.text).not.toContain("thoughts")
    expect(whole.text).not.toContain("bash git push")

    const cut = archive.transcript({ session: "ses_a", budget: 1_000, maxChars: 100 })
    if (cut.kind !== "transcript") throw new Error(`expected a transcript, got ${cut.kind}`)
    const blocks = cut.text.split("\n── ")
    const note = blocks.findIndex((b) => b.includes(`[... ${cut.omitted} of 10 messages omitted ...]`))
    expect(cut.omitted).toBeGreaterThan(0)
    expect(cut.clipped).toBe(10 - cut.omitted)
    expect(cut.text).toStartWith("── user @ 1970-01-01 00:00Z (ses_a_msg_0)\n> " + ("message 0 " + "word ".repeat(100)).slice(0, 100) + "…")
    expect(cut.text).toContain("(ses_a_msg_9)")
    expect(note).toBeGreaterThanOrEqual(0)
    expect(cut.text.length - blocks[note]!.length).toBeLessThanOrEqual(1_000)

    expect(archive.transcript({ session: "nope", budget: 1_000, maxChars: 100 })).toEqual({ kind: "missing" })
  })

  test("a summary is cached per key for the held content and dropped once the session advances or is deleted", async () => {
    const archive = open(path())
    const laptop = sourceOf(archive)
    const first = session("ses_a", ["hello", "hi"])
    archive.putSnapshot(first, laptop)
    const key = { provider: "openai", model: "gpt", variant: "low", focus: "", recipe: 1 }
    const put = (fields: Partial<SummaryPut> = {}) =>
      archive.putSummary({ ...key, sessionId: "ses_a", contentHash: first.contentHash, summary: "it said hello", omitted: 1, clipped: 2, ...fields })

    expect(archive.getSummary({ ...key, session: "nope" })).toEqual({ kind: "missing" })
    expect(archive.getSummary({ ...key, session: "slug" })).toMatchObject({ kind: "absent", session: { sessionId: "ses_a" } })
    expect(put()).toBe("stored")
    expect(archive.getSummary({ ...key, session: "slug" })).toMatchObject({ kind: "cached", summary: "it said hello", omitted: 1, clipped: 2, session: { revision: 2 } })
    const { variant: _, ...defaultVariant } = key
    for (const other of [{ ...key, focus: "why?" }, { ...key, model: "other" }, { ...key, provider: "anthropic" }, { ...key, recipe: 2 }, defaultVariant])
      expect(archive.getSummary({ ...other, session: "ses_a" })).toMatchObject({ kind: "absent" })
    expect(put({ summary: "rewritten" })).toBe("stored")
    expect(archive.getSummary({ ...key, session: "ses_a" })).toMatchObject({ kind: "cached", summary: "rewritten" })

    // A summarizer that read the old transcript finishes after the session moved on.
    const second = session("ses_a", ["hello", "hi", "more"])
    archive.putSnapshot(second, laptop)
    expect(archive.getSummary({ ...key, session: "ses_a" })).toMatchObject({ kind: "absent" })
    expect(put()).toBe("stale_revision")
    expect(archive.getSummary({ ...key, session: "ses_a" })).toMatchObject({ kind: "absent" })
    expect(put({ sessionId: "nope" })).toBe("stale_revision")

    expect(put({ contentHash: second.contentHash })).toBe("stored")
    archive.putTombstone({ sessionId: "ses_a", revision: 9, timeDeleted: 100, reason: "deleted" }, laptop)
    expect(put({ contentHash: second.contentHash })).toBe("stale_revision")
    // Re-imported with the same content after the deletion: the old summary did not survive it.
    archive.putSnapshot(session("ses_a", ["hello", "hi", "more"], { lastActivity: 200 }), laptop)
    expect(archive.getSummary({ ...key, session: "ses_a" })).toMatchObject({ kind: "absent" })
  })

  test("a slug names the most recently updated session with it and lists the others; an unknown one is missing", async () => {
    const archive = open(path())
    const older = session("ses_old", ["old"])
    const newer = session("ses_new", ["new"])
    newer.session.timeUpdated = 50
    archive.putSnapshot(older, sourceOf(archive))
    archive.putSnapshot(newer, sourceOf(archive))

    expect(archive.expand({ session: "slug", window: 12, maxChars: 800 })).toMatchObject({
      kind: "window",
      session: { sessionId: "ses_new" },
      sameSlug: [{ sessionId: "ses_old", title: "title", timeUpdated: 2 }],
    })
    expect(archive.expand({ session: "ses_old", window: 12, maxChars: 800 })).toMatchObject({ sameSlug: [] })
    expect(archive.expand({ session: "nope", window: 12, maxChars: 800 })).toEqual({ kind: "missing" })
    expect(await archive.inspect({ session: "nope", limit: 12 })).toEqual({ kind: "missing" })
    expect(await archive.inspect({ session: "nope", query: "x", limit: 12 })).toEqual({ kind: "missing" })
  })

  test("status reports the active space's full recipe", async () => {
    const archive = open(path())
    expect(archive.status().activeSpace).toEqual({
      recipe: {
        model: "fake/bag-of-words",
        revision: "1",
        dtype: "fp32",
        dims: 64,
        runtime: "fake",
        pooling: "mean",
        normalize: true,
        queryPrefix: "query: ",
        chunkChars: 1200,
        chunkOverlap: 200,
        turnChars: 60000,
        rendering: 1,
      },
      matchesConfigured: true,
    })
  })
})

test("per-source status finds each session's chunks through an index on session and set, never by scanning the set", () => {
  const db = new Database(":memory:")
  for (const sql of migrations) db.run(sql)
  const plan = db.query(`EXPLAIN QUERY PLAN ${SOURCE_COUNTS}`).all({ $setId: 1, $spaceId: 1 }) as { detail: string }[]
  db.close()
  const chunkLookups = plan.map((row) => row.detail).filter((detail) => /\bc\b/.test(detail) && detail.includes("chunks"))
  expect(chunkLookups).toEqual([
    "SEARCH c USING COVERING INDEX chunks_session_set_idx (session_id=? AND chunk_set_id=?)",
    "SEARCH c USING COVERING INDEX chunks_session_set_idx (session_id=? AND chunk_set_id=?)",
  ])
  // The table's leaves carry the embeddings; probing them reads a page per two chunks.
  expect(plan.map((row) => row.detail).filter((detail) => /\bv\b/.test(detail))).toEqual([
    "SEARCH v USING COVERING INDEX sqlite_autoindex_vectors_1 (chunk_id=? AND space_id=?)",
  ])
})

test("loading a space's vectors walks the unique index in chunk order, never sorting the embeddings", () => {
  const db = new Database(":memory:")
  for (const sql of migrations) db.run(sql)
  const plan = db.query(`EXPLAIN QUERY PLAN ${SPACE_VECTORS}`).all(1) as { detail: string }[]
  db.close()
  expect(plan.map((row) => row.detail)).toEqual([
    "SCAN v USING INDEX sqlite_autoindex_vectors_1",
    "SEARCH c USING INTEGER PRIMARY KEY (rowid=?)",
  ])
})

/** A normalized pseudo-random vector seeded by `text`, so no two chunks score alike and no result order rests on a tie. */
function spread(text: string): Float32Array {
  let seed = 2166136261
  for (let i = 0; i < text.length; i++) seed = Math.imul(seed ^ text.charCodeAt(i), 16777619)
  const v = new Float32Array(fakeEmbedder().model.dims).map(() => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 31 - 1
  })
  const norm = Math.hypot(...v)
  return v.map((x) => x / norm)
}

describe("archive (file-backed only)", () => {
  test("re-ingesting growing sessions keeps the matrix near its live rows, and search matches a fresh load", async () => {
    const embedder: Embedder.Interface = { ...fakeEmbedder(), embed: (texts) => Effect.succeed(texts.map(spread)) }
    const path = tempPath()
    const archive = open(path, embedder)
    const laptop = sourceOf(archive)
    const held = ["ses_a", "ses_b", "ses_c", "ses_d", "ses_e", "ses_f"]
    const texts = (id: string, n: number) => Array.from({ length: n }, (_, i) => `${id} message ${i}`)
    for (const id of held) archive.putSnapshot(session(id, texts(id, 4)), laptop)
    while (await archive.embedPending(64));
    archive.loadVectors()
    const loaded = archive.vectorStats()
    expect(loaded.capacity).toBe(Math.max(1024, Math.ceil(loaded.live * 1.1)))

    for (let round = 1; round <= 50; round++) {
      for (const id of held) archive.putSnapshot(session(id, texts(id, 4 + round)), laptop)
      while (await archive.embedPending(64));
      const { capacity, live } = archive.vectorStats()
      expect(live).toBe(archive.status().embeddedChunks)
      expect(capacity).toBeLessThanOrEqual(1.25 * live + 1024)
    }

    const fresh = open(path, embedder)
    for (const query of ["ses_b message 30", "message 7", "ses_d"]) {
      const request = { query, limit: 25, mode: "semantic" } as const
      expect((await archive.search(request, 0)).sessions).toEqual((await fresh.search(request, 0)).sessions)
    }
  })

  test("a divergence and a rewind are still reported after the archive is reopened", async () => {
    const path = tempPath()
    const archive = open(path)
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    archive.putSnapshot(session("ses_a", ["one", "two"], { revision: 9 }), laptop)
    archive.putSnapshot(session("ses_a", ["one"], { revision: 3, lastActivity: 20 }), laptop)
    archive.putSnapshot(session("ses_a", ["uno"], { revision: 3, lastActivity: 20 }), desktop)
    archive.close()

    const reopened = open(path).status()
    expect(reopened.divergences).toMatchObject([{ sessionId: "ses_a", heldFrom: "laptop", refusedFrom: "desktop" }])
    expect(reopened.rewinds).toMatchObject({ total: 1, recent: [{ fromRevision: 9, toRevision: 3 }] })
  })

  test("stores sessions, messages, and parts rows, and a replace leaves no stale rows", async () => {
    const path = tempPath()
    const archive = open(path)
    archive.putSnapshot(session("ses_a", ["one", "two", "three"]), sourceOf(archive))
    // A revert: fewer messages, a newer `time_updated`, and a higher revision.
    expect(archive.putSnapshot(session("ses_a", ["one"], { revision: 5, lastActivity: 20 }), sourceOf(archive))).toBe(
      "archived",
    )

    const db = new Database(path, { readonly: true })
    const count = (table: string) => (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n
    expect([count("sessions"), count("messages"), count("parts")]).toEqual([1, 1, 1])
    expect(db.query("SELECT text FROM parts").get()).toEqual({ text: "one" })
    db.close()
  })

  test("appending a message writes only its rows and the chunks whose text changed; the rest keep their ids", async () => {
    const path = tempPath()
    const archive = open(path)
    const laptop = sourceOf(archive)
    const grown = session("ses_a", ["first question", "first answer", "second question", "second answer"])
    archive.putSnapshot(session("ses_a", ["first question", "first answer", "second question", "second answer"]), laptop)
    await archive.embedPending(32)

    const db = new Database(path, { readonly: true })
    type Row = { id: number; messageId: string }
    const rows = () => ({
      parts: db.query("SELECT id, message_id AS messageId FROM parts ORDER BY id").all() as Row[],
      segments: db
        .query("SELECT s.id, p.message_id AS messageId FROM segments s JOIN parts p ON p.id = s.part_id ORDER BY s.id")
        .all() as Row[],
      chunks: db.query("SELECT id, message_id AS messageId, scope, text FROM chunks ORDER BY id").all() as (Row & {
        scope: string
        text: string
      })[],
      fts: db.query("SELECT rowid AS id FROM fts ORDER BY rowid").values().flat(),
    })
    const before = rows()

    // A follow-up reply in the second turn, which re-renders that turn's `all` chunk.
    grown.session.messages.push({ id: "ses_a_msg_4", type: "assistant", timeCreated: 14, parts: [{ kind: "text", text: "more" }] })
    expect(archive.putSnapshot({ ...grown, revision: 5, lastActivity: 15, contentHash: "grown" }, laptop)).toBe("archived")
    const after = rows()
    db.close()

    const added = <T extends { id: number }>(now: T[], was: T[]) => now.filter((r) => !was.some((w) => w.id === r.id))
    expect(after.parts.slice(0, before.parts.length)).toEqual(before.parts)
    expect(added(after.parts, before.parts).map((r) => r.messageId)).toEqual(["ses_a_msg_4"])
    expect(after.segments.slice(0, before.segments.length)).toEqual(before.segments)
    expect(added(after.segments, before.segments).map((r) => r.messageId)).toEqual(["ses_a_msg_4"])
    expect(after.fts).toEqual(after.segments.map((s) => s.id))
    // Only the second turn's `all` chunk changed text; the first turn's and both user-messages chunks keep their ids.
    expect(added(after.chunks, before.chunks)).toEqual([
      { id: expect.any(Number), messageId: "ses_a_msg_2", scope: "all", text: "USER: second question\nASSISTANT: second answer\nmore" },
    ])
    expect(added(before.chunks, after.chunks).map((c) => c.text)).toEqual(["USER: second question\nASSISTANT: second answer"])
    expect(archive.status()).toMatchObject({ chunks: 4, embeddedChunks: 3 })
  })

  /** What a fresh ingest and a diffed one must agree on, keyed so that surrogate ids are not compared. */
  function contents(path: string) {
    const db = new Database(path)
    // Throws unless the index's structure is sound.
    db.run("INSERT INTO fts (fts, rank) VALUES ('integrity-check', 1)")
    const ftsRowids = db.query("SELECT rowid FROM fts ORDER BY rowid").values()
    const segmentIds = db.query("SELECT id FROM segments ORDER BY id").values()
    const tables = {
      sessions: db.query("SELECT * FROM sessions ORDER BY id").all(),
      messages: db.query("SELECT id, session_id, ordinal, type, time_created, hash FROM messages ORDER BY id").all(),
      parts: db
        .query(
          `SELECT message_id, ordinal, kind, text, tool_name, tool_title, status, error, searchable FROM parts
           ORDER BY message_id, ordinal`,
        )
        .all(),
      segments: db
        .query(
          `SELECT p.message_id, p.ordinal, s.start, s.length FROM segments s JOIN parts p ON p.id = s.part_id
           ORDER BY p.message_id, p.ordinal, s.start`,
        )
        .all(),
      chunks: db
        .query(
          `SELECT c.message_id, c.scope, c.window_index, c.time_created, c.hash, c.text FROM chunks c
           JOIN chunk_sets cs ON cs.id = c.chunk_set_id JOIN vector_spaces s ON s.id = cs.space_id AND s.active = 1
           ORDER BY c.message_id, c.scope, c.window_index`,
        )
        .all(),
    }
    db.close()
    expect(ftsRowids).toEqual(segmentIds)
    return tables
  }

  const searchesOf = async (archive: Handle) => {
    const out = []
    for (const query of ["gateway", "kyverno policy", "walrus", "rollback cleanly"])
      for (const mode of ["lexical", "semantic", "hybrid"] as const)
        out.push((await archive.search({ query, limit: 25, mode }, 0)).sessions)
    return out
  }

  test("each diffed ingest leaves the archive as a fresh ingest of the same snapshot would", async () => {
    const tool: Part = { kind: "tool", tool: "bash", title: "kubectl apply", status: "completed", text: "bash kubectl apply\ngateway configured", searchable: true }
    let draft = session("ses_e", ["deploy the gateway", "the gateway route failed", "rollback the kyverno policy", "rolled back cleanly"])
    draft.session.messages[1]!.parts.push(tool)
    let position = 0
    /** The next snapshot: `edit` applied to a copy of the last, one position later unless it keeps the position. */
    const next = (edit: (d: Draft) => void, { samePosition = false } = {}) => {
      draft = structuredClone(draft)
      edit(draft)
      if (!samePosition) position++
      draft.revision = 10 + position
      draft.lastActivity = 100 + position
      draft.contentHash = JSON.stringify([draft.session, draft.extractorVersion])
      return draft
    }
    const toolPart = (d: Draft) => {
      const part = d.session.messages.flatMap((m) => m.parts).find((p) => p.kind === "tool")
      if (part?.kind !== "tool") throw new Error("expected a tool part")
      return part
    }
    const steps: [string, (d: Draft) => void, { samePosition?: boolean }?][] = [
      ["append", (d) => void d.session.messages.push({ id: "ses_e_msg_9", type: "user", timeCreated: 50, parts: [{ kind: "text", text: "what about the walrus cluster" }] })],
      ["change a middle message", (d) => void (d.session.messages[1]!.parts[0]!.text = "the gateway route recovered")],
      ["remove a middle message", (d) => void d.session.messages.splice(2, 1)],
      ["rename the session", (d) => void (d.session.title = "gateway incident")],
      ["toggle a tool part's searchable", (d) => void (toolPart(d).searchable = false)],
      ["set parentId", (d) => void (d.session.parentId = "ses_parent")],
      ["clear parentId", (d) => void (d.session.parentId = null)],
      ["re-extract at a higher extractorVersion", (d) => {
        d.extractorVersion = 2
        d.session.messages[0]!.parts[0]!.text = "please deploy the gateway again now"
      }, { samePosition: true }],
    ]

    const embedder: Embedder.Interface = { ...fakeEmbedder(), embed: (texts) => Effect.succeed(texts.map(spread)) }
    const path = tempPath()
    const diffed = open(path, embedder)
    const laptop = sourceOf(diffed)
    expect(diffed.putSnapshot(next(() => {}), laptop)).toBe("archived")
    const summary = { provider: "p", model: "m", focus: "", recipe: 1, sessionId: "ses_e", summary: "s", omitted: 0, clipped: 0 }
    for (const [name, edit, options] of steps) {
      expect(diffed.putSummary({ ...summary, contentHash: draft.contentHash })).toBe("stored")
      const snapshot = next(edit, options)
      expect([name, diffed.putSnapshot(snapshot, laptop)]).toEqual([name, "archived"])
      expect([name, diffed.status().summaries]).toEqual([name, 0])
      const freshPath = tempPath()
      const fresh = open(freshPath, embedder)
      fresh.putSnapshot(snapshot, sourceOf(fresh))
      while (await diffed.embedPending(64));
      while (await fresh.embedPending(64));
      expect([name, contents(path)]).toEqual([name, contents(freshPath)])
      expect([name, await searchesOf(diffed)]).toEqual([name, await searchesOf(fresh)])
      fresh.close()
    }
  })

  test("a snapshot repeating a held message's id fails and leaves the archive untouched, as a fresh ingest does", async () => {
    const path = tempPath()
    const archive = open(path)
    const laptop = sourceOf(archive)
    archive.putSnapshot(session("ses_a", ["original text", "answer"]), laptop)
    await archive.embedPending(32)
    const before = contents(path)
    const transcript = archive.transcript({ session: "ses_a", maxChars: 1_000, budget: 10_000 })

    // The held message unchanged first, then the same id with other text, or the other way round.
    const [original, answer] = session("ses_a", ["original text", "answer"]).session.messages
    const changed = { ...original!, parts: [{ kind: "text" as const, text: "changed duplicate text" }] }
    for (const repeated of [
      [original!, changed],
      [changed, original!],
      [original!, original!],
    ]) {
      const snapshot = session("ses_a", [], { revision: 9, lastActivity: 90, contentHash: "repeated" })
      snapshot.session.messages = structuredClone([...repeated, answer!])
      expect(() => archive.putSnapshot(snapshot, laptop)).toThrow("UNIQUE constraint failed: messages.id")
      const fresh = open(tempPath())
      expect(() => fresh.putSnapshot(snapshot, sourceOf(fresh))).toThrow("UNIQUE constraint failed: messages.id")
    }

    expect(contents(path)).toEqual(before)
    expect(archive.transcript({ session: "ses_a", maxChars: 1_000, budget: 10_000 })).toEqual(transcript)
    expect(archive.status()).toMatchObject({ chunks: 2, embeddedChunks: 2 })
    expect(await search(archive, "duplicate")).toEqual([])
  })

  test("an archive from before message hashes migrates, and its held sessions take a diffed snapshot", async () => {
    const embedder: Embedder.Interface = { ...fakeEmbedder(), embed: (texts) => Effect.succeed(texts.map(spread)) }
    const path = tempPath()
    const first = open(path, embedder)
    first.putSnapshot(session("ses_a", ["deploy the gateway", "done"]), sourceOf(first))
    await first.embedPending(32)
    first.close()

    const db = new Database(path)
    restoreUnhashedMessages(db)
    db.run(`PRAGMA user_version = ${MESSAGE_HASHES - 1}`)
    const previous = migratedBefore(MESSAGE_HASHES)
    expect(schema(db)).toEqual(schema(previous))
    previous.close()
    db.close()

    const archive = open(path, embedder)
    expect(archive.migration).toEqual({ from: MESSAGE_HASHES - 1, to: SCHEMA_VERSION })
    expect(contents(path).messages.map((m) => (m as { hash: string }).hash)).toEqual(["", ""])
    const grown = session("ses_a", ["deploy the gateway", "done", "walrus next"])
    expect(archive.putSnapshot(grown, sourceOf(archive))).toBe("archived")
    // The unchanged turn's chunks render again with the same text, so their vectors carry over.
    expect(archive.status()).toMatchObject({ chunks: 4, embeddedChunks: 2 })
    while (await archive.embedPending(64));

    const freshPath = tempPath()
    const fresh = open(freshPath, embedder)
    fresh.putSnapshot(grown, sourceOf(fresh))
    while (await fresh.embedPending(64));
    expect(contents(path)).toEqual(contents(freshPath))
    expect(await searchesOf(archive)).toEqual(await searchesOf(fresh))
  })

  test("tool parts keep their name, title, status, error text, and searchability", async () => {
    const path = tempPath()
    const archive = open(path)
    const snapshot = session("ses_a", ["one"])
    snapshot.session.messages[0]!.parts = [
      { kind: "tool", tool: "bash", title: "git push", status: "error", error: "rejected", text: "bash git push\nrejected", searchable: true },
      { kind: "tool", tool: "bash", title: "sleep 9", status: "running", text: "", searchable: false },
      { kind: "tool", tool: "recall_search", title: "x", status: "completed", text: "recall_search x\nhits", searchable: false },
    ]
    archive.putSnapshot(snapshot, sourceOf(archive))

    const db = new Database(path, { readonly: true })
    expect(db.query("SELECT tool_name, tool_title, status, error, text, searchable FROM parts ORDER BY ordinal").all()).toEqual([
      { tool_name: "bash", tool_title: "git push", status: "error", error: "rejected", text: "bash git push\nrejected", searchable: 1 },
      { tool_name: "bash", tool_title: "sleep 9", status: "running", error: null, text: "", searchable: 0 },
      { tool_name: "recall_search", tool_title: "x", status: "completed", error: null, text: "recall_search x\nhits", searchable: 0 },
    ])
    db.close()
  })

  test("segments are at most 8,000 characters, stored as byte positions that reassemble the part", async () => {
    const path = tempPath()
    const archive = open(path)
    const text = `${"😀 ".repeat(3000)}résumé\u0000東京\n${"🎉".repeat(9000)} tail`
    archive.putSnapshot(single("ses_a", text), sourceOf(archive))

    const db = new Database(path, { readonly: true })
    const rows = db.query("SELECT text FROM segment_text ORDER BY id").all() as { text: string }[]
    expect(rows.length).toBeGreaterThan(2)
    expect(rows.map((r) => r.text).join("")).toBe(text)
    // Each segment is the JavaScript slice it was cut as, so a UTF-16 offset read as a byte
    // position (which still tiles the text) is caught too.
    expect(rows[0]!.text).toBe("😀 ".repeat(2666))
    expect(rows.every((r) => r.text.length <= 8_000)).toBe(true)
    db.close()
  })

  test("the FTS index stays consistent with its content across replaces and deletions", async () => {
    const path = tempPath()
    const archive = open(path)
    const laptop = sourceOf(archive)
    archive.putSnapshot(session("ses_a", ["one two", "three"]), laptop)
    archive.putSnapshot(session("ses_a", ["four"], { revision: 5, lastActivity: 50 }), laptop)
    archive.putSnapshot(session("ses_b", ["five"]), laptop)
    archive.putTombstone({ sessionId: "ses_b", revision: 9, timeDeleted: 90, reason: "deleted" }, laptop)
    archive.close()

    const db = new Database(path)
    // A contentless index has no content to compare against, so this checks its structure alone;
    // the rowids and matches below check what it holds.
    db.run("INSERT INTO fts (fts, rank) VALUES ('integrity-check', 1)")
    expect(db.query("SELECT count(*) AS n FROM segments").get()).toEqual({ n: 1 })
    expect(db.query("SELECT rowid FROM fts ORDER BY rowid").values()).toEqual(db.query("SELECT id FROM segments ORDER BY id").values())
    const matches = (word: string) => db.query("SELECT rowid FROM fts WHERE fts MATCH ?").values(word)
    expect(matches("four")).toHaveLength(1)
    for (const gone of ["two", "three", "five"]) expect(matches(gone)).toEqual([])
    db.close()
  })

  test("parts archived before segments existed are segmented and searchable after migrating", async () => {
    const path = tempPath()
    const db = new Database(path, { create: true })
    for (const sql of migrations.slice(0, SEGMENTED - 1)) db.run(sql)
    db.run(`PRAGMA user_version = ${SEGMENTED - 1}`)
    db.run("INSERT INTO sessions (id, slug, title, directory, time_created, time_updated) VALUES ('ses_old', 's', 't', '/w', 1, 2)")
    db.run("INSERT INTO messages VALUES ('msg_old', 'ses_old', 0, 'user', 5)")
    db.run("INSERT INTO parts (message_id, ordinal, kind, text) VALUES ('msg_old', 0, 'text', 'legacy needle')")
    db.run(
      "INSERT INTO parts (message_id, ordinal, kind, text, searchable) VALUES ('msg_old', 1, 'tool', 'hidden needle', 0)",
    )
    db.run("INSERT INTO parts (message_id, ordinal, kind, text) VALUES ('msg_old', 2, 'text', 'later haystack')")
    db.close()

    const archive = open(path)
    expect(archive.migration.from).toBe(SEGMENTED - 1)
    expect((await search(archive, "needle"))[0]!.hits.map((h) => h.snippet)).toEqual(["legacy «needle»"])
    expect((await search(archive, "haystack"))[0]!.hits.map((h) => h.snippet)).toEqual(["later «haystack»"])
    expect(await search(archive, "hidden")).toEqual([])
  })

  test("source_id moves to the source of each accepted snapshot, but not on a no-op", async () => {
    const path = tempPath()
    const archive = open(path)
    const [laptop, desktop] = [sourceOf(archive, "laptop"), sourceOf(archive, "desktop")]
    const db = new Database(path, { readonly: true })
    const owner = () => (db.query("SELECT sources.name FROM sessions JOIN sources ON sources.id = source_id").get() as { name: string }).name

    archive.putSnapshot(session("ses_a", ["one"]), laptop)
    expect(owner()).toBe("laptop")
    archive.putSnapshot(session("ses_a", ["one"]), desktop)
    expect(owner()).toBe("laptop")
    archive.putSnapshot(session("ses_a", ["one", "two"]), desktop)
    expect(owner()).toBe("desktop")
    db.close()
  })

  test("stores only a SHA-256 of each token, and attributes snapshots to the source", async () => {
    const path = tempPath()
    const archive = open(path)
    const token = archive.issueToken("laptop")
    archive.putSnapshot(session("ses_a", ["one"]), archive.authenticate(token)!.id)

    const db = new Database(path, { readonly: true })
    const { hash } = db.query("SELECT hash FROM tokens").get() as { hash: Uint8Array }
    expect(Buffer.from(hash).toString("hex")).toBe(new Bun.CryptoHasher("sha256").update(token).digest("hex"))
    expect(db.query("SELECT sessions.id, sources.name FROM sessions JOIN sources ON sources.id = source_id").all()).toEqual([
      { id: "ses_a", name: "laptop" },
    ])
    db.close()
  })

  test("an archive from before sources existed migrates forward and keeps its sessions", async () => {
    const path = tempPath()
    const db = new Database(path, { create: true })
    db.run(migrations[0]!)
    db.run("PRAGMA user_version = 1")
    db.run("INSERT INTO sessions VALUES ('ses_old', 's', 't', '/w', NULL, 1, 2)")
    db.close()

    const archive = open(path)
    expect(archive.migration).toEqual({ from: 1, to: SCHEMA_VERSION })
    expect(archive.status()).toMatchObject({ sessions: 1 })
    // A row archived before positions existed sits behind any real snapshot.
    expect(archive.putSnapshot(session("ses_old", ["one"]), sourceOf(archive))).toBe("archived")
  })

  test("a token revoked through another connection fails on the serving connection's next check", async () => {
    const path = tempPath()
    const serving = open(path)
    const token = serving.issueToken("laptop")
    expect(serving.authenticate(token)).not.toBeNull()

    const admin = open(path)
    admin.revokeToken(admin.listTokens()[0]!.id)
    admin.close()
    expect(serving.authenticate(token)).toBeNull()
  })

  test("chunks whose embedding failed are embedded from the queue after a restart", async () => {
    const path = tempPath()
    const down = fakeEmbedder()
    down.down = true
    const first = open(path, down)
    first.putSnapshot(single("ses_a", "the needle"), sourceOf(first))
    await expect(first.embedPending(32)).rejects.toThrow()
    first.close()

    const second = open(path)
    expect(second.status()).toMatchObject({ chunks: 2, embeddedChunks: 0 })
    expect(await second.embedPending(32)).toBe(2)
    const { sessions } = await second.search({ query: "needle", limit: 8, mode: "semantic" }, 0)
    expect(ids(sessions)).toEqual(["ses_a"])
  })

  test("the active space is kept when the hub's embedder differs, and the semantic branch says to reindex", async () => {
    const path = tempPath()
    const first = open(path)
    first.putSnapshot(single("ses_a", "the needle"), sourceOf(first))
    first.close()

    const other = fakeEmbedder({ model: "fake/other" })
    const archive = open(path, other)
    expect(archive.status().activeSpace).toMatchObject({ recipe: { model: "fake/bag-of-words" }, matchesConfigured: false })
    expect(await archive.embedPending(32)).toBe(0)
    const { sessions, semanticUnavailable } = await archive.search({ query: "needle", limit: 8 }, 0)
    expect(ids(sessions)).toEqual(["ses_a"])
    expect(semanticUnavailable).toContain("run reindex")
    expect(other.calls).toEqual([])
  })

  test("stores each chunk's exact text, provenance, and hash in the active space's chunk set", async () => {
    const path = tempPath()
    const archive = open(path)
    archive.putSnapshot(session("ses_a", ["question", "answer"]), sourceOf(archive))
    await archive.embedPending(32)

    const db = new Database(path, { readonly: true })
    const rows = db
      .query(
        `SELECT c.session_id, c.message_id, c.window_index, c.scope, c.time_created, c.text, c.hash, length(v.embedding) AS bytes
         FROM chunks c JOIN chunk_sets cs ON cs.id = c.chunk_set_id JOIN vector_spaces s ON s.id = cs.space_id AND s.active = 1
         JOIN vectors v ON v.chunk_id = c.id AND v.space_id = s.id ORDER BY c.id`,
      )
      .all()
    const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")
    expect(rows).toEqual([
      { session_id: "ses_a", message_id: "ses_a_msg_0", window_index: 0, scope: "all", time_created: 10, text: "USER: question\nASSISTANT: answer", hash: sha("USER: question\nASSISTANT: answer"), bytes: 256 },
      { session_id: "ses_a", message_id: "ses_a_msg_0", window_index: 0, scope: "user-messages", time_created: 10, text: "question", hash: sha("question"), bytes: 256 },
    ])
    db.close()
  })

  test("sessions archived before vector spaces existed are chunked on migrating", async () => {
    const path = tempPath()
    const db = new Database(path, { create: true })
    for (const sql of migrations.slice(0, SPACES - 1)) db.run(sql)
    db.run(`PRAGMA user_version = ${SPACES - 1}`)
    db.run("INSERT INTO sessions (id, slug, title, directory, time_created, time_updated) VALUES ('ses_old', 's', 't', '/w', 1, 2)")
    db.run("INSERT INTO messages VALUES ('msg_old', 'ses_old', 0, 'user', 5)")
    db.run("INSERT INTO parts (message_id, ordinal, kind, text) VALUES ('msg_old', 0, 'text', 'legacy needle')")
    db.close()

    const archive = open(path)
    expect(archive.status()).toMatchObject({ sessions: 1, chunks: 2, embeddedChunks: 0 })
    await archive.embedPending(32)
    const { sessions } = await archive.search({ query: "needle", limit: 8, mode: "semantic" }, 0)
    expect(sessions[0]!.hits[0]!.snippet).toBe("USER: legacy «needle»")
  })

  test("vectors stored WITHOUT ROWID migrate with the same bytes, keys, and semantic results", async () => {
    const embedder: Embedder.Interface = { ...fakeEmbedder(), embed: (texts) => Effect.succeed(texts.map(spread)) }
    const path = tempPath()
    const first = open(path, embedder)
    const laptop = sourceOf(first)
    for (const id of ["ses_a", "ses_b", "ses_c", "ses_d"])
      first.putSnapshot(session(id, Array.from({ length: 6 }, (_, i) => `${id} message ${i}`)), laptop)
    while (await first.embedPending(64));
    const queries = ["ses_b message 3", "message 5", "ses_d"].map((query) => ({ query, limit: 25, mode: "semantic" }) as const)
    const results = await Promise.all(queries.map(async (q) => (await first.search(q, 0)).sessions))
    first.close()

    const previous = migratedBefore(ROWID_VECTORS)
    const current = new Database(":memory:")
    for (const sql of migrations) current.run(sql)

    // Put the vectors and the FTS index back in the previous layout, so the file is exactly what
    // the last release before rowid vectors left.
    const db = new Database(path)
    db.run("ALTER TABLE vectors RENAME TO vectors_current")
    db.run(ddl(previous, "vectors"))
    db.run(ddl(previous, "vectors_chunk_space_idx"))
    db.run("INSERT INTO vectors SELECT chunk_id, space_id, embedding FROM vectors_current")
    db.run("DROP TABLE vectors_current")
    restoreExternalFts(db)
    restoreUnhashedMessages(db)
    db.run(`PRAGMA user_version = ${ROWID_VECTORS - 1}`)
    expect(schema(db)).toEqual(schema(previous))
    const stored = () => db.query("SELECT chunk_id, space_id, embedding FROM vectors ORDER BY chunk_id, space_id").all()
    const before = stored()
    expect(before).toHaveLength(24)

    const archive = open(path, embedder)
    expect(archive.migration).toEqual({ from: ROWID_VECTORS - 1, to: SCHEMA_VERSION })
    expect(schema(db)).toEqual(schema(current))
    expect(stored()).toEqual(before)
    for (const [i, q] of queries.entries()) expect((await archive.search(q, 0)).sessions).toEqual(results[i]!)
    for (const handle of [db, previous, current]) handle.close()
  })

  test("the FTS index rebuilt as contentless-delete answers lexical searches as the external-content one did", async () => {
    const path = tempPath()
    const first = open(path)
    const laptop = sourceOf(first)
    first.putSnapshot(session("ses_a", ["deploy the gateway", "the gateway-api route failed on v1.2", "rollback plan"]), laptop)
    first.putSnapshot(session("ses_b", ["gateway timeout during deploy", "retry the deploy with kyverno off"]), laptop)
    first.putSnapshot(session("ses_c", ["kyverno policy notes"]), laptop)
    first.putSnapshot(session("ses_c", ["kyverno policy and gateway-api notes", "v1.2 upgrade"], { revision: 5, lastActivity: 50 }), laptop)
    first.putSnapshot(session("ses_d", ["nothing relevant here"]), laptop)
    first.close()

    // "rollback timeout" matches no one segment, so it takes the OR fallback.
    const queries = ["gateway", "deploy", "deploy gateway", "rollback timeout", "gateway-api", "v1.2", "kyverno policy"]
    const db = new Database(path)
    restoreExternalFts(db)
    const external = open(path)
    expect(external.migration).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION })
    const before = await Promise.all(queries.map((q) => search(external, q)))
    external.close()
    expect(before.every((sessions) => sessions.length > 0)).toBe(true)
    expect(ids(before[queries.indexOf("rollback timeout")]!)).toEqual(["ses_a", "ses_b"])

    restoreUnhashedMessages(db)
    db.run(`PRAGMA user_version = ${CONTENTLESS_FTS - 1}`)
    const previous = migratedBefore(CONTENTLESS_FTS)
    expect(schema(db)).toEqual(schema(previous))
    const archive = open(path)
    expect(archive.migration).toEqual({ from: CONTENTLESS_FTS - 1, to: SCHEMA_VERSION })
    for (const [i, q] of queries.entries()) expect(await search(archive, q)).toEqual(before[i]!)
    expect(db.query("SELECT v FROM fts_config WHERE k = 'deletemerge'").get()).toEqual({ v: 50 })
    expect(db.query("SELECT rowid FROM fts ORDER BY rowid").values()).toEqual(db.query("SELECT id FROM segments ORDER BY id").values())
    for (const handle of [db, previous]) handle.close()
  })

  test("reopening an up-to-date archive applies no migrations and keeps its data", async () => {
    const path = tempPath()
    const first = open(path)
    first.putSnapshot(session("ses_a", ["hello"]), sourceOf(first))
    first.close()

    const second = open(path)
    expect(second.migration).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION })
    expect(second.status()).toMatchObject({ sessions: 1 })
  })

  /** Windows small enough that one short session yields several chunks. */
  const SMALL: ChunkParams = { ...DEFAULT_CHUNKING, chunkChars: 10, chunkOverlap: 2 }

  /** Every vector space's activity, chunk size, and vector count, and the chunks held in all of them. */
  function spaces(path: string) {
    const db = new Database(path, { readonly: true })
    const rows = db
      .query(
        `SELECT active, json_extract(recipe, '$.model') AS model, json_extract(recipe, '$.chunkChars') AS chunkChars,
           (SELECT count(*) FROM vectors v WHERE v.space_id = s.id) AS vectors
         FROM vector_spaces s ORDER BY id`,
      )
      .all()
    const { n: chunks } = db.query("SELECT count(*) AS n FROM chunks").get() as { n: number }
    db.close()
    return { spaces: rows, chunks }
  }

  const embedAll = async (rebuild: Archive.Rebuild) => {
    let embedded = 0
    for (let n; (n = await Effect.runPromise(rebuild.embedNext(4))); ) embedded += n
    return embedded
  }

  /** An archive holding one embedded session in a space of the default chunking. */
  async function seeded(embedder = fakeEmbedder()) {
    const path = tempPath()
    const first = open(path, embedder)
    first.putSnapshot(session("ses_a", ["deployment question", "a long answer about the rollout"]), sourceOf(first))
    await first.embedPending(32)
    first.close()
    return path
  }

  test("a rebuild fills a new space beside the active one; activating it drops the old space and its vectors", async () => {
    const path = await seeded()
    const archive = open(path, fakeEmbedder(), SMALL)
    expect(archive.status().activeSpace.matchesConfigured).toBe(false)

    const rebuild = archive.rebuild()!
    expect(rebuild.recipe.chunkChars).toBe(10)
    expect(rebuild.chunks).toBeGreaterThan(2)
    expect(await embedAll(rebuild)).toBe(rebuild.chunks)
    // Until the new space is activated, searches and status stay on the old one.
    expect(archive.status()).toMatchObject({ chunks: 2, embeddedChunks: 2, activeSpace: { recipe: { chunkChars: 1200 } } })
    expect(ids((await archive.search({ query: "deploying", limit: 8, mode: "semantic" }, 0)).sessions)).toEqual(["ses_a"])

    await Effect.runPromise(rebuild.activate)
    expect(archive.status()).toMatchObject({
      chunks: rebuild.chunks,
      embeddedChunks: rebuild.chunks,
      activeSpace: { recipe: { chunkChars: 10 }, matchesConfigured: true },
    })
    expect(spaces(path)).toEqual({
      spaces: [{ active: 1, model: "fake/bag-of-words", chunkChars: 10, vectors: rebuild.chunks }],
      chunks: rebuild.chunks,
    })
    const [hit] = (await archive.search({ query: "deploying", limit: 8, mode: "semantic" }, 0)).sessions
    expect(hit!.hits[0]!.snippet.length).toBeLessThan(20)
    expect(archive.rebuild()).toBeNull()
  })

  test("activating refuses while any chunk of the new space is unembedded, and the old space stays active", async () => {
    const embedder = fakeEmbedder()
    const archive = open(await seeded(), embedder, SMALL)
    const rebuild = archive.rebuild()!
    expect(await Effect.runPromise(rebuild.embedNext(0))).toBe(0)
    await Effect.runPromise(rebuild.embedNext(1))
    embedder.down = true
    await expect(Effect.runPromise(rebuild.embedNext(1))).rejects.toThrow("embedding model unavailable")
    const refused = await Effect.runPromise(Effect.flip(rebuild.activate))
    expect(refused).toBeInstanceOf(Archive.Incomplete)
    expect(refused.pending).toBe(rebuild.chunks - 1)
    expect(archive.status()).toMatchObject({ chunks: 2, activeSpace: { recipe: { chunkChars: 1200 } } })

    // The failed batch is retried, so the rest completes the space.
    embedder.down = false
    expect(await embedAll(rebuild)).toBe(rebuild.chunks - 1)
    await Effect.runPromise(rebuild.activate)
  })

  test("an abandoned rebuild leaves the old space serving until it is reclaimed, and never piles up", async () => {
    const path = await seeded()
    const interrupted = open(path, fakeEmbedder(), SMALL)
    const rebuild = interrupted.rebuild()!
    await Effect.runPromise(rebuild.embedNext(2))
    interrupted.close()

    const archive = open(path)
    expect(archive.status()).toMatchObject({ chunks: 2, embeddedChunks: 2, activeSpace: { matchesConfigured: true } })
    expect(ids((await archive.search({ query: "deploying", limit: 8, mode: "semantic" }, 0)).sessions)).toEqual(["ses_a"])
    expect(spaces(path).spaces).toHaveLength(2)
    expect(archive.reclaim()).toBe(rebuild.chunks)
    expect(spaces(path)).toEqual({ spaces: [{ active: 1, model: "fake/bag-of-words", chunkChars: 1200, vectors: 2 }], chunks: 2 })
    expect(archive.reclaim()).toBe(0)
    archive.close()

    open(path, fakeEmbedder(), SMALL).rebuild()
    open(path, fakeEmbedder(), SMALL).rebuild()
    expect(spaces(path).spaces).toHaveLength(2)
  })

  test("once a space of another model is active, the hub's embedder answers queries and fills its queue again", async () => {
    const path = await seeded()
    const other = fakeEmbedder({ model: "fake/other" })
    const archive = open(path, other)
    expect((await archive.search({ query: "deploying", limit: 8 }, 0)).semanticUnavailable).toContain("run reindex")

    const rebuild = archive.rebuild()!
    await embedAll(rebuild)
    await Effect.runPromise(rebuild.activate)
    const { sessions, semanticUnavailable } = await archive.search({ query: "deploying", limit: 8, mode: "semantic" }, 0)
    expect(semanticUnavailable).toBeUndefined()
    expect(ids(sessions)).toEqual(["ses_a"])
    archive.putSnapshot(single("ses_b", "fresh needle"), sourceOf(archive))
    expect(await archive.embedPending(32)).toBe(2)
    expect(spaces(path).spaces).toEqual([{ active: 1, model: "fake/other", chunkChars: 1200, vectors: 4 }])
  })

  test("refuses a database migrated by a newer binary, naming both versions", async () => {
    const path = tempPath()
    const db = new Database(path, { create: true })
    db.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
    db.close()

    const refused = Effect.runSync(
      Effect.scoped(Archive.make(path)).pipe(Effect.provideService(Embedder.Service, fakeEmbedder()), Effect.flip),
    )
    expect(refused).toBeInstanceOf(Archive.NewerSchema)
    expect(refused.message).toContain(
      `archive schema version ${SCHEMA_VERSION + 1} is newer than this binary supports (${SCHEMA_VERSION})`,
    )
    const after = new Database(path, { readonly: true })
    expect(after.query("SELECT count(*) AS n FROM sqlite_master").get()).toEqual({ n: 0 })
    after.close()
  })
})
