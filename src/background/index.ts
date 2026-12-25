import { STATUS } from '../shared/constants'
import {
  deleteFinishedTaskRecords,
  deleteTaskRecord,
  getAllTasks,
  getLogs,
  getTask,
  getTasksByStatus,
  putTask,
} from '../shared/db'
import { getCandidates, getConfig, saveConfig } from '../shared/storage'
import {
  isBackgroundMessage,
  sendToOffscreen,
  type Envelope,
  type Result,
} from '../shared/messaging'
import { getDirStatus } from '../core/fs'
import { fetchText } from '../core/downloader'
import { isMasterPlaylist, maxBandwidthIndex, parseM3u8 } from '../core/m3u8'
import { makeTaskName, sanitizeName, uniqueName } from '../shared/naming'
import { sanitizeHeaders } from '../shared/headers'
import { logError, logInfo, logWarn, pruneLogs } from '../shared/logger'
import type { Candidate, Config, ImportItem, Task, TaskStatus, TaskType } from '../shared/types'
import { installCapture } from './capture'
import { applyProxy } from './proxy'
import { applyRefererRules, clearAllRefererRules, removeRefererRules } from './referer'
import { createYoutubeTask, refreshYoutubeMedia, resolveYoutube } from './youtube'

const queue: string[] = []
const running = new Set<string>()
let pumping = false
let bootPromise: Promise<void> | null = null
let offscreenPromise: Promise<void> | null = null
let lastQueuedAt = 0

interface SpeedSample {
  bytes: number
  ts: number
  speed: number
}

const speedSamples = new Map<string, SpeedSample>()

function nextQueuedAt(): number {
  lastQueuedAt = Math.max(Date.now(), lastQueuedAt + 1)
  return lastQueuedAt
}

function clearSpeed(task: Task): void {
  speedSamples.delete(task.id)
  task.speed = undefined
}

function broadcast(type: string, payload: Record<string, unknown> = {}): void {
  chrome.runtime.sendMessage({ type, ...payload }).catch(() => {})
}

async function ensureOffscreen(): Promise<void> {
  if (!offscreenPromise) {
    offscreenPromise = (async () => {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
      })
      if (!contexts.length) {
        await chrome.offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['BLOBS' as chrome.offscreen.Reason],
          justification: '下载、解密和合并视频',
        })
      }
    })().catch((e) => {
      offscreenPromise = null
      throw e
    })
  }
  await offscreenPromise
}

