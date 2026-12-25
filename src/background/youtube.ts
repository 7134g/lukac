import { STATUS } from '../shared/constants'
import { getAllTasks, getTask, putTask } from '../shared/db'
import { logInfo, logWarn } from '../shared/logger'
import { makeTaskName, sanitizeName } from '../shared/naming'
import type {
  Task,
  YoutubeChoice,
  YoutubeContext,
  YoutubeFormatRef,
  YoutubeMode,
  YoutubeResolveResult,
  YoutubeSource,
} from '../shared/types'
import {
  YOUTUBE_FALLBACK_CLIENTS,
  YOUTUBE_MAX_HEIGHT,
  YOUTUBE_REFERER,
  buildYoutubeClientContext,
  buildYoutubeOriginUserAgents,
  findYoutubeFormat,
  maxDeclaredYoutubeHeight,
  maxPlayableYoutubeHeight,
  normalizeYoutubeMediaUrl,
  parseYoutubePlayerResponse,
  parseYoutubeVideoId,
  playabilityError,
  requestYoutubePlayer,
  selectYoutubeChoices,
  type ParsedYoutubeStream,
  type YoutubeStreamBundle,
} from '../core/youtube'
import { applyRefererRules } from './referer'

interface PageExtractData {
  playerResponse: unknown
  capturedUrls: string[]
  cfg: {
    apiKey?: string
    visitorData?: string
    gl?: string
    hl?: string
    clientVersion?: string
  }
}

// 该函数会被 chrome.scripting.executeScript 序列化后注入 YouTube 页面 MAIN world，
// 函数体内不能引用任何模块变量。
function extractYoutubePageData(videoId: string): PageExtractData {
  const win = window as any
  const doc = document as any
  const textOf = (value: any): string => {
    if (typeof value === 'string') return value
    if (value && typeof value.simpleText === 'string') return value.simpleText
    if (value && Array.isArray(value.runs)) {
      return value.runs.map((run: any) => (typeof run?.text === 'string' ? run.text : '')).join('')
    }
    return ''
  }
  const matches = (candidate: any): boolean =>
    !!(candidate && candidate.videoDetails && candidate.videoDetails.videoId === videoId)
  const mapFormat = (format: any): any => ({
    itag: Number(format?.itag) || 0,
    ...(typeof format?.url === 'string' ? { url: format.url } : {}),
    ...(typeof format?.signatureCipher === 'string'
      ? { signatureCipher: format.signatureCipher }
      : {}),
    ...(typeof format?.mimeType === 'string' ? { mimeType: format.mimeType } : {}),
    ...(format?.contentLength !== undefined ? { contentLength: format.contentLength } : {}),
    ...(format?.bitrate !== undefined ? { bitrate: format.bitrate } : {}),
    ...(format?.width !== undefined ? { width: format.width } : {}),
    ...(format?.height !== undefined ? { height: format.height } : {}),
    ...(format?.fps !== undefined ? { fps: format.fps } : {}),
    ...(format?.qualityLabel !== undefined ? { qualityLabel: format.qualityLabel } : {}),
    ...(format?.audioTrack
      ? {
          audioTrack: {
            ...(format.audioTrack.id ? { id: String(format.audioTrack.id) } : {}),
            ...(format.audioTrack.audioIsDefault === true ? { audioIsDefault: true } : {}),
            ...(format.audioTrack.isAutoDubbed === true ? { isAutoDubbed: true } : {}),
          },
        }
      : {}),
  })

  let playerResponse: any = null
  try {
    const player = doc.getElementById('movie_player')
    if (player && typeof player.getPlayerResponse === 'function') {
      playerResponse = player.getPlayerResponse()
    }
  } catch {
    // 页面未准备好或播放器对象不可访问
  }
  if (!matches(playerResponse)) {
    try {
      if (matches(win.ytInitialPlayerResponse)) playerResponse = win.ytInitialPlayerResponse
    } catch {
      // ignore
    }
  }
  if (!matches(playerResponse)) {
    try {
      const args = win.ytplayer?.config?.args
      let raw = args?.player_response || args?.raw_player_response
      if (typeof raw === 'string') raw = JSON.parse(raw)
      if (matches(raw)) playerResponse = raw
    } catch {
      // ignore
    }
  }

  let cfg: PageExtractData['cfg'] = {}
  try {
    const ytcfg = win.ytcfg
    const get = (key: string): unknown => {
      try {
        return ytcfg && typeof ytcfg.get === 'function' ? ytcfg.get(key) : undefined
      } catch {
        return undefined
      }
    }
    const asString = (value: unknown): string | undefined =>
      typeof value === 'string' && value ? value : undefined
    cfg = {
      apiKey: asString(get('INNERTUBE_API_KEY')),
      visitorData: asString(get('VISITOR_DATA')),
      gl: asString(get('GL')),
      hl: asString(get('HL')),
      clientVersion: asString(get('INNERTUBE_CLIENT_VERSION')),
    }
  } catch {
    // ignore
  }

  const capturedUrls: string[] = []
  try {
    for (const entry of performance.getEntriesByType('resource')) {
      const name = (entry as PerformanceResourceTiming).name
      if (typeof name === 'string' && name.includes('/videoplayback')) {
        capturedUrls.push(name)
      }
    }
  } catch {
    // ignore
  }

  const response = matches(playerResponse)
    ? {
          videoDetails: {
            videoId: String(playerResponse.videoDetails?.videoId || videoId),
            title: textOf(playerResponse.videoDetails?.title),
            lengthSeconds: playerResponse.videoDetails?.lengthSeconds,
            isLive: playerResponse.videoDetails?.isLive === true,
          },
          playabilityStatus: playerResponse.playabilityStatus
            ? {
                status:
                  typeof playerResponse.playabilityStatus.status === 'string'
                    ? playerResponse.playabilityStatus.status
                    : undefined,
                reason: textOf(playerResponse.playabilityStatus.reason) || undefined,
              }
            : undefined,
          streamingData: {
            formats: (playerResponse.streamingData?.formats || []).map(mapFormat),
            adaptiveFormats: (playerResponse.streamingData?.adaptiveFormats || []).map(mapFormat),
          },
          isLive:
            playerResponse.videoDetails?.isLive === true ||
            playerResponse.microformat?.playerMicroformatRenderer?.liveBroadcastDetails
              ?.isLiveNow === true,
        }
    : null

  return { playerResponse: response, capturedUrls, cfg }
}

