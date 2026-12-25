import type { YoutubeFormatRef } from '../shared/types'

export const YOUTUBE_CHUNK_SIZE = 2 * 1024 * 1024
export const YOUTUBE_MAX_RETRIES = 3
export const YOUTUBE_MAX_REFRESHES_PER_CHUNK = 3
export const YOUTUBE_URL_MAX_AGE_MS = 4 * 60 * 60 * 1000

export interface ChunkRange {
  index: number
  start: number
  end: number
  size: number
}

export class YoutubeHttpError extends Error {
  status: number

  constructor(status: number, message = `YouTube 媒体请求被拒绝（HTTP ${status}）`) {
    super(message)
    this.name = 'YoutubeHttpError'
    this.status = status
  }
}

export function isYoutubeAuthStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 410
}

export function planChunks(total: number, chunkSize = YOUTUBE_CHUNK_SIZE): ChunkRange[] {
  if (!Number.isFinite(total) || total <= 0) return []
  if (!Number.isFinite(chunkSize) || chunkSize <= 0) {
    throw new Error('分片大小必须大于 0')
  }
  const chunks: ChunkRange[] = []
  let index = 0
  for (let start = 0; start < total; start += chunkSize) {
    const end = Math.min(start + chunkSize, total) - 1
    chunks.push({ index, start, end, size: end - start + 1 })
    index++
  }
  return chunks
}

export function parseContentRange(
  value: string | null | undefined,
): { start: number; end: number; total: number } | null {
  if (!value) return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(value.trim())
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (![start, end, total].every(Number.isFinite) || start < 0 || end < start || total <= 0 || end >= total) {
    return null
  }
  return { start, end, total }
}

export function youtubePartName(index: number, extension: 'part' | 'ok'): string {
  return `${String(index).padStart(6, '0')}.${extension}`
}

export function getYoutubeUrlExpireMs(url: string): number | null {
  try {
    const value = new URL(url).searchParams.get('expire')
    if (!value) return null
    const seconds = Number(value)
    if (!Number.isFinite(seconds) || seconds <= 0) return null
    return seconds * 1000
  } catch {
    return null
  }
}

export function isYoutubeFormatExpired(
  format: Pick<YoutubeFormatRef, 'url'>,
  resolvedAt: number,
  now = Date.now(),
): boolean {
  if (!Number.isFinite(resolvedAt) || now - resolvedAt > YOUTUBE_URL_MAX_AGE_MS) return true
  const expireMs = getYoutubeUrlExpireMs(format.url)
  if (expireMs !== null && expireMs <= now + 60 * 1000) return true
  return false
}

export interface YoutubePartTrack {
  id: string
  url: string
  total: number
  chunkSize?: number
}

export interface YoutubePartStore {
  hasReadyPart(trackId: string, chunk: ChunkRange): Promise<boolean>
  writeReadyPart(trackId: string, chunk: ChunkRange, data: Uint8Array): Promise<void>
}

