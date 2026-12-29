import type {
  AccountKey,
  AccountViewV2,
  EnvironmentCheckItemV2,
  MetricViewV2,
  ProtectionLogCategory,
  ProtectionLogEntryV2,
  ResolvedLocale,
  ThresholdRule
} from './types'

export type ThresholdField = 'warning' | 'protect' | 'reserve'

export interface ThresholdDraftKey {
  accountKey: AccountKey
  groupId: string
  metricKey: string
}

export function makeDraftId(accountKey: AccountKey, groupId: string, metricKey: string): string {
  return `${accountKey}::${groupId}::${metricKey}`
}

// Hold the latest draft across snapshot pushes and serialize saves for the same key.
// An edit made during a write must survive completion of the earlier request.
export function debouncedDrafts<K, V extends object>(
  save: (key: K, value: V) => Promise<void>,
  onSettle: (key: K, value: V) => void,
  delay = 250
) {
  const pending = new Map<K, V>()
  const timers = new Map<K, ReturnType<typeof setTimeout>>()
  const writing = new Set<K>()

  async function flush(key: K) {
    clearTimeout(timers.get(key))
    timers.delete(key)
    const value = pending.get(key)
    if (!value || writing.has(key)) return
    writing.add(key)
    try {
      await save(key, value)
    } finally {
      writing.delete(key)
      if (pending.get(key) === value) {
        pending.delete(key)
        onSettle(key, value)
      } else if (!timers.has(key)) {
        void flush(key)
      }
    }
  }

  return {
    get: (key: K) => pending.get(key),
    set(key: K, value: V) {
      pending.set(key, value)
      clearTimeout(timers.get(key))
      timers.set(
        key,
        setTimeout(() => void flush(key), delay)
      )
    },
    flushAll() {
      for (const key of pending.keys()) void flush(key)
    }
  }
}

export function thresholdDraftManager(
  save: (
    accountKey: AccountKey,
    groupThresholds: Record<string, Record<string, ThresholdRule>>
  ) => Promise<void>,
  onSettle: () => void,
  delay = 250
) {
  const drafts = new Map<string, ThresholdRule>()
  const queue = debouncedDrafts(
    save,
    (accountKey, payload) => {
      for (const [gid, metrics] of Object.entries(payload)) {
        for (const metricKey of Object.keys(metrics)) {
          drafts.delete(makeDraftId(accountKey, gid, metricKey))
        }
      }
      onSettle()
    },
    delay
  )

  return {
    drafts,
    get(accountKey: AccountKey, groupId: string, metricKey: string): ThresholdRule | undefined {
      return drafts.get(makeDraftId(accountKey, groupId, metricKey))
    },
    edit(
      accountKey: AccountKey,
      groupId: string,
      metricKey: string,
      baseRule: ThresholdRule,
      field: ThresholdField,
      value: number
    ) {
      const id = makeDraftId(accountKey, groupId, metricKey)
      const updated = { ...(drafts.get(id) ?? baseRule), [field]: value }
      drafts.set(id, updated)
      const groups = queue.get(accountKey)
      queue.set(accountKey, {
        ...groups,
        [groupId]: { ...groups?.[groupId], [metricKey]: updated }
      })
    },
    flushAll: queue.flushAll
  }
}

export function duration(ms: number, locale: ResolvedLocale = 'zh-CN'): string {
  const en = locale === 'en'
  if (ms < 60_000) return en ? '< 1m' : '不到 1 分钟'
  const minutes = Math.floor(ms / 60_000)
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) {
    const days = Math.floor(hours / 24)
    const remH = hours % 24
    return en ? `${days}d${remH ? ` ${remH}h` : ''}` : `${days} 天${remH ? ` ${remH} 小时` : ''}`
  }
  if (hours > 0) {
    const remM = minutes % 60
    return en ? `${hours}h${remM ? ` ${remM}m` : ''}` : `${hours} 小时${remM ? ` ${remM} 分` : ''}`
  }
  return en ? `${minutes}m` : `${minutes} 分钟`
}

