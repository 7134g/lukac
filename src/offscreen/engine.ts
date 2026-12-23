import { STATUS, LOG_RETENTION_DAYS } from '../shared/constants'
import { getUnsyncedLogs, markLogsSynced, todayString } from '../shared/db'
import { mergeHeaders, sanitizeHeaders } from '../shared/headers'
import { logError, logInfo, logWarn } from '../shared/logger'
import { DIRECT_FORMATS } from '../shared/formats'
import { padIndex, sanitizeName, segmentExtension } from '../shared/naming'
import type { Config, LogEntry, Task } from '../shared/types'
import {
  appendFileBytes,
  deleteEntry,
  ensureSaveDir,
  fileExists,
  getLogsDirectory,
  getOrCreateDirectory,
  getSaveDirHandle,
  readFileBytes,
  writeFileBytes,
} from '../core/fs'
import {
  fetchBytes,
  fetchText,
  fetchWithHeaders as fetchRemote,
  retry,
  runByDomain,
} from '../core/downloader'
import { decryptAes128, parseIv } from '../core/crypto'
import {
  isMasterPlaylist,
  maxBandwidthIndex,
  parseM3u8,
  resolveUrl,
  type M3u8,
  type M3u8Key,
  type M3u8Segment,
} from '../core/m3u8'
import { probeTs } from '../core/tsProbe'
import { TsMuxer } from '../core/mux'
import { buildConcatList, buildFfmpegCommand, buildLocalPlaylist } from '../core/command'
import { SaveDirMissingError, SaveDirPermissionError } from '../core/fs'
import { clearRefererRules, getReferer, getUserAgent, setRefererRules } from '../core/referer'

export class MergeError extends Error {
  command: string
  taskDir: string
  outputName: string

  constructor(reason: string, command: string, taskDir: string, outputName: string) {
    super(reason)
    this.name = 'MergeError'
    this.command = command
    this.taskDir = taskDir
    this.outputName = outputName
  }
}

function sendStatus(taskId: string, status: number, extra: Record<string, unknown> = {}): void {
  chrome.runtime
    .sendMessage({ target: 'background', type: 'taskStatus', taskId, status, ...extra })
    .catch(() => {})
}

function sendProgress(taskId: string, done: number, total: number, percent?: number, bytes?: number): void {
  const value = percent ?? (total > 0 ? Math.min(100, Math.round((done / total) * 1000) / 10) : 0)
  chrome.runtime
    .sendMessage({ target: 'background', type: 'taskProgress', taskId, done, total, percent: value, bytes })
    .catch(() => {})
}

function makeProgress(taskId: string): (done: number, total: number, bytes?: number) => void {
  let last = 0
  return (done, total, bytes) => {
    const now = Date.now()
    if (now - last < 300 && (total <= 0 || done < total)) return
    last = now
    sendProgress(taskId, done, total, total > 0 ? Math.min(100, (done / total) * 100) : 0, bytes)
  }
}

function outputNameFor(name: string, audioOnly = false): string {
  return `${sanitizeName(name)}${audioOnly ? '.m4a' : '.mp4'}`
}

async function downloadMp4(
  task: Task,
  saveDir: FileSystemDirectoryHandle,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ outputName: string; done: number; total: number }> {
  const outputName = `${sanitizeName(task.name)}.${task.type}`
  const fileHandle = await saveDir.getFileHandle(outputName, { create: true })
  let existing = (await fileHandle.getFile()).size
  const res = await fetchRemote(task.url, headers, { signal, rangeStart: existing })
  if (res.status === 416 && existing > 0) {
    return { outputName, done: existing, total: existing }
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)

  let total = 0
  if (res.status === 206) {
    const range = res.headers.get('content-range') || ''
    const match = /\/(\d+)\s*$/.exec(range)
    total = match ? Number(match[1]) : existing + Number(res.headers.get('content-length') || 0)
  } else {
    existing = 0
    total = Number(res.headers.get('content-length') || 0)
  }

  const writable = await fileHandle.createWritable({ keepExistingData: existing > 0 })
  if (existing === 0) await writable.truncate(0)
  else await writable.seek(existing)

  let done = existing
  const progress = makeProgress(task.id)
  try {
    const reader = res.body?.getReader()
    if (!reader) throw new Error('响应没有 body')
    while (true) {
      const { done: finished, value } = await reader.read()
      if (finished) break
      if (value) {
        await writable.write(value as unknown as FileSystemWriteChunkType)
        done += value.length
        progress(done, total, done)
      }
    }
  } finally {
    await writable.close().catch(() => {})
  }
  if (total <= 0) total = done
  progress(done, total, done)
  return { outputName, done, total }
}