interface InPagePlayerResult {
  key: string
  data?: unknown
  error?: string
}

// 同样会被序列化后注入页面 MAIN world：用页面源 fetch 调 InnerTube，
// 避免 chrome-extension:// origin 被 YouTube 直接 403。
function fetchYoutubePlayersInPage(
  videoId: string,
  apiKey: string,
  clients: Array<{
    key: string
    clientName: number
    context: { client: Record<string, unknown> }
  }>,
): Promise<InPagePlayerResult[]> {
  const keyPart = apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''
  const url = `/youtubei/v1/player?prettyPrint=false${keyPart}`
  const textOf = (value: any): string => {
    if (typeof value === 'string') return value
    if (value && typeof value.simpleText === 'string') return value.simpleText
    if (value && Array.isArray(value.runs)) {
      return value.runs.map((run: any) => (typeof run?.text === 'string' ? run.text : '')).join('')
    }
    return ''
  }
  const mapFormat = (format: any): any => ({
    itag: Number(format?.itag) || 0,
    ...(typeof format?.url === 'string' ? { url: format.url } : {}),
    ...(typeof format?.signatureCipher === 'string'
      ? { signatureCipher: format.signatureCipher }
      : {}),
    ...(typeof format?.mimeType === 'string' ? { mimeType: format.mimeType } : {}),
    ...(format?.contentLength !== undefined ? { contentLength: format.contentLength } : {}),
    ...(format?.bitrate !== undefined ? { bitrate: format.bitrate } : {}),
    ...(format?.width !== undefined ? { width: format.width } : {}),
    ...(format?.height !== undefined ? { height: format.height } : {}),
    ...(format?.fps !== undefined ? { fps: format.fps } : {}),
    ...(format?.qualityLabel !== undefined ? { qualityLabel: format.qualityLabel } : {}),
    ...(format?.audioTrack
      ? {
          audioTrack: {
            ...(format.audioTrack.id ? { id: String(format.audioTrack.id) } : {}),
            ...(format.audioTrack.audioIsDefault === true ? { audioIsDefault: true } : {}),
            ...(format.audioTrack.isAutoDubbed === true ? { isAutoDubbed: true } : {}),
          },
        }
      : {}),
  })
  return Promise.all(
    clients.map(async (client): Promise<InPagePlayerResult> => {
      const clientContext = client.context?.client || {}
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': String(client.clientName),
        'X-YouTube-Client-Version': String(clientContext.clientVersion || ''),
      }
      if (clientContext.visitorData) {
        headers['X-Goog-Visitor-Id'] = String(clientContext.visitorData)
      }
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          credentials: 'include',
          cache: 'no-store',
          body: JSON.stringify({
            context: client.context,
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
          }),
        })
        if (!res.ok) return { key: client.key, error: `HTTP ${res.status}` }
        const raw: any = await res.json()
        return {
          key: client.key,
          data: {
            videoDetails: raw?.videoDetails
              ? {
                  videoId: String(raw.videoDetails.videoId || ''),
                  title: textOf(raw.videoDetails.title),
                  lengthSeconds: raw.videoDetails.lengthSeconds,
                  isLive: raw.videoDetails.isLive === true,
                }
              : undefined,
            playabilityStatus: raw?.playabilityStatus
              ? {
                  status:
                    typeof raw.playabilityStatus.status === 'string'
                      ? raw.playabilityStatus.status
                      : undefined,
                  reason: textOf(raw.playabilityStatus.reason) || undefined,
                }
              : undefined,
            streamingData: raw?.streamingData
              ? {
                  formats: (raw.streamingData.formats || []).map(mapFormat),
                  adaptiveFormats: (raw.streamingData.adaptiveFormats || []).map(mapFormat),
                }
              : undefined,
            isLive:
              raw?.videoDetails?.isLive === true ||
              raw?.microformat?.playerMicroformatRenderer?.liveBroadcastDetails?.isLiveNow === true,
          },
        }
      } catch (error) {
        return {
          key: client.key,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }),
  )
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function contextFromExtract(extract: PageExtractData | null): YoutubeContext {
  const cfg = extract?.cfg || {}
  const context: YoutubeContext = {}
  const apiKey = stringOrUndefined(cfg.apiKey)
  const visitorData = stringOrUndefined(cfg.visitorData)
  const gl = stringOrUndefined(cfg.gl)
  const hl = stringOrUndefined(cfg.hl)
  const clientVersion = stringOrUndefined(cfg.clientVersion)
  if (apiKey) context.apiKey = apiKey
  if (visitorData) context.visitorData = visitorData
  if (gl) context.gl = gl
  if (hl) context.hl = hl
  if (clientVersion) context.clientVersion = clientVersion
  return context
}