export interface DownloadYoutubePartsDeps {
  workers: number
  signal: AbortSignal
  fetchChunk(
    track: YoutubePartTrack,
    chunk: ChunkRange,
    signal: AbortSignal,
  ): Promise<Uint8Array>
  refreshTrack(trackId: string): Promise<string>
  onProgress?: (doneBytes: number, totalBytes: number, bytesDone: number) => void
  onLog?: (message: string) => void
  maxRetries?: number
  maxRefreshesPerChunk?: number
  retryDelayMs?: number
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError')
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return (error as { name?: string } | undefined)?.name === 'AbortError'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal.aborted) return Promise.reject(abortError())
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal.aborted) {
      clearTimeout(timer)
      reject(abortError())
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface InternalTrack {
  id: string
  url: string
  total: number
  chunkSize: number
  chunks: ChunkRange[]
}

interface DownloadJob {
  track: InternalTrack
  chunk: ChunkRange
  retries: number
  refreshes: number
}

export async function downloadYoutubeParts(
  tracks: YoutubePartTrack[],
  store: YoutubePartStore,
  deps: DownloadYoutubePartsDeps,
): Promise<{ downloadedBytes: number; totalBytes: number }> {
  const states: InternalTrack[] = tracks.map((track) => {
    const chunkSize = track.chunkSize && track.chunkSize > 0 ? track.chunkSize : YOUTUBE_CHUNK_SIZE
    return {
      id: track.id,
      url: track.url,
      total: track.total,
      chunkSize,
      chunks: planChunks(track.total, chunkSize),
    }
  })
  const totalBytes = states.reduce((sum, state) => sum + state.total, 0)
  let doneBytes = 0
  const jobs: DownloadJob[] = []
  for (const state of states) {
    for (const chunk of state.chunks) {
      if (await store.hasReadyPart(state.id, chunk)) {
        doneBytes += chunk.size
      } else {
        jobs.push({ track: state, chunk, retries: 0, refreshes: 0 })
      }
    }
  }
  deps.onProgress?.(doneBytes, totalBytes, doneBytes)
  if (!jobs.length) return { downloadedBytes: doneBytes, totalBytes }

  const maxRetries = Math.max(1, deps.maxRetries ?? YOUTUBE_MAX_RETRIES)
  const maxRefreshes = Math.max(0, deps.maxRefreshesPerChunk ?? YOUTUBE_MAX_REFRESHES_PER_CHUNK)
  const retryDelayMs = deps.retryDelayMs ?? 500
  const refreshPromises = new Map<string, Promise<string>>()

  const getFreshUrl = (track: InternalTrack): Promise<string> => {
    let promise = refreshPromises.get(track.id)
    if (!promise) {
      promise = deps
        .refreshTrack(track.id)
        .then((url) => {
          if (typeof url !== 'string' || !url) throw new Error('刷新下载链接失败')
          track.url = url
          return url
        })
        .finally(() => {
          refreshPromises.delete(track.id)
        })
      refreshPromises.set(track.id, promise)
    }
    return promise
  }

  const runJob = async (job: DownloadJob): Promise<Uint8Array> => {
    while (true) {
      if (deps.signal.aborted) throw abortError()
      try {
        const data = await deps.fetchChunk(job.track, job.chunk, deps.signal)
        if (!(data instanceof Uint8Array)) {
          throw new Error(`分片 ${job.chunk.index} 返回的数据类型不正确`)
        }
        if (data.byteLength !== job.chunk.size) {
          throw new Error(
            `分片 ${job.chunk.index} 长度不符（期望 ${job.chunk.size}，实际 ${data.byteLength}）`,
          )
        }
        return data
      } catch (error) {
        if (isAbortError(error, deps.signal)) throw abortError()
        if (error instanceof YoutubeHttpError && isYoutubeAuthStatus(error.status)) {
          if (job.refreshes >= maxRefreshes) {
            throw new Error(`刷新下载链接后仍无法访问（HTTP ${error.status}）`)
          }
          job.refreshes++
          deps.onLog?.(`分片 ${job.chunk.index + 1} 返回 HTTP ${error.status}，刷新链接后重试`)
          await getFreshUrl(job.track)
          continue
        }
        if (job.retries + 1 >= maxRetries) throw error
        job.retries++
        deps.onLog?.(
          `分片 ${job.chunk.index + 1} 第 ${job.retries} 次重试：${errorMessage(error)}`,
        )
        await delay(retryDelayMs * 2 ** (job.retries - 1), deps.signal)
      }
    }
  }

  let nextJob = 0
  let firstError: unknown = null
  const workers = Math.max(1, Math.min(Math.floor(deps.workers) || 1, jobs.length))
  const runWorker = async (): Promise<void> => {
    while (!firstError) {
      if (deps.signal.aborted) {
        firstError = abortError()
        return
      }
      const jobIndex = nextJob++
      if (jobIndex >= jobs.length) return
      const job = jobs[jobIndex]
      try {
        const data = await runJob(job)
        if (deps.signal.aborted) {
          firstError = abortError()
          return
        }
        await store.writeReadyPart(job.track.id, job.chunk, data)
        doneBytes += job.chunk.size
        deps.onProgress?.(doneBytes, totalBytes, doneBytes)
      } catch (error) {
        if (!firstError) firstError = error
        return
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, () => runWorker()))
  if (deps.signal.aborted) throw abortError()
  if (firstError) throw firstError
  return { downloadedBytes: doneBytes, totalBytes }
}
