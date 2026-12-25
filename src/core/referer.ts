import type { Result } from '../shared/messaging'

export function getReferer(headers: Record<string, string>): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'referer' && value) return value
  }
  return undefined
}

export function getUserAgent(headers: Record<string, string>): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'user-agent' && value) return value
  }
  return undefined
}

async function request(type: string, payload: Record<string, unknown>): Promise<unknown> {
  const res = (await chrome.runtime.sendMessage({
    target: 'background',
    type,
    ...payload,
  })) as Result | undefined
  if (!res?.ok) throw new Error(res?.error || 'Referer 规则请求失败')
  return res.data
}

export async function setRefererRules(
  taskId: string,
  referer: string | undefined,
  urls: string[],
  userAgent?: string,
  originUserAgents?: Record<string, string | undefined>,
): Promise<void> {
  if (!referer && !userAgent && !originUserAgents) return
  await request('setRefererRules', { taskId, referer, urls, userAgent, originUserAgents })
}

export async function clearRefererRules(taskId: string): Promise<void> {
  try {
    await request('clearRefererRules', { taskId })
  } catch {
    // 清理失败不阻塞任务状态
  }
}