function positiveNumber(value: unknown): number | undefined {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

function cleanText(value: unknown, maxLength = 300): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\r\n]/g, '').trim()
  return cleaned ? cleaned.slice(0, maxLength) : undefined
}

function parseStream(
  raw: unknown,
  options: { capturedUrls?: string[]; client?: string; userAgent?: string } = {},
): ParsedYoutubeStream {
  return parseYoutubePlayerResponse(raw as Parameters<typeof parseYoutubePlayerResponse>[0], options)
}

async function readPageExtract(tabId: number, videoId: string): Promise<PageExtractData | null> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: extractYoutubePageData,
      args: [videoId],
    })
    const result = results?.[0]?.result as PageExtractData | undefined
    return result || null
  } catch {
    return null
  }
}

async function isYoutubeTab(tabId: number | undefined): Promise<number | undefined> {
  if (tabId == null) return undefined
  try {
    const tab = await chrome.tabs.get(tabId)
    const url = tab.url || ''
    const host = new URL(url).hostname.toLowerCase()
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) return tabId
  } catch {
    // ignore
  }
  return undefined
}

async function findYoutubeBridgeTabId(preferred?: number): Promise<number | undefined> {
  const fromPreferred = await isYoutubeTab(preferred)
  if (fromPreferred != null) return fromPreferred
  try {
    const tabs = await chrome.tabs.query({ url: ['https://*.youtube.com/*'] })
    for (const tab of tabs) {
      if (tab.id == null) continue
      const host = new URL(tab.url || '').hostname.toLowerCase()
      if (host === 'youtube.com' || host.endsWith('.youtube.com')) return tab.id
    }
  } catch {
    // ignore
  }
  return undefined
}

