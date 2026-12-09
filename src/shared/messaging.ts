export interface Envelope {
  target?: 'background' | 'offscreen'
  type: string
  [key: string]: unknown
}

export interface Result<T = unknown> {
  ok: boolean
  data?: T
  error?: string
}

export async function request<T = unknown>(type: string, payload: Record<string, unknown> = {}): Promise<T> {
  const res = (await chrome.runtime.sendMessage({
    ...payload,
    target: 'background',
    type,
  })) as Result<T> | undefined
  if (!res) throw new Error('扩展后台未响应')
  if (!res.ok) throw new Error(res.error || '请求失败')
  return res.data as T
}

export function sendToOffscreen(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
  return chrome.runtime.sendMessage({ ...payload, target: 'offscreen', type })
}

export function isBackgroundMessage(msg: unknown): msg is Envelope & { target: 'background' } {
  return !!msg && typeof msg === 'object' && (msg as Envelope).target === 'background'
}

export function isOffscreenMessage(msg: unknown): msg is Envelope & { target: 'offscreen' } {
  return !!msg && typeof msg === 'object' && (msg as Envelope).target === 'offscreen'
}
