import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { Embedder } from "../../../packages/hub/src/embedder.ts"
import { fakeEmbedder, fakeLayer } from "../../../packages/hub/src/fake-embedder.ts"
import { sourceDb } from "../../../packages/plugin/src/fixture.ts"
import { readSnapshot } from "../../../packages/plugin/src/source.ts"
import { freezeCorpus } from "./corpus.ts"
import type { Label } from "./score.ts"

let tmp: string
let opts: Parameters<typeof freezeCorpus>[0]

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "eval-corpus-"))
  const source = sourceDb()
  source.addSession("ses_a", { time: 100 })
  source.addMessage("ses_a", "user", { text: "how do I deploy the hub?" }, 101)
  source.addMessage("ses_a", "assistant", { content: [{ type: "text", text: "Build the image and run serve." }] }, 102)
  source.db.run("VACUUM INTO ?", [join(tmp, "opencode.db")])
  source.close()
  const labels: Label[] = [{ query: "deploy hub", filters: {}, relevant: ["ses_a"], from_session: "ses_b", time: 200 }]
  await Bun.write(join(tmp, "labels.json"), JSON.stringify(labels))
  opts = {
    dir: join(tmp, "corpus"),
    opencodeDb: join(tmp, "opencode.db"),
    labelsPath: join(tmp, "labels.json"),
    excludeDirectories: [],
  }
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

const freeze = (embedder: Embedder.Interface) => Effect.runPromise(freezeCorpus(opts).pipe(Effect.provide(fakeLayer(embedder))))

test("an interrupted freeze resumed with another embedding model is not sealed and stays resumable", async () => {
  const original = fakeEmbedder()
  original.down = true
  await expect(freeze(original)).rejects.toThrow("unavailable")

  await expect(freeze(fakeEmbedder({ revision: "2" }))).rejects.toThrow("0/2 chunks embedded")
  expect(existsSync(join(opts.dir, "freeze.json"))).toBe(false)
  expect(existsSync(join(opts.dir, "ingested.json"))).toBe(true)

  original.down = false
  await freeze(original)
  expect(existsSync(join(opts.dir, "freeze.json"))).toBe(true)
  expect(existsSync(join(opts.dir, "ingested.json"))).toBe(false)
})

test("freezing skips excluded bodies and fingerprints only messages through the cutoff", async () => {
  const source = sourceDb(join(tmp, "cutoff.db"))
  opts.opencodeDb = join(tmp, "cutoff.db")
  opts.excludeDirectories = ["/excluded"]
  for (const id of ["ses_a", "ses_later", "ses_renamed"]) {
    source.addSession(id)
    source.addMessage(id, "user", { text: id }, 200)
  }
  const expected = ["ses_a", "ses_later", "ses_renamed"].map((id) => readSnapshot(source.db, id)!.contentHash)
  source.addMessage("ses_later", "assistant", { content: [{ type: "text", text: "outside" }] }, 201)
  source.db.run("UPDATE session_v2 SET time_updated = 201 WHERE id = 'ses_renamed'")
  expected[2] = readSnapshot(source.db, "ses_renamed")!.contentHash
  source.addSession("ses_skip", { directory: "/excluded/project" })
  source.addMessage("ses_skip", "user", { text: "ignored" }, 101)
  source.db.run("UPDATE session_message SET data = 'invalid JSON' WHERE session_id = 'ses_skip'")
  source.close()

  await freeze(fakeEmbedder())
  using frozen = new Database(join(opts.dir, "archive.db"), { readonly: true })
  expect(frozen.query("SELECT content_hash FROM sessions ORDER BY id").values().flat()).toEqual(expected)
  expect(frozen.query("SELECT last_activity FROM sessions ORDER BY id").values().flat()).toEqual([200, 200, 200])
})