async function fetchFallbackRawInPage(
  tabId: number,
  videoId: string,
  context: YoutubeContext,
): Promise<InPagePlayerResult[] | null> {
  const clients = YOUTUBE_FALLBACK_CLIENTS.map((client) => ({
    key: client.key,
    clientName: client.clientName,
    context: { client: buildYoutubeClientContext(client, context) },
  }))
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: fetchYoutubePlayersInPage,
      args: [videoId, context.apiKey || '', clients],
    })
    const result = results?.[0]?.result
    return Array.isArray(result) ? (result as InPagePlayerResult[]) : null
  } catch {
    return null
  }
}

async function readFallbackBundles(
  videoId: string,
  context: YoutubeContext,
  tabId?: number,
): Promise<{
  bundles: YoutubeStreamBundle[]
  title?: string
  duration?: number
  errors: string[]
}> {
  const pageResults = tabId != null ? await fetchFallbackRawInPage(tabId, videoId, context) : null
  const bundles: YoutubeStreamBundle[] = []
  const errors: string[] = []
  let title: string | undefined
  let duration: number | undefined
  const accept = (clientKey: string, raw: unknown): void => {
    const client = YOUTUBE_FALLBACK_CLIENTS.find((item) => item.key === clientKey)
    const parsed = parseStream(raw, {
      client: clientKey,
      userAgent: client?.context.client.userAgent,
    })
    const error = playabilityError(parsed)
    if (error) {
      errors.push(`${clientKey}：${error}`)
      return
    }
    if (parsed.isLive) {
      errors.push(`${clientKey}：直播视频不支持`)
      return
    }
    if (!title && parsed.title) title = parsed.title
    if (!duration && parsed.duration) duration = parsed.duration
    bundles.push(parsed.bundle)
  }
  if (pageResults) {
    for (const result of pageResults) {
      if (result.error) {
        errors.push(`${result.key}：${result.error}`)
        continue
      }
      if (result.data) accept(result.key, result.data)
      else errors.push(`${result.key}：没有响应数据`)
    }
  } else {
    const results = await Promise.allSettled(
      YOUTUBE_FALLBACK_CLIENTS.map(async (client) => ({
        client,
        raw: await requestYoutubePlayer(videoId, client, context),
      })),
    )
    for (const result of results) {
      if (result.status !== 'fulfilled') {
        errors.push(result.reason instanceof Error ? result.reason.message : String(result.reason))
        continue
      }
      accept(result.value.client.key, result.value.raw)
    }
  }
  return { bundles, title, duration, errors }
}

