const FORBIDDEN = new Set([
  'host',
  'connection',
  'content-length',
  'cookie',
  'cookie2',
  'origin',
  'range',
  'if-range',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'via',
  'accept-encoding',
  'proxy-authorization',
])

export function sanitizeHeaders(input: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!input) return out
  for (const [key, value] of Object.entries(input)) {
    const lower = key.toLowerCase()
    if (!lower || FORBIDDEN.has(lower)) continue
    if (lower.startsWith('sec-')) continue
    out[key] = String(value)
  }
  return out
}

export function mergeHeaders(
  defaults: Record<string, string> | undefined,
  task: Record<string, string> | undefined,
): Record<string, string> {
  const merged = new Map<string, { key: string; value: string }>()
  for (const source of [defaults || {}, task || {}]) {
    for (const [key, value] of Object.entries(source)) {
      const lower = key.toLowerCase()
      if (!lower) continue
      merged.set(lower, { key, value: String(value) })
    }
  }
  const out: Record<string, string> = {}
  for (const { key, value } of merged.values()) out[key] = value
  return out
}