export function timeText(
  at: number,
  future: boolean,
  now = Date.now(),
  locale: ResolvedLocale = 'zh-CN'
): string {
  const en = locale === 'en'
  if (future) {
    if (at <= now) return en ? 'Resetting…' : '等待重置'
    return en ? `Resets in ${duration(at - now, locale)}` : `${duration(at - now, locale)}后重置`
  }
  const ms = Math.max(0, now - at)
  if (ms < 5_000) return en ? 'just now' : '刚刚'
  if (ms < 60_000) return en ? `${Math.floor(ms / 1000)}s ago` : `${Math.floor(ms / 1000)} 秒前`
  return en ? `${duration(ms, locale)} ago` : `${duration(ms, locale)}前`
}

export function formatWindowLabel(
  metric: Pick<MetricViewV2, 'label' | 'windowMinutes' | 'windowClass' | 'metricKey'>,
  locale: ResolvedLocale = 'zh-CN'
): string {
  const en = locale === 'en'
  if (typeof metric.windowMinutes === 'number' && metric.windowMinutes > 0) {
    if (metric.windowMinutes === 300) return en ? '5h' : '5 小时'
    if (metric.windowMinutes === 10080) return en ? 'Weekly' : '每周'
    if (metric.windowMinutes >= 40320 && metric.windowMinutes <= 44640) return en ? 'Monthly' : '每月'
    if (metric.windowMinutes % 1440 === 0) {
      const d = metric.windowMinutes / 1440
      return en ? `${d}d` : `${d} 天`
    }
    if (metric.windowMinutes % 60 === 0) {
      const h = metric.windowMinutes / 60
      return en ? `${h}h` : `${h} 小时`
    }
    return en ? `${metric.windowMinutes}m` : `${metric.windowMinutes} 分钟`
  }
  if (metric.label) return metric.label
  return metric.metricKey
}

export function classifyLogCategory(
  entry: ProtectionLogEntryV2,
  locale: ResolvedLocale = 'zh-CN'
): { key: ProtectionLogCategory; label: string } {
  const en = locale === 'en'
  const map: Record<ProtectionLogCategory, string> = en
    ? {
        switch: 'Switch',
        protect: 'Protect',
        warn: 'Warning',
        recover: 'Recover',
        config: 'Policy',
        system: 'System'
      }
    : {
        switch: '切换',
        protect: '保护',
        warn: '预警',
        recover: '恢复',
        config: '策略',
        system: '系统'
      }
  return { key: entry.category, label: map[entry.category] ?? map.system }
}

export function groupChecksV2(items: EnvironmentCheckItemV2[]) {
  return (['danger', 'warning', 'manual', 'ok'] as const).map((status) => ({
    status,
    items: items.filter((item) => item.status === status)
  }))
}

export function sortAccountsActiveFirst(accounts: AccountViewV2[]): AccountViewV2[] {
  return [...accounts].sort((a, b) => {
    const score = (x: AccountViewV2) =>
      (x.isActive ? 4 : 0) + (x.isSelected ? 2 : 0) + (x.runtime.kind === 'host' ? 1 : 0)
    return score(b) - score(a)
  })
}

export function filterAccounts(
  accounts: AccountViewV2[],
  query: string,
  activeOnly: boolean
): AccountViewV2[] {
  const q = query.trim().toLowerCase()
  return accounts.filter((a) => {
    if (activeOnly && !a.isActive && !a.isSelected && !a.isPlatformLevel) return false
    if (!q) return true
    return (
      a.displayLabel.toLowerCase().includes(q) ||
      (a.workspaceLabel ?? '').toLowerCase().includes(q) ||
      a.providerId.toLowerCase().includes(q) ||
      a.groups.some((g) => g.label.toLowerCase().includes(q))
    )
  })
}