export async function resolveYoutube(
  tabId: number,
  pageUrl?: string,
): Promise<YoutubeResolveResult> {
  if (!Number.isFinite(tabId)) throw new Error('标签页不存在')
  let tab: chrome.tabs.Tab
  try {
    tab = await chrome.tabs.get(tabId)
  } catch {
    throw new Error('标签页不存在')
  }
  const targetUrl = pageUrl || tab.url || ''
  const parsedUrl = parseYoutubeVideoId(targetUrl)
  if (!parsedUrl) throw new Error('当前页面不是可解析的 YouTube 视频页')
  const videoId = parsedUrl.videoId
  const extract = await readPageExtract(tabId, videoId)
  if (!extract) {
    throw new Error('无法读取 YouTube 页面，请先播放视频几秒后重试')
  }
  const context = contextFromExtract(extract)
  const bundles: YoutubeStreamBundle[] = []
  let title = ''
  let duration: number | undefined
  let pageParsed: ParsedYoutubeStream | null = null
  if (extract.playerResponse) {
    pageParsed = parseStream(extract.playerResponse, {
      capturedUrls: extract.capturedUrls || [],
    })
    const error = playabilityError(pageParsed)
    if (error) throw new Error(error)
    if (pageParsed.isLive) throw new Error('不支持正在直播的视频')
    if (pageParsed.videoId && pageParsed.videoId !== videoId) {
      throw new Error('页面播放器数据与当前视频不一致，请在页面重新打开视频后再试')
    }
    title = pageParsed.title
    duration = pageParsed.duration
    bundles.push(pageParsed.bundle)
  }

  const pageChoices = selectYoutubeChoices(bundles)
  const declaredHeight = maxDeclaredYoutubeHeight(bundles)
  const targetHeight = Math.min(YOUTUBE_MAX_HEIGHT, declaredHeight)
  const bestPlayableHeight = maxPlayableYoutubeHeight(pageChoices)
  const needFallback =
    !pageParsed ||
    pageChoices.length === 0 ||
    bestPlayableHeight === 0 ||
    (targetHeight > 0 && bestPlayableHeight < targetHeight)

  let fallbackErrors: string[] = []
  if (needFallback) {
    const fallback = await readFallbackBundles(videoId, context, tabId)
    fallbackErrors = fallback.errors
    if (fallback.bundles.length) {
      bundles.push(...fallback.bundles)
      if (!title && fallback.title) title = fallback.title
      if (!duration && fallback.duration) duration = fallback.duration
    }
  }

  const choices = selectYoutubeChoices(bundles)
  if (!choices.length) {
    void logWarn(`YouTube 解析未找到可用格式：video=${videoId} ${fallbackErrors.join('；')}`)
    if (fallbackErrors.some((error) => error.includes('直播'))) {
      throw new Error('不支持正在直播的视频')
    }
    const playability = fallbackErrors.find((error) => error.includes('视频不可播放'))
    if (playability) {
      throw new Error(playability.replace(/^[^：]+：/, ''))
    }
    throw new Error(
      fallbackErrors.length
        ? `该视频只有 SABR 流或受保护格式，当前版本不支持（${fallbackErrors[0]}）`
        : '该视频只有 SABR 流或受保护格式，当前版本不支持',
    )
  }
  if (!title) {
    title = String(tab.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim() || 'YouTube 视频'
  }
  return { videoId, title, duration, choices, context }
}

function validateFormatRef(input: unknown, label: string): YoutubeFormatRef {
  if (!input || typeof input !== 'object') throw new Error(`${label}格式信息无效`)
  const raw = input as Record<string, unknown>
  const url = normalizeYoutubeMediaUrl(typeof raw.url === 'string' ? raw.url : undefined)
  if (!url) throw new Error(`${label}下载链接无效`)
  const itag = Number(raw.itag)
  if (!Number.isInteger(itag) || itag <= 0) throw new Error(`${label} itag 无效`)
  const mime = String(raw.mime || '').trim().toLowerCase()
  if (!mime) throw new Error(`${label} mime 无效`)
  return {
    itag,
    mime,
    codecs: cleanText(raw.codecs),
    url,
    contentLength: positiveNumber(raw.contentLength),
    height: positiveNumber(raw.height),
    width: positiveNumber(raw.width),
    bitrate: positiveNumber(raw.bitrate),
    audioTrackId: cleanText(raw.audioTrackId),
    isAutoDubbed: raw.isAutoDubbed === true ? true : undefined,
    client: cleanText(raw.client),
    userAgent: cleanText(raw.userAgent, 500),
  }
}

function validateContext(input: unknown): YoutubeContext | undefined {
  if (!input || typeof input !== 'object') return undefined
  const raw = input as Record<string, unknown>
  const context: YoutubeContext = {}
  const apiKey = cleanText(raw.apiKey, 500)
  const visitorData = cleanText(raw.visitorData, 500)
  const gl = cleanText(raw.gl, 10)
  const hl = cleanText(raw.hl, 10)
  const clientVersion = cleanText(raw.clientVersion, 50)
  if (apiKey) context.apiKey = apiKey
  if (visitorData) context.visitorData = visitorData
  if (gl) context.gl = gl
  if (hl) context.hl = hl
  if (clientVersion) context.clientVersion = clientVersion
  return Object.keys(context).length ? context : undefined
}

export async function createYoutubeTask(payload: Record<string, unknown>): Promise<Task> {
  const pageUrl = String(payload.pageUrl || '')
  const parsedUrl = parseYoutubeVideoId(pageUrl)
  if (!parsedUrl) throw new Error('页面地址不是 YouTube 视频页')
  const videoId = String(payload.videoId || parsedUrl.videoId)
  if (videoId !== parsedUrl.videoId) throw new Error('视频信息与页面地址不一致')
  const rawChoice = payload.choice as YoutubeChoice | undefined
  if (!rawChoice || typeof rawChoice !== 'object') throw new Error('没有选择下载格式')
  const mode = rawChoice.mode as YoutubeMode
  if (mode !== 'progressive' && mode !== 'merge' && mode !== 'audio') {
    throw new Error('下载模式无效')
  }
  const video = mode === 'audio' ? undefined : validateFormatRef(rawChoice.video, '视频')
  const audio = mode === 'progressive' ? undefined : validateFormatRef(rawChoice.audio, '音频')
  if (mode !== 'audio' && !video) throw new Error('缺少视频格式信息')
  if (mode !== 'progressive' && !audio) throw new Error('缺少音频格式信息')
  const rawTitle = typeof payload.title === 'string' ? payload.title.trim() : ''
  const title = sanitizeName(rawTitle || 'YouTube 视频')
  const duration = positiveNumber(payload.duration)
  const context = validateContext(payload.context)
  const allTasks = await getAllTasks()
  const used = new Set(allTasks.map((task) => task.name))
  const height = positiveNumber(rawChoice.height) ?? video?.height
  const name =
    mode === 'audio'
      ? makeTaskName(`${title} 音频`, undefined, used)
      : makeTaskName(title, height ? `0x${height}` : undefined, used)
  const now = Date.now()
  const source: YoutubeSource = {
    videoId,
    pageUrl,
    title,
    duration,
    mode,
    height,
    video: video
      ? mode === 'audio'
        ? undefined
        : { ...video, height: video.height ?? height }
      : undefined,
    audio: audio ? { ...audio, height: undefined } : undefined,
    resolvedAt: now,
    context,
  }
  const task: Task = {
    id: crypto.randomUUID(),
    name,
    url: pageUrl,
    type: 'youtube',
    header: {},
    status: STATUS.Pending,
    createdAt: now,
    updatedAt: now,
    tabId: typeof payload.tabId === 'number' && Number.isFinite(payload.tabId) ? payload.tabId : undefined,
    pageUrl,
    done: 0,
    total: 0,
    percent: 0,
    youtube: source,
  }
  await putTask(task)
  chrome.runtime.sendMessage({ type: 'taskUpdated', task }).catch(() => {})
  await logInfo(`新建任务：${task.name}`, task.id)
  return task
}

interface RefreshedMedia {
  url: string
  userAgent?: string
  client?: string
  fromPage: boolean
}

interface TrackMedia {
  url: string
  userAgent?: string
}

const refreshedTracksByTask = new Map<
  string,
  { video?: TrackMedia; audio?: TrackMedia }
>()

function trackFromPayload(value: unknown): TrackMedia | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (typeof raw.url !== 'string' || !raw.url) return null
  const url = normalizeYoutubeMediaUrl(raw.url)
  if (!url) return null
  return {
    url,
    userAgent: cleanText(raw.userAgent, 500),
  }
}

