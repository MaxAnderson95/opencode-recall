# Operating the hub

The hub runs in production as a Linux container. This is the procedure for running, probing, backing up, restoring, and upgrading it.

## Image and binary

A published release carries two artifacts, both built by `.github/workflows/hub.yaml` for amd64 and arm64:

- `ghcr.io/maxanderson95/opencode-recall-hub:<tag>`, a Debian slim image (glibc, which `onnxruntime-node` needs). The per-architecture images are `<tag>-amd64` and `<tag>-arm64`.
- `opencode-recall-hub-linux-<arch>.tar.gz`, holding the `bun build --compile` executable and `libonnxruntime.so.1`. Bun embeds ONNX Runtime's Node addon in the executable but not the shared library the addon links against, so the library must be on the loader's path: extract both into one directory and run `LD_LIBRARY_PATH=<that directory> ./opencode-recall-hub serve`, or install the library into `/usr/local/lib` and run `ldconfig`. There is no darwin build; macOS runs the hub from source.

`bun packages/hub/build.ts [outDir]` produces the same two files on a Linux machine; the image is built from them.

The executable includes Bun's ESM bytecode. On Linux amd64 with Bun 1.4.2, this added 5.3 MB to the binary and cut the median CPU time of `status` against an empty archive from 121 ms to 56 ms (13 runs per build). `serve` reached its listening log in 51 ms instead of 121 ms (three runs each). These measurements exclude downloading the model and loading a populated vector matrix.

The build leaves `--smol` off. In three local runs per build with two embedding threads, one semantic query and three 9 MB synthetic tool-output uploads, median peak RSS was 274 MiB with the default build, 276 MiB with bytecode and 285 MiB with `--smol` alone. One second after ingest the corresponding readings were 213, 228 and 209 MiB. `--smol` also raised the median CPU time of `status` to 132 ms.

The image runs `opencode-recall-hub serve` as uid 10001 and listens on `0.0.0.0:7438`. `/data` is its only volume and holds `archive.db` (with its WAL) and `hub.lock`. It must be writable by the container's user; any uid works with `--user`:

```sh
docker run -d --name recall-hub --restart unless-stopped --log-driver local \
  -p 7438:7438 -v /srv/recall:/data \
  ghcr.io/maxanderson95/opencode-recall-hub:<tag>
docker exec recall-hub opencode-recall-hub token issue <source>
docker exec recall-hub opencode-recall-hub status
```

The hub creates its files readable only by its own user. Files an earlier version created keep their modes; `chmod -R go= /srv/recall` closes them.

The hub speaks plain HTTP. Put it behind a Tailscale tailnet or a TLS-terminating reverse proxy, never on an open network (SPEC §4). The hub closes a connection after it has been idle for 150 seconds, so a proxy in front of it must keep idle upstream connections for less than that; otherwise the proxy can reuse a connection the hub has just closed and answer 502. Caddy's default upstream keepalive is 2 minutes, so the README's Caddyfile needs no setting for it. `docker stop` sends SIGTERM, which stops the listener, waits for an in-flight embedding batch, and closes the archive.

## Health and readiness

Both probes answer `GET` without a token.

- `/healthz` answers 200 `{"ok":true,"schemaVersion":N}` whenever the process answers at all. Use it for liveness.
- `/readyz` answers 200 once the embedding model is loaded, and 503 until then, with the model's state: `{"ready":false,"schemaVersion":N,"model":{"state":"loading"}}`, or `"failed"` with an `error` naming why the last load failed.

Migrations run before the listener opens, in one transaction, so any answer from either probe means the archive is at `schemaVersion`. A migration that fails exits `serve` with status 1 before it listens (see below).

`serve` starts loading the model as soon as it opens the archive; with the model files present this takes about two seconds. A 503 from `/readyz` does not mean the hub is unusable: ingest, lexical search, and every other verb work throughout, and search reports the semantic branch as unavailable.

## The model artifact

Model files are read from `OPENCODE_RECALL_MODELS_DIR`, default `<dataDir>/models`, laid out as Hugging Face's cache (`<model>/<revision>/...`). The image sets it to `/opt/opencode-recall/models`, which holds the default model (`Xenova/bge-small-en-v1.5` at the revision pinned in `packages/hub/src/embedder.ts`), so the image needs no network to embed.

