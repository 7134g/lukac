import type { DirectType } from './formats'

export type TaskType = 'm3u8' | DirectType | 'youtube'

export type YoutubeMode = 'progressive' | 'merge' | 'audio'

export interface YoutubeContext {
  apiKey?: string
  visitorData?: string
  gl?: string
  hl?: string
  clientVersion?: string
}

export interface YoutubeFormatRef {
  itag: number
  mime: string
  codecs?: string
  url: string
  contentLength?: number
  height?: number
  width?: number
  bitrate?: number
  audioTrackId?: string
  isAutoDubbed?: boolean
  client?: string
  userAgent?: string
}

export interface YoutubeSource {
  videoId: string
  pageUrl: string
  title: string
  duration?: number
  mode: YoutubeMode
  height?: number
  video?: YoutubeFormatRef
  audio?: YoutubeFormatRef
  resolvedAt: number
  context?: YoutubeContext
}

export interface YoutubeChoice {
  id: string
  mode: YoutubeMode
  height?: number
  label: string
  estBytes?: number
  video?: YoutubeFormatRef
  audio?: YoutubeFormatRef
}

export interface YoutubeResolveResult {
  videoId: string
  title: string
  duration?: number
  choices: YoutubeChoice[]
  context: YoutubeContext
}

export type TaskStatus = 0 | 1 | 2 | 3 | 4 | 5

export interface Task {
  id: string
  name: string
  url: string
  type: TaskType
  header: Record<string, string>
  status: TaskStatus
  createdAt: number
  updatedAt: number
  tabId?: number
  pageUrl?: string
  done: number
  total: number
  percent: number
  speed?: number
  queuedAt?: number
  error?: string
  command?: string
  taskDir?: string
  outputName?: string
  youtube?: YoutubeSource
}

export interface Config {
  maxConcurrentTasks: number
  maxSegmentWorkers: number
  defaultHeaders: Record<string, string>
  captureEnabled: boolean
  proxyEnabled: boolean
  proxyUrl: string
  saveDirName: string
}

export interface Candidate {
  url: string
  type: TaskType
  headers: Record<string, string>
  size?: number
  contentType?: string
  createdAt: number
}

export type LogLevel = 'info' | 'warn' | 'error'

export interface LogEntry {
  id?: number
  ts: number
  level: LogLevel
  message: string
  taskId?: string
  synced?: boolean
}

export interface DirStatus {
  name: string
  permission: PermissionState | 'missing'
}

export interface ImportItem {
  name: string
  url: string
  type: TaskType
}
