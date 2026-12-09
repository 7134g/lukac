import type { Config, Task } from '../shared/types'
import { isOffscreenMessage } from '../shared/messaging'
import { deleteTaskFiles, ensureLogFlusher, flushLogsToFile, runTask } from './engine'

interface ActiveTask {
  controller: AbortController
}

const active = new Map<string, ActiveTask>()

async function handleMessage(msg: { type: string; [key: string]: unknown }): Promise<unknown> {
  switch (msg.type) {
    case 'ping':
      return 'pong'
    case 'startTask': {
      const task = msg.task as Task
      const config = msg.config as Config
      if (!task?.id) throw new Error('任务为空')
      if (active.has(task.id)) return { ignored: true }
      const controller = new AbortController()
      active.set(task.id, { controller })
      void runTask(task, config, controller.signal).finally(() => {
        active.delete(task.id)
      })
      return { started: true }
    }
    case 'cancelTask': {
      const taskId = String(msg.taskId || '')
      const item = active.get(taskId)
      if (item) item.controller.abort()
      return { cancelled: !!item }
    }
    case 'deleteFiles': {
      const task = msg.task as Task
      if (task) await deleteTaskFiles(task)
      return { ok: true }
    }
    case 'flushLogs':
      await flushLogsToFile()
      return { ok: true }
    default:
      throw new Error(`未知消息：${msg.type}`)
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!isOffscreenMessage(msg)) return
  handleMessage(msg)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((e) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }))
  return true
})

void ensureLogFlusher()
