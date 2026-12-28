export type GuardMode = 'monitor_only' | 'auto_protect'

export type AccountHealthState =
  | 'unprotected'
  | 'normal'
  | 'warning'
  | 'protected'
  | 'breached'
  | 'data_error'
  | 'paused'

export interface AccountPolicy {
  protected: boolean
  sessionReservePercent: number
  sessionWarningPercent: number
  sessionProtectPercent: number
  weeklyReservePercent: number
  weeklyWarningPercent: number
  weeklyProtectPercent: number
  autoRecover: boolean
  pausedUntil: number | null
}

export interface GuardConfig {
  monitoringEnabled: boolean
  mode: GuardMode
  fallbackAccountId: string | null
  globalPausedUntil: number | null
  policies: Record<string, AccountPolicy>
}

export interface RawCodexAccount {
  id: string
  email: string
  workspaceLabel: string | null
}

export interface RawQuotaReading {
  accountId: string
  status: 'ok' | 'error' | 'unavailable' | 'unknown'
  sessionUsedPercent: number | null
  sessionResetsAt: number | null
  weeklyUsedPercent: number | null
  weeklyResetsAt: number | null
  updatedAt: number
  error: string | null
}

export interface RawOrcaAccountSnapshot {
  fetchedAt: number
  durationMs: number
  activeAccountId: string | null
  accounts: RawCodexAccount[]
  systemDefaultEmail: string | null
  readingsByAccountId: Record<string, RawQuotaReading>
}

export interface AccountView {
  id: string
  maskedEmail: string
  workspaceLabel: string | null
  isActive: boolean
  isFallback: boolean
  policy: AccountPolicy
  state: AccountHealthState
  latchedProtected: boolean
  sessionRemaining: number | null
  sessionResetsAt: number | null
  weeklyRemaining: number | null
  weeklyResetsAt: number | null
  readingUpdatedAt: number
  readingStatus: string
  readingError: string | null
  isStale: boolean
  inSwitchGrace: boolean
  rapidBurnDetected: boolean
  stateReason: string
}

export type ProtectionLogLevel = 'info' | 'warning' | 'danger' | 'success'

export interface ProtectionLogEntry {
  id: string
  timestamp: number
  level: ProtectionLogLevel
  accountId: string | null
  maskedEmail: string | null
  title: string
  detail: string
}

export type EnvCheckStatus = 'ok' | 'warning' | 'danger' | 'manual'

export interface EnvironmentCheckItem {
  id: string
  label: string
  status: EnvCheckStatus
  detail: string
}

export interface EnvironmentCheckReport {
  checkedAt: number
  overall: 'ready' | 'partial' | 'not_ready'
  summary: string
  items: EnvironmentCheckItem[]
}

export interface WorkingAgentSummary {
  sessionId: string
  title: string
  workspace: string | null
  kind: string
}

export interface GuardSettingsSnapshot {
  pollIntervalSeconds: number
  fastCheckIntervalSeconds: number
  notificationsEnabled: boolean
  staleReadingMinutes: number
  switchGraceSeconds: number
}

export interface GuardSnapshot {
  version: string
  updatedAt: number
  cliOk: boolean
  cliError: string | null
  cliDurationMs: number | null
  config: GuardConfig
  settings: GuardSettingsSnapshot
  activeAccountId: string | null
  accounts: AccountView[]
  workingCodexAgents: WorkingAgentSummary[]
  envCheck: EnvironmentCheckReport
  logs: ProtectionLogEntry[]
}

export interface PersistedRuntimeState {
  latchedProtectedIds: string[]
  lastValidReadings: Record<string, RawQuotaReading>
  logs: ProtectionLogEntry[]
}

export const DEFAULT_ACCOUNT_POLICY: AccountPolicy = {
  protected: false,
  sessionReservePercent: 10,
  sessionWarningPercent: 35,
  sessionProtectPercent: 30,
  weeklyReservePercent: 10,
  weeklyWarningPercent: 20,
  weeklyProtectPercent: 15,
  autoRecover: true,
  pausedUntil: null
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
  monitoringEnabled: true,
  mode: 'monitor_only',
  fallbackAccountId: null,
  globalPausedUntil: null,
  policies: {}
}

export const DEFAULT_GUARD_SETTINGS: GuardSettingsSnapshot = {
  pollIntervalSeconds: 30,
  fastCheckIntervalSeconds: 12,
  notificationsEnabled: true,
  staleReadingMinutes: 15,
  switchGraceSeconds: 15
}

export function maskEmail(email: string): string {
  const trimmed = email.trim()
  if (!trimmed) return 'unknown'
  const at = trimmed.indexOf('@')
  if (at <= 0) return `${trimmed.slice(0, Math.min(3, trimmed.length))}***`
  const user = trimmed.slice(0, at)
  const domain = trimmed.slice(at + 1)
  const keep = user.length <= 4 ? Math.max(1, user.length - 1) : 4
  return `${user.slice(0, keep)}***@${domain}`
}

export function clampPercent(value: number, min = 0, max = 95): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.round(value)))
}

export function normalizePolicy(partial?: Partial<AccountPolicy> | null): AccountPolicy {
  const merged: AccountPolicy = {
    ...DEFAULT_ACCOUNT_POLICY,
    ...(partial ?? {})
  }
  const sessionReserve = clampPercent(merged.sessionReservePercent, 0, 80)
  const sessionProtect = Math.max(sessionReserve, clampPercent(merged.sessionProtectPercent, 0, 90))
  const sessionWarning = Math.max(sessionProtect, clampPercent(merged.sessionWarningPercent, 0, 95))

  const weeklyReserve = clampPercent(merged.weeklyReservePercent, 0, 80)
  const weeklyProtect = Math.max(weeklyReserve, clampPercent(merged.weeklyProtectPercent, 0, 90))
  const weeklyWarning = Math.max(weeklyProtect, clampPercent(merged.weeklyWarningPercent, 0, 95))

  return {
    protected: Boolean(merged.protected),
    sessionReservePercent: sessionReserve,
    sessionWarningPercent: sessionWarning,
    sessionProtectPercent: sessionProtect,
    weeklyReservePercent: weeklyReserve,
    weeklyWarningPercent: weeklyWarning,
    weeklyProtectPercent: weeklyProtect,
    autoRecover: merged.autoRecover !== false,
    pausedUntil: typeof merged.pausedUntil === 'number' && Number.isFinite(merged.pausedUntil)
      ? merged.pausedUntil
      : null
  }
}
