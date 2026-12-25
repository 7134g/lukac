import { describe, expect, it, vi } from 'vitest'
import {
  buildYoutubeOriginUserAgents,
  findYoutubeFormat,
  maxDeclaredYoutubeHeight,
  maxPlayableYoutubeHeight,
  normalizeYoutubeMediaUrl,
  parseYoutubePlayerResponse,
  parseYoutubeVideoId,
  playabilityError,
  requestYoutubePlayer,
  selectBestYoutubeAudio,
  selectYoutubeChoices,
  YOUTUBE_FALLBACK_CLIENTS,
  type YoutubeRawPlayerResponse,
  type YoutubeStreamBundle,
} from './youtube'

describe('parseYoutubeVideoId', () => {
  it('parses common YouTube url forms', () => {
    expect(parseYoutubeVideoId('https://www.youtube.com/watch?v=abcDEF12345')?.videoId).toBe('abcDEF12345')
    expect(parseYoutubeVideoId('https://youtu.be/abcDEF12345?t=3')?.kind).toBe('short-link')
    expect(parseYoutubeVideoId('https://www.youtube.com/shorts/abcDEF12345')?.kind).toBe('shorts')
    expect(parseYoutubeVideoId('https://www.youtube.com/live/abcDEF12345')?.kind).toBe('live')
    expect(parseYoutubeVideoId('https://www.youtube.com/embed/abcDEF12345')?.videoId).toBe('abcDEF12345')
    expect(parseYoutubeVideoId('https://music.youtube.com/watch?v=abcDEF12345')?.kind).toBe('watch')
    expect(parseYoutubeVideoId('https://m.youtube.com/watch?v=abcDEF12345')?.videoId).toBe('abcDEF12345')
  })

  it('rejects non-video pages and other hosts', () => {
    expect(parseYoutubeVideoId('https://www.youtube.com/')).toBeNull()
    expect(parseYoutubeVideoId('https://www.youtube.com/watch')).toBeNull()
    expect(parseYoutubeVideoId('https://www.youtube.com/results?search_query=x')).toBeNull()
    expect(parseYoutubeVideoId('https://example.com/watch?v=abcDEF12345')).toBeNull()
    expect(parseYoutubeVideoId('javascript:alert(1)')).toBeNull()
    expect(parseYoutubeVideoId(undefined)).toBeNull()
  })
})

describe('normalizeYoutubeMediaUrl', () => {
  it('strips chunk parameters and keeps signing parameters', () => {
    const url = normalizeYoutubeMediaUrl(
      'https://rr1---sn-a.googlevideo.com/videoplayback?id=media-1&itag=18&mime=video/mp4&range=0-100&rn=5&rbuf=3&ump=1&sig=abc&n=xyz&expire=2000000000',
    )
    expect(url).toBeTruthy()
    const parsed = new URL(url!)
    expect(parsed.searchParams.has('range')).toBe(false)
    expect(parsed.searchParams.has('rn')).toBe(false)
    expect(parsed.searchParams.has('rbuf')).toBe(false)
    expect(parsed.searchParams.has('ump')).toBe(false)
    expect(parsed.searchParams.get('sig')).toBe('abc')
    expect(parsed.searchParams.get('n')).toBe('xyz')
    expect(parsed.searchParams.get('itag')).toBe('18')
  })

  it('rejects non-googlevideo, non-https and SABR-only urls', () => {
    expect(normalizeYoutubeMediaUrl('https://example.com/videoplayback?id=1')).toBeNull()
    expect(normalizeYoutubeMediaUrl('http://rr1.googlevideo.com/videoplayback?id=1')).toBeNull()
    expect(normalizeYoutubeMediaUrl('not-a-url')).toBeNull()
    expect(normalizeYoutubeMediaUrl('https://rr1.googlevideo.com/videoplayback?id=1&sabr=1')).toBeNull()
    expect(normalizeYoutubeMediaUrl('https://rr1.googlevideo.com/sabr/abc')).toBeNull()
  })
})

function rawResponse(): YoutubeRawPlayerResponse {
  return {
    videoDetails: {
      videoId: 'abcDEF12345',
      title: 'Test Video',
      lengthSeconds: '212',
      isLive: false,
    },
    playabilityStatus: { status: 'OK' },
    streamingData: {
      formats: [
        {
          itag: 18,
          url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=media-1&itag=18&mime=video/mp4&sig=old&expire=2000000000',
          mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
          width: 640,
          height: 360,
          contentLength: '12345',
          bitrate: 500000,
        },
      ],
      adaptiveFormats: [
        {
          itag: 137,
          url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=media-1&itag=137&mime=video%2Fmp4&sig=hq',
          mimeType: 'video/mp4; codecs="avc1.640028"',
          width: 1920,
          height: 1080,
          contentLength: '999999',
          bitrate: 4500000,
        },
        {
          itag: 136,
          url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=media-1&itag=136&mime=video%2Fmp4&sig=raw',
          mimeType: 'video/mp4; codecs="avc1.4d401f"',
          width: 1280,
          height: 720,
          contentLength: '500000',
          bitrate: 2500000,
        },
        {
          itag: 140,
          url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=media-1&itag=140&mime=audio%2Fmp4&sig=audio',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          contentLength: '200000',
          bitrate: 128000,
          audioTrack: { id: 'orig', audioIsDefault: true },
        },
      ],
    },
  }
}