When the configured model's files are missing, the hub downloads them from Hugging Face into the models directory. When that fails too (no network, or a directory the hub cannot write), `serve` keeps running:

- `/readyz` stays 503 with `"state":"failed"` and the download error;
- each failed load is logged as `embedding failed` at warn, and retried after 30 seconds, doubling to at most 10 minutes;
- snapshots are accepted and are lexically searchable at once; their chunks wait in the archive and are embedded once the model loads;
- search answers lexically and names the semantic branch as unavailable, with the reason.

Nothing needs restarting once the files are reachable; the next retry loads them. To use another model with the image, set `OPENCODE_RECALL_MODELS_DIR=/data/models` so its download lands on the volume, then reindex (below).

## Embedding threads

ONNX Runtime workers stop spinning when an inference finishes (`session.force_spinning_stop=1`). They can still spin while the next inference runs. This saves CPU between sporadic searches without changing the model, thread count or stored vectors. No reindex is needed.

`OPENCODE_RECALL_EMBED_THREADS`, or `embedThreads` in the `OPENCODE_RECALL_CONFIG` file, is the number of threads ONNX Runtime runs one inference on (its intra-op pool), a positive integer. When it is set, ONNX Runtime also runs one operator at a time (`interOpNumThreads: 1`). Unset, which is how the image ships, ONNX Runtime sizes the pool from the CPUs it sees. It sees every CPU on the host, not a container's `--cpus` limit, so a CPU-limited container should set this to its limit: in a noisy local run on `oven/bun:1.4.2-debian` linux/amd64 under `--cpus=2` and `--cpus=4`, the runtime default embedded 2 to 5 chunks/s against 19 to 28 with an explicit 1, 2 or 4 threads. A container with no CPU limit needs no value.

The thread count does not change any vector, so it is not part of the recipe and needs no reindex; a restart applies it. `serve` logs the effective settings once at startup:

```json
{"level":"info","msg":"embedding session","cpuMemArena":false,"threads":"runtime default"}
```

## Changing the embedding recipe

The recipe is `OPENCODE_RECALL_EMBEDDING_MODEL`, `_REVISION` (a Hugging Face commit), `_DTYPE`, `_DIMS`, and `_QUERY_PREFIX`, with `OPENCODE_RECALL_CHUNK_CHARS`, `OPENCODE_RECALL_CHUNK_OVERLAP`, and `OPENCODE_RECALL_TURN_CHARS`, or the `embedding` and `chunking` objects in the `OPENCODE_RECALL_CONFIG` file with those fields in camelCase.

A changed recipe takes effect only through a reindex: stop `serve`, run `opencode-recall-hub reindex` against the same data directory, then start `serve`. With Compose, `docker compose stop` followed by `docker compose run --rm hub reindex`. `reindex` refuses to run while `serve` holds the data directory, and `serve` refuses while `reindex` does. It logs the chunk count and an estimated duration, embeds every held session into a new vector space, and activates it and drops the old vectors in one transaction. A reindex that fails or is killed leaves the old space active; the next `serve` or `reindex` reclaims its partial work. A `serve` whose configured recipe differs from the active space logs an error at startup and keeps serving the active space with that space's model.

## Backup

A backup is one file, taken while `serve` runs. `sqlite3` is in the image:

```sh
docker exec recall-hub sqlite3 /data/archive.db ".backup /data/archive-$(date +%Y%m%d).db"
```

`.backup` uses SQLite's online backup API, so the copy is consistent even with uploads in flight. The archive holds everything, tokens included. Take one before every upgrade.

## Restore

1. Stop the hub: `docker stop recall-hub`.
2. Check the backup: `sqlite3 <backup> "PRAGMA integrity_check"` must print `ok`.
3. Replace the archive, deleting its WAL and shared-memory files with it. A WAL left beside a restored database is replayed into it and corrupts it. With the image's own tools:

   ```sh
   docker run --rm -v /srv/recall:/data --entrypoint sh ghcr.io/maxanderson95/opencode-recall-hub:<tag> -c \
     'rm -f /data/archive.db /data/archive.db-wal /data/archive.db-shm && cp /data/<backup> /data/archive.db'
   ```

4. Start the hub and wait for `/readyz`.