export async function refreshYoutubeMedia(
  payload: Record<string, unknown>,
): Promise<RefreshedMedia> {
  const taskId = String(payload.taskId || '')
  const track = payload.track === 'audio' ? 'audio' : payload.track === 'video' ? 'video' : null
  if (!track) throw new Error('轨道类型无效')
  const task = await getTask(taskId)
  if (!task || task.type !== 'youtube' || !task.youtube) throw new Error('YouTube 任务不存在')
  const source = task.youtube
  const target = track === 'audio' ? source.audio : source.video
  if (!target) throw new Error('任务缺少对应轨道')

  const tryPage = async (): Promise<RefreshedMedia | null> => {
    if (task.tabId == null) return null
    let tab: chrome.tabs.Tab
    try {
      tab = await chrome.tabs.get(task.tabId)
    } catch {
      return null
    }
    const parsedTab = parseYoutubeVideoId(tab.url)
    if (!parsedTab || parsedTab.videoId !== source.videoId) return null
    const extract = await readPageExtract(task.tabId, source.videoId)
    if (!extract?.playerResponse) return null
    const parsed = parseStream(extract.playerResponse, {
      capturedUrls: extract.capturedUrls || [],
    })
    if (playabilityError(parsed)) return null
    const found = findYoutubeFormat([parsed.bundle], target)
    if (!found?.url) return null
    return {
      url: found.url,
      userAgent: undefined,
      client: found.client,
      fromPage: true,
    }
  }

  const tryClients = async (): Promise<RefreshedMedia | null> => {
    const bridgeTabId = await findYoutubeBridgeTabId(task.tabId ?? undefined)
    const fallback = await readFallbackBundles(source.videoId, source.context || {}, bridgeTabId)
    const bundles = [...fallback.bundles].sort((a, b) => {
      const aMatch = target.client && a.client === target.client ? 1 : 0
      const bMatch = target.client && b.client === target.client ? 1 : 0
      return bMatch - aMatch
    })
    for (const bundle of bundles) {
      const found = findYoutubeFormat([bundle], target)
      if (found?.url) {
        return {
          url: found.url,
          userAgent: found.userAgent,
          client: found.client,
          fromPage: false,
        }
      }
    }
    return null
  }

  const preferPage = !target.userAgent
  let refreshed: RefreshedMedia | null = null
  if (preferPage) refreshed = await tryPage()
  if (!refreshed) refreshed = await tryClients()
  if (!refreshed && !preferPage) refreshed = await tryPage()
  if (!refreshed) {
    throw new Error('下载链接已失效，刷新失败，请重新解析视频（保持一个 YouTube 标签页打开有助于刷新链接）')
  }

  const remembered = refreshedTracksByTask.get(taskId) || {}
  const currentTracks: { video?: TrackMedia; audio?: TrackMedia } = {
    ...(source.video
      ? { video: { url: source.video.url, userAgent: source.video.userAgent } }
      : {}),
    ...(source.audio
      ? { audio: { url: source.audio.url, userAgent: source.audio.userAgent } }
      : {}),
    ...(remembered.video ? { video: remembered.video } : {}),
    ...(remembered.audio ? { audio: remembered.audio } : {}),
  }
  if (Array.isArray(payload.tracks)) {
    for (const item of payload.tracks) {
      if (!item || typeof item !== 'object') continue
      const raw = item as Record<string, unknown>
      const trackName = raw.track === 'video' ? 'video' : raw.track === 'audio' ? 'audio' : null
      if (!trackName) continue
      const media = trackFromPayload(raw)
      if (media) currentTracks[trackName] = media
    }
  }
  currentTracks[track] = {
    url: refreshed.url,
    userAgent: refreshed.fromPage ? undefined : refreshed.userAgent,
  }
  refreshedTracksByTask.set(taskId, currentTracks)
  if (refreshedTracksByTask.size > 100) {
    const oldest = refreshedTracksByTask.keys().next().value
    if (oldest) refreshedTracksByTask.delete(oldest)
  }
  const mediaList = [currentTracks.video, currentTracks.audio].filter(
    (item): item is TrackMedia => !!item,
  )
  const urls = [...new Set(mediaList.map((item) => item.url))]
  const originUserAgents = buildYoutubeOriginUserAgents(mediaList)
  await applyRefererRules(taskId, YOUTUBE_REFERER, urls, undefined, originUserAgents)
  void logInfo(
    `刷新 YouTube 链接：轨道=${track} client=${refreshed.client || 'page'}`,
    task.id,
  )
  return refreshed
}

export { YOUTUBE_REFERER }