describe('parseYoutubePlayerResponse + captured urls', () => {
  it('normalizes formats and prefers the captured player url for the same media id', () => {
    const captured = [
      'https://rr2---sn-b.googlevideo.com/videoplayback?id=media-1&itag=136&mime=video%2Fmp4&range=0-1000&rn=3&pot=solved&sig=solved',
      'https://rr3---sn-c.googlevideo.com/videoplayback?id=media-ad&itag=136&mime=video%2Fmp4&sig=ad',
      'https://rr4---sn-d.googlevideo.com/videoplayback?id=media-1&itag=136&mime=video%2Fmp4&sabr=1',
    ]
    const parsed = parseYoutubePlayerResponse(rawResponse(), { capturedUrls: captured })
    expect(parsed.videoId).toBe('abcDEF12345')
    expect(parsed.title).toBe('Test Video')
    expect(parsed.duration).toBe(212)
    expect(parsed.isLive).toBe(false)
    expect(parsed.bundle.muxed).toHaveLength(1)
    const video720 = parsed.bundle.adaptive.find((f) => f.itag === 136)!
    expect(video720.url).toContain('rr2---sn-b.googlevideo.com')
    expect(video720.url).toContain('pot=solved')
    expect(video720.url).not.toContain('range=')
    expect(video720.url).not.toContain('rn=')
    expect(video720.url).not.toContain('media-ad')
    const video1080 = parsed.bundle.adaptive.find((f) => f.itag === 137)!
    expect(video1080.url).toContain('sig=hq')
  })

  it('does not apply a captured url to ambiguous multi-language audio', () => {
    const raw = rawResponse()
    raw.streamingData!.adaptiveFormats = [
      {
        itag: 140,
        url: 'https://rr1.googlevideo.com/videoplayback?id=media-1&itag=140&mime=audio%2Fmp4&lang=orig',
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 128000,
        audioTrack: { id: 'orig', audioIsDefault: true },
      },
      {
        itag: 140,
        url: 'https://rr1.googlevideo.com/videoplayback?id=media-1&itag=140&mime=audio%2Fmp4&lang=dub',
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 128000,
        audioTrack: { id: 'dub', isAutoDubbed: true },
      },
    ]
    const parsed = parseYoutubePlayerResponse(raw, {
      capturedUrls: [
        'https://rr2.googlevideo.com/videoplayback?id=media-1&itag=140&mime=audio%2Fmp4&pot=solved',
      ],
    })
    const originals = parsed.bundle.adaptive.filter((f) => f.audioTrackId === 'orig')
    expect(originals[0].url).toContain('lang=orig')
    expect(originals[0].url).not.toContain('pot=solved')
  })

  it('detects live streams from the explicit flag or video details', () => {
    expect(parseYoutubePlayerResponse({ ...rawResponse(), isLive: true }).isLive).toBe(true)
    const raw = rawResponse()
    raw.videoDetails!.isLive = true
    expect(parseYoutubePlayerResponse(raw).isLive).toBe(true)
  })
})

describe('playabilityError', () => {
  it('returns null for OK and a readable error otherwise', () => {
    expect(playabilityError(parseYoutubePlayerResponse(rawResponse()))).toBeNull()
    const raw = rawResponse()
    raw.playabilityStatus = { status: 'LOGIN_REQUIRED', reason: '请登录' }
    expect(playabilityError(parseYoutubePlayerResponse(raw))).toContain('请登录')
  })
})

