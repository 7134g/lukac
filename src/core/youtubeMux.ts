import MP4Box from 'mp4box'

// 说明：mp4box.addSample 会为每个样本生成 moof，输出 fragmented MP4；
// 这里参考 sunuazizrahayu/ytdl-userscript（MIT）的思路，只借用 mp4box 做解复用和
// box 写出，自己重建 stbl 表，输出普通 ftyp + moov + mdat 的渐进式 MP4。

interface ParsedMp4 {
  info: any
  file: any
  tracks: Map<number, any[]>
}

function parseMp4(input: Uint8Array, label: string): ParsedMp4 {
  const file = MP4Box.createFile()
  const tracks = new Map<number, any[]>()
  let info: any = null
  let parseError: Error | null = null

  file.onError = (error: unknown) => {
    parseError = new Error(`${label}：${String(error)}`)
  }
  file.onReady = (readyInfo: any) => {
    info = readyInfo
    for (const track of readyInfo.tracks || []) {
      tracks.set(track.id, [])
      file.setExtractionOptions(track.id, null, { nbSamples: 1e9 })
    }
    file.start()
  }
  file.onSamples = (id: number, _user: unknown, samples: any[]) => {
    const list = tracks.get(id)
    if (!list) return
    for (const sample of samples) list.push(sample)
  }

  const copy = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength)
  const buffer = copy as ArrayBuffer & { fileStart?: number }
  buffer.fileStart = 0
  file.appendBuffer(buffer)
  file.flush()

  if (parseError) throw parseError
  if (!info) throw new Error(`${label}：无法解析 MP4 文件`)
  return { info, file, tracks }
}

function findTrack(info: any, kind: 'video' | 'audio'): any {
  const tracks: any[] = info?.tracks || []
  return tracks.find((track) => (kind === 'video' ? track.video : track.audio)) || tracks[0]
}

function hasBoxAt(data: Uint8Array, offset: number, type: string): boolean {
  if (offset < 0 || offset + 8 > data.length) return false
  for (let i = 0; i < 4; i++) {
    if (data[offset + 4 + i] !== type.charCodeAt(i)) return false
  }
  return true
}

export function hasTopLevelBox(data: Uint8Array, type: string): boolean {
  let offset = 0
  let guard = 0
  while (offset + 8 <= data.length && guard++ < 10000) {
    const size = ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0
    if (hasBoxAt(data, offset, type)) return true
    if (size < 8) {
      // 64 位 largesize 不常见，遇到直接放弃扫描
      return false
    }
    offset += size
  }
  return false
}