async function sendOffscreen(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
  await ensureOffscreen()
  let lastError: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await sendToOffscreen(type, payload)
    } catch (e) {
      lastError = e
      await new Promise((r) => setTimeout(r, 120))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

async function ensureBoot(): Promise<void> {
  if (!bootPromise) bootPromise = doBoot()
  return bootPromise
}

async function doBoot(): Promise<void> {
  installCapture()
  try {
    const config = await getConfig()
    await applyProxy(config.proxyEnabled, config.proxyUrl)
  } catch (e) {
    await logWarn(`应用代理设置失败：${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    await pruneLogs()
  } catch {
    // ignore
  }
  const waiting = await getTasksByStatus(STATUS.Waiting)
  const orphans = await getTasksByStatus(STATUS.Running)
  let minQueuedAt = Infinity
  for (const task of waiting) {
    if (typeof task.queuedAt === 'number') {
      minQueuedAt = Math.min(minQueuedAt, task.queuedAt)
      lastQueuedAt = Math.max(lastQueuedAt, task.queuedAt)
    }
  }
  const now = Date.now()
  if (orphans.length) await logInfo(`恢复 ${orphans.length} 个中断任务`)
  let orphanQueuedAt = Math.min(minQueuedAt, now) - orphans.length
  for (const task of orphans) {
    task.status = STATUS.Waiting
    task.queuedAt = orphanQueuedAt++
    clearSpeed(task)
    task.updatedAt = now
    await putTask(task)
    waiting.push(task)
  }
  lastQueuedAt = Math.max(lastQueuedAt, orphanQueuedAt - 1)
  waiting.sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0))
  for (const task of waiting) {
    if (!queue.includes(task.id)) queue.push(task.id)
  }
  if (waiting.length) {
    broadcast('tasksChanged')
    void pump()
  }
}

async function pump(): Promise<void> {
  if (pumping) return
  pumping = true
  try {
    while (queue.length) {
      const config = await getConfig()
      if (running.size >= config.maxConcurrentTasks) break
      const id = queue.shift()!
      if (running.has(id)) continue
      const task = await getTask(id)
      if (!task || task.status !== STATUS.Waiting) continue
      try {
        await startTask(task, config)
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        running.delete(id)
        task.status = STATUS.Failed
        task.error = message
        clearSpeed(task)
        task.updatedAt = Date.now()
        await putTask(task)
        broadcast('taskUpdated', { task })
        await logError(`启动失败：${message}`, task.id)
      }
    }
  } finally {
    pumping = false
  }
}

async function startTask(task: Task, config: Config): Promise<void> {
  task.status = STATUS.Running
  task.error = undefined
  task.command = undefined
  task.queuedAt = undefined
  clearSpeed(task)
  task.updatedAt = Date.now()
  await putTask(task)
  running.add(task.id)
  broadcast('taskUpdated', { task })
  await logInfo(`开始任务：${task.name}`, task.id)
  try {
    await sendOffscreen('startTask', { task, config })
  } catch (e) {
    running.delete(task.id)
    task.status = STATUS.Failed
    task.error = e instanceof Error ? e.message : String(e)
    task.updatedAt = Date.now()
    await putTask(task)
    broadcast('taskUpdated', { task })
    throw e
  }
}

function enqueue(id: string): void {
  if (!queue.includes(id) && !running.has(id)) queue.push(id)
  void pump()
}

async function enqueueIfStartable(id: string): Promise<Task | undefined> {
  const task = await getTask(id)
  if (!task) return undefined
  if (!new Set<number>([STATUS.Pending, STATUS.Paused, STATUS.Failed]).has(task.status)) return task
  task.status = STATUS.Waiting
  task.error = undefined
  task.command = undefined
  task.queuedAt = nextQueuedAt()
  clearSpeed(task)
  task.updatedAt = Date.now()
  await putTask(task)
  broadcast('taskUpdated', { task })
  enqueue(task.id)
  return task
}

async function resolveTaskName(
  title: string | undefined,
  type: TaskType,
  url: string,
  headers: Record<string, string>,
  used: Set<string>,
): Promise<string> {
  let resolution = ''
  if (type === 'm3u8') {
    try {
      const { text } = await fetchText(url, headers, AbortSignal.timeout(8000))
      const playlist = parseM3u8(text)
      if (isMasterPlaylist(playlist)) {
        const index = maxBandwidthIndex(playlist)
        if (index >= 0) resolution = playlist.masterPlaylist[index].resolution
      }
    } catch {
      // 名称解析失败不影响建任务
    }
  }
  return makeTaskName(title, resolution, used)
}

async function createTask(input: {
  name?: string
  url: string
  type: TaskType
  header: Record<string, string>
  tabId?: number
  pageUrl?: string
}): Promise<Task> {
  const tasks = await getAllTasks()
  const used = new Set(tasks.map((t) => t.name))
  const name = input.name
    ? uniqueName(sanitizeName(input.name), used)
    : await resolveTaskName(undefined, input.type, input.url, input.header, used)
  const now = Date.now()
  const task: Task = {
    id: crypto.randomUUID(),
    name,
    url: input.url,
    type: input.type,
    header: sanitizeHeaders(input.header),
    status: STATUS.Pending,
    createdAt: now,
    updatedAt: now,
    tabId: input.tabId,
    pageUrl: input.pageUrl,
    done: 0,
    total: 0,
    percent: 0,
  }
  await putTask(task)
  broadcast('taskUpdated', { task })
  await logInfo(`新建任务：${task.name}`, task.id)
  return task
}

async function addCandidateTask(payload: Record<string, unknown>): Promise<Task> {
  const tabId = Number(payload.tabId)
  const candidate = payload.candidate as Candidate
  if (!candidate?.url) throw new Error('候选为空')
  let title = ''
  let pageUrl = ''
  try {
    const tab = await chrome.tabs.get(tabId)
    title = tab.title || ''
    pageUrl = tab.url || ''
  } catch {
    // tab 可能已关闭
  }
  const tasks = await getAllTasks()
  const used = new Set(tasks.map((t) => t.name))
  const existing = tasks.find((t) => t.url === candidate.url)
  if (existing) return existing
  const name = await resolveTaskName(title, candidate.type, candidate.url, candidate.headers, used)
  const now = Date.now()
  const task: Task = {
    id: crypto.randomUUID(),
    name,
    url: candidate.url,
    type: candidate.type,
    header: sanitizeHeaders(candidate.headers),
    status: STATUS.Pending,
    createdAt: now,
    updatedAt: now,
    tabId,
    pageUrl,
    done: 0,
    total: 0,
    percent: 0,
  }
  await putTask(task)
  broadcast('taskUpdated', { task })
  await logInfo(`从页面添加任务：${task.name}`, task.id)
  return task
}

async function updateTask(payload: Record<string, unknown>): Promise<Task> {
  const id = String(payload.id || '')
  const task = await getTask(id)
  if (!task) throw new Error('任务不存在')
  if (task.status === STATUS.Running) throw new Error('运行中的任务不能编辑')
  if (task.type === 'youtube') throw new Error('YouTube 任务不能编辑')
  const name = String(payload.name ?? task.name)
  const url = String(payload.url ?? task.url)
  const type = (payload.taskType as TaskType | undefined) ?? task.type
  const header = (payload.header as Record<string, string> | undefined) ?? task.header
  if (!name.trim() || !url.trim()) throw new Error('名称和 URL 不能为空')
  const allTasks = await getAllTasks()
  const used = new Set(allTasks.filter((t) => t.id !== task.id).map((t) => t.name))
  task.name = uniqueName(sanitizeName(name), used)
  task.url = url.trim()
  task.type = type
  task.header = sanitizeHeaders(header)
  task.updatedAt = Date.now()
  await putTask(task)
  broadcast('taskUpdated', { task })
  return task
}

async function updateTitle(payload: Record<string, unknown>): Promise<Task> {
  const id = String(payload.id || '')
  const task = await getTask(id)
  if (!task) throw new Error('任务不存在')
  if (task.tabId == null) throw new Error('这个任务没有关联标签页')
  const tab = await chrome.tabs.get(task.tabId)
  if (!tab.title) throw new Error('标签页没有标题')
  const tasks = await getAllTasks()
  const used = new Set(tasks.filter((t) => t.id !== task.id).map((t) => t.name))
  task.name = uniqueName(sanitizeName(tab.title), used)
  task.updatedAt = Date.now()
  await putTask(task)
  broadcast('taskUpdated', { task })
  return task
}

async function deleteTask(payload: Record<string, unknown>): Promise<void> {
  const id = String(payload.id || '')
  const deleteFiles = Boolean(payload.deleteFiles)
  const task = await getTask(id)
  if (!task) return
  if (running.has(id)) {
    running.delete(id)
    try {
      await sendOffscreen('cancelTask', { taskId: id })
    } catch {
      // ignore
    }
  }
  const index = queue.indexOf(id)
  if (index >= 0) queue.splice(index, 1)
  speedSamples.delete(id)
  await deleteTaskRecord(id)
  void removeRefererRules(id)
  if (deleteFiles) {
    try {
      await sendOffscreen('deleteFiles', { task })
    } catch (e) {
      await logWarn(`删除文件失败：${e instanceof Error ? e.message : String(e)}`, id)
    }
  }
  broadcast('taskDeleted', { id })
  void pump()
}

async function clearFinished(): Promise<number> {
  const count = await deleteFinishedTaskRecords()
  broadcast('tasksChanged')
  return count
}

async function startAll(): Promise<number> {
  const tasks = await getAllTasks()
  let count = 0
  for (const task of tasks) {
    if (task.status === STATUS.Pending || task.status === STATUS.Paused) {
      task.status = STATUS.Waiting
      task.error = undefined
      task.command = undefined
      task.queuedAt = nextQueuedAt()
      clearSpeed(task)
      task.updatedAt = Date.now()
      await putTask(task)
      enqueue(task.id)
      count++
    }
  }
  broadcast('tasksChanged')
  return count
}

async function prioritizeTask(payload: Record<string, unknown>): Promise<Task> {
  const id = String(payload.id || '')
  const task = await getTask(id)
  if (!task) throw new Error('任务不存在')
  if (task.status !== STATUS.Waiting) throw new Error('只有等待中的任务可以优先')
  const index = queue.indexOf(id)
  if (index >= 0) queue.splice(index, 1)
  queue.unshift(id)
  const waiting = await getTasksByStatus(STATUS.Waiting)
  let min = Infinity
  for (const other of waiting) {
    if (other.id !== id && typeof other.queuedAt === 'number' && other.queuedAt < min) {
      min = other.queuedAt
    }
  }
  task.queuedAt = Number.isFinite(min) ? Math.floor(min) - 1 : nextQueuedAt()
  task.updatedAt = Date.now()
  await putTask(task)
  broadcast('taskUpdated', { task })
  void pump()
  return task
}

async function pauseTask(payload: Record<string, unknown>): Promise<void> {
  const id = String(payload.id || '')
  const task = await getTask(id)
  if (!task) return
  const index = queue.indexOf(id)
  if (index >= 0) queue.splice(index, 1)
  if (running.has(id)) {
    running.delete(id)
    try {
      await sendOffscreen('cancelTask', { taskId: id })
    } catch {
      // ignore
    }
  }
  task.status = STATUS.Paused
  task.queuedAt = undefined
  clearSpeed(task)
  task.updatedAt = Date.now()
  await putTask(task)
  broadcast('taskUpdated', { task })
  void removeRefererRules(id)
  void pump()
}

async function pauseAll(): Promise<void> {
  queue.length = 0
  const ids = [...running]
  running.clear()
  for (const id of ids) {
    try {
      await sendOffscreen('cancelTask', { taskId: id })
    } catch {
      // ignore
    }
    const task = await getTask(id)
    if (task) {
      task.status = STATUS.Paused
      clearSpeed(task)
      task.updatedAt = Date.now()
      await putTask(task)
      broadcast('taskUpdated', { task })
    }
    void removeRefererRules(id)
  }
  const waiting = await getTasksByStatus(STATUS.Waiting)
  for (const task of waiting) {
    task.status = STATUS.Pending
    task.queuedAt = undefined
    task.updatedAt = Date.now()
    await putTask(task)
  }
  if (waiting.length) broadcast('tasksChanged')
}

async function retryTask(payload: Record<string, unknown>): Promise<Task | undefined> {
  return enqueueIfStartable(String(payload.id || ''))
}

async function redownloadTask(payload: Record<string, unknown>): Promise<Task | undefined> {
  const id = String(payload.id || '')
  const task = await getTask(id)
  if (!task) return undefined
  if (task.status !== STATUS.Completed) throw new Error('只有已完成的任务可以重新下载')
  try {
    await sendOffscreen('deleteFiles', { task })
  } catch {
    // 文件可能已经不存在
  }
  task.status = STATUS.Pending
  task.done = 0
  task.total = 0
  task.percent = 0
  task.error = undefined
  task.command = undefined
  task.queuedAt = undefined
  clearSpeed(task)
  task.updatedAt = Date.now()
  await putTask(task)
  broadcast('taskUpdated', { task })
  return task
}

async function importTasks(payload: Record<string, unknown>): Promise<number> {
  const items = (payload.items as ImportItem[]) || []
  const tasks = await getAllTasks()
  const used = new Set(tasks.map((t) => t.name))
  const urls = new Set(tasks.map((t) => t.url))
  let count = 0
  for (const item of items) {
    const url = String(item.url || '').trim()
    if (!url || urls.has(url)) continue
    const type: TaskType = item.type || (url.split('?')[0].toLowerCase().endsWith('.mp4') ? 'mp4' : 'm3u8')
    const name = uniqueName(sanitizeName(item.name || 'video'), used)
    used.add(name)
    urls.add(url)
    const now = Date.now()
    const task: Task = {
      id: crypto.randomUUID(),
      name,
      url,
      type,
      header: {},
      status: STATUS.Pending,
      createdAt: now,
      updatedAt: now,
      done: 0,
      total: 0,
      percent: 0,
    }
    await putTask(task)
    count++
  }
  broadcast('tasksChanged')
  return count
}

async function updateSetConfig(payload: Record<string, unknown>): Promise<Config> {
  const patch = (payload.config as Partial<Config>) || {}
  if (patch.maxConcurrentTasks !== undefined) {
    const n = Number(patch.maxConcurrentTasks)
    if (!Number.isFinite(n) || n < 1) throw new Error('最大并行任务数必须大于 0')
    patch.maxConcurrentTasks = Math.floor(n)
  }
  if (patch.maxSegmentWorkers !== undefined) {
    const n = Number(patch.maxSegmentWorkers)
    if (!Number.isFinite(n) || n < 1) throw new Error('每域名分片并发必须大于 0')
    patch.maxSegmentWorkers = Math.floor(n)
  }
  if (patch.proxyEnabled !== undefined || patch.proxyUrl !== undefined) {
    const current = await getConfig()
    await applyProxy(Boolean(patch.proxyEnabled ?? current.proxyEnabled), String(patch.proxyUrl ?? current.proxyUrl ?? ''))
  }
  const config = await saveConfig(patch)
  broadcast('configChanged', { config })
  void pump()
  return config
}

async function resumeAuthPaused(): Promise<number> {
  const tasks = await getAllTasks()
  let count = 0
  for (const task of tasks) {
    if (task.status === STATUS.Paused && (task.error || '').includes('保存目录')) {
      task.status = STATUS.Waiting
      task.error = undefined
      task.queuedAt = nextQueuedAt()
      clearSpeed(task)
      task.updatedAt = Date.now()
      await putTask(task)
      enqueue(task.id)
      count++
    }
  }
  broadcast('tasksChanged')
  return count
}

async function handleMessage(msg: Envelope): Promise<unknown> {
  await ensureBoot()
  switch (msg.type) {
    case 'ping':
      return 'pong'
    case 'getCandidates':
      return getCandidates(Number(msg.tabId))
    case 'addCandidateTask':
      return addCandidateTask(msg)
    case 'getTasks':
      return getAllTasks()
    case 'getTask':
      return getTask(String(msg.id || ''))
    case 'createTask': {
      const payload = (msg.payload || {}) as {
        name?: string
        url?: string
        type?: TaskType
        header?: Record<string, string>
        pageUrl?: string
      }
      if (!payload.url?.trim()) throw new Error('URL 不能为空')
      if (payload.type === 'youtube') throw new Error('YouTube 任务请通过解析当前视频添加')
      return createTask({
        name: payload.name,
        url: payload.url.trim(),
        type: payload.type || (payload.url.toLowerCase().includes('.mp4') ? 'mp4' : 'm3u8'),
        header: payload.header || {},
        pageUrl: payload.pageUrl,
      })
    }
    case 'resolveYoutube':
      return resolveYoutube(
        Number(msg.tabId),
        typeof msg.pageUrl === 'string' ? msg.pageUrl : undefined,
      )
    case 'createYoutubeTask':
      return createYoutubeTask(msg)
    case 'refreshYoutubeMedia':
      return refreshYoutubeMedia(msg)
    case 'updateTask':
      return updateTask(msg)
    case 'startTask':
      return enqueueIfStartable(String(msg.id || ''))
    case 'prioritizeTask':
      return prioritizeTask(msg)
    case 'startAll':
      return startAll()
    case 'pauseTask':
      return pauseTask(msg)
    case 'pauseAll':
      return pauseAll()
    case 'retryTask':
      return retryTask(msg)
    case 'deleteTask':
      return deleteTask(msg)
    case 'clearFinished':
      return clearFinished()
    case 'updateTitle':
      return updateTitle(msg)
    case 'redownload':
      return redownloadTask(msg)
    case 'importTasks':
      return importTasks(msg)
    case 'getConfig':
      return getConfig()
    case 'setConfig':
      return updateSetConfig(msg)
    case 'getLogs':
      return getLogs({
        date: msg.date as string | undefined,
        level: msg.level as string | undefined,
        taskId: msg.taskId as string | undefined,
      })
    case 'getDirStatus':
      return getDirStatus()
    case 'resumeAuthPaused':
      return resumeAuthPaused()
    case 'setRefererRules':
      return applyRefererRules(
        String(msg.taskId || ''),
        msg.referer as string | undefined,
        (msg.urls as string[]) || [],
        msg.userAgent as string | undefined,
        msg.originUserAgents as Record<string, string | undefined> | undefined,
      )
    case 'clearRefererRules':
      return removeRefererRules(String(msg.taskId || ''))
    case 'flushLogs':
      await sendOffscreen('flushLogs')
      return true
    case 'taskProgress': {
      const id = String(msg.taskId || '')
      const task = await getTask(id)
      if (!task || task.status !== STATUS.Running) return null
      task.done = Number(msg.done) || 0
      task.total = Number(msg.total) || 0
      task.percent = Number(msg.percent) || 0
      const now = Date.now()
      if (msg.bytes !== undefined) {
        const bytes = Math.max(0, Number(msg.bytes) || 0)
        const prev = speedSamples.get(id)
        if (prev && now > prev.ts && bytes >= prev.bytes) {
          const instant = ((bytes - prev.bytes) * 1000) / (now - prev.ts)
          prev.speed = prev.speed > 0 ? prev.speed * 0.6 + instant * 0.4 : instant
          prev.bytes = bytes
          prev.ts = now
          task.speed = Math.round(prev.speed)
        } else {
          speedSamples.set(id, { bytes, ts: now, speed: 0 })
        }
      }
      task.updatedAt = now
      await putTask(task)
      broadcast('taskUpdated', { task })
      return null
    }
    case 'taskStatus': {
      const id = String(msg.taskId || '')
      const task = await getTask(id)
      if (!task) return null
      const status = Number(msg.status) as TaskStatus
      task.status = status
      task.updatedAt = Date.now()
      if (status !== STATUS.Running) clearSpeed(task)
      if (msg.error !== undefined) task.error = String(msg.error)
      if (msg.command !== undefined) task.command = String(msg.command)
      if (msg.taskDir !== undefined) task.taskDir = String(msg.taskDir)
      if (msg.outputName !== undefined) task.outputName = String(msg.outputName)
      if (status === STATUS.Completed) task.percent = 100
      await putTask(task)
      running.delete(id)
      if (status !== STATUS.Running) void removeRefererRules(id)
      broadcast('taskUpdated', { task })
      if (status === STATUS.Completed) {
        await logInfo(`任务完成：${task.name}`, task.id)
      } else if (status === STATUS.Failed) {
        await logError(`任务失败：${task.error || task.name}`, task.id)
      } else if (status === STATUS.Paused) {
        await logWarn(`任务暂停：${task.error || task.name}`, task.id)
      }
      void pump()
      return null
    }
    default:
      throw new Error(`未知消息：${msg.type}`)
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!isBackgroundMessage(msg)) return
  handleMessage(msg)
    .then((data) => sendResponse({ ok: true, data } as Result))
    .catch((e) => {
      sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) } as Result)
    })
  return true
})

chrome.runtime.onInstalled.addListener(() => {
  void clearAllRefererRules()
  void ensureBoot()
})
chrome.runtime.onStartup.addListener(() => {
  void clearAllRefererRules()
  void ensureBoot()
})

void ensureBoot()