describe('selectYoutubeChoices', () => {
  it('builds <=720p merge, progressive and audio choices with expected urls', () => {
    const parsed = parseYoutubePlayerResponse(rawResponse())
    const choices = selectYoutubeChoices([parsed.bundle])
    const modes = choices.map((c) => `${c.mode}:${c.height ?? ''}`)
    expect(modes).toEqual(['merge:720', 'progressive:360', 'audio:'])
    const merge = choices.find((c) => c.mode === 'merge')!
    expect(merge.video?.itag).toBe(136)
    expect(merge.audio?.itag).toBe(140)
    expect(merge.video?.url).toContain('itag=136')
    expect(merge.estBytes).toBe(700000)
    expect(merge.label).toContain('720p')
    expect(merge.label).toContain('合并')
    const audio = choices.find((c) => c.mode === 'audio')!
    expect(audio.label).toContain('仅音频')
    expect(audio.audio?.mime).toBe('audio/mp4')
  })

  it('prefers original audio tracks over auto-dubbed and default tracks', () => {
    const parsed = parseYoutubePlayerResponse({
      streamingData: {
        adaptiveFormats: [
          {
            itag: 140,
            url: 'https://rr1.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4',
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 256000,
            audioTrack: { id: 'dub', audioIsDefault: true, isAutoDubbed: true },
          },
          {
            itag: 140,
            url: 'https://rr1.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4&lang=orig',
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 64000,
            audioTrack: { id: 'orig' },
          },
        ],
      },
    })
    const best = selectBestYoutubeAudio(parsed.bundle.adaptive)
    expect(best?.audioTrackId).toBe('orig')
    expect(best?.url).toContain('lang=orig')
  })

  it('does not use more than 720p or webm/opus formats', () => {
    const parsed = parseYoutubePlayerResponse({
      streamingData: {
        adaptiveFormats: [
          {
            itag: 137,
            url: 'https://rr1.googlevideo.com/videoplayback?id=m&itag=137&mime=video%2Fmp4',
            mimeType: 'video/mp4; codecs="avc1.640028"',
            width: 1920,
            height: 1080,
          },
          {
            itag: 248,
            url: 'https://rr1.googlevideo.com/videoplayback?id=m&itag=248&mime=video%2Fwebm',
            mimeType: 'video/webm; codecs="vp9"',
            width: 1280,
            height: 720,
          },
          {
            itag: 251,
            url: 'https://rr1.googlevideo.com/videoplayback?id=m&itag=251&mime=audio%2Fwebm',
            mimeType: 'audio/webm; codecs="opus"',
            bitrate: 160000,
          },
        ],
      },
    })
    expect(selectYoutubeChoices([parsed.bundle])).toEqual([])
    expect(maxDeclaredYoutubeHeight([parsed.bundle])).toBe(1080)
    expect(maxPlayableYoutubeHeight(selectYoutubeChoices([parsed.bundle]))).toBe(0)
  })

  it('dedupes choices across bundles and prefers the first bundle', () => {
    const page = parseYoutubePlayerResponse(rawResponse())
    const fallback = parseYoutubePlayerResponse(
      {
        streamingData: {
          formats: [
            {
              itag: 18,
              url: 'https://rr9.googlevideo.com/videoplayback?id=media-1&itag=18&mime=video%2Fmp4&from=fallback',
              mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
              height: 360,
            },
          ],
          adaptiveFormats: [
            {
              itag: 136,
              url: 'https://rr9.googlevideo.com/videoplayback?id=media-1&itag=136&mime=video%2Fmp4&from=fallback',
              mimeType: 'video/mp4; codecs="avc1.4d401f"',
              height: 720,
            },
            {
              itag: 140,
              url: 'https://rr9.googlevideo.com/videoplayback?id=media-1&itag=140&mime=audio%2Fmp4&from=fallback',
              mimeType: 'audio/mp4; codecs="mp4a.40.2"',
              bitrate: 128000,
            },
          ],
        },
      },
      { client: 'android-vr', userAgent: 'UA-ANDROID-VR' },
    )
    const choices = selectYoutubeChoices([page.bundle, fallback.bundle])
    expect(choices.map((c) => `${c.mode}:${c.height ?? ''}`)).toEqual([
      'merge:720',
      'progressive:360',
      'audio:',
    ])
    expect(choices[0].video?.url).toContain('rr1---sn-a.googlevideo.com')
    expect(choices[0].video?.userAgent).toBeUndefined()
  })
})