function buildTrack(
  moov: any,
  id: number,
  srcTrak: any,
  srcDescription: any,
  track: any,
  samples: any[],
  kind: 'video' | 'audio',
  mediaDuration: number,
): any {
  const isVideo = kind === 'video'
  const trak = moov.add('trak')
  const tkhd = trak
    .add('tkhd')
    .set('creation_time', 0)
    .set('modification_time', 0)
    .set('track_id', id)
    .set('duration', Math.round((mediaDuration / track.timescale) * 1000))
    .set('layer', 0)
    .set('alternate_group', 0)
    .set('volume', isVideo ? 0 : 1)
    .set('matrix', [1 << 16, 0, 0, 0, 1 << 16, 0, 0, 0, 0x40000000])
    .set('width', isVideo ? srcTrak.tkhd.width || 0 : 0)
    .set('height', isVideo ? srcTrak.tkhd.height || 0 : 0)
  tkhd.flags = 3

  const mdia = trak.add('mdia')
  mdia
    .add('mdhd')
    .set('creation_time', 0)
    .set('modification_time', 0)
    .set('timescale', track.timescale)
    .set('duration', mediaDuration)
    .set('language', 0x55c4)
  mdia
    .add('hdlr')
    .set('handler', isVideo ? 'vide' : 'soun')
    .set('name', isVideo ? 'VideoHandler' : 'SoundHandler')

  const minf = mdia.add('minf')
  if (isVideo) {
    minf.add('vmhd').set('graphicsmode', 0).set('opcolor', [0, 0, 0])
  } else {
    minf.add('smhd').set('balance', 0)
  }

  const dinf = minf.add('dinf')
  const dref = dinf.add('dref')
  dref.entries = [
    {
      type: 'url ',
      size: 12,
      write(stream: any) {
        stream.writeUint32(12)
        stream.writeString('url ', null, 4)
        stream.writeUint8(0)
        stream.writeUint24(1)
      },
    },
  ]

  const stbl = minf.add('stbl')
  const stsd = stbl.add('stsd')
  stsd.entries = [srcDescription]

  const sttsCounts: number[] = []
  const sttsDeltas: number[] = []
  for (const sample of samples) {
    const duration = sample.duration
    if (sttsDeltas.length && sttsDeltas[sttsDeltas.length - 1] === duration) {
      sttsCounts[sttsCounts.length - 1] += 1
    } else {
      sttsDeltas.push(duration)
      sttsCounts.push(1)
    }
  }
  stbl.add('stts').set('sample_counts', sttsCounts).set('sample_deltas', sttsDeltas)

  const cttsCounts: number[] = []
  const cttsOffsets: number[] = []
  let hasCtts = false
  for (const sample of samples) {
    const offset = (sample.cts || 0) - (sample.dts || 0)
    if (offset < 0) {
      throw new Error('音视频合并失败：存在负的时间偏移')
    }
    if (offset !== 0) hasCtts = true
    if (cttsOffsets.length && cttsOffsets[cttsOffsets.length - 1] === offset) {
      cttsCounts[cttsCounts.length - 1] += 1
    } else {
      cttsOffsets.push(offset)
      cttsCounts.push(1)
    }
  }
  if (hasCtts) {
    stbl.add('ctts').set('sample_counts', cttsCounts).set('sample_offsets', cttsOffsets)
  }

  const count = samples.length
  const firstChunk: number[] = []
  const perChunk: number[] = []
  const descriptionIndex: number[] = []
  const sizes: number[] = []
  for (let i = 0; i < count; i++) {
    firstChunk.push(i + 1)
    perChunk.push(1)
    descriptionIndex.push(1)
    sizes.push(samples[i].size)
  }
  stbl
    .add('stsc')
    .set('first_chunk', firstChunk)
    .set('samples_per_chunk', perChunk)
    .set('sample_description_index', descriptionIndex)
  stbl.add('stsz').set('sample_size', 0).set('sample_sizes', sizes)
  const stco = stbl.add('stco')
  stco.chunk_offsets = new Array(count).fill(0)

  if (isVideo) {
    const sync: number[] = []
    for (let i = 0; i < count; i++) {
      if (samples[i].is_sync) sync.push(i + 1)
    }
    if (sync.length && sync.length < count) {
      stbl.add('stss').set('sample_numbers', sync)
    }
  }
  return { stco }
}

export const YOUTUBE_MUX_MAX_BYTES = 512 * 1024 * 1024

export function assertYoutubeMuxSize(totalBytes: number): void {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return
  if (totalBytes > YOUTUBE_MUX_MAX_BYTES) {
    const totalMb = Math.round(totalBytes / 1024 / 1024)
    const limitMb = Math.round(YOUTUBE_MUX_MAX_BYTES / 1024 / 1024)
    throw new Error(`音视频轨合计约 ${totalMb}MB，超过浏览器内合并上限 ${limitMb}MB`)
  }
}

