import type { AccountPolicy, AccountView, EnvironmentCheckItem, ProtectionLogEntry } from './types'

export const windows = ['session', 'weekly'] as const
export const thresholds = [
  ['Warning', '预警', 10, 60, 50],
  ['Protect', '自动切换', 5, 50, 40],
  ['Reserve', '最低保留', 5, 30, 30]
] as const
export type Threshold = `${(typeof windows)[number]}${(typeof thresholds)[number][0]}Percent`
type Patch = Partial<Pick<AccountPolicy, Threshold>>

// Keep the last local value visible during pushes and serialize writes for each account.
export function thresholdEdits(
  save: (id: string, patch: Patch) => Promise<void>,
  onSettle: () => void,
  delay = 250
) {
  const drafts = new Map<string, Patch>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const writing = new Set<string>()
  async function flush(id: string) {
    clearTimeout(timers.get(id))
    timers.delete(id)
    const patch = drafts.get(id)
    if (!patch || writing.has(id)) return
    writing.add(id)
    try {
      await save(id, patch)
    } finally {
      writing.delete(id)
      if (drafts.get(id) === patch) {
        drafts.delete(id)
        onSettle()
      } else if (!timers.has(id)) void flush(id)
    }
  }
  return {
    drafts,
    edit(id: string, key: Threshold, value: number) {
      drafts.set(id, { ...drafts.get(id), [key]: value })
      clearTimeout(timers.get(id))
      timers.set(
        id,
        setTimeout(() => void flush(id), delay)
      )
    },
    flushAll() {
      for (const id of drafts.keys()) void flush(id)
    }
  }
}

export function duration(ms: number) {
  if (ms < 60000) return '不到 1 分钟'
  const minutes = Math.floor(ms / 60000)
  const hours = Math.floor(minutes / 60)
  if (hours >= 24)
    return Math.floor(hours / 24) + ' 天' + (hours % 24 ? ' ' + (hours % 24) + ' 小时' : '')
  if (hours) return hours + ' 小时' + (minutes % 60 ? ' ' + (minutes % 60) + ' 分' : '')
  return minutes + ' 分钟'
}

export function timeText(at: number, future: boolean, now = Date.now()) {
  if (future) return at <= now ? '等待重置' : duration(at - now) + '后重置'
  const ms = now - at
  if (ms < 5000) return '刚刚'
  return (ms < 60000 ? Math.floor(ms / 1000) + ' 秒' : duration(ms)) + '前'
}

export function classifyLog(entry: ProtectionLogEntry) {
  if (entry.level === 'warning') return '预警'
  if (entry.title.includes('切换账号') || /切回|切号|防回切/.test(entry.title)) return '切换'
  if (entry.level === 'success') return '恢复'
  return entry.level === 'danger' ? '保护' : '设置'
}
export function groupChecks(items: EnvironmentCheckItem[]) {
  return (['danger', 'warning', 'manual', 'ok'] as const).map((status) => ({
    status,
    items: items.filter((item) => item.status === status)
  }))
}
export function activeFirst(accounts: AccountView[]) {
  return [...accounts].sort((a, b) => Number(b.isActive) - Number(a.isActive))
}
