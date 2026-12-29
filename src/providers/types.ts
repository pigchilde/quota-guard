import {
  classifyMetricWindow,
  isValidMetricValue,
  sanitizeErrorText,
  type AccountKey,
  type ProviderCapabilities,
  type ProviderId,
  type ProviderObservation,
  type RawMetricReading,
  type RawProviderParseResult,
  type ReadingQuality,
  type ResetTimeRequirement
} from '../types'

export interface FastCheckSelection {
  activeAccountKey: AccountKey | null
  selectedAccountKey: AccountKey | null
  runtimeCertain: boolean
  knownAccountKeys: AccountKey[]
}

export type SwitchVerifyState =
  | 'confirmed_active'
  | 'selected_pending_launch'
  | 'mismatch'
  | 'verify_failed'

export interface SwitchVerificationResult {
  state: SwitchVerifyState
  observedActiveKey: AccountKey | null
  observedSelectedKey: AccountKey | null
  detail: string
}

export interface ProviderAdapter {
  readonly id: ProviderId
  readonly displayName: string
  readonly cliAgentName: string | null
  readonly baseCapabilities: ProviderCapabilities

  parseFullSnapshot(resultNode: Record<string, unknown>, now: number): RawProviderParseResult

  parseFastCheck?(resultNode: Record<string, unknown>): FastCheckSelection | null

  verifySwitchResult?(
    targetAccountKey: AccountKey,
    selection: FastCheckSelection | null
  ): SwitchVerificationResult

  matchesLaunchAgent?(agentName: string): boolean

  matchesWorkingAgent?(agentName: string): boolean
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function normalizeReadingQuality(raw: unknown): ReadingQuality {
  if (raw === 'ok' || raw === 'error' || raw === 'unavailable') return raw
  return 'unknown'
}

export function toRemainingPercent(usedPercent: unknown): number | null {
  const used = asFiniteNumber(usedPercent)
  if (used === null || used < 0 || used > 100) return null
  return Math.max(0, Math.min(100, Math.round(100 - used)))
}

export function buildPercentWindowMetric(params: {
  metricKey: string
  label: string
  windowNode: Record<string, unknown> | null
  defaultWindowClass: 'short' | 'long' | 'none'
  resetTimeRequirement: ResetTimeRequirement
  updatedAt: number
  quality: ReadingQuality
  error: string | null
  stableIdentity: boolean
}): RawMetricReading {
  const wn = params.windowNode
  const windowMinutes = asFiniteNumber(wn?.windowMinutes)
  const resetsAt = asFiniteNumber(wn?.resetsAt)
  const value = wn ? toRemainingPercent(wn.usedPercent) : null
  const windowClass = classifyMetricWindow(windowMinutes, params.defaultWindowClass)
  return {
    metricKey: params.metricKey,
    label: params.label,
    semantic: 'percent_remaining',
    direction: 'higher_is_better',
    value,
    unit: '%',
    currency: null,
    windowMinutes,
    windowClass,
    resetsAt,
    resetTimeRequirement: params.resetTimeRequirement,
    updatedAt: params.updatedAt,
    quality: value === null && params.quality === 'ok' ? 'unavailable' : params.quality,
    error: params.error ? sanitizeErrorText(params.error) : null,
    stableIdentity: params.stableIdentity
  }
}

export function hasAnyValidMetric(metrics: RawMetricReading[]): boolean {
  return metrics.some(
    (m) => m.quality === 'ok' && m.updatedAt > 0 && isValidMetricValue(m)
  )
}

export function isMissingCredentialsRateLimit(rl: Record<string, unknown> | null): boolean {
  if (!rl) return true
  const meta = asRecord(rl.usageMetadata)
  const failureKind = asString(meta?.failureKind)
  if (failureKind === 'missing-credentials' || failureKind === 'cli-unavailable') return true
  const status = asString(rl.status)
  const updatedAt = asFiniteNumber(rl.updatedAt) ?? 0
  const err = asString(rl.error)?.toLowerCase() ?? ''
  if (status === 'unavailable' && updatedAt === 0 && !err) return true
  if (
    status === 'unavailable' &&
    /(not signed in|not configured|was not found|no .* sign-in|no .* api key)/i.test(err)
  ) {
    return true
  }
  return false
}

export function isExplicitNoQuotaRateLimit(
  rl: Record<string, unknown> | null,
  configuredFlag = false
): boolean {
  if (!rl) return configuredFlag
  if (isMissingCredentialsRateLimit(rl)) return false
  const meta = asRecord(rl.usageMetadata)
  const err = asString(rl.error)?.toLowerCase() ?? ''
  if (meta?.apiKeyBilling === true) return true
  if (/(no subscription plan|api key billing|no quota allowance|no usage quota)/i.test(err)) {
    return true
  }
  if (configuredFlag && asString(rl.status) === 'unavailable') return true
  return false
}

/**
 * Strict 5-step mutually exclusive waterfall for adapter observation (Design Doc Rev 3 Section 3.2):
 * 1. Any valid reading -> 'ready'
 * 2. Parse error or non-no-subscription error -> 'error'
 * 3. Explicit no-subscription / no-quota evidence -> 'configured_no_quota'
 * 4. Authoritative managed account present -> 'ready'
 * 5. Otherwise -> 'unconfigured'
 */
export function determineObservation(input: {
  hasValidReading: boolean
  parseError: string | null
  hasNonSubscriptionError: boolean
  hasExplicitNoQuotaEvidence: boolean
  hasAuthoritativeManagedAccount: boolean
}): ProviderObservation {
  if (input.hasValidReading) return 'ready'
  if (input.parseError !== null || input.hasNonSubscriptionError) return 'error'
  if (input.hasExplicitNoQuotaEvidence) return 'configured_no_quota'
  if (input.hasAuthoritativeManagedAccount) return 'ready'
  return 'unconfigured'
}
