import type { DirectType } from './formats'

export type TaskType = 'm3u8' | DirectType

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
