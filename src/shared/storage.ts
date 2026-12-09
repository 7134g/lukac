import { DEFAULT_CONFIG, MAX_CANDIDATES_PER_TAB } from './constants'
import type { Candidate, Config } from './types'

const CONFIG_KEY = 'config'

function candidateKey(tabId: number): string {
  return `candidates:${tabId}`
}

export async function getConfig(): Promise<Config> {
  const row = await chrome.storage.local.get(CONFIG_KEY)
  return { ...DEFAULT_CONFIG, ...(row[CONFIG_KEY] as Partial<Config> | undefined) }
}

export async function saveConfig(patch: Partial<Config>): Promise<Config> {
  const current = await getConfig()
  const next = { ...current, ...patch }
  await chrome.storage.local.set({ [CONFIG_KEY]: next })
  return next
}

export async function getCandidates(tabId: number): Promise<Candidate[]> {
  if (tabId < 0) return []
  const key = candidateKey(tabId)
  const row = await chrome.storage.session.get(key)
  return (row[key] as Candidate[] | undefined) ?? []
}

export async function addCandidate(tabId: number, candidate: Candidate): Promise<void> {
  if (tabId < 0) return
  const list = await getCandidates(tabId)
  const next = [candidate, ...list.filter((c) => c.url !== candidate.url)].slice(0, MAX_CANDIDATES_PER_TAB)
  await chrome.storage.session.set({ [candidateKey(tabId)]: next })
}

export async function clearCandidates(tabId: number): Promise<void> {
  if (tabId < 0) return
  await chrome.storage.session.remove(candidateKey(tabId))
}
