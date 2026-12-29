import type { LocalePreference, MetricViewV2, ResolvedLocale } from './types'

export function resolveLocale(pref: LocalePreference | undefined): ResolvedLocale {
  if (pref === 'zh-CN' || pref === 'en') return pref
  try {
    const envLang = (typeof process !== 'undefined' && (process.env.LC_ALL || process.env.LANG)) || ''
    const locale = /^[a-z]{2,3}([_.-]|$)/i.test(envLang)
      ? envLang
      : Intl.DateTimeFormat().resolvedOptions().locale
    return /^zh/i.test(locale) ? 'zh-CN' : 'en'
  } catch {
    return 'zh-CN'
  }
}

export function localized(locale: ResolvedLocale, chinese: string, english: string): string {
  return locale === 'en' ? english : chinese
}

export function formatMetricValue(metric: Pick<MetricViewV2, 'value' | 'unit' | 'currency'>): string {
  if (metric.value === null || !Number.isFinite(metric.value)) return '--'
  if (metric.unit === '%') return `${Math.round(metric.value)}%`
  if (metric.unit === 'currency') {
    const cur = metric.currency ?? ''
    const num = Number.isInteger(metric.value) ? String(metric.value) : metric.value.toFixed(2)
    return cur ? `${cur} ${num}` : num
  }
  if (metric.unit === 'count') {
    return Number.isInteger(metric.value) ? String(metric.value) : metric.value.toFixed(1)
  }
  return String(metric.value)
}

const ZH: Record<string, string> = {
  'status.off': 'QG OFF',
  'status.off.tip': 'Quota Guard：监控已关闭',
  'status.paused': 'QG 暂停',
  'status.paused.tip': 'Quota Guard：全局监控已临时暂停',
  'status.recovery': 'QG 需核对',
  'status.recovery.tip': 'Quota Guard：运行态记录缺失或已修复，已锁定为仅监控，请打开面板核对',
  'status.offline': 'QG 离线',
  'status.offline.cache': 'QG 离线(缓存)',
  'status.offline.alert': 'QG 离线 · {n} 预警',
  'status.alert': 'QG · {n} 项预警',
  'status.other.alert': 'QG · 其他账号 {n} 项预警',
  'status.other': '其他账号',
  'status.ok.multi': 'QG 正常 · {n} 平台',
  'status.ok.waiting': 'QG --',
  'mode.auto': '自动保护',
  'mode.monitor': '仅监控',
  'state.normal': '正常',
  'state.paused': '已暂停',
  'state.warning': '预警',
  'state.protected': '保护中',
  'state.breached': '已越线',
  'state.unprotected': '不限制',
  'state.data_error': '异常',
  'reason.unprotected': '未开启保护',
  'reason.fallback': '备用账号（允许切入）',
  'reason.globalOff': '全局监控已关闭',
  'reason.paused': '监控已临时暂停',
  'reason.stale': '额度数据已过期，保留既有保护状态',
  'reason.currencyMismatch': '指标币种与配置规则不匹配，已暂停该项判定',
  'reason.refreshing': '切号后正在刷新额度',
  'reason.normal': '额度充足',
  'reason.recovered': '必需额度窗口均已恢复，已解除保护（不会自动切回）',
  'reason.waitRecover': '等待全部必需指标恢复后再解除保护',
  'reason.locked': '保护已锁定（未开启自动恢复）',
  'reason.rapidBurn': '短时消耗过快（≥10%）'
}

const EN: Record<string, string> = {
  'status.off': 'QG OFF',
  'status.off.tip': 'Quota Guard: Monitoring is turned off',
  'status.paused': 'QG Paused',
  'status.paused.tip': 'Quota Guard: Global monitoring is paused',
  'status.recovery': 'QG Review',
  'status.recovery.tip':
    'Quota Guard: Runtime state missing/repaired; locked to monitor-only until reviewed',
  'status.offline': 'QG Offline',
  'status.offline.cache': 'QG Offline (cached)',
  'status.offline.alert.one': 'QG Offline · 1 alert',
  'status.offline.alert': 'QG Offline · {n} alerts',
  'status.alert.one': 'QG · 1 alert',
  'status.alert': 'QG · {n} alerts',
  'status.other.alert.one': 'QG · 1 alert (other account)',
  'status.other.alert': 'QG · {n} alerts (other accounts)',
  'status.other': 'Other account',
  'status.ok.multi': 'QG OK · {n} providers',
  'status.ok.waiting': 'QG --',
  'mode.auto': 'Auto-Protect',
  'mode.monitor': 'Monitor Only',
  'state.normal': 'Healthy',
  'state.paused': 'Paused',
  'state.warning': 'Warning',
  'state.protected': 'Protected',
  'state.breached': 'Breached',
  'state.unprotected': 'Unprotected',
  'state.data_error': 'Data Error',
  'reason.unprotected': 'Protection disabled',
  'reason.fallback': 'Fallback account',
  'reason.globalOff': 'Global monitoring off',
  'reason.paused': 'Monitoring paused',
  'reason.stale': 'Quota reading is stale; preserving existing latch',
  'reason.currencyMismatch': 'Metric currency does not match rule currency; check paused',
  'reason.refreshing': 'Refreshing after switch',
  'reason.normal': 'Quota healthy',
  'reason.recovered': 'All required metrics recovered; protection cleared (no auto switch-back)',
  'reason.waitRecover': 'Waiting for all required metrics to recover',
  'reason.locked': 'Protection latched (auto-recover off)',
  'reason.rapidBurn': 'Rapid burn detected (>=10%)'
}

export function tr(
  locale: ResolvedLocale,
  key: string,
  params?: Record<string, string | number>
): string {
  const dict = locale === 'en' ? EN : ZH
  let out = dict[key] ?? ZH[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      out = out.replaceAll(`{${k}}`, String(v))
    }
  }
  return out
}
