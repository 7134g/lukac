import type {
  YoutubeChoice,
  YoutubeContext,
  YoutubeFormatRef,
} from '../shared/types'

export const YOUTUBE_REFERER = 'https://www.youtube.com/'
export const YOUTUBE_MAX_HEIGHT = 720

export interface YoutubeUrlInfo {
  videoId: string
  kind: 'watch' | 'shorts' | 'live' | 'embed' | 'short-link'
}

export function parseYoutubeVideoId(rawUrl: string | undefined): YoutubeUrlInfo | null {
  if (!rawUrl) return null
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const host = url.hostname.toLowerCase()
  const isYoutube = host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com')
  const isShortLink = host === 'youtu.be' || host === 'www.youtu.be'
  if (!isYoutube && !isShortLink) return null
  const idPattern = /^[A-Za-z0-9_-]{6,20}$/
  const pick = (value: string | null): string | null => {
    if (!value || !idPattern.test(value)) return null
    return value
  }
  if (isShortLink) {
    const id = pick(url.pathname.split('/').filter(Boolean)[0] || null)
    return id ? { videoId: id, kind: 'short-link' } : null
  }
  const path = url.pathname.replace(/\/+$/, '')
  if (path === '/watch') {
    const id = pick(url.searchParams.get('v'))
    return id ? { videoId: id, kind: 'watch' } : null
  }
  const match = /^\/(shorts|live|embed|v)\/([^/]+)/.exec(path)
  if (match) {
    const id = pick(match[2])
    if (!id) return null
    const kind = match[1] === 'shorts' ? 'shorts' : match[1] === 'live' ? 'live' : 'embed'
    return { videoId: id, kind }
  }
  return null
}

export interface YoutubeRawAudioTrack {
  id?: string
  audioIsDefault?: boolean
  isAutoDubbed?: boolean
}

export interface YoutubeRawFormat {
  itag?: number
  url?: string
  signatureCipher?: string
  mimeType?: string
  contentLength?: string | number
  bitrate?: number
  width?: number
  height?: number
  fps?: number
  qualityLabel?: string
  audioTrack?: YoutubeRawAudioTrack
}

export interface YoutubeRawPlayerResponse {
  videoDetails?: {
    videoId?: string
    title?: string
    lengthSeconds?: string | number
    isLive?: boolean
  }
  playabilityStatus?: {
    status?: string
    reason?: string
    liveStreamability?: unknown
  }
  streamingData?: {
    formats?: YoutubeRawFormat[]
    adaptiveFormats?: YoutubeRawFormat[]
  }
  isLive?: boolean
}

export interface YoutubeClientConfig {
  key: string
  clientName: number
  context: {
    client: Record<string, unknown> & {
      clientName: string
      clientVersion: string
      userAgent?: string
    }
  }
}

// 备用客户端版本参考 yt-dlp / NemoKing1210 的 2026-12 客户端列表，失效时在这里统一更新。
export const YOUTUBE_FALLBACK_CLIENTS: ReadonlyArray<YoutubeClientConfig> = [
  {
    key: 'visionos',
    clientName: 101,
    context: {
      client: {
        clientName: 'VISIONOS',
        clientVersion: '1.02',
        deviceMake: 'Apple',
        deviceModel: 'RealityDevice17,1',
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
        osName: 'visionOS',
        osVersion: '26.5.23O471',
        hl: 'en',
        gl: 'US',
      },
    },
  },
  {
    key: 'android-vr',
    clientName: 28,
    context: {
      client: {
        clientName: 'ANDROID_VR',
        clientVersion: '1.65.10',
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3',
        androidSdkVersion: 32,
        userAgent:
          'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
        osName: 'Android',
        osVersion: '12L',
        hl: 'en',
        gl: 'US',
      },
    },
  },
  {
    key: 'ios-producer',
    clientName: 92,
    context: {
      client: {
        clientName: 'IOS_PRODUCER',
        clientVersion: '0.147.945',
        deviceMake: 'Apple',
        deviceModel: 'iPhone16,2',
        userAgent:
          'com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
        osName: 'iPhone',
        osVersion: '18.3.2.22D82',
        hl: 'en',
        gl: 'US',
      },
    },
  },
  {
    key: 'android',
    clientName: 3,
    context: {
      client: {
        clientName: 'ANDROID',
        clientVersion: '21.26.364',
        androidSdkVersion: 30,
        userAgent: 'com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip',
        osName: 'Android',
        osVersion: '11',
        hl: 'en',
        gl: 'US',
      },
    },
  },
]

function isGooglevideoHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'googlevideo.com' || host.endsWith('.googlevideo.com')
}

export function normalizeYoutubeMediaUrl(raw: string | undefined): string | null {
  if (!raw) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (!isGooglevideoHost(url.hostname)) return null
  if (isSabrUrl(url)) return null
  for (const name of ['range', 'rn', 'rbu', 'rbuf', 'rbum', 'ump']) {
    url.searchParams.delete(name)
  }
  return url.toString()
}

function isSabrUrl(url: URL): boolean {
  if (/\/sabr(?:\/|$)/i.test(url.pathname)) return true
  const sabr = url.searchParams.get('sabr')
  return sabr === '1' || sabr === 'true'
}

interface CapturedUrl {
  itag: number
  mime: string
  url: string
}

function collectCapturedUrls(rawUrls: string[] | undefined, mediaId: string): CapturedUrl[] {
  const out: CapturedUrl[] = []
  for (const raw of rawUrls || []) {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      continue
    }
    if (url.protocol !== 'https:' || !isGooglevideoHost(url.hostname)) continue
    if (!url.pathname.toLowerCase().includes('/videoplayback')) continue
    if (isSabrUrl(url)) continue
    const id = url.searchParams.get('id') || ''
    if (mediaId && id && id !== mediaId) continue
    const itag = Number(url.searchParams.get('itag')) || 0
    if (!itag) continue
    const normalized = normalizeYoutubeMediaUrl(raw)
    if (!normalized) continue
    out.push({
      itag,
      mime: String(url.searchParams.get('mime') || '').toLowerCase(),
      url: normalized,
    })
  }
  return out
}

function mediaIdFromRawFormats(raw: YoutubeRawPlayerResponse): string {
  const lists = [raw.streamingData?.formats || [], raw.streamingData?.adaptiveFormats || []]
  for (const list of lists) {
    for (const format of list) {
      if (typeof format?.url !== 'string') continue
      try {
        const url = new URL(format.url)
        const id = url.searchParams.get('id')
        if (id) return id
      } catch {
        // ignore
      }
    }
  }
  return ''
}

function mimeAndCodecs(mimeType: string | undefined): { mime: string; codecs: string } {
  const raw = String(mimeType || '')
  const [mimePart] = raw.split(';')
  const mime = mimePart.trim().toLowerCase()
  const match = /codecs\s*=\s*"([^"]+)"/i.exec(raw) || /codecs\s*=\s*([^;]+)/i.exec(raw)
  return { mime, codecs: (match?.[1] || '').trim().toLowerCase() }
}

function numberOrUndefined(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function heightFromQualityLabel(label: string | undefined): number | undefined {
  const match = /(\d{3,4})\s*p/i.exec(label || '')
  return match ? Number(match[1]) : undefined
}

function hasCodec(codecs: string, prefix: string): boolean {
  return codecs
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .some((part) => part.startsWith(prefix))
}

function readPlainText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const obj = value as { simpleText?: unknown; runs?: Array<{ text?: unknown }> }
    if (typeof obj.simpleText === 'string') return obj.simpleText
    if (Array.isArray(obj.runs)) {
      return obj.runs
        .map((run) => (typeof run?.text === 'string' ? run.text : ''))
        .join('')
    }
  }
  return ''
}

export interface YoutubeFormat {
  itag: number
  mime: string
  codecs: string
  url: string | null
  contentLength?: number
  bitrate?: number
  width?: number
  height?: number
  fps?: number
  qualityLabel?: string
  audioTrackId?: string
  audioIsDefault?: boolean
  isAutoDubbed?: boolean
  client?: string
  userAgent?: string
}

export interface YoutubeStreamBundle {
  muxed: YoutubeFormat[]
  adaptive: YoutubeFormat[]
  client?: string
  userAgent?: string
}

export interface ParsedYoutubeStream {
  videoId: string
  title: string
  duration?: number
  isLive: boolean
  playabilityStatus?: { status?: string; reason?: string }
  bundle: YoutubeStreamBundle
}

export interface ParseYoutubeOptions {
  capturedUrls?: string[]
  client?: string
  userAgent?: string
}

