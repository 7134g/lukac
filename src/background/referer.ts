import { logWarn } from '../shared/logger'

const RULE_BASE = 100000
const NEXT_KEY = 'refererNextId'
const MAP_KEY = 'refererTaskRules'

let lock: Promise<unknown> = Promise.resolve()

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn)
  lock = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

interface RuleState {
  next: number
  map: Record<string, number[]>
}

async function readState(): Promise<RuleState> {
  const row = await chrome.storage.session.get([NEXT_KEY, MAP_KEY])
  return {
    next: Number(row[NEXT_KEY]) || RULE_BASE,
    map: (row[MAP_KEY] as Record<string, number[]>) || {},
  }
}

async function writeState(state: RuleState): Promise<void> {
  await chrome.storage.session.set({ [NEXT_KEY]: state.next, [MAP_KEY]: state.map })
}

export function applyRefererRules(
  taskId: string,
  referer: string | undefined,
  urls: string[],
  userAgent?: string,
  originUserAgents?: Record<string, string | undefined>,
): Promise<void> {
  return withLock(async () => {
    const state = await readState()
    const oldIds = state.map[taskId]
    if (oldIds?.length) {
      try {
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: oldIds })
      } catch {
        // ignore
      }
      delete state.map[taskId]
    }
    if ((!referer && !userAgent && !originUserAgents) || !urls.length) {
      await writeState(state)
      return
    }
    const origins = new Set<string>()
    for (const url of urls) {
      try {
        const parsed = new URL(url)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          origins.add(parsed.origin + '/')
        }
      } catch {
        // 忽略无效 URL
      }
    }
    if (!origins.size) {
      await writeState(state)
      return
    }
    let next = state.next
    const rules: chrome.declarativeNetRequest.Rule[] = [...origins].map((origin) => {
      const requestHeaders: chrome.declarativeNetRequest.ModifyHeaderInfo[] = []
      if (referer) {
        requestHeaders.push({
          header: 'Referer',
          operation: 'set' as unknown as chrome.declarativeNetRequest.HeaderOperation,
          value: referer,
        })
      }
      const hasOriginUA =
        !!originUserAgents && Object.prototype.hasOwnProperty.call(originUserAgents, origin)
      const agent = hasOriginUA ? originUserAgents![origin] : userAgent
      if (agent) {
        requestHeaders.push({
          header: 'User-Agent',
          operation: 'set' as unknown as chrome.declarativeNetRequest.HeaderOperation,
          value: agent,
        })
      }
      return {
        id: next++,
        priority: 1000,
        action: {
          type: 'modifyHeaders' as unknown as chrome.declarativeNetRequest.RuleActionType,
          requestHeaders,
        },
        condition: {
          urlFilter: '|' + origin,
          initiatorDomains: [chrome.runtime.id],
        },
      }
    })
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules })
      state.next = next
      state.map[taskId] = rules.map((rule) => rule.id)
      await writeState(state)
    } catch (e) {
      await writeState(state)
      await logWarn(
        `设置 Referer 规则失败：${e instanceof Error ? e.message : String(e)}`,
        taskId,
      )
    }
  })
}

export function removeRefererRules(taskId: string): Promise<void> {
  return withLock(async () => {
    const state = await readState()
    const ids = state.map[taskId]
    if (!ids?.length) return
    delete state.map[taskId]
    await writeState(state)
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids })
    } catch {
      // ignore
    }
  })
}

export function clearAllRefererRules(): Promise<void> {
  return withLock(async () => {
    try {
      const rules = await chrome.declarativeNetRequest.getSessionRules()
      const ids = rules
        .map((rule) => rule.id)
        .filter((id) => id >= RULE_BASE && id < RULE_BASE + 100000)
      if (ids.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids })
    } catch {
      // ignore
    }
    await chrome.storage.session.remove([NEXT_KEY, MAP_KEY])
  })
}
