export interface TsCodecInfo {
  hasVideo: boolean
  videoCodec?: number
  audioCodecs: number[]
  supported: boolean
  reason?: string
}

const STREAM_TYPE_HEVC = 0x24
const STREAM_TYPE_H264 = 0x1b
const STREAM_TYPE_AAC_ADTS = 0x0f
const STREAM_TYPE_AAC_LATM = 0x11
const STREAM_TYPE_AC3 = 0x81
const STREAM_TYPE_EAC3 = 0x87

function findSync(data: Uint8Array): number {
  for (let offset = 0; offset + 188 <= data.length; offset++) {
    if (data[offset] !== 0x47) continue
    if (offset + 188 >= data.length || data[offset + 188] === 0x47) return offset
  }
  return -1
}

function parsePat(payload: Uint8Array, start: number): number | null {
  if (start >= payload.length) return null
  const pointer = payload[start]
  const p = start + 1 + pointer
  if (p + 8 >= payload.length || payload[p] !== 0x00) return null
  const sectionLength = ((payload[p + 1] & 0x0f) << 8) | payload[p + 2]
  const end = Math.min(payload.length, p + 3 + sectionLength - 4)
  let offset = p + 8
  while (offset + 4 <= end) {
    const program = (payload[offset] << 8) | payload[offset + 1]
    const pid = ((payload[offset + 2] & 0x1f) << 8) | payload[offset + 3]
    if (program !== 0) return pid
    offset += 4
  }
  return null
}

function parsePmt(payload: Uint8Array, start: number): number[] | null {
  if (start >= payload.length) return null
  const pointer = payload[start]
  const p = start + 1 + pointer
  if (p + 12 >= payload.length || payload[p] !== 0x02) return null
  const sectionLength = ((payload[p + 1] & 0x0f) << 8) | payload[p + 2]
  const end = Math.min(payload.length, p + 3 + sectionLength - 4)
  const programInfoLength = ((payload[p + 10] & 0x0f) << 8) | payload[p + 11]
  let offset = p + 12 + programInfoLength
  const types: number[] = []
  while (offset + 5 <= end) {
    types.push(payload[offset])
    const esInfoLength = ((payload[offset + 3] & 0x0f) << 8) | payload[offset + 4]
    offset += 5 + esInfoLength
  }
  return types
}

export function probeTs(data: Uint8Array): TsCodecInfo | null {
  const sync = findSync(data)
  if (sync < 0) return null

  let pmtPid = -1
  let streamTypes: number[] | null = null
  for (let offset = sync; offset + 188 <= data.length; offset += 188) {
    if (data[offset] !== 0x47) break
    const pid = ((data[offset + 1] & 0x1f) << 8) | data[offset + 2]
    const payloadStartFlag = (data[offset + 1] & 0x40) !== 0
    const afc = (data[offset + 3] >> 4) & 0x03
    if (!payloadStartFlag) continue
    let payloadStart = offset + 4
    if (afc === 3) payloadStart += 1 + data[offset + 4]
    else if (afc !== 1) continue
    if (payloadStart >= offset + 188) continue
    const payload = data.subarray(offset, offset + 188)
    const localStart = payloadStart - offset
    if (pid === 0 && pmtPid < 0) {
      const found = parsePat(payload, localStart)
      if (found !== null) pmtPid = found
    } else if (pmtPid >= 0 && pid === pmtPid) {
      const found = parsePmt(payload, localStart)
      if (found) {
        streamTypes = found
        break
      }
    }
  }

  if (!streamTypes?.length) return null
  const hasH264 = streamTypes.includes(STREAM_TYPE_H264)
  const hasHevc = streamTypes.includes(STREAM_TYPE_HEVC)
  const hasAac = streamTypes.includes(STREAM_TYPE_AAC_ADTS) || streamTypes.includes(STREAM_TYPE_AAC_LATM)
  const hasAc3 = streamTypes.includes(STREAM_TYPE_AC3) || streamTypes.includes(STREAM_TYPE_EAC3)
  const hasVideo = hasH264 || hasHevc
  const audioCodecs = streamTypes.filter((t) => t === STREAM_TYPE_AAC_ADTS || t === STREAM_TYPE_AAC_LATM || t === STREAM_TYPE_AC3 || t === STREAM_TYPE_EAC3)

  if (hasHevc) {
    return {
      hasVideo: true,
      videoCodec: STREAM_TYPE_HEVC,
      audioCodecs,
      supported: false,
      reason: 'HEVC 编码浏览器无法重封装',
    }
  }
  if (hasVideo && !hasH264) {
    return { hasVideo: true, audioCodecs, supported: false, reason: '不支持的视频编码' }
  }
  if (hasAc3 && !hasAac) {
    return { hasVideo: hasH264, audioCodecs, supported: false, reason: 'AC-3/E-AC-3 音频浏览器无法重封装' }
  }
  return {
    hasVideo: hasH264,
    videoCodec: hasH264 ? STREAM_TYPE_H264 : undefined,
    audioCodecs,
    supported: true,
  }
}
