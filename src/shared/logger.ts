import { addLog, deleteOldLogs } from './db'
import { LOG_RETENTION_DAYS } from './constants'
import type { LogLevel } from './types'

export async function writeLog(level: LogLevel, message: string, taskId?: string): Promise<void> {
  try {
    await addLog({ ts: Date.now(), level, message, taskId })
  } catch (e) {
    console.warn('写日志失败', e)
  }
}

export const logInfo = (message: string, taskId?: string) => writeLog('info', message, taskId)
export const logWarn = (message: string, taskId?: string) => writeLog('warn', message, taskId)
export const logError = (message: string, taskId?: string) => writeLog('error', message, taskId)

export async function pruneLogs(): Promise<void> {
  const before = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000
  try {
    await deleteOldLogs(before)
  } catch (e) {
    console.warn('清理旧日志失败', e)
  }
}