interface SegmentPlan {
  seg: M3u8Segment
  url: string
  name: string
  index: number
  key?: M3u8Key
}

async function loadKeys(
  playlist: M3u8,
  baseUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Map<number, Uint8Array>> {
  const keys = new Map<number, Uint8Array>()
  for (const [indexText, key] of Object.entries(playlist.keys)) {
    const index = Number(indexText)
    if (!key.method || key.method === 'NONE') continue
    if (key.method !== 'AES-128') {
      throw new Error(`不支持的加密方式：${key.method}`)
    }
    if (!key.uri) throw new Error('AES-128 缺少 key URI')
    const data = await fetchBytes(resolveUrl(key.uri, baseUrl), headers, signal)
    if (data.length !== 16) throw new Error(`AES key 长度不是 16 字节（${data.length}）`)
    keys.set(index, data)
  }
  return keys
}

async function downloadInit(
  playlist: M3u8,
  taskDir: FileSystemDirectoryHandle,
  baseUrl: string,
  headers: Record<string, string>,
  keys: Map<number, Uint8Array>,
  signal: AbortSignal,
): Promise<void> {
  if (!playlist.initSegment) return
  if (await fileExists(taskDir, 'init.mp4.ok')) return
  const raw = await fetchBytes(resolveUrl(playlist.initSegment.uri, baseUrl), headers, signal)
  let data = raw
  const key = playlist.keys[playlist.initSegment.keyIndex]
  if (key?.method === 'AES-128') {
    const keyData = keys.get(playlist.initSegment.keyIndex)
    if (!keyData) throw new Error('缺少 init 分片的密钥')
    data = await decryptAes128(raw, keyData, parseIv(key.iv, playlist.mediaSequence))
  }
  await writeFileBytes(taskDir, 'init.mp4', data)
  await writeFileBytes(taskDir, 'init.mp4.ok', new Uint8Array([1]))
}

async function concatFiles(
  saveDir: FileSystemDirectoryHandle,
  taskDir: FileSystemDirectoryHandle,
  outputName: string,
  names: string[],
): Promise<void> {
  const out = await saveDir.getFileHandle(outputName, { create: true })
  const writable = await out.createWritable()
  try {
    for (const name of names) {
      const data = await readFileBytes(taskDir, name)
      await writable.write(data as unknown as FileSystemWriteChunkType)
    }
  } catch (e) {
    await writable.close().catch(() => {})
    await deleteEntry(saveDir, outputName, false)
    throw e
  }
  await writable.close()
}

function isAbort(e: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (e as DOMException)?.name === 'AbortError'
}

async function prepareFailureArtifacts(
  task: Task,
  saveDirName: string,
  taskDir: FileSystemDirectoryHandle,
  segmentNames: string[],
  hasInit: boolean,
  audioOnly: boolean,
  reason: string,
): Promise<MergeError> {
  if (hasInit) {
    await writeFileBytes(taskDir, 'local.m3u8', buildLocalPlaylist(segmentNames))
  } else {
    await writeFileBytes(taskDir, 'segments.txt', buildConcatList(segmentNames))
  }
  const outputName = outputNameFor(task.name, audioOnly)
  const command = buildFfmpegCommand({
    taskDir: saveDirName,
    outputName,
    hasInit,
    needAdts: !hasInit,
  })
  return new MergeError(
    `${reason}。分片和命令已保留，可在任务文件夹里手动执行 ffmpeg`,
    command,
    saveDirName,
    outputName,
  )
}

async function downloadM3u8(
  task: Task,
  saveDir: FileSystemDirectoryHandle,
  headers: Record<string, string>,
  config: Config,
  signal: AbortSignal,
  referer?: string,
): Promise<{ outputName: string; done: number; total: number }> {
  const { text, finalUrl } = await fetchText(task.url, headers, signal)
  let playlist = parseM3u8(text)
  let baseUrl = finalUrl

  if (isMasterPlaylist(playlist)) {
    const index = maxBandwidthIndex(playlist)
    if (index < 0) throw new Error('没有可用的码率')
    const mediaUrl = resolveUrl(playlist.masterPlaylist[index].uri, baseUrl)
    try {
      await setRefererRules(task.id, referer, [task.url, mediaUrl], getUserAgent(headers))
    } catch (e) {
      await logWarn(
        `设置 Referer 规则失败：${e instanceof Error ? e.message : String(e)}`,
        task.id,
      )
    }
    const media = await fetchText(mediaUrl, headers, signal)
    playlist = parseM3u8(media.text)
    baseUrl = media.finalUrl
  }

  if (!playlist.segments.length) throw new Error('播放列表没有分片')

  const taskDirName = sanitizeName(task.name)
  const taskDir = await getOrCreateDirectory(saveDir, taskDirName)

  const plans: SegmentPlan[] = playlist.segments.map((seg, index) => {
    const url = resolveUrl(seg.uri, baseUrl)
    return {
      seg,
      url,
      index,
      name: `${padIndex(index)}${segmentExtension(url)}`,
      key: playlist.keys[seg.keyIndex],
    }
  })

  const refererUrls = [task.url, ...plans.map((plan) => plan.url)]
  for (const key of Object.values(playlist.keys)) {
    if (key.uri) refererUrls.push(resolveUrl(key.uri, baseUrl))
  }
  if (playlist.initSegment) refererUrls.push(resolveUrl(playlist.initSegment.uri, baseUrl))
  try {
    await setRefererRules(task.id, referer, refererUrls, getUserAgent(headers))
  } catch (e) {
    await logWarn(
      `设置 Referer 规则失败：${e instanceof Error ? e.message : String(e)}`,
      task.id,
    )
  }

  const keys = await loadKeys(playlist, baseUrl, headers, signal)
  await downloadInit(playlist, taskDir, baseUrl, headers, keys, signal)

  const total = plans.length
  let done = 0
  for (const plan of plans) {
    if (await fileExists(taskDir, `${plan.name}.ok`)) done++
  }
  const progress = makeProgress(task.id)
  // shortcut: 重试时失败尝试已读的字节不扣回，速度可能略偏高，需要精确统计时按尝试记账
  let bytesDone = 0
  progress(done, total, bytesDone)

  await runByDomain(plans, config.maxSegmentWorkers, (p) => p.url, async (plan) => {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    if (await fileExists(taskDir, `${plan.name}.ok`)) return
    await retry(
      3,
      async () => {
        const raw = await fetchBytes(plan.url, headers, signal, undefined, (count) => {
          bytesDone += count
          progress(done, total, bytesDone)
        })
        let data = raw
        if (plan.key?.method === 'AES-128') {
          const keyData = keys.get(plan.seg.keyIndex)
          if (!keyData) throw new Error('缺少分片密钥')
          const iv = parseIv(plan.key.iv, playlist.mediaSequence + plan.index)
          data = await decryptAes128(raw, keyData, iv)
        }
        await writeFileBytes(taskDir, plan.name, data)
        await writeFileBytes(taskDir, `${plan.name}.ok`, new Uint8Array([1]))
      },
      (e, attempt) => {
        void logWarn(
          `分片 ${plan.index + 1}/${total} 第 ${attempt + 1} 次失败：${e instanceof Error ? e.message : String(e)}`,
          task.id,
        )
      },
    )
    done++
    progress(done, total, bytesDone)
  })

  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')

  const segmentNames = plans.map((p) => p.name)
  const hasInit = !!playlist.initSegment
  const allAudioExt = plans.every((p) => ['.m4a', '.aac'].includes(segmentExtension(p.url)))

  try {
    if (hasInit) {
      if (plans.some((p) => segmentExtension(p.url) === '.ts')) {
        throw new Error('初始化分片和 TS 分片混用，无法自动合并')
      }
      const outputName = outputNameFor(task.name, allAudioExt)
      await concatFiles(saveDir, taskDir, outputName, ['init.mp4', ...segmentNames])
      await deleteEntry(saveDir, taskDirName)
      await logInfo(`合并完成：${outputName}`, task.id)
      return { outputName, done: total, total }
    }

    const firstBytes = await readFileBytes(taskDir, plans[0].name)
    const codec = probeTs(firstBytes)
    if (codec && !codec.supported) {
      throw await prepareFailureArtifacts(
        task,
        taskDirName,
        taskDir,
        segmentNames,
        false,
        allAudioExt || !codec.hasVideo,
        codec.reason || '不支持的编码',
      )
    }
    const audioOnly = allAudioExt || (codec ? !codec.hasVideo && codec.audioCodecs.length > 0 : false)
    const outputName = outputNameFor(task.name, audioOnly)
    const out = await saveDir.getFileHandle(outputName, { create: true })
    const writable = await out.createWritable()
    const muxer = new TsMuxer()
    let hasMedia = false
    try {
      for (const plan of plans) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
        const data = await readFileBytes(taskDir, plan.name)
        muxer.push(data)
        const output = muxer.flush()
        hasMedia = hasMedia || output.hasMedia
        for (const chunk of output.chunks) {
          await writable.write(chunk as unknown as FileSystemWriteChunkType)
        }
      }
    } catch (e) {
      await writable.close().catch(() => {})
      await deleteEntry(saveDir, outputName, false)
      if (isAbort(e, signal)) throw e
      throw await prepareFailureArtifacts(
        task,
        taskDirName,
        taskDir,
        segmentNames,
        false,
        audioOnly,
        e instanceof Error ? e.message : '重封装失败',
      )
    }
    await writable.close()
    if (!hasMedia) {
      await deleteEntry(saveDir, outputName, false)
      throw await prepareFailureArtifacts(
        task,
        taskDirName,
        taskDir,
        segmentNames,
        false,
        audioOnly,
        '没有可用的音视频轨道',
      )
    }
    await deleteEntry(saveDir, taskDirName)
    await logInfo(`重封装完成：${outputName}`, task.id)
    return { outputName, done: total, total }
  } catch (e) {
    if (e instanceof MergeError) throw e
    if (isAbort(e, signal)) throw e
    if (e instanceof SaveDirPermissionError || e instanceof SaveDirMissingError) throw e
    throw await prepareFailureArtifacts(
      task,
      taskDirName,
      taskDir,
      segmentNames,
      hasInit,
      allAudioExt,
      e instanceof Error ? e.message : '合并失败',
    )
  }
}

