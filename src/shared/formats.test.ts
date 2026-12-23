import { describe, expect, it } from 'vitest'
import { detectDirectTypeByMime, detectDirectTypeByUrl, isDirectType } from './formats'

describe('direct formats', () => {
  it('detects by url extension', () => {
    expect(detectDirectTypeByUrl('https://a.test/v/clip.mkv?token=1#t')).toBe('mkv')
    expect(detectDirectTypeByUrl('https://a.test/v/clip.MOV')).toBe('mov')
    expect(detectDirectTypeByUrl('https://a.test/v/clip.mp4')).toBe('mp4')
  })

  it('detects by mime', () => {
    expect(detectDirectTypeByMime('video/x-matroska')).toBe('mkv')
    expect(detectDirectTypeByMime('video/quicktime; charset=utf-8')).toBe('mov')
    expect(detectDirectTypeByMime('video/x-msvideo')).toBe('avi')
  })

  it('returns null when unknown', () => {
    expect(detectDirectTypeByUrl('https://a.test/v/clip')).toBeNull()
    expect(detectDirectTypeByUrl('https://a.test/v/clip.php')).toBeNull()
    expect(detectDirectTypeByMime('application/octet-stream')).toBeNull()
    expect(isDirectType('m3u8')).toBe(false)
  })
})
