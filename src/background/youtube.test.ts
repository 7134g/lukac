import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '../shared/types'

const mocks = vi.hoisted(() => ({
  getTask: vi.fn(),
  getAllTasks: vi.fn(),
  putTask: vi.fn(),
  applyRefererRules: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}))

vi.mock('../shared/db', () => ({
  getTask: mocks.getTask,
  getAllTasks: mocks.getAllTasks,
  putTask: mocks.putTask,
}))
vi.mock('../shared/logger', () => ({
  logInfo: mocks.logInfo,
  logWarn: mocks.logWarn,
}))
vi.mock('./referer', () => ({
  applyRefererRules: mocks.applyRefererRules,
}))

import { refreshYoutubeMedia, resolveYoutube } from './youtube'

const videoId = 'abcDEF12345'
const pageUrl = `https://www.youtube.com/watch?v=${videoId}`

function audioFormat(url: string, extra: Record<string, unknown> = {}) {
  return {
    itag: 140,
    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
    url,
    bitrate: 128000,
    audioTrack: { id: 'orig', audioIsDefault: true },
    ...extra,
  }
}

function rawPlayer(adaptiveFormats: unknown[]) {
  return {
    videoDetails: { videoId, title: 'Test Video', lengthSeconds: '60', isLive: false },
    playabilityStatus: { status: 'OK' },
    streamingData: { formats: [], adaptiveFormats },
  }
}

function baseTask(overrides: Partial<Task['youtube']> = {}): Task {
  return {
    id: 'yt-task',
    name: 'Test Video',
    url: pageUrl,
    type: 'youtube',
    header: {},
    status: 1,
    createdAt: 1,
    updatedAt: 1,
    done: 0,
    total: 0,
    percent: 0,
    youtube: {
      videoId,
      pageUrl,
      title: 'Test Video',
      mode: 'audio',
      resolvedAt: Date.now(),
      context: { apiKey: 'KEY', visitorData: 'VISITOR' },
      audio: {
        itag: 140,
        mime: 'audio/mp4',
        codecs: 'mp4a.40.2',
        url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4',
        audioTrackId: 'orig',
      },
      ...overrides,
    },
  }
}