export async function runTask(task: Task, config: Config, signal: AbortSignal): Promise<void> {
  const referer = getReferer(sanitizeHeaders(mergeHeaders(config.defaultHeaders, task.header)))
  try {
    const saveDir = await ensureSaveDir()
    const headers = sanitizeHeaders(mergeHeaders(config.defaultHeaders, task.header))
    await logInfo(`开始下载：${task.url}`, task.id)
    try {
      await setRefererRules(task.id, referer, [task.url], getUserAgent(headers))
    } catch (e) {
      await logWarn(
        `设置 Referer 规则失败：${e instanceof Error ? e.message : String(e)}`,
        task.id,
      )
    }
    if (task.type !== 'm3u8') {
      const result = await downloadMp4(task, saveDir, headers, signal)
      sendProgress(task.id, result.done, result.total, 100)
      sendStatus(task.id, STATUS.Completed, { outputName: result.outputName })
    } else {
      const result = await downloadM3u8(task, saveDir, headers, config, signal, referer)
      sendProgress(task.id, result.done, result.total, 100)
      sendStatus(task.id, STATUS.Completed, { outputName: result.outputName })
    }
  } catch (e) {
    if (isAbort(e, signal)) {
      sendStatus(task.id, STATUS.Paused)
      return
    }
    if (e instanceof SaveDirMissingError || e instanceof SaveDirPermissionError) {
      await logWarn(e.message, task.id)
      sendStatus(task.id, STATUS.Paused, { error: e.message })
      return
    }
    if (e instanceof MergeError) {
      await logError(`${e.message}；命令：${e.command}`, task.id)
      sendStatus(task.id, STATUS.Failed, {
        error: e.message,
        command: e.command,
        taskDir: e.taskDir,
        outputName: e.outputName,
      })
      return
    }
    const message = e instanceof Error ? e.message : String(e)
    await logError(`下载失败：${message}`, task.id)
    sendStatus(task.id, STATUS.Failed, { error: message })
  } finally {
    await clearRefererRules(task.id)
  }
}

