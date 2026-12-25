import { addCandidate, clearCandidates, getConfig } from '../shared/storage'
import { sanitizeHeaders } from '../shared/headers'
import type { Candidate, TaskType } from '../shared/types'

interface PendingRequest {
  url: string
  tabId: number
  headers: Record<string, string>
}

const pending = new Map<string, PendingRequest>()

function findHeader(headers: chrome.webRequest.HttpHeader[] | undefined, name: string): string {
  if (!headers) return ''
  const found = headers.find((h) => h.name?.toLowerCase() === name)
  return found?.value || ''
}

import { detectDirectTypeByMime, detectDirectTypeByUrl } from '../shared/formats'

function candidateType(url: string, contentType: string): TaskType | null {
  const lower = url.toLowerCase()
  if (/mpegurl/i.test(contentType) || /\.m3u8(?:[?#]|$)/i.test(lower)) return 'm3u8'
  return detectDirectTypeByUrl(url) ?? detectDirectTypeByMime(contentType)
}

function isGooglevideoUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === 'googlevideo.com' || host.endsWith('.googlevideo.com')
  } catch {
    return false
  }
}

function toHeaderMap(headers: chrome.webRequest.HttpHeader[] | undefined): Record<string, string> {
  const map: Record<string, string> = {}
  for (const h of headers || []) {
    if (!h.name || h.value === undefined) continue
    map[h.name] = h.value
  }
  return sanitizeHeaders(map)
}

let installed = false

export function installCapture(): void {
  if (installed) return
  installed = true

  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      if (details.tabId >= 0 && !isGooglevideoUrl(details.url)) {
        pending.set(details.requestId, {
          url: details.url,
          tabId: details.tabId,
          headers: toHeaderMap(details.requestHeaders),
        })
      }
      return undefined
    },
    { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other', 'main_frame'] },
    ['requestHeaders', 'extraHeaders'],
  )

  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (isGooglevideoUrl(details.url)) return undefined
      const contentType = findHeader(details.responseHeaders, 'content-type')
      const type = candidateType(details.url, contentType)
      if (type) {
        // 必须在第一个 await 之前读取 pending，onCompleted 会同步清理。
        const request = pending.get(details.requestId)
        const sizeHeader = findHeader(details.responseHeaders, 'content-length')
        const candidate: Candidate = {
          url: details.url,
          type,
          headers: request?.headers || {},
          size: Number(sizeHeader) || undefined,
          contentType: contentType || undefined,
          createdAt: Date.now(),
        }
        void (async () => {
          try {
            const config = await getConfig()
            if (!config.captureEnabled) return
            if (details.tabId < 0) return
            await addCandidate(details.tabId, candidate)
          } catch (e) {
            console.warn('捕获候选失败', e)
          }
        })()
      }
      return undefined
    },
    { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other', 'main_frame'] },
    ['responseHeaders'],
  )

  const cleanup = (details: { requestId: string }) => {
    pending.delete(details.requestId)
  }
  chrome.webRequest.onCompleted.addListener(cleanup, { urls: ['<all_urls>'] })
  chrome.webRequest.onErrorOccurred.addListener(cleanup, { urls: ['<all_urls>'] })

  chrome.tabs.onRemoved.addListener((tabId) => {
    void clearCandidates(tabId)
  })
}
