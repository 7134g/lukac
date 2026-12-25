import { describe, expect, it, vi } from 'vitest'
import {
  YoutubeHttpError,
  downloadYoutubeParts,
  getYoutubeUrlExpireMs,
  isYoutubeFormatExpired,
  parseContentRange,
  planChunks,
  youtubePartName,
  type ChunkRange,
  type YoutubePartStore,
  type YoutubePartTrack,
} from './youtubeRange'

function memoryStore(ready = new Set<string>()): YoutubePartStore & { parts: Map<string, Uint8Array> } {
  const parts = new Map<string, Uint8Array>()
  return {
    parts,
    async hasReadyPart(trackId: string, chunk: ChunkRange) {
      return ready.has(`${trackId}:${chunk.index}`)
    },
    async writeReadyPart(trackId: string, chunk: ChunkRange, data: Uint8Array) {
      parts.set(`${trackId}:${chunk.index}`, new Uint8Array(data))
      ready.add(`${trackId}:${chunk.index}`)
    },
  }
}

function chunkData(data: Uint8Array, chunk: ChunkRange): Uint8Array {
  return data.slice(chunk.start, chunk.end + 1)
}

describe('parseContentRange', () => {
  it('parses a valid content range', () => {
    expect(parseContentRange('bytes 0-1/12345')).toEqual({ start: 0, end: 1, total: 12345 })
    expect(parseContentRange(' bytes 100-199/1000 ')).toEqual({ start: 100, end: 199, total: 1000 })
  })

  it('rejects invalid content ranges', () => {
    expect(parseContentRange(null)).toBeNull()
    expect(parseContentRange('bytes */100')).toBeNull()
    expect(parseContentRange('bytes 10-5/100')).toBeNull()
    expect(parseContentRange('bytes 0-100/100')).toBeNull()
    expect(parseContentRange('bytes 0-1/0')).toBeNull()
  })
})

describe('planChunks', () => {
  it('splits sizes with remainder and exact multiples', () => {
    expect(planChunks(10, 4)).toEqual([
      { index: 0, start: 0, end: 3, size: 4 },
      { index: 1, start: 4, end: 7, size: 4 },
      { index: 2, start: 8, end: 9, size: 2 },
    ])
    expect(planChunks(8, 4)).toHaveLength(2)
    expect(planChunks(0, 4)).toEqual([])
    expect(planChunks(-1, 4)).toEqual([])
    expect(planChunks(3, 2 * 1024 * 1024)).toEqual([{ index: 0, start: 0, end: 2, size: 3 }])
    expect(() => planChunks(10, 0)).toThrow()
  })
})

describe('youtubePartName and expire helpers', () => {
  it('formats part names', () => {
    expect(youtubePartName(3, 'part')).toBe('000003.part')
    expect(youtubePartName(12, 'ok')).toBe('000012.ok')
  })

  it('detects expired urls and old resolutions', () => {
    const now = 1_700_000_000_000
    const future = Math.floor((now + 3_600_000) / 1000)
    const past = Math.floor((now - 1000) / 1000)
    expect(getYoutubeUrlExpireMs(`https://rr1.googlevideo.com/videoplayback?expire=${future}`)).toBe(
      future * 1000,
    )
    expect(
      isYoutubeFormatExpired(
        { url: `https://rr1.googlevideo.com/videoplayback?expire=${future}` },
        now,
        now,
      ),
    ).toBe(false)
    expect(
      isYoutubeFormatExpired(
        { url: `https://rr1.googlevideo.com/videoplayback?expire=${past}` },
        now,
        now,
      ),
    ).toBe(true)
    expect(
      isYoutubeFormatExpired(
        { url: 'https://rr1.googlevideo.com/videoplayback' },
        now - 5 * 60 * 60 * 1000,
        now,
      ),
    ).toBe(true)
  })
})

