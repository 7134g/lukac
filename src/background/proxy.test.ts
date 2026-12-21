import { describe, expect, it } from 'vitest'
import { parseProxy } from './proxy'

describe('parseProxy', () => {
  it('parses http and socks5 with explicit schemes', () => {
    expect(parseProxy('http://127.0.0.1:7890')).toEqual({
      scheme: 'http',
      host: '127.0.0.1',
      port: 7890,
    })
    expect(parseProxy('socks5://127.0.0.1:1080')).toEqual({
      scheme: 'socks5',
      host: '127.0.0.1',
      port: 1080,
    })
  })

  it('defaults to http when scheme is omitted', () => {
    expect(parseProxy('127.0.0.1:7890')).toEqual({
      scheme: 'http',
      host: '127.0.0.1',
      port: 7890,
    })
  })

  it('rejects invalid or unsupported proxies', () => {
    expect(() => parseProxy('')).toThrow()
    expect(() => parseProxy('127.0.0.1')).toThrow()
    expect(() => parseProxy('socks4://127.0.0.1:1080')).toThrow()
    expect(() => parseProxy('https://127.0.0.1:443')).toThrow()
    expect(() => parseProxy('http://user:pass@127.0.0.1:7890')).toThrow()
  })
})