The archive is then as it was at the backup. Tokens issued after it no longer work, and hosts holding them pause uploads with `invalid_token` until given a new one; tokens revoked after it work again, so revoke them again. Sessions that changed after the backup are behind the hosts' copies: each host re-uploads them when its plugin next diffs the manifest, at OpenCode startup or when OpenCode's event stream reconnects, and any session with a new turn uploads on that turn. Deletions made after the backup are not replayed; a host only tombstones a deletion it observes.

## Upgrades and a failed migration

`serve` applies pending migrations at startup in one `BEGIN IMMEDIATE` transaction. If any statement fails, the transaction rolls back and the archive keeps its old schema version and every row; `serve` logs `startup failed` with the SQL error and exits 1. `packages/hub/src/main.test.ts` exercises a migration failing partway through and checks exactly that.

Recovery from a failed migration:

1. Run the previous image tag again. The archive is untouched at the version it understands, so it serves as before.
2. Report the logged error; the migration needs a fix in a new release.

A hub never runs against an archive a newer binary migrated: it logs `archive schema version N is newer than this binary supports` and exits 1. So rolling back past a migration that succeeded means restoring the backup taken before the upgrade, and then accepting the restore's consequences above.

### Upgrading to schema version 13

One release takes the archive from schema version 11 to 13. Version 12 rebuilds the `vectors` table as a rowid table, so each embedding sits inline on its page instead of spilling into an overflow page (#60). Version 13 rebuilds the FTS index as a contentless-delete index, which deletes a session's rows by rowid instead of re-reading and re-tokenizing their text (#61). Both run before the listener opens, in the one startup transaction, and hold the archive's write lock until they finish. Until then neither probe answers, searches fail, and the plugins retry their uploads. Take one backup first, as above.

On an M5 Pro, against a synthetic archive of 5,036 sessions ingested from a local OpenCode database (500,580 segments, 790 MB of part text, `fts_data` 260 MB) with 87,161 random 1,536-byte vectors, on 2026-10-20:

| step | time | peak WAL | file growth |
| --- | --- | --- | --- |
| vectors (11 to 12) alone | 4.7 s, 5.4 s | 182 MB | |
| FTS (12 to 13) alone | 18.6 s | 272 MB | 5 MB |
| both, as the release runs them | 22.2 s, 22.4 s | 454 MB | 180 MB |

The FTS rebuild is about four fifths of the pause. One transaction cannot checkpoint partway, so the WAL holds both steps at once: leave at least 650 MB free beside the archive and its backup. The production disk is slower than this one, so expect the pause there to be longer; it has not been measured.

The FTS index's size depends on the segments it holds, not on its history: the rebuild above left `fts_data` at 261 MB. Production's index, 366 MB on 2026-10-19, has grown under replace churn, so it should shrink by about 100 MB (inferred from the synthetic archive, not measured on a copy of production).

Afterwards the old tables' pages are free pages inside `archive.db`: about 400 MB at 85,000 vectors, plus whatever the FTS index shrinks by. `PRAGMA freelist_count` counts them in 4 KiB pages. SQLite reuses them as the archive grows, so the file does not shrink and nothing needs to be done. `VACUUM` is optional: it returns the free pages to the filesystem, but in WAL mode it writes the whole database through the WAL, so run it only with `serve` stopped and with free disk of about twice the archive's size:

```sh
docker stop recall-hub
docker run --rm -v /srv/recall:/data --entrypoint sqlite3 ghcr.io/maxanderson95/opencode-recall-hub:<tag> /data/archive.db VACUUM
docker start recall-hub
```

Run the `sqlite3` container as the same user as `serve` (`--user` with the uid it runs as), so the WAL file it creates stays writable by the hub. Until a `VACUUM`, a backup copies the free pages' stale contents too: after the upgrade the production backups grew from 677 MB to about 870 MB compressed. On 2026-10-28 production's `VACUUM`, a week after the upgrade, took 67 s with `serve` stopped (71 s of downtime in all) and took `archive.db` from 2.22 GB, 125,827 of its pages free, to 1.69 GB.

### Upgrading to schema version 14

Version 14 adds a `hash` column to `messages`, so an accepted snapshot replaces only the messages that changed instead of the whole session (#62). If it ships in the same release as 12 and 13, it runs last in the same startup transaction; otherwise it is a separate schema bump from 13. Either way the step is an `ALTER TABLE ... ADD COLUMN` with a constant default, which changes only the schema, so it adds no measurable time to the pause.

Messages archived before version 14 have an empty hash, so the first snapshot accepted for each held session afterwards replaces all of that session's messages, as every snapshot did before; later snapshots diff. The plugins upload a session only when it changes, so this one-time cost spreads over normal use. On a copy of the 2026-10-20 production backup on an M5 Pro, that first snapshot of the largest session (1,826 messages held, a 6.02 MB snapshot) took 1.9 s, against 2.0 s for the same snapshot before version 14. Each later one-message append took 12 ms and wrote 0.1 MB of WAL, against 0.5 to 8.0 s and 13 to 246 MB before.

## Memory

SPEC §7 budgets about 1 GB: about 280 MB for ONNX Runtime and 115 MB for the vector matrix. v0.1.2 ran over it in production; v0.2.0 ran at about 400 MB in its first week (below). With the CPU memory arena on, ONNX Runtime takes more than that budget allows once it has embedded long inputs.

### The `memory` line

`serve` logs `memory` at info once after `vectors loaded`, then every hour until it stops. Each line forces a full garbage collection first. The numbers come from the serving process; the `status` subcommand opens the archive in a process of its own and cannot report them.

```sh
docker logs opencode-recall-hub 2>&1 | grep '"msg":"memory"'
```

| field | meaning |
| --- | --- |
| `rss` | resident bytes, after the collection |
| `jscHeapSize`, `jscHeapCapacity` | bytes of live JS objects and the JS heap's capacity, from `heapStats()` in `bun:jsc`; both include `jscExtraMemory` |
| `jscExtraMemory` | bytes JSC tracks outside its heap, such as array buffers; the matrix is one |
| `jscObjects` | live JS objects |
| `matrixCapacity` | rows the vector matrix has room for |
| `matrixSlots` | slots in use: live rows and removed rows' slots waiting for the next added rows |
| `matrixLive` | live rows, one per embedded chunk of the active space |
| `matrixBytes` | the matrix's allocation, `matrixCapacity` times the dimension times 4 |

`matrixSlots - matrixLive` is the matrix's dead slots. Pages of the matrix never written are not resident, so the matrix's resident share is closer to `matrixSlots` rows than to `matrixBytes`. What `rss` holds beyond `jscHeapCapacity` is native: ONNX Runtime, SQLite, Bun, and allocator pages freed but not returned to the kernel.

### Production, 2026-10-19

v0.1.2 after 25 days of uptime, before the `memory` line existed, read from `/proc/<pid>/status` and `/proc/<pid>/smaps`: `VmRSS` 1,094,028 kB and `VmHWM` 1,366,976 kB. A second reading at 17:38 UTC gave `VmRSS` 1,108,648 kB, `RssAnon` 1,037,556 kB, and `VmHWM` 1,390,644 kB. The archive held 5,007 sessions and 85,257 embedded chunks.

| mappings | size | attribution |
| --- | --- | --- |
| high-address anonymous | about 590 MB | native allocations outside Bun's allocator; mostly ONNX Runtime (inferred) |
| low-address mimalloc arenas | about 329 MB | the JS heap, including the matrix (inferred) |
| glibc `brk` heap | 76 MB | native |
| file-backed | 70 MB | the executable and `libonnxruntime.so.1` |

Replaying the production log through the matrix's growth and compaction rules estimates about 131,000 written slots (about 201 MB), about 43,000 of them removed; that is an estimate, not a reading. Loading the vectors at the restart on 2026-09-24 took 59.4 s (the `vectors loaded` line).

### Production, v0.2.0

The `memory` lines from v0.2.0's first week on the production host (4 vCPUs, no CPU limit, threads at the runtime default), started 2026-10-21 13:12 UTC right after the migration to schema version 14. MB are 10^6 bytes.

| point | `rss` | `jscHeapSize` | `jscHeapCapacity` | `jscExtraMemory` | matrix capacity / slots / live |
| --- | --- | --- | --- | --- | --- |
| startup, 2026-10-21 13:13 | 337 | 171 | 177 | 155 | 95,745 / 87,040 / 87,040 |
| first hourly line, 14:13 | 406 | 178 | 186 | 157 | 95,745 / 87,120 / 87,120 |
| 24 hours, 2026-10-22 13:13 | 395 | 176 | 184 | 155 | 95,745 / 87,717 / 87,717 |
| 7 days, 2026-10-28 14:13 | 371 | 177 | 185 | 155 | 95,745 / 90,753 / 90,753 |

Over the 170 lines of that week `rss` ranged from 337 to 481 MB, median about 405 MB. `VmHWM` on 2026-10-28 was 740,328 kB; the peak fell between two hourly lines, so its cause is not recorded. The JS heap stayed flat, and the matrix never held a dead slot: live rows grew by 3,713 within the capacity it was loaded with. That week the hub archived 1,659 snapshots and answered 16 uploads `unchanged`.

Against v0.1.2 on 2026-10-19 (above), resident memory fell from about 1.1 GB to about 400 MB and the peak from 1.37 GB to 740 MB, with 6% more vectors held.

### Local reproductions

On `oven/bun:1.4.2-debian`, linux/amd64, with the real model: resident memory grew from 218 MB with the model loaded to about 720 MB after embedding batches of 8 sequences of 512 tokens, and held at about 315 MB with ONNX Runtime's CPU memory arena off (`session_options: { enableCpuMemArena: false }`). 130,000 `VectorRow` objects took about 51 MB.

A replay of production uploads against a copy of the 2026-10-19 09:15 backup, in a linux/arm64 container under OrbStack pinned to 4 CPUs, re-sent each upload in the production hub's log with the session cut to the logged message count. It ran an earlier version of the report, so the columns are its fields converted to MB (10^6 bytes); "JS heap" excludes JSC's extra memory. ONNX Runtime ran 15 threads there, one per host core, against 4 in production.

| point | RSS | `VmHWM` | JS heap | JSC extra memory | matrix capacity / live / removed |
| --- | --- | --- | --- | --- | --- |
| model loaded | 356 | 437 | 22 | 214 | 131,072 / 85,257 / 0 |
| after one hybrid search | 391 | 437 | 22 | 214 | 131,072 / 85,257 / 0 |
| after the last 24 hours of uploads (125) | 486 | 540 | 22 | 216 | 131,072 / 85,257 / 12,136 |
| after the first 3,206 uploads since production's last start, 7,400 chunks embedded | 1,247 | 1,623 | 21 | 272 | 170,136 / 85,180 / 4,831 |

The table above measures the build before #54. The matrix is now allocated once at load with room for the vector count plus a tenth (at least 1,024 rows), each vector's bytes are copied once, a full matrix grows by a block of 1,024 rows without copying the rows it holds, and a removed row's slot goes to the next added row. The #54 measurements below predate the blocks: that build grew a full matrix by a quarter and copied it.

Loading the backup's 85,257 vectors alone, without the model, in a `oven/bun:1.4.2-debian` linux/arm64 container under OrbStack pinned to 4 CPUs, on 2026-10-20. Each run resets `VmHWM` just before the load, reads it right after, then reads `VmRSS` after a forced collection and 5 seconds. MB, three runs per build:

| build | peak (`VmHWM`) | settled (`VmRSS`) | matrix capacity |
| --- | --- | --- | --- |
| before | 422, 445, 450 | 234, 236, 239 | 131,072 |
| #54 | 339, 342, 346 | 235, 238, 240 | 93,783 |

Pages of the matrix never written are not resident, so the settled RSS is the same; the saving at load is the peak, which the doubling copies raised by about 100 MB.

During ingest the old build keeps removed rows resident until a compaction. A replay of production uploads on 2026-10-19 (method above, both builds side by side), with a first version of #54 that presized to exactly the vector count and otherwise matches it:

| point | build | RSS | `VmHWM` | matrix capacity / live / removed |
| --- | --- | --- | --- | --- |
| after the last 24 hours of uploads (152) | before | 492 | 569 | 131,072 / 85,257 / 15,292 |
| | #54, first version | 430 | 502 | 85,257 / 85,257 / 0 |
| about 630 uploads since production's last start, stopped after 12 minutes | before | 1,314 | 1,319 | 131,072 / 84,957 / 29,682 |
| | #54, first version | 1,045 | 1,150 | 85,257 / 84,957 / 300 |

In the last pair the matrices' written bytes differ by 45 MB while RSS differs by 269 MB; the rest is native memory this report does not attribute, from one sample of each build.

### Ingesting a 64 MiB snapshot

The hub's request handler, on the fake embedder (so nothing is embedded) and an empty archive, in a `oven/bun:1.4.2-debian` linux/arm64 container under OrbStack on an M5 Pro, pinned to 4 CPUs, on 2026-10-19. Each upload is one synthetic session of 2,054 messages: 67.0 MB of JSON, 29.4 MB gzipped. `VmHWM` after the uploads finished, from a start of 77 MB; each number is a separate process.

| uploads at once | before #71 (4 permits, body read as text) | #71 (2 permits, body parsed from the stream) | #71 parsing with 4 permits |
| --- | --- | --- | --- |
| 1 | 748, 899, 893, 877 | 875, 872, 876, 871 | |
| 2 | 1,023, 918, 933 | 937, 930, 926 | |
| 4 | 1,650, 1,592, 1,663, 1,590, 1,346 | 1,162, 1,350, 1,035, 1,376, 1,036 (2 of 4 refused with `rate_limited`) | 1,132, 1,091, 1,599, 1,679, 1,321 |

The saving is the permit count: at four uploads at once the median peak falls from 1,592 MB to 1,162 MB because two of them are refused and retried later. Parsing from the stream makes no difference this method can see at one or two uploads; at four its runs spread from 1,091 MB to 1,679 MB, too wide to call. A single-process run of the same steps in sequence, on the same payload, shows where one upload's peak comes from: parsing the gzipped body takes RSS from about 105 MB to 330-380 MB while the JS heap grows by 70 MB, and `putSnapshot` takes it to 740-810 MB. After a forced GC the heap is back to 74 MB but RSS stays above 670 MB, so the allocator keeps most of what ingest touched. In that run, keeping the body text alive as a variable held 67 MB more heap after the GC and raised the peak to 909-917 MB.

### ONNX Runtime's CPU memory arena

The hub creates its embedding session with ONNX Runtime's CPU memory arena off (`enableCpuMemArena: false`), and there is no setting to turn it back on. With the arena on, ONNX Runtime keeps the memory of the largest batches it has run and reuses it; with it off, it returns that memory after each run, at a small cost in throughput.

Measured on 2026-10-20 in `oven/bun:1.4.2-debian` linux/arm64 containers under OrbStack on an M5 Pro, Bun 1.4.2, pinned to 4 CPUs (`--cpuset-cpus=0-3`), 4 threads, with the bundled model (`bge-small-en-v1.5` q8, from the v0.1.2 image). Each run is a fresh container: load the model, embed 1,600 chunks of 1,600 characters of this repository's Markdown (385 to 490 tokens each) in 200 batches of 8, then 200 inputs truncated to 512 tokens in batches of 8, then 40 single queries. RSS is `VmRSS` after a forced collection, in MB; runs alternated between the two settings.

| arena | chunks/s, 3 runs (median) | 512-token inputs/s (median) | RSS after the chunks | RSS after the 512-token inputs | `VmHWM` | single query, median ms |
| --- | --- | --- | --- | --- | --- | --- |
| on (before) | 21.9, 17.1, 17.6 (17.6) | 20.5, 17.1, 17.2 (17.2) | 889, 884, 889 | 843, 838, 831 | 909, 932, 926 | 2.4, 2.6, 3.2 |
| off | 18.6, 16.7, 16.5 (16.7) | 16.1, 16.1, 17.2 (16.1) | 453, 464, 443 | 394, 458, 445 | 713, 707, 707 | 3.2, 3.3, 3.2 |

Turning the arena off cost 5% of chunk throughput and about 0.6 ms per query, and saved about 400 MB of steady RSS and 200 MB of peak. Both settings start at about 200 MB with the model loaded.

### Causes and the issues that address them

- The matrix's dead slots: before #54, removed rows kept their slots until half the matrix was dead, and capacity doubled on growth. #54 presizes the matrix at load and gives a removed row's slot to the next added row, and #97 grows a full matrix in blocks of 1,024 rows without copying; in production's first week on v0.2.0 the matrix held no dead slot (above).
- ONNX Runtime's CPU memory arena, which kept the peak of the longest batches it had embedded. #72 turns it off (above). Production on v0.2.0 is in the readings above; they include every change in that release, so they do not separate the arena's share.
- Upload parse residue: each snapshot's body and its parsed form, and the allocator pages ingest leaves resident. #71 caps ingest at two snapshots at once (see above).
