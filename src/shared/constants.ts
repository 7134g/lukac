import type { Config } from './types'

export const STATUS = {
  Pending: 0,
  Running: 1,
  Completed: 2,
  Failed: 3,
  Paused: 4,
  Waiting: 5,
} as const

export const STATUS_TEXT: Record<number, string> = {
  0: '未开始',
  1: '下载中',
  2: '已完成',
  3: '失败',
  4: '已暂停',
  5: '等待中',
}

export const DEFAULT_CONFIG: Config = {
  maxConcurrentTasks: 3,
  maxSegmentWorkers: 5,
  defaultHeaders: {},
  captureEnabled: true,
  proxyEnabled: false,
  proxyUrl: '',
  saveDirName: '',
}

export const SAVE_DIR_HANDLE_KEY = 'saveDir'
export const LOG_RETENTION_DAYS = 30
export const MAX_CANDIDATES_PER_TAB = 50
export const MAX_LOG_ROWS = 2000