describe('downloadYoutubeParts', () => {
  const source = Uint8Array.from({ length: 10 }, (_, i) => i + 1)
  const track = (): YoutubePartTrack => ({
    id: 'video',
    url: 'https://rr1.googlevideo.com/videoplayback?id=1',
    total: 10,
    chunkSize: 4,
  })

  it('downloads every chunk, writes parts, and reports progress', async () => {
    const store = memoryStore()
    const fetchChunk = vi.fn(async (t: YoutubePartTrack, chunk: ChunkRange) => chunkData(source, chunk))
    const progress: Array<[number, number, number]> = []
    const result = await downloadYoutubeParts([track()], store, {
      workers: 2,
      signal: new AbortController().signal,
      fetchChunk,
      refreshTrack: async () => {
        throw new Error('should not refresh')
      },
      onProgress: (done, total, bytes) => progress.push([done, total, bytes]),
    })
    expect(result).toEqual({ downloadedBytes: 10, totalBytes: 10 })
    expect(fetchChunk).toHaveBeenCalledTimes(3)
    expect([...store.parts.keys()].sort()).toEqual(['video:0', 'video:1', 'video:2'])
    expect([...store.parts.values()]).toEqual([
      Uint8Array.from([1, 2, 3, 4]),
      Uint8Array.from([5, 6, 7, 8]),
      Uint8Array.from([9, 10]),
    ])
    expect(progress[0]).toEqual([0, 10, 0])
    expect(progress.at(-1)).toEqual([10, 10, 10])
  })

  it('skips already-finished parts on resume', async () => {
    const store = memoryStore(new Set(['video:1']))
    const seen: number[] = []
    const result = await downloadYoutubeParts([track()], store, {
      workers: 1,
      signal: new AbortController().signal,
      fetchChunk: async (_t, chunk) => {
        seen.push(chunk.index)
        return chunkData(source, chunk)
      },
      refreshTrack: async () => {
        throw new Error('should not refresh')
      },
    })
    expect(seen).toEqual([0, 2])
    expect(result).toEqual({ downloadedBytes: 10, totalBytes: 10 })
  })

  it('retries transient failures', async () => {
    const store = memoryStore()
    const logs: string[] = []
    let failedOnce = false
    const fetchChunk = vi.fn(async (t: YoutubePartTrack, chunk: ChunkRange) => {
      if (chunk.index === 1 && !failedOnce) {
        failedOnce = true
        throw new Error('network down')
      }
      return chunkData(source, chunk)
    })
    const result = await downloadYoutubeParts([track()], store, {
      workers: 1,
      signal: new AbortController().signal,
      fetchChunk,
      refreshTrack: async () => 'unused',
      onLog: (message) => logs.push(message),
      retryDelayMs: 0,
    })
    expect(result.downloadedBytes).toBe(10)
    expect(fetchChunk).toHaveBeenCalledTimes(4)
    expect(logs.some((line) => line.includes('重试'))).toBe(true)
  })

  it('fails after exhausting retries and keeps no bad part', async () => {
    const store = memoryStore()
    const fetchChunk = vi.fn(async () => {
      throw new Error('boom')
    })
    await expect(
      downloadYoutubeParts([track()], store, {
        workers: 1,
        signal: new AbortController().signal,
        fetchChunk,
        refreshTrack: async () => 'unused',
        retryDelayMs: 0,
        maxRetries: 3,
      }),
    ).rejects.toThrow('boom')
    expect(fetchChunk).toHaveBeenCalledTimes(3)
    expect(store.parts.size).toBe(0)
  })

  it('refreshes the url once for concurrent 403s and continues from the same chunk', async () => {
    const store = memoryStore()
    const twoChunks: YoutubePartTrack = {
      id: 'video',
      url: 'https://rr1.googlevideo.com/videoplayback?old',
      total: 8,
      chunkSize: 4,
    }
    let resolveRefresh: ((value: string) => void) | null = null
    const refreshTrack = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveRefresh = resolve
        }),
    )
    const fetchChunk = vi.fn(async (t: YoutubePartTrack, chunk: ChunkRange) => {
      if (t.url.includes('old')) throw new YoutubeHttpError(403)
      return t.url.includes('new') ? chunkData(source, chunk) : new Uint8Array()
    })
    const promise = downloadYoutubeParts([twoChunks], store, {
      workers: 2,
      signal: new AbortController().signal,
      fetchChunk,
      refreshTrack,
      retryDelayMs: 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(refreshTrack).toHaveBeenCalledTimes(1)
    resolveRefresh!('https://rr1.googlevideo.com/videoplayback?new')
    const result = await promise
    expect(result.downloadedBytes).toBe(8)
    expect(refreshTrack).toHaveBeenCalledTimes(1)
    expect([...store.parts.values()]).toEqual([
      Uint8Array.from([1, 2, 3, 4]),
      Uint8Array.from([5, 6, 7, 8]),
    ])
  })

  it('fails when refreshes still return 403', async () => {
    const store = memoryStore()
    const refreshTrack = vi.fn(async () => 'https://rr1.googlevideo.com/videoplayback?new')
    await expect(
      downloadYoutubeParts([track()], store, {
        workers: 1,
        signal: new AbortController().signal,
        fetchChunk: async () => {
          throw new YoutubeHttpError(403)
        },
        refreshTrack,
        maxRefreshesPerChunk: 2,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow('HTTP 403')
    expect(refreshTrack).toHaveBeenCalledTimes(2)
    expect(store.parts.size).toBe(0)
  })

  it('stops on abort and preserves completed chunks', async () => {
    const store = memoryStore()
    const controller = new AbortController()
    const fetchChunk = vi.fn(async (_t: YoutubePartTrack, chunk: ChunkRange) => {
      if (chunk.index === 1) {
        controller.abort()
        throw new DOMException('Aborted', 'AbortError')
      }
      return chunkData(source, chunk)
    })
    await expect(
      downloadYoutubeParts([track()], store, {
        workers: 1,
        signal: controller.signal,
        fetchChunk,
        refreshTrack: async () => 'unused',
        retryDelayMs: 0,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(store.parts.size).toBe(1)
  })
})