export function parseYoutubePlayerResponse(
  raw: YoutubeRawPlayerResponse,
  options: ParseYoutubeOptions = {},
): ParsedYoutubeStream {
  const mediaId = mediaIdFromRawFormats(raw)
  const captured = collectCapturedUrls(options.capturedUrls, mediaId)
  const rawAdaptive = raw.streamingData?.adaptiveFormats || []
  const rawMuxed = raw.streamingData?.formats || []
  const audioItagCounts = new Map<number, number>()
  for (const format of rawAdaptive) {
    const { mime } = mimeAndCodecs(format.mimeType)
    if (!mime.startsWith('audio/')) continue
    const itag = Number(format.itag) || 0
    audioItagCounts.set(itag, (audioItagCounts.get(itag) || 0) + 1)
  }
  const ambiguousAudioItags = new Set<number>()
  for (const [itag, count] of audioItagCounts) {
    if (count > 1) ambiguousAudioItags.add(itag)
  }

  const normalize = (format: YoutubeRawFormat, source: 'muxed' | 'adaptive'): YoutubeFormat => {
    const { mime, codecs } = mimeAndCodecs(format.mimeType)
    const itag = Number(format.itag) || 0
    const rawUrl = normalizeYoutubeMediaUrl(format.url)
    const isAmbiguousAudio =
      source === 'adaptive' && mime.startsWith('audio/') && ambiguousAudioItags.has(itag)
    const capturedMatch =
      !isAmbiguousAudio && itag
        ? [...captured]
            .reverse()
            .find((item) => {
              if (item.itag !== itag) return false
              if (!item.mime) return true
              return item.mime.split(';')[0].trim() === mime
            })
        : undefined
    const qualityLabel = format.qualityLabel || undefined
    const height = numberOrUndefined(format.height) ?? heightFromQualityLabel(qualityLabel)
    const audio = format.audioTrack
    return {
      itag,
      mime,
      codecs,
      url: capturedMatch?.url || rawUrl,
      contentLength: numberOrUndefined(format.contentLength),
      bitrate: numberOrUndefined(format.bitrate),
      width: numberOrUndefined(format.width),
      height,
      fps: numberOrUndefined(format.fps),
      qualityLabel,
      audioTrackId: typeof audio?.id === 'string' && audio.id ? audio.id : undefined,
      audioIsDefault: audio?.audioIsDefault === true ? true : undefined,
      isAutoDubbed: audio?.isAutoDubbed === true ? true : undefined,
      client: options.client,
      userAgent: options.userAgent,
    }
  }

  const muxed = rawMuxed.map((format) => normalize(format, 'muxed'))
  const adaptive = rawAdaptive.map((format) => normalize(format, 'adaptive'))
  const isLive =
    raw.isLive === true ||
    raw.videoDetails?.isLive === true ||
    !!raw.playabilityStatus?.liveStreamability

  return {
    videoId: String(raw.videoDetails?.videoId || ''),
    title: readPlainText(raw.videoDetails?.title),
    duration: numberOrUndefined(raw.videoDetails?.lengthSeconds),
    isLive,
    playabilityStatus: raw.playabilityStatus
      ? {
          status: raw.playabilityStatus.status || undefined,
          reason: readPlainText(raw.playabilityStatus.reason) || undefined,
        }
      : undefined,
    bundle: {
      muxed,
      adaptive,
      client: options.client,
      userAgent: options.userAgent,
    },
  }
}

export function playabilityError(parsed: ParsedYoutubeStream): string | null {
  const status = parsed.playabilityStatus?.status
  if (status && status !== 'OK') {
    const reason = parsed.playabilityStatus?.reason || status
    return `视频不可播放：${reason}`
  }
  return null
}

function isPlayableMuxed(format: YoutubeFormat): boolean {
  return (
    !!format.url &&
    format.mime === 'video/mp4' &&
    hasCodec(format.codecs, 'avc1') &&
    hasCodec(format.codecs, 'mp4a') &&
    !!format.height &&
    format.height <= YOUTUBE_MAX_HEIGHT
  )
}

function isPlayableAvcVideo(format: YoutubeFormat): boolean {
  return (
    !!format.url &&
    format.mime === 'video/mp4' &&
    hasCodec(format.codecs, 'avc1') &&
    !!format.height &&
    format.height <= YOUTUBE_MAX_HEIGHT
  )
}