describe('background youtube', () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome
  let tabsGet: ReturnType<typeof vi.fn>
  let tabsQuery: ReturnType<typeof vi.fn>
  let executeScript: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    tabsGet = vi.fn()
    tabsQuery = vi.fn(async () => [])
    executeScript = vi.fn()
    vi.stubGlobal('chrome', {
      tabs: { get: tabsGet, query: tabsQuery },
      scripting: { executeScript },
    })
    mocks.applyRefererRules.mockResolvedValue(undefined)
  })

  afterEach(() => {
    if (originalChrome === undefined) vi.unstubAllGlobals()
    else vi.stubGlobal('chrome', originalChrome)
  })

  it('resolves the current YouTube page response into choices', async () => {
    tabsGet.mockResolvedValue({ id: 5, url: pageUrl, title: 'Test Video - YouTube' })
    executeScript.mockResolvedValue([
      {
        result: {
          playerResponse: {
            videoDetails: { videoId, title: 'Test Video', lengthSeconds: '60', isLive: false },
            playabilityStatus: { status: 'OK' },
            streamingData: {
              formats: [],
              adaptiveFormats: [
                {
                  itag: 136,
                  mimeType: 'video/mp4; codecs="avc1.4d401f"',
                  url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=m&itag=136&mime=video%2Fmp4',
                  height: 720,
                  width: 1280,
                  bitrate: 2500000,
                },
                audioFormat(
                  'https://rr1---sn-a.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4',
                ),
              ],
            },
          },
          capturedUrls: [],
          cfg: { apiKey: 'KEY', visitorData: 'VISITOR', gl: 'US', hl: 'en' },
        },
      },
    ])

    const result = await resolveYoutube(5, pageUrl)
    expect(result.videoId).toBe(videoId)
    expect(result.title).toBe('Test Video')
    expect(result.context.apiKey).toBe('KEY')
    expect(result.choices.map((choice) => `${choice.mode}:${choice.height ?? ''}`)).toEqual([
      'merge:720',
      'audio:',
    ])
    // page 已提供 720p 合并对，不需要再请求备用客户端
    expect(executeScript).toHaveBeenCalledTimes(1)
  })

  it('uses any open YouTube tab as page bridge when task tab is unavailable', async () => {
    const freshUrl =
      'https://rr2---sn-b.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4&fresh=1'
    const task = baseTask({ audio: { ...baseTask().youtube!.audio!, url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4&old=1' } })
    task.tabId = undefined
    mocks.getTask.mockResolvedValue(task)
    tabsQuery.mockResolvedValue([{ id: 77, url: 'https://www.youtube.com/watch?v=zzzzzzzzzzz' }])
    executeScript.mockImplementation(async (options: { args: unknown[] }) => {
      if (options.args.length === 3) {
        return [
          {
            result: [
              {
                key: 'visionos',
                data: rawPlayer([audioFormat(freshUrl)]),
              },
            ],
          },
        ]
      }
      return [{ result: null }]
    })

    const result = await refreshYoutubeMedia({
      taskId: task.id,
      track: 'audio',
      tracks: [{ track: 'audio', url: task.youtube!.audio!.url }],
    })

    expect(result.url).toBe(freshUrl)
    expect(result.fromPage).toBe(false)
    expect(tabsQuery).toHaveBeenCalledWith({ url: ['https://*.youtube.com/*'] })
    const fallbackCall = executeScript.mock.calls.find(([options]) => options.args.length === 3)
    expect(fallbackCall?.[0]).toMatchObject({ target: { tabId: 77 }, world: 'MAIN' })
    expect(mocks.applyRefererRules).toHaveBeenCalledTimes(1)
    const [, referer, urls, userAgent, originUserAgents] = mocks.applyRefererRules.mock.calls[0]
    expect(referer).toBe('https://www.youtube.com/')
    expect(urls).toEqual([freshUrl])
    expect(userAgent).toBeUndefined()
    expect(originUserAgents['https://rr2---sn-b.googlevideo.com/']).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    )
  })

  it('clears old client UA when refresh falls back to the page url and keeps other track UA', async () => {
    const oldAudio =
      'https://rr1---sn-a.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4&old=1'
    const oldVideo =
      'https://rr3---sn-c.googlevideo.com/videoplayback?id=m&itag=136&mime=video%2Fmp4&old=1'
    const freshAudio =
      'https://rr4---sn-d.googlevideo.com/videoplayback?id=m&itag=140&mime=audio%2Fmp4&fresh=1'
    const task = baseTask({
      mode: 'merge',
      audio: {
        itag: 140,
        mime: 'audio/mp4',
        codecs: 'mp4a.40.2',
        audioTrackId: 'orig',
        url: oldAudio,
        userAgent: 'ANDROID-UA',
        client: 'visionos',
      },
      video: {
        itag: 136,
        mime: 'video/mp4',
        codecs: 'avc1.4d401f',
        url: oldVideo,
        userAgent: 'ANDROID-UA',
        client: 'visionos',
      },
    })
    task.tabId = 5
    mocks.getTask.mockResolvedValue(task)
    tabsGet.mockResolvedValue({ id: 5, url: pageUrl })
    executeScript.mockImplementation(async (options: { args: unknown[] }) => {
      if (options.args.length === 3) {
        // 备用客户端都没有可匹配的音频
        return [{ result: [{ key: 'visionos', data: rawPlayer([]) }] }]
      }
      return [
        {
          result: {
            playerResponse: rawPlayer([audioFormat(freshAudio)]),
            capturedUrls: [],
            cfg: {},
          },
        },
      ]
    })

    const result = await refreshYoutubeMedia({
      taskId: task.id,
      track: 'audio',
      tracks: [
        { track: 'video', url: oldVideo, userAgent: 'ANDROID-UA' },
        { track: 'audio', url: oldAudio, userAgent: 'ANDROID-UA' },
      ],
    })

    expect(result).toMatchObject({ url: freshAudio, fromPage: true })
    expect(result.userAgent).toBeUndefined()
    const [, , urls, userAgent, originUserAgents] = mocks.applyRefererRules.mock.calls[0]
    expect(urls).toEqual(expect.arrayContaining([freshAudio, oldVideo]))
    expect(urls).not.toContain(oldAudio)
    expect(userAgent).toBeUndefined()
    expect(originUserAgents['https://rr4---sn-d.googlevideo.com/']).toBeUndefined()
    expect(originUserAgents['https://rr3---sn-c.googlevideo.com/']).toBe('ANDROID-UA')
  })
})
