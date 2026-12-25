import { describe, expect, it } from 'vitest'
import MP4Box from 'mp4box'
import { buildYoutubeMergeCommand } from './command'
import {
  YOUTUBE_MUX_MAX_BYTES,
  assertYoutubeMuxSize,
  hasTopLevelBox,
  muxYoutubeTracks,
} from './youtubeMux'
import { YOUTUBE_FMP4_FIXTURE_B64 } from './youtubeMux.fixture'

function fixtureBytes(): Uint8Array {
  const binary = atob(YOUTUBE_FMP4_FIXTURE_B64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function parseTracks(data: Uint8Array): { video: number; audio: number; sampleCount: number } {
  const file = MP4Box.createFile()
  const counts = new Map<number, number>()
  let video = 0
  let audio = 0
  let sampleCount = 0
  file.onError = (error: unknown) => {
    throw new Error(String(error))
  }
  file.onReady = (info: any) => {
    for (const track of info.tracks) {
      if (track.video) video++
      if (track.audio) audio++
      counts.set(track.id, 0)
      file.setExtractionOptions(track.id, null, { nbSamples: 1e9 })
    }
    file.start()
  }
  file.onSamples = (_id: number, _user: unknown, samples: any[]) => {
    sampleCount += samples.length
  }
  const buffer = data.slice().buffer as ArrayBuffer & { fileStart?: number }
  buffer.fileStart = 0
  file.appendBuffer(buffer)
  file.flush()
  return { video, audio, sampleCount }
}

describe('youtubeMux', () => {
  it('remuxes an fMP4 video track and an fMP4 audio track into a regular MP4', () => {
    const fixture = fixtureBytes()
    const merged = muxYoutubeTracks(fixture, fixture)
    expect(merged.byteLength).toBeGreaterThan(1024)
    expect(String.fromCharCode(...merged.slice(4, 8))).toBe('ftyp')
    expect(hasTopLevelBox(merged, 'moov')).toBe(true)
    expect(hasTopLevelBox(merged, 'mdat')).toBe(true)
    // 普通 MP4：moov 在 mdat 之前
    const findBoxOffset = (type: string): number => {
      let offset = 0
      while (offset + 8 <= merged.length) {
        const size =
          ((merged[offset] << 24) |
            (merged[offset + 1] << 16) |
            (merged[offset + 2] << 8) |
            merged[offset + 3]) >>>
          0
        const boxType = String.fromCharCode(...merged.slice(offset + 4, offset + 8))
        if (boxType === type) return offset
        if (size < 8) break
        offset += size
      }
      return -1
    }
    expect(findBoxOffset('moov')).toBeGreaterThan(0)
    expect(findBoxOffset('moov')).toBeLessThan(findBoxOffset('mdat'))
    const parsed = parseTracks(merged)
    expect(parsed.video).toBe(1)
    expect(parsed.audio).toBe(1)
    expect(parsed.sampleCount).toBeGreaterThan(0)
  })

  it('rejects empty or invalid inputs', () => {
    const fixture = fixtureBytes()
    expect(() => muxYoutubeTracks(new Uint8Array(), fixture)).toThrow('视频轨道为空')
    expect(() => muxYoutubeTracks(fixture, new Uint8Array())).toThrow('音频轨道为空')
    expect(() => muxYoutubeTracks(new Uint8Array([1, 2, 3, 4]), fixture)).toThrow()
  })

  it('builds a copy ffmpeg command for the fallback path', () => {
    const command = buildYoutubeMergeCommand({
      taskDir: 'Video',
      outputName: 'Video 720p.mp4',
    })
    expect(command).toContain('ffmpeg -i video.mp4 -i audio.m4a')
    expect(command).toContain('-c copy')
    expect(command).toContain('..\\Video 720p.mp4')
  })

  it('rejects huge track pairs before reading them into memory', () => {
    expect(() => assertYoutubeMuxSize(YOUTUBE_MUX_MAX_BYTES)).not.toThrow()
    expect(() => assertYoutubeMuxSize(YOUTUBE_MUX_MAX_BYTES + 1)).toThrow(
      '超过浏览器内合并上限',
    )
    expect(() => assertYoutubeMuxSize(0)).not.toThrow()
  })
})
