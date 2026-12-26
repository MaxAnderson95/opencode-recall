/**
 * The active space's vectors held in one contiguous `Float32Array` for a brute-force cosine scan.
 * Kept in step with the database by the archive, row by row, so ingest never forces a reload.
 */

export type VectorRow = { chunkId: number; sessionId: string; messageId: string; time: number; scope: string }

export type Matrix = ReturnType<typeof createMatrix>

/** Rows the matrix has room for, slots in use (live rows and removed rows' slots waiting for the next added rows), and live rows. */
export type MatrixStats = { capacity: number; slots: number; live: number }

const HEADROOM_ROWS = 1024

/** Room for `count` vectors about to be loaded plus a tenth, so loading allocates once and ingest grows rarely. */
export const loadCapacity = (count: number) => Math.max(HEADROOM_ROWS, Math.ceil(count * 1.1))

/**
 * A matrix with room for `capacity` rows. Capacity never shrinks: removed rows' slots go to the next
 * added rows, so it stays within about 1.25 times the most live rows since load, plus 1,024.
 */
export function createMatrix(dims: number, capacity: number) {
  let data = new Float32Array(capacity * dims)
  let bytes = new Uint8Array(data.buffer)
  /** `null` marks a removed row, whose slot is on `free` for the next added row. */
  const rows: (VectorRow | null)[] = []
  const free: number[] = []
  const bySession = new Map<string, number[]>()

  function slot(): number {
    const reused = free.pop()
    if (reused !== undefined) return reused
    if (rows.length * dims === data.length) {
      const full = data.length / dims
      const grown = new Float32Array(Math.max(full + HEADROOM_ROWS, Math.ceil(full * 1.25)) * dims)
      grown.set(data)
      data = grown
      bytes = new Uint8Array(data.buffer)
    }
    rows.push(null)
    return rows.length - 1
  }

  return {
    /** Add `row` with its vector's bytes as stored in the database, copied straight into the matrix. */
    add(row: VectorRow, embedding: Uint8Array) {
      const i = slot()
      bytes.set(embedding, i * dims * Float32Array.BYTES_PER_ELEMENT)
      rows[i] = row
      const indexes = bySession.get(row.sessionId)
      if (indexes) indexes.push(i)
      else bySession.set(row.sessionId, [i])
    },

    removeSession(sessionId: string) {
      const indexes = bySession.get(sessionId)
      if (!indexes) return
      for (const i of indexes) {
        rows[i] = null
        free.push(i)
      }
      bySession.delete(sessionId)
    },

    /** Remove the rows of `chunkIds`, every one of them a chunk of `sessionId`; ids with no row are skipped. */
    removeChunks(sessionId: string, chunkIds: Iterable<number>) {
      const indexes = bySession.get(sessionId)
      const removed = new Set(chunkIds)
      if (!indexes || !removed.size) return
      const kept = indexes.filter((i) => {
        if (!removed.has(rows[i]!.chunkId)) return true
        rows[i] = null
        free.push(i)
        return false
      })
      if (kept.length) bySession.set(sessionId, kept)
      else bySession.delete(sessionId)
    },

    stats: (): MatrixStats => ({ capacity: data.length / dims, slots: rows.length, live: rows.length - free.length }),

    /**
     * The `limit` best rows by dot product with `query` (the cosine, as both are normalized) among those `accept` keeps,
     * best first. With `sessionIds`, only those sessions' rows are visited. Equal scores rank the lower `chunkId` first,
     * by comparison rather than visiting order, so the order holds for a session's rows and for reused slots alike.
     */
    scan(
      query: Float32Array,
      accept: (row: VectorRow) => boolean,
      limit: number,
      sessionIds?: readonly string[],
    ): { row: VectorRow; score: number }[] {
      // The kept rows so far, best first, so a row that cannot beat the last is rejected in one comparison.
      const scores = new Float64Array(limit)
      const kept = new Int32Array(limit)
      let held = 0
      const visit = (i: number) => {
        const row = rows[i]
        if (!row || !accept(row)) return
        // Four accumulators run in parallel; the sum can differ from a sequential one in its last bits, but equal
        // vectors still score exactly equal, so the tie rule above holds.
        const offset = i * dims
        let s0 = 0
        let s1 = 0
        let s2 = 0
        let s3 = 0
        let d = 0
        for (; d + 4 <= dims; d += 4) {
          s0 += query[d]! * data[offset + d]!
          s1 += query[d + 1]! * data[offset + d + 1]!
          s2 += query[d + 2]! * data[offset + d + 2]!
          s3 += query[d + 3]! * data[offset + d + 3]!
        }
        let score = s0 + s1 + s2 + s3
        for (; d < dims; d++) score += query[d]! * data[offset + d]!
        let at = held
        while (at > 0 && (scores[at - 1]! < score || (scores[at - 1] === score && rows[kept[at - 1]!]!.chunkId > row.chunkId))) at--
        if (at === limit) return
        if (held < limit) held++
        scores.copyWithin(at + 1, at, held - 1)
        kept.copyWithin(at + 1, at, held - 1)
        scores[at] = score
        kept[at] = i
      }
      if (sessionIds) {
        for (const id of sessionIds) {
          const indexes = bySession.get(id)
          if (indexes) for (const i of indexes) visit(i)
        }
      } else {
        for (let i = 0; i < rows.length; i++) visit(i)
      }
      return Array.from({ length: held }, (_, k) => ({ row: rows[kept[k]!]!, score: scores[k]! }))
    },
  }
}