function isPlayableAacAudio(format: YoutubeFormat): boolean {
  return !!format.url && format.mime === 'audio/mp4' && hasCodec(format.codecs, 'mp4a')
}

export function selectBestYoutubeAudio(formats: YoutubeFormat[]): YoutubeFormat | null {
  const audio = formats.filter(isPlayableAacAudio)
  if (!audio.length) return null
  const originals = audio.filter((format) => format.isAutoDubbed !== true)
  const pool = originals.length ? originals : audio
  const defaults = pool.filter((format) => format.audioIsDefault === true)
  const candidates = defaults.length ? defaults : pool
  return [...candidates].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] || null
}

function formatFileSize(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function toFormatRef(format: YoutubeFormat): YoutubeFormatRef {
  return {
    itag: format.itag,
    mime: format.mime,
    codecs: format.codecs || undefined,
    url: format.url!,
    contentLength: format.contentLength,
    height: format.height,
    width: format.width,
    bitrate: format.bitrate,
    audioTrackId: format.audioTrackId,
    isAutoDubbed: format.isAutoDubbed,
    client: format.client,
    userAgent: format.userAgent,
  }
}

function joinLabel(parts: Array<string | undefined>): string {
  return parts.filter((part): part is string => !!part).join(' · ')
}

function choicesForBundle(bundle: YoutubeStreamBundle): YoutubeChoice[] {
  const choices: YoutubeChoice[] = []
  const muxedByHeight = new Map<number, YoutubeFormat>()
  for (const format of bundle.muxed.filter(isPlayableMuxed)) {
    const height = format.height!
    const existing = muxedByHeight.get(height)
    if (!existing || (format.bitrate || 0) > (existing.bitrate || 0)) {
      muxedByHeight.set(height, format)
    }
  }
  const videoByHeight = new Map<number, YoutubeFormat>()
  for (const format of bundle.adaptive.filter(isPlayableAvcVideo)) {
    const height = format.height!
    const existing = videoByHeight.get(height)
    if (!existing || (format.bitrate || 0) > (existing.bitrate || 0)) {
      videoByHeight.set(height, format)
    }
  }
  const audio = selectBestYoutubeAudio(bundle.adaptive)
  const heights = new Set<number>([...muxedByHeight.keys(), ...videoByHeight.keys()])
  const sortedHeights = [...heights].sort((a, b) => b - a)
  for (const height of sortedHeights) {
    const progressive = muxedByHeight.get(height)
    if (progressive) {
      const size = formatFileSize(progressive.contentLength)
      choices.push({
        id: `progressive-${height}-${progressive.itag}`,
        mode: 'progressive',
        height,
        label: joinLabel([`${height}p`, '单文件 MP4', size]),
        estBytes: progressive.contentLength,
        video: toFormatRef(progressive),
      })
      continue
    }
    const video = videoByHeight.get(height)
    if (!video || !audio) continue
    const total = video.contentLength && audio.contentLength
      ? video.contentLength + audio.contentLength
      : undefined
    choices.push({
      id: `merge-${height}-${video.itag}-${audio.itag}`,
      mode: 'merge',
      height,
      label: joinLabel([`${height}p`, 'H.264+AAC 合并', formatFileSize(total)]),
      estBytes: total,
      video: toFormatRef(video),
      audio: toFormatRef(audio),
    })
  }
  if (audio) {
    const kbps = audio.bitrate ? Math.round(audio.bitrate / 1000) : undefined
    choices.push({
      id: `audio-${audio.itag}`,
      mode: 'audio',
      label: joinLabel(['仅音频', 'AAC', kbps ? `${kbps}kbps` : undefined, formatFileSize(audio.contentLength)]),
      estBytes: audio.contentLength,
      audio: toFormatRef(audio),
    })
  }
  return choices
}

export function selectYoutubeChoices(bundles: YoutubeStreamBundle[]): YoutubeChoice[] {
  const choices: YoutubeChoice[] = []
  const coveredHeights = new Set<number>()
  let audioAdded = false
  for (const bundle of bundles) {
    for (const choice of choicesForBundle(bundle)) {
      if (choice.mode === 'audio') {
        if (audioAdded) continue
        audioAdded = true
        choices.push(choice)
        continue
      }
      if (choice.height === undefined || coveredHeights.has(choice.height)) continue
      coveredHeights.add(choice.height)
      choices.push(choice)
    }
  }
  return choices.sort((a, b) => {
    if (a.mode === 'audio' && b.mode !== 'audio') return 1
    if (b.mode === 'audio' && a.mode !== 'audio') return -1
    return (b.height || 0) - (a.height || 0)
  })
}

export function maxDeclaredYoutubeHeight(bundles: YoutubeStreamBundle[]): number {
  let max = 0
  for (const bundle of bundles) {
    for (const format of [...bundle.muxed, ...bundle.adaptive]) {
      if (format.mime.startsWith('video/') && format.height && format.height > max) {
        max = format.height
      }
    }
  }
  return max
}

export function maxPlayableYoutubeHeight(choices: YoutubeChoice[]): number {
  let max = 0
  for (const choice of choices) {
    if (choice.mode !== 'audio' && choice.height && choice.height > max) max = choice.height
  }
  return max
}

export function buildYoutubeOriginUserAgents(
  tracks: Array<{ url: string; userAgent?: string } | null | undefined>,
): Record<string, string | undefined> {
  const map: Record<string, string | undefined> = {}
  for (const track of tracks) {
    if (!track) continue
    try {
      const origin = new URL(track.url).origin + '/'
      if (track.userAgent) map[origin] = track.userAgent
      else if (!Object.prototype.hasOwnProperty.call(map, origin)) map[origin] = undefined
    } catch {
      // ignore invalid url
    }
  }
  return map
}

export function findYoutubeFormat(
  bundles: YoutubeStreamBundle[],
  target: Pick<YoutubeFormatRef, 'itag' | 'mime' | 'audioTrackId' | 'isAutoDubbed'>,
): YoutubeFormat | null {
  const targetIsAudio = target.mime.startsWith('audio/')
  const candidates: YoutubeFormat[] = []
  for (const bundle of bundles) {
    for (const format of [...bundle.muxed, ...bundle.adaptive]) {
      if (!format.url) continue
      if (format.itag !== target.itag || format.mime !== target.mime) continue
      if (targetIsAudio) {
        if (!format.mime.startsWith('audio/')) continue
      } else if (!format.mime.startsWith('video/')) {
        continue
      }
      candidates.push(format)
    }
  }
  if (!candidates.length) return null
  if (!targetIsAudio) return candidates[0]

  const targetId = target.audioTrackId
  const preferOriginal = target.isAutoDubbed !== true
  const compatible = candidates.filter(
    (format) => !targetId || !format.audioTrackId || format.audioTrackId === targetId,
  )
  if (!compatible.length) return null
  const exact = targetId
    ? compatible.filter((format) => format.audioTrackId === targetId)
    : []
  let pool = exact.length ? exact : compatible
  if (preferOriginal) {
    const originals = pool.filter((format) => format.isAutoDubbed !== true)
    if (originals.length) pool = originals
    else return null
  }
  return pool[0] || null
}

export function buildYoutubeClientContext(
  client: YoutubeClientConfig,
  context: YoutubeContext = {},
): Record<string, unknown> {
  return {
    ...client.context.client,
    ...(context.visitorData ? { visitorData: context.visitorData } : {}),
    ...(context.hl ? { hl: context.hl } : {}),
    ...(context.gl ? { gl: context.gl } : {}),
  }
}

export async function requestYoutubePlayer(
  videoId: string,
  client: YoutubeClientConfig,
  context: YoutubeContext = {},
  fetchImpl: typeof fetch = fetch,
): Promise<YoutubeRawPlayerResponse> {
  const clientContext = buildYoutubeClientContext(client, context)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-YouTube-Client-Name': String(client.clientName),
    'X-YouTube-Client-Version': String(clientContext.clientVersion || ''),
  }
  if (context.visitorData) headers['X-Goog-Visitor-Id'] = context.visitorData
  const keyPart = context.apiKey ? `&key=${encodeURIComponent(context.apiKey)}` : ''
  const res = await fetchImpl(
    `https://www.youtube.com/youtubei/v1/player?prettyPrint=false${keyPart}`,
    {
      method: 'POST',
      headers,
      credentials: 'include',
      cache: 'no-store',
      body: JSON.stringify({
        context: { ...client.context, client: clientContext },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
      }),
    },
  )
  if (!res.ok) {
    throw new Error(`InnerTube 请求失败（HTTP ${res.status}）`)
  }
  return (await res.json()) as YoutubeRawPlayerResponse
}