describe('findYoutubeFormat', () => {
  it('matches itag + mime and audio track id', () => {
    const parsed = parseYoutubePlayerResponse(rawResponse())
    const bundle: YoutubeStreamBundle = parsed.bundle
    const video = findYoutubeFormat([bundle], { itag: 136, mime: 'video/mp4' })
    expect(video?.url).toContain('itag=136')
    const audio = findYoutubeFormat([bundle], {
      itag: 140,
      mime: 'audio/mp4',
      audioTrackId: 'other',
    })
    expect(audio).toBeNull()
    const audioMatch = findYoutubeFormat([bundle], {
      itag: 140,
      mime: 'audio/mp4',
      audioTrackId: 'orig',
    })
    expect(audioMatch?.url).toContain('itag=140')
  })

  it('prefers original audio over auto-dubbed tracks during refresh', () => {
    const bundle: YoutubeStreamBundle = {
      muxed: [],
      adaptive: [
        {
          itag: 140,
          mime: 'audio/mp4',
          codecs: 'mp4a.40.2',
          url: 'https://rr1.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4&lang=dub',
          audioTrackId: 'dub',
          isAutoDubbed: true,
          audioIsDefault: true,
        },
        {
          itag: 140,
          mime: 'audio/mp4',
          codecs: 'mp4a.40.2',
          url: 'https://rr1.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4&lang=orig',
          audioTrackId: 'orig',
        },
      ],
    }
    const original = findYoutubeFormat([bundle], { itag: 140, mime: 'audio/mp4' })
    expect(original?.url).toContain('lang=orig')
    const dubbed = findYoutubeFormat([bundle], {
      itag: 140,
      mime: 'audio/mp4',
      audioTrackId: 'dub',
      isAutoDubbed: true,
    })
    expect(dubbed?.url).toContain('lang=dub')
    const missing = findYoutubeFormat(
      [
        {
          muxed: [],
          adaptive: [
            {
              itag: 140,
              mime: 'audio/mp4',
              codecs: 'mp4a.40.2',
              url: 'https://rr1.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4&lang=dub',
              audioTrackId: 'orig',
              isAutoDubbed: true,
            },
          ],
        },
      ],
      { itag: 140, mime: 'audio/mp4', audioTrackId: 'orig' },
    )
    expect(missing).toBeNull()
  })

  it('keeps isAutoDubbed on choice refs when only dubbed audio exists', () => {
    const parsed = parseYoutubePlayerResponse({
      streamingData: {
        adaptiveFormats: [
          {
            itag: 140,
            url: 'https://rr1.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4&lang=dub',
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 128000,
            audioTrack: { id: 'dub', isAutoDubbed: true },
          },
        ],
      },
    })
    const choice = selectYoutubeChoices([parsed.bundle]).find((item) => item.mode === 'audio')
    expect(choice?.audio?.isAutoDubbed).toBe(true)
    expect(choice?.audio?.audioTrackId).toBe('dub')
  })
})

describe('buildYoutubeOriginUserAgents', () => {
  it('keeps per-origin user agents and explicit browser-default origins', () => {
    expect(
      buildYoutubeOriginUserAgents([
        { url: 'https://rr1.googlevideo.com/videoplayback?a=1', userAgent: 'UA-1' },
        { url: 'https://rr2.googlevideo.com/videoplayback?a=1' },
        { url: 'not-a-url', userAgent: 'UA-X' },
        null,
      ]),
    ).toEqual({
      'https://rr1.googlevideo.com/': 'UA-1',
      'https://rr2.googlevideo.com/': undefined,
    })
    expect(
      buildYoutubeOriginUserAgents([
        { url: 'https://rr1.googlevideo.com/a' },
        { url: 'https://rr1.googlevideo.com/b', userAgent: 'UA-2' },
      ]),
    ).toEqual({ 'https://rr1.googlevideo.com/': 'UA-2' })
  })
})

describe('requestYoutubePlayer', () => {
  it('sends the client headers/context and returns parsed json', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 }))
    const client = YOUTUBE_FALLBACK_CLIENTS[1]
    const result = await requestYoutubePlayer(
      'abcDEF12345',
      client,
      { apiKey: 'KEY', visitorData: 'VISITOR', gl: 'JP', hl: 'ja' },
      fetchMock as unknown as typeof fetch,
    )
    expect(result).toEqual({ ok: 1 } as unknown as YoutubeRawPlayerResponse)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toContain('youtubei/v1/player')
    expect(url).toContain('key=KEY')
    expect(init.method).toBe('POST')
    const headers = init.headers as Record<string, string>
    expect(headers['X-YouTube-Client-Name']).toBe(String(client.clientName))
    expect(headers['X-YouTube-Client-Version']).toBe(client.context.client.clientVersion)
    expect(headers['X-Goog-Visitor-Id']).toBe('VISITOR')
    const body = JSON.parse(String(init.body))
    expect(body.videoId).toBe('abcDEF12345')
    expect(body.context.client.visitorData).toBe('VISITOR')
    expect(body.context.client.gl).toBe('JP')
    expect(body.context.client.hl).toBe('ja')
  })

  it('throws on non-OK response', async () => {
    const fetchMock = vi.fn(async () => new Response('nope', { status: 403 }))
    await expect(
      requestYoutubePlayer(
        'abcDEF12345',
        YOUTUBE_FALLBACK_CLIENTS[0],
        {},
        fetchMock as unknown as typeof fetch,
      ),
    ).rejects.toThrow('HTTP 403')
  })
})
