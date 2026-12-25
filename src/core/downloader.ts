export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface FetchOptions {
  signal?: AbortSignal
  rangeStart?: number
  rangeEnd?: number
  method?: string
}

export async function fetchWithHeaders(
  url: string,
  headers: Record<string, string>,
  options: FetchOptions = {},
): Promise<Response> {
  const { referer, headers: rest } = splitReferer(headers)
  const requestHeaders = new Headers()
  for (const [key, value] of Object.entries(rest)) {
    try {
      requestHeaders.set(key, value)
    } catch {
      // 浏览器禁止设置的请求头直接跳过
    }
  }
  if (options.rangeStart !== undefined && (options.rangeStart > 0 || options.rangeEnd !== undefined)) {
    requestHeaders.set(
      'Range',
      options.rangeEnd !== undefined
        ? `bytes=${options.rangeStart}-${options.rangeEnd}`
        : `bytes=${options.rangeStart}-`,
    )
  }
  const init: RequestInit = {
    method: options.method || 'GET',
    headers: requestHeaders,
    credentials: 'include',
    redirect: 'follow',
    cache: 'no-store',
    signal: options.signal,
  }
  if (referer) {
    try {
      new URL(referer)
      init.referrer = referer
      init.referrerPolicy = 'unsafe-url'
    } catch {
      // 无效 referer 忽略
    }
  }
  return fetch(url, init)
}

function splitReferer(headers: Record<string, string>): {
  referer?: string
  headers: Record<string, string>
} {
  let referer: string | undefined
  const rest: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'referer') referer = value
    else rest[key] = value
  }
  return { referer, headers: rest }
}

export async function fetchText(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ text: string; finalUrl: string }> {
  const res = await fetchWithHeaders(url, headers, { signal })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
  return { text: await res.text(), finalUrl: res.url || url }
}

export async function fetchBytes(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
  rangeStart?: number,
  onBytes?: (count: number) => void,
): Promise<Uint8Array> {
  const res = await fetchWithHeaders(url, headers, { signal, rangeStart })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
  if (!onBytes || !res.body) return new Uint8Array(await res.arrayBuffer())
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      size += value.length
      onBytes(value.length)
    }
  }
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

export async function runLimit<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (!items.length) return
  let next = 0
  const count = Math.max(1, Math.min(limit, items.length))
  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      await worker(items[index], index)
    }
  })
  await Promise.all(runners)
}

export async function runByDomain<T>(
  items: T[],
  limit: number,
  getUrl: (item: T) => string,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const groups = new Map<string, Array<{ item: T; index: number }>>()
  items.forEach((item, index) => {
    let host = ''
    try {
      host = new URL(getUrl(item)).host
    } catch {
      host = ''
    }
    const list = groups.get(host) || []
    list.push({ item, index })
    groups.set(host, list)
  })
  const results = await Promise.allSettled(
    [...groups.values()].map((group) =>
      runLimit(group, limit, ({ item, index }) => worker(item, index)),
    ),
  )
  const failed = results.find((r) => r.status === 'rejected')
  if (failed && failed.status === 'rejected') throw failed.reason
}

export async function retry<T>(
  attempts: number,
  fn: (attempt: number) => Promise<T>,
  onError?: (error: unknown, attempt: number) => void,
): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn(attempt)
    } catch (e) {
      lastError = e
      if ((e as DOMException)?.name === 'AbortError') throw e
      onError?.(e, attempt)
      if (attempt < attempts - 1) await sleep(500 * 2 ** attempt)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}