export async function deleteTaskFiles(task: Task): Promise<void> {
  const saveDir = await getSaveDirHandle()
  if (!saveDir) return
  if (typeof saveDir.queryPermission === 'function') {
    try {
      const permission = await saveDir.queryPermission({ mode: 'readwrite' })
      if (permission !== 'granted') return
    } catch {
      return
    }
  }
  const base = sanitizeName(task.name)
  for (const format of DIRECT_FORMATS) {
    await deleteEntry(saveDir, `${base}.${format.type}`, false)
  }
  await deleteEntry(saveDir, `${base}.m4a`, false)
  await deleteEntry(saveDir, `${base}.ts`, false)
  await deleteEntry(saveDir, base, true)
}

let flushingLogs = false

async function pruneLogFiles(logsDir: FileSystemDirectoryHandle): Promise<void> {
  const before = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000
  for await (const [name, handle] of logsDir.entries()) {
    if (handle.kind !== 'file') continue
    const match = /^(\d{4})-(\d{2})-(\d{2})\.log$/.exec(name)
    if (!match) continue
    const time = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime()
    if (time < before) {
      await logsDir.removeEntry(name).catch(() => {})
    }
  }
}

export async function flushLogsToFile(): Promise<void> {
  if (flushingLogs) return
  flushingLogs = true
  try {
    const saveDir = await getSaveDirHandle()
    if (!saveDir) return
    if (typeof saveDir.queryPermission === 'function') {
      let permission: PermissionState
      try {
        permission = await saveDir.queryPermission({ mode: 'readwrite' })
      } catch {
        return
      }
      if (permission !== 'granted') return
    }
    const logsDir = await getLogsDirectory(saveDir)
    const entries = await getUnsyncedLogs(300)
    if (entries.length) {
      const groups = new Map<string, LogEntry[]>()
      for (const entry of entries) {
        const date = todayString(entry.ts)
        const list = groups.get(date) || []
        list.push(entry)
        groups.set(date, list)
      }
      for (const [date, list] of groups) {
        const text =
          list
            .map((e) =>
              JSON.stringify({ ts: e.ts, level: e.level, message: e.message, taskId: e.taskId }),
            )
            .join('\n') + '\n'
        await appendFileBytes(logsDir, `${date}.log`, text)
      }
      await markLogsSynced(entries)
    }
    await pruneLogFiles(logsDir)
  } catch (e) {
    console.warn('刷新日志文件失败', e)
  } finally {
    flushingLogs = false
  }
}

export async function ensureLogFlusher(): Promise<void> {
  void flushLogsToFile()
  window.setInterval(() => void flushLogsToFile(), 3000)
}
