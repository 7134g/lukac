import { describe, expect, it } from 'vitest'
import { isMasterPlaylist, maxBandwidthIndex, parseM3u8, resolveUrl } from './m3u8'
import { parseIv } from './crypto'
import { makeTaskName, sanitizeName, segmentExtension, uniqueName } from '../shared/naming'

describe('parseM3u8', () => {
  it('parses a media playlist with key, map, byterange and endlist', () => {
    const playlist = parseM3u8(`#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:42
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x0123456789abcdef0123456789abcdef
#EXT-X-MAP:URI="init.mp4"
#EXTINF:5.5,
#EXT-X-BYTERANGE:1000@0
seg0.m4s
#EXTINF:5.5,
seg1.m4s
#EXT-X-ENDLIST
`)

    expect(playlist.version).toBe(7)
    expect(playlist.mediaSequence).toBe(42)
    expect(playlist.endList).toBe(true)
    expect(playlist.playlistType).toBe('VOD')
    expect(playlist.initSegment?.uri).toBe('init.mp4')
    expect(playlist.segments).toHaveLength(2)
    expect(playlist.segments[0].uri).toBe('seg0.m4s')
    expect(playlist.segments[0].length).toBe(1000)
    expect(playlist.segments[0].offset).toBe(0)
    expect(playlist.segments[0].keyIndex).toBe(1)
    expect(playlist.keys[1].iv).toBe('0x0123456789abcdef0123456789abcdef')
    expect(playlist.segments[1].duration).toBe(5.5)
  })

  it('parses a master playlist and picks the highest bandwidth', () => {
    const playlist = parseM3u8(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080
high/index.m3u8
`)
    expect(isMasterPlaylist(playlist)).toBe(true)
    const index = maxBandwidthIndex(playlist)
    expect(index).toBe(1)
    expect(playlist.masterPlaylist[index].resolution).toBe('1920x1080')
    expect(playlist.masterPlaylist[index].uri).toBe('high/index.m3u8')
  })

  it('resolves relative urls', () => {
    expect(resolveUrl('seg.ts', 'https://cdn.example.com/a/b/index.m3u8')).toBe(
      'https://cdn.example.com/a/b/seg.ts',
    )
    expect(resolveUrl('https://other.example.com/seg.ts', 'https://cdn.example.com/a/index.m3u8')).toBe(
      'https://other.example.com/seg.ts',
    )
  })
})

describe('crypto', () => {
  it('derives the default IV from the media sequence', () => {
    const iv = parseIv('', 0x0102030405)
    expect([...iv]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5])
  })

  it('parses a hex IV', () => {
    const iv = parseIv('0x000102030405060708090a0b0c0d0e0f', 0)
    expect([...iv]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
  })
})

describe('naming', () => {
  it('sanitizes windows-illegal characters', () => {
    expect(sanitizeName('a/b:c*?.mp4')).toBe('a_b_c__.mp4')
    expect(sanitizeName('   ')).toBe('untitled')
  })

  it('adds a quality suffix and dedupes names', () => {
    const used = new Set<string>()
    const first = makeTaskName('视频', '1920x1080', used)
    used.add(first)
    const second = makeTaskName('视频', '1920x1080', used)
    expect(first).toBe('视频 1080p')
    expect(second).toBe('视频 1080p (2)')
    expect(uniqueName('a', new Set(['a']))).toBe('a (2)')
  })

  it('infers segment extensions', () => {
    expect(segmentExtension('https://x/y/000.ts?a=1')).toBe('.ts')
    expect(segmentExtension('https://x/y/a.m4s')).toBe('.m4s')
    expect(segmentExtension('https://x/y/a.bin')).toBe('.ts')
  })
})
