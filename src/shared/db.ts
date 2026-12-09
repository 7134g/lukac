import type { LogEntry, Task, TaskStatus } from './types'

const DB_NAME = 'luka-extension'
const DB_VERSION = 1

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('tasks')) {
        const store = db.createObjectStore('tasks', { keyPath: 'id' })
        store.createIndex('status', 'status')
      }
      if (!db.objectStoreNames.contains('logs')) {
        const store = db.createObjectStore('logs', { keyPath: 'id', autoIncrement: true })
        store.createIndex('ts', 'ts')
        store.createIndex('taskId', 'taskId')
      }
      if (!db.objectStoreNames.contains('handles')) {
        db.createObjectStore('handles', { keyPath: 'name' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  return dbPromise
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

export async function putTask(task: Task): Promise<void> {
  const db = await openDb()
  const tx = db.transaction('tasks', 'readwrite')
  tx.objectStore('tasks').put(task)
  await txDone(tx)
}

export async function getTask(id: string): Promise<Task | undefined> {
  const db = await openDb()
  const tx = db.transaction('tasks', 'readonly')
  return requestToPromise(tx.objectStore('tasks').get(id) as IDBRequest<Task | undefined>)
}

export async function getAllTasks(): Promise<Task[]> {
  const db = await openDb()
  const tx = db.transaction('tasks', 'readonly')
  const tasks = await requestToPromise(tx.objectStore('tasks').getAll() as IDBRequest<Task[]>)
  return tasks.sort((a, b) => b.createdAt - a.createdAt)
}

export async function getTasksByStatus(status: TaskStatus): Promise<Task[]> {
  const db = await openDb()
  const tx = db.transaction('tasks', 'readonly')
  const tasks = await requestToPromise(
    tx.objectStore('tasks').index('status').getAll(status) as IDBRequest<Task[]>,
  )
  return tasks.sort((a, b) => a.createdAt - b.createdAt)
}

export async function deleteTaskRecord(id: string): Promise<void> {
  const db = await openDb()
  const tx = db.transaction('tasks', 'readwrite')
  tx.objectStore('tasks').delete(id)
  await txDone(tx)
}

export async function deleteFinishedTaskRecords(): Promise<number> {
  const db = await openDb()
  const readTx = db.transaction('tasks', 'readonly')
  const all = await requestToPromise(
    readTx.objectStore('tasks').getAll() as IDBRequest<Task[]>,
  )
  const ids = all.filter((task) => task.status === 2 || task.status === 3).map((task) => task.id)
  if (!ids.length) return 0
  const writeTx = db.transaction('tasks', 'readwrite')
  const store = writeTx.objectStore('tasks')
  for (const id of ids) store.delete(id)
  await txDone(writeTx)
  return ids.length
}

export async function addLog(entry: LogEntry): Promise<number> {
  const db = await openDb()
  const tx = db.transaction('logs', 'readwrite')
  const req = tx.objectStore('logs').add(entry)
  const id = await requestToPromise(req as IDBRequest<number>)
  await txDone(tx)
  return id
}

export interface LogQuery {
  date?: string
  level?: string
  taskId?: string
  limit?: number
}

function dayRange(date: string): { start: number; end: number } {
  const [y, m, d] = date.split('-').map(Number)
  const start = new Date(y, m - 1, d).getTime()
  const end = new Date(y, m - 1, d + 1).getTime()
  return { start, end }
}

export function todayString(ts = Date.now()): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export async function getLogs(query: LogQuery): Promise<LogEntry[]> {
  const db = await openDb()
  const tx = db.transaction('logs', 'readonly')
  const store = tx.objectStore('logs')
  const date = query.date || todayString()
  const { start, end } = dayRange(date)
  const rows = await requestToPromise(
    store.index('ts').getAll(IDBKeyRange.bound(start, end, false, true)) as IDBRequest<LogEntry[]>,
  )
  let result = rows
  if (query.level) result = result.filter((r) => r.level === query.level)
  if (query.taskId) result = result.filter((r) => r.taskId === query.taskId)
  result.sort((a, b) => b.ts - a.ts)
  const limit = query.limit ?? 2000
  return result.slice(0, limit)
}

export async function getUnsyncedLogs(limit = 500): Promise<LogEntry[]> {
  const db = await openDb()
  const tx = db.transaction('logs', 'readonly')
  const rows = await requestToPromise(tx.objectStore('logs').getAll() as IDBRequest<LogEntry[]>)
  return rows.filter((r) => !r.synced).sort((a, b) => (a.id || 0) - (b.id || 0)).slice(0, limit)
}

export async function markLogsSynced(entries: LogEntry[]): Promise<void> {
  if (!entries.length) return
  const db = await openDb()
  const tx = db.transaction('logs', 'readwrite')
  const store = tx.objectStore('logs')
  for (const entry of entries) {
    if (entry.id !== undefined) store.put({ ...entry, synced: true })
  }
  await txDone(tx)
}

export async function deleteOldLogs(beforeTs: number): Promise<void> {
  const db = await openDb()
  const readTx = db.transaction('logs', 'readonly')
  const keys = await requestToPromise(
    readTx.objectStore('logs').index('ts').getAllKeys(IDBKeyRange.upperBound(beforeTs, true)),
  )
  if (!keys.length) return
  const writeTx = db.transaction('logs', 'readwrite')
  const store = writeTx.objectStore('logs')
  for (const key of keys) store.delete(key)
  await txDone(writeTx)
}

export async function setHandle(name: string, handle: FileSystemDirectoryHandle): Promise<void> {
  const db = await openDb()
  const tx = db.transaction('handles', 'readwrite')
  tx.objectStore('handles').put({ name, handle })
  await txDone(tx)
}

export async function getStoredHandle(name: string): Promise<FileSystemDirectoryHandle | undefined> {
  const db = await openDb()
  const tx = db.transaction('handles', 'readonly')
  const row = await requestToPromise(
    tx.objectStore('handles').get(name) as IDBRequest<{ name: string; handle: FileSystemDirectoryHandle } | undefined>,
  )
  return row?.handle
}
