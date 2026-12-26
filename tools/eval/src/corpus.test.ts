import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { Embedder } from "../../../packages/hub/src/embedder.ts"
import { fakeEmbedder, fakeLayer } from "../../../packages/hub/src/fake-embedder.ts"
import { sourceDb } from "../../../packages/plugin/src/fixture.ts"
import { freezeCorpus } from "./corpus.ts"
import { mine } from "./mine.ts"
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

test("mining assigns unique clicks to the preceding search within each session in transcript order", () => {
  const source = sourceDb()
  const call = (name: string, input: object, status = "completed") => ({ type: "tool", name, state: { status, input } })
  const search = (query: string) => call("recall_search", { query, mode: "hybrid" })
  const click = (session_id: string) => call("recall_expand", { session_id })
  try {
    for (const id of ["ses_b", "ses_a"]) source.addSession(id)
    source.addMessage("ses_b", "assistant", { content: [click("ses_b"), search("last"), click("ses_a")] }, 10)
    source.addMessage("ses_a", "assistant", { content: [search(" first "), click("ses_b")] }, 20)
    source.addMessage("ses_a", "assistant", {
      content: [click("ses_b"), call("recall_inspect", { session_id: "ses_missing" }), click("ses_a"),
        search(" "), click("ses_b"), search("unclicked"), call("recall_expand", { session_id: "ses_b" }, "error")],
    }, 21)
    const result = mine(source.db)
    expect(result.messages).toBe(3)
    expect(result.byTool).toEqual({ recall_search: 4, recall_expand: 6, recall_inspect: 1 })
    expect(result.labels.map((l) => l.relevant)).toEqual([["ses_b", "ses_missing", "ses_a"], ["ses_a"]])
    expect(JSON.parse(JSON.stringify(result.scoreable))).toEqual([
      { query: "first", filters: { mode: "hybrid" }, relevant: ["ses_b", "ses_a"], from_session: "ses_a", time: 20 },
      { query: "last", filters: { mode: "hybrid" }, relevant: ["ses_a"], from_session: "ses_b", time: 10 },
    ])
  } finally {
    source.close()
  }
})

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