export function muxYoutubeTracks(videoBytes: Uint8Array, audioBytes: Uint8Array): Uint8Array {
  if (!videoBytes.length) throw new Error('视频轨道为空，无法合并')
  if (!audioBytes.length) throw new Error('音频轨道为空，无法合并')
  const video = parseMp4(videoBytes, '视频轨')
  const audio = parseMp4(audioBytes, '音频轨')
  const videoTrack = findTrack(video.info, 'video')
  const audioTrack = findTrack(audio.info, 'audio')
  if (!videoTrack || !audioTrack) throw new Error('没有找到可合并的视频或音频轨')
  if (videoTrack.video === false && !videoTrack.video) {
    // 兼容部分 mp4box 版本 info 只有 codec 字段
    if (!/avc1|avc3|hvc1|hev1|av01|vp0?9/i.test(String(videoTrack.codec || ''))) {
      throw new Error('视频轨不是可合并的视频编码')
    }
  }
  if (audioTrack.audio === false && !audioTrack.audio) {
    if (!/mp4a|opus|ac-3|ec-3/i.test(String(audioTrack.codec || ''))) {
      throw new Error('音频轨不是可合并的音频编码')
    }
  }
  const videoSamples: any[] = video.tracks.get(videoTrack.id) || []
  const audioSamples: any[] = audio.tracks.get(audioTrack.id) || []
  if (!videoSamples.length) throw new Error('视频轨没有样本数据')
  if (!audioSamples.length) throw new Error('音频轨没有样本数据（音频下载可能不完整）')

  const videoSource = video.file.getTrackById(videoTrack.id)
  const audioSource = audio.file.getTrackById(audioTrack.id)
  const videoDescription = videoSource?.mdia?.minf?.stbl?.stsd?.entries?.[0]
  const audioDescription = audioSource?.mdia?.minf?.stbl?.stsd?.entries?.[0]
  if (!videoDescription || !audioDescription) {
    throw new Error('缺少视频或音频的编码配置（avcC / esds）')
  }

  let videoDuration = 0
  for (const sample of videoSamples) videoDuration += sample.duration
  let audioDuration = 0
  for (const sample of audioSamples) audioDuration += sample.duration
  const videoSeconds = videoDuration / videoTrack.timescale
  const audioSeconds = audioDuration / audioTrack.timescale
  if (videoSeconds > 1 && audioSeconds < videoSeconds * 0.8) {
    throw new Error(
      `音频不完整（${audioSeconds.toFixed(1)}s，视频 ${videoSeconds.toFixed(1)}s）`,
    )
  }
  const movieDuration = Math.round(Math.max(videoSeconds, audioSeconds) * 1000)

  const out = MP4Box.createFile()
  out
    .add('ftyp')
    .set('major_brand', 'isom')
    .set('minor_version', 512)
    .set('compatible_brands', ['isom', 'iso2', 'avc1', 'mp41'])
  const moov = out.add('moov')
  moov
    .add('mvhd')
    .set('creation_time', 0)
    .set('modification_time', 0)
    .set('timescale', 1000)
    .set('duration', movieDuration)
    .set('rate', 1 << 16)
    .set('volume', 1)
    .set('matrix', [1 << 16, 0, 0, 0, 1 << 16, 0, 0, 0, 0x40000000])
    .set('next_track_id', 3)

  const videoOut = buildTrack(
    moov,
    1,
    videoSource,
    videoDescription,
    videoTrack,
    videoSamples,
    'video',
    videoDuration,
  )
  const audioOut = buildTrack(
    moov,
    2,
    audioSource,
    audioDescription,
    audioTrack,
    audioSamples,
    'audio',
    audioDuration,
  )

  const items: Array<{ kind: number; seconds: number; sample: any }> = []
  for (const sample of videoSamples) {
    items.push({ kind: 0, seconds: (sample.dts || 0) / videoTrack.timescale, sample })
  }
  for (const sample of audioSamples) {
    items.push({ kind: 1, seconds: (sample.dts || 0) / audioTrack.timescale, sample })
  }
  items.sort((a, b) => a.seconds - b.seconds || a.kind - b.kind)

  const mdat = out.add('mdat')
  mdat.data = null
  const head = out.getBuffer() as ArrayBuffer
  const payloadStart = head.byteLength + 8
  const videoOffsets: number[] = []
  const audioOffsets: number[] = []
  let position = payloadStart
  for (const item of items) {
    if (item.kind === 0) videoOffsets.push(position)
    else audioOffsets.push(position)
    position += item.sample.data.length
  }
  if (position > 0xffffffff) {
    throw new Error('合并后的文件超过 4GB，当前 MP4 封装不支持')
  }
  videoOut.stco.chunk_offsets = videoOffsets
  audioOut.stco.chunk_offsets = audioOffsets

  const payload = new Uint8Array(position - payloadStart)
  let writeOffset = 0
  for (const item of items) {
    const data = item.sample.data as Uint8Array
    payload.set(data, writeOffset)
    writeOffset += data.length
  }
  mdat.data = payload
  const merged = out.getBuffer() as ArrayBuffer
  const bytes = new Uint8Array(merged)
  if (bytes.byteLength < 1024 || !hasTopLevelBox(bytes, 'moov') || !hasTopLevelBox(bytes, 'mdat')) {
    throw new Error('音视频合并输出不完整')
  }
  return bytes
}
