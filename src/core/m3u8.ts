export interface M3u8Key {
  method: string
  uri: string
  iv: string
}

export interface M3u8Segment {
  uri: string
  keyIndex: number
  duration: number
  title: string
  length?: number
  offset?: number
}

export interface MasterPlaylist {
  uri: string
  bandwidth: number
  resolution: string
  codecs: string
}

export interface InitSegment {
  uri: string
  keyIndex: number
}

export interface M3u8 {
  version: number
  mediaSequence: number
  segments: M3u8Segment[]
  masterPlaylist: MasterPlaylist[]
  keys: Record<number, M3u8Key>
  initSegment?: InitSegment
  endList: boolean
  playlistType: string
  targetDuration: number
}

const LINE_PARAM_PATTERN = /([a-zA-Z-]+)=("[^"]+"|[^",]+)/g

export function parseLineParameters(line: string): Record<string, string> {
  const params: Record<string, string> = {}
  for (const match of line.matchAll(LINE_PARAM_PATTERN)) {
    params[match[1]] = match[2].replace(/^"|"$/g, '')
  }
  return params
}

export function parseM3u8(text: string): M3u8 {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim())
  if (!lines.length || lines[0] !== '#EXTM3U') {
    throw new Error('不是有效的 m3u8 文件（缺少 #EXTM3U）')
  }

  const result: M3u8 = {
    version: 0,
    mediaSequence: 0,
    segments: [],
    masterPlaylist: [],
    keys: {},
    endList: false,
    playlistType: '',
    targetDuration: 0,
  }

  let keyIndex = 0
  let currentSegment: M3u8Segment | null = null
  let expectInf = false
  let expectByteRange = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue

    if (line.startsWith('#EXT-X-VERSION:')) {
      result.version = Number(line.slice('#EXT-X-VERSION:'.length)) || 0
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      result.playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim()
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      result.targetDuration = Number(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      result.mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length)) || 0
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const params = parseLineParameters(line)
      let uri = ''
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j]) continue
        if (lines[j].startsWith('#')) continue
        uri = lines[j]
        i = j
        break
      }
      if (!uri) throw new Error('EXT-X-STREAM-INF 缺少 URI')
      result.masterPlaylist.push({
        uri,
        bandwidth: Number(params.BANDWIDTH) || 0,
        resolution: params.RESOLUTION || '',
        codecs: params.CODECS || '',
      })
    } else if (line.startsWith('#EXT-X-KEY')) {
      const params = parseLineParameters(line)
      keyIndex++
      result.keys[keyIndex] = {
        method: params.METHOD || '',
        uri: params.URI || '',
        iv: params.IV || '',
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const params = parseLineParameters(line)
      if (params.URI && !result.initSegment) {
        result.initSegment = { uri: params.URI, keyIndex }
      }
    } else if (line.startsWith('#EXTINF:')) {
      if (expectInf) throw new Error('重复的 EXTINF')
      const body = line.slice('#EXTINF:'.length)
      const comma = body.indexOf(',')
      const durationPart = comma >= 0 ? body.slice(0, comma) : body
      const title = comma >= 0 ? body.slice(comma + 1) : ''
      currentSegment = {
        uri: '',
        keyIndex,
        duration: Number(durationPart) || 0,
        title,
      }
      expectInf = true
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      if (expectByteRange) throw new Error('重复的 EXT-X-BYTERANGE')
      if (!currentSegment) {
        currentSegment = { uri: '', keyIndex, duration: 0, title: '' }
      }
      const body = line.slice('#EXT-X-BYTERANGE:'.length)
      const [lengthPart, offsetPart] = body.split('@')
      currentSegment.length = Number(lengthPart) || 0
      if (offsetPart !== undefined) currentSegment.offset = Number(offsetPart) || 0
      expectByteRange = true
    } else if (line === '#EXT-X-ENDLIST') {
      result.endList = true
    } else if (!line.startsWith('#')) {
      if (expectInf && currentSegment) {
        currentSegment.uri = line
        result.segments.push(currentSegment)
        currentSegment = null
        expectInf = false
        expectByteRange = false
      }
    }
  }

  return result
}

export function resolveUrl(uri: string, baseUrl: string): string {
  if (!uri) return ''
  try {
    return new URL(uri, baseUrl).toString()
  } catch {
    return uri
  }
}

export function isMasterPlaylist(m3u8: M3u8): boolean {
  return m3u8.masterPlaylist.length > 0
}

export function maxBandwidthIndex(m3u8: M3u8): number {
  let index = -1
  let max = -1
  m3u8.masterPlaylist.forEach((item, i) => {
    if (item.bandwidth > max) {
      max = item.bandwidth
      index = i
    }
  })
  return index
}
