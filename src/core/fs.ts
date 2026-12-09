import { getStoredHandle, setHandle } from '../shared/db'
import { SAVE_DIR_HANDLE_KEY } from '../shared/constants'
import type { DirStatus } from '../shared/types'

export class SaveDirMissingError extends Error {
  constructor() {
    super('还没有选择保存目录')
    this.name = 'SaveDirMissingError'
  }
}

export class SaveDirPermissionError extends Error {
  constructor() {
    super('保存目录需要重新授权')
    this.name = 'SaveDirPermissionError'
  }
}

export async function pickSaveDir(): Promise<FileSystemDirectoryHandle> {
  if (!window.showDirectoryPicker) {
    throw new Error('当前浏览器不支持目录选择，请使用 Chrome 117+')
  }
  const handle = await window.showDirectoryPicker({
    id: 'luka-save',
    mode: 'readwrite',
    startIn: 'documents',
  })
  await setHandle(SAVE_DIR_HANDLE_KEY, handle)
  return handle
}

export async function getSaveDirHandle(): Promise<FileSystemDirectoryHandle | undefined> {
  return getStoredHandle(SAVE_DIR_HANDLE_KEY)
}

export async function getDirStatus(): Promise<DirStatus> {
  const handle = await getSaveDirHandle()
  if (!handle) return { name: '', permission: 'missing' }
  if (typeof handle.queryPermission !== 'function') {
    return { name: handle.name, permission: 'granted' }
  }
  try {
    const permission = await handle.queryPermission({ mode: 'readwrite' })
    return { name: handle.name, permission }
  } catch {
    return { name: handle.name, permission: 'prompt' }
  }
}

export async function requestSaveDirPermission(): Promise<PermissionState> {
  const handle = await getSaveDirHandle()
  if (!handle) throw new SaveDirMissingError()
  if (typeof handle.requestPermission !== 'function') return 'granted'
  return handle.requestPermission({ mode: 'readwrite' })
}

export async function ensureSaveDir(): Promise<FileSystemDirectoryHandle> {
  const handle = await getSaveDirHandle()
  if (!handle) throw new SaveDirMissingError()
  if (typeof handle.queryPermission !== 'function') return handle
  let permission: PermissionState
  try {
    permission = await handle.queryPermission({ mode: 'readwrite' })
  } catch {
    throw new SaveDirPermissionError()
  }
  if (permission !== 'granted') throw new SaveDirPermissionError()
  return handle
}

export async function getOrCreateDirectory(
  parent: FileSystemDirectoryHandle,
  name: string,
): Promise<FileSystemDirectoryHandle> {
  return parent.getDirectoryHandle(name, { create: true })
}

export async function fileExists(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name)
    return true
  } catch (e) {
    if ((e as DOMException).name === 'NotFoundError') return false
    throw e
  }
}

export async function readFileBytes(
  dir: FileSystemDirectoryHandle,
  name: string,
): Promise<Uint8Array> {
  const handle = await dir.getFileHandle(name)
  const file = await handle.getFile()
  return new Uint8Array(await file.arrayBuffer())
}

export async function readFileText(dir: FileSystemDirectoryHandle, name: string): Promise<string> {
  const handle = await dir.getFileHandle(name)
  const file = await handle.getFile()
  return file.text()
}

export async function writeFileBytes(
  dir: FileSystemDirectoryHandle,
  name: string,
  data: Uint8Array | string,
): Promise<void> {
  const handle = await dir.getFileHandle(name, { create: true })
  const writable = await handle.createWritable()
  await writable.write(data as unknown as FileSystemWriteChunkType)
  await writable.close()
}

export async function appendFileBytes(
  dir: FileSystemDirectoryHandle,
  name: string,
  data: Uint8Array | string,
): Promise<void> {
  const handle = await dir.getFileHandle(name, { create: true })
  const size = (await handle.getFile()).size
  const writable = await handle.createWritable({ keepExistingData: true })
  await writable.seek(size)
  await writable.write(data as unknown as FileSystemWriteChunkType)
  await writable.close()
}

export async function deleteEntry(
  dir: FileSystemDirectoryHandle,
  name: string,
  recursive = true,
): Promise<void> {
  try {
    await dir.removeEntry(name, { recursive })
  } catch (e) {
    if ((e as DOMException).name !== 'NotFoundError') throw e
  }
}

export async function getLogsDirectory(root: FileSystemDirectoryHandle): Promise<FileSystemDirectoryHandle> {
  return root.getDirectoryHandle('logs', { create: true })
}
