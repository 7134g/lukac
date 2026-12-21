import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchBytes } from './downloader'

describe('fetchBytes', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('streams chunks through onBytes and returns concatenated bytes', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]))
        controller.enqueue(new Uint8Array([3]))
        controller.close()
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream)))
    const seen: number[] = []
    const data = await fetchBytes('https://example.com/a.bin', {}, undefined, undefined, (n) => seen.push(n))
    expect([...data]).toEqual([1, 2, 3])
    expect(seen).toEqual([2, 1])
  })
})
