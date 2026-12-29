export type KnownProviderId =
  | 'codex'
  | 'antigravity'
  | 'zcode'
  | 'claude'
  | 'copilot'
  | 'opencode'
  | 'devin'
  | 'deepseek'
  | 'kimi'
  | 'minimax'
  | 'cursor'
  | 'grok'
  | 'gemini'
  | 'muse'
  | 'mistral-vibe'

export type ProviderId = KnownProviderId | (string & {})

export type RuntimeScope =
  | { kind: 'host' }
  | { kind: 'wsl'; distro: string }
  | { kind: 'unknown' }

/** Composite stable key: `${providerId}:${runtimeKey}:${rawAccountId}` (platform-level uses `__platform__`) */
export type AccountKey = string

/** Scope key: `${providerId}:${runtimeKey}` used to isolate switch locks, grace periods, and anti-flap */
export type SwitchScopeKey = string

export type ProviderObservation =
  | 'unconfigured'
  | 'configured_no_quota'
  | 'ready'
  | 'error'

export type DiscoveryStatus =
  | 'unconfigured'
  | 'configured_no_quota'
  | 'active'
  | 'disconnected'

export type WorkspaceCategory = 'personal' | 'organization' | 'unknown'

export type MetricSemantic =
  | 'percent_remaining'
  | 'count_remaining'
  | 'balance'
  | 'spend'
  | 'unknown'

export type MetricDirection = 'higher_is_better' | 'lower_is_better'

export type ResetTimeRequirement =
  | 'required'
  | 'optional_when_unused'
  | 'optional'

export type ReadingQuality =
  | 'ok'
  | 'stale'
  | 'refreshing'
  | 'error'
  | 'unavailable'
  | 'unknown'

export type GuardMode = 'monitor_only' | 'auto_protect'

export type LocalePreference = 'auto' | 'zh-CN' | 'en'
export type ResolvedLocale = 'zh-CN' | 'en'

export type AccountHealthState =
  | 'unprotected'
  | 'normal'
  | 'warning'
  | 'protected'
  | 'breached'
  | 'data_error'
  | 'paused'

export interface ProviderCapabilities {
  display: boolean
  alert: boolean
  manualSwitch: boolean
  autoSwitch: boolean
  launchBlock: boolean
  multiAccount: boolean
  quotaGroups: boolean
  fastCheck: boolean
  switchImpact: 'none' | 'provider_next_launch'
}

export interface RawMetricReading {
  metricKey: string
  label: string
  semantic: MetricSemantic
  direction: MetricDirection
  value: number | null
  unit: '%' | 'count' | 'currency' | 'unknown'
  currency: string | null
  windowMinutes: number | null
  windowClass: 'short' | 'long' | 'none'
  resetsAt: number | null
  resetTimeRequirement: ResetTimeRequirement
  updatedAt: number
  quality: ReadingQuality
  error: string | null
  stableIdentity: boolean
}

export interface RawQuotaGroup {
  groupId: string
  label: string
  requiredMetricKeys: string[]
  metrics: RawMetricReading[]
  sharedPoolId: string | null
}

export interface RawAccountSnapshot {
  accountKey: AccountKey
  providerId: ProviderId
  rawAccountId: string
  isPlatformLevel: boolean
  runtime: RuntimeScope
  displayLabel: string
  workspaceLabel: string | null
  workspaceCategory: WorkspaceCategory
  quotaShareKey: string | null
  isActive: boolean
  isSelected: boolean
  readingMatchesAccount: boolean
  groups: RawQuotaGroup[]
}

export interface RawProviderParseResult {
  providerId: ProviderId
  displayName: string
  observation: ProviderObservation
  observationReason: string | null
  accountListAuthoritative: boolean
  capabilities: ProviderCapabilities
  activeAccountKey: AccountKey | null
  selectedAccountKey: AccountKey | null
  hasWslAccounts: boolean
  accounts: RawAccountSnapshot[]
  systemDefaultShareKey: string | null
  systemDefaultMaskedLabel: string | null
  parseError: string | null
}

export interface RawFullSnapshotV2 {
  fetchedAt: number
  durationMs: number
  providers: RawProviderParseResult[]
}

export interface ThresholdRule {
  warning: number
  protect: number
  reserve: number
  unit: '%' | 'count' | 'currency'
  currency?: string | null
}

export interface PinnedTargetConfig {
  providerId: ProviderId
  accountKey?: AccountKey | null
  groupId?: string | null
  metricKey?: string | null
}

export interface GlobalPolicyConfig {
  monitoringEnabled: boolean
  globalPausedUntil: number | null
  statusBarMode: 'auto' | 'pinned'
  pinnedTarget: PinnedTargetConfig | null
  defaultShortWindowPercent: ThresholdRule
  defaultLongWindowPercent: ThresholdRule
  locale: LocalePreference
}

export interface ProviderPolicyConfig {
  mode: GuardMode
  fallbackAccountKey: AccountKey | null
  pausedUntil: number | null
  hidden: boolean
  allowCrossGroupSwitch: boolean
}

export interface AccountPolicyConfig {
  protected: boolean
  allowSwitchIn: boolean
  crossWorkspaceConfirmed: boolean
  confirmedWorkspaceCategory: WorkspaceCategory | null
  autoRecover: boolean
  pausedUntil: number | null
  groupThresholds: Record<string, Record<string, ThresholdRule>>
  archivedAt: number | null
}

export type AccountPolicyPatchInput = Omit<
  Partial<AccountPolicyConfig>,
  'archivedAt' | 'confirmedWorkspaceCategory'
>

export interface MigrationMetadataV2 {
  stage: 'none' | 'completed'
  batchId: string | null
  migratedFromV1At: number | null
  pendingAutoGrantAccountKeys: AccountKey[]
  pendingReviewAccountKeys: AccountKey[]
  conflictMessages?: Record<ResolvedLocale, string> | null
  conflictNotice: string | null
}

export interface GuardConfigV2 {
  schemaVersion: 2
  global: GlobalPolicyConfig
  providers: Partial<Record<ProviderId, ProviderPolicyConfig>>
  accounts: Record<AccountKey, AccountPolicyConfig>
  migration: MigrationMetadataV2
}

export type ProtectionLogLevel = 'info' | 'warning' | 'danger' | 'success'

export type ProtectionLogCategory = 'switch' | 'protect' | 'warn' | 'recover' | 'config' | 'system'

export interface ProtectionLogEntryV2 {
  id: string
  timestamp: number
  level: ProtectionLogLevel
  category: ProtectionLogCategory
  providerId: ProviderId | null
  accountKey: AccountKey | null
  displayLabel: string | null
  title: string
  detail: string
}

export interface PendingSelectionRecord {
  targetAccountKey: AccountKey
  since: number
}

export interface PersistedRuntimeStateV2 {
  schemaVersion: 2
  migrationBatchId: string | null
  latchedProtectedGroups: string[]
  pendingSelectionsByScope: Record<SwitchScopeKey, PendingSelectionRecord>
  knownActiveProviders: ProviderId[]
  missingAccountStreaks: Record<AccountKey, number>
  lastValidMetrics: Record<string, RawMetricReading>
  logs: ProtectionLogEntryV2[]
}

export interface MetricViewV2 {
  metricKey: string
  label: string
  semantic: MetricSemantic
  direction: MetricDirection
  value: number | null
  unit: '%' | 'count' | 'currency' | 'unknown'
  currency: string | null
  windowMinutes: number | null
  windowClass: 'short' | 'long' | 'none'
  resetsAt: number | null
  resetTimeRequirement: ResetTimeRequirement
  updatedAt: number
  quality: ReadingQuality
  error: string | null
  isStale: boolean
  inSwitchGrace: boolean
  currencyMismatch: boolean
  threshold: ThresholdRule | null
  state: AccountHealthState
}

export interface QuotaGroupViewV2 {
  groupId: string
  label: string
  requiredMetricKeys: string[]
  sharedPoolId: string | null
  state: AccountHealthState
  latchedProtected: boolean
  rapidBurnDetected: boolean
  stateReason: string
  metrics: MetricViewV2[]
}

export interface AccountViewV2 {
  accountKey: AccountKey
  providerId: ProviderId
  rawAccountId: string
  isPlatformLevel: boolean
  runtime: RuntimeScope
  displayLabel: string
  workspaceLabel: string | null
  workspaceCategory: WorkspaceCategory
  quotaShareKey: string | null
  isActive: boolean
  isSelected: boolean
  isFallback: boolean
  readingMatchesAccount: boolean
  policy: AccountPolicyConfig
  state: AccountHealthState
  latchedProtected: boolean
  isStale: boolean
  inSwitchGrace: boolean
  rapidBurnDetected: boolean
  stateReason: string
  readingUpdatedAt: number
  groups: QuotaGroupViewV2[]
  summaryOnly?: boolean
}

export interface ProviderViewV2 {
  providerId: ProviderId
  displayName: string
  discoveryStatus: DiscoveryStatus
  observation: ProviderObservation
  observationReason: string | null
  capabilities: ProviderCapabilities
  policy: ProviderPolicyConfig
  activeAccountKey: AccountKey | null
  selectedAccountKey: AccountKey | null
  pendingSelection: PendingSelectionRecord | null
  needsResync: boolean
  hasWslAccounts: boolean
  accounts: AccountViewV2[]
  omittedAccountCount?: number
}

export interface AttentionItemV2 {
  id: string
  severity: 'danger' | 'warning'
  providerId: ProviderId
  providerName: string
  accountKey: AccountKey | null
  displayLabel: string
  groupId: string | null
  reason: string
}

export type EnvCheckStatus = 'ok' | 'warning' | 'danger' | 'manual'

export interface EnvironmentCheckItemV2 {
  id: string
  scope: 'global' | ProviderId
  label: string
  status: EnvCheckStatus
  detail: string
}

export interface EnvironmentCheckReportV2 {
  checkedAt: number
  overall: 'ready' | 'partial' | 'not_ready'
  summary: string
  items: EnvironmentCheckItemV2[]
}

export interface WorkingAgentSummaryV2 {
  sessionId: string
  agent: string
  providerId: ProviderId | null
  title: string
  workspace: string | null
  kind: string
}

export interface GuardSettingsSnapshotV2 {
  pollIntervalSeconds: number
  fastCheckIntervalSeconds: number
  notificationsEnabled: boolean
  staleReadingMinutes: number
  switchGraceSeconds: number
  language: LocalePreference
}

export interface GuardSnapshotV2 {
  schemaVersion: 2
  version: string
  updatedAt: number
  locale: ResolvedLocale
  cliOk: boolean
  cliError: string | null
  cliPath: string
  cliDurationMs: number | null
  configRecoveryRequired?: boolean
  runtimeRecoveryRequired: boolean
  runtimeRecoveryNotice: string | null
  config: GuardConfigV2
  settings: GuardSettingsSnapshotV2
  providers: ProviderViewV2[]
  attentionItems: AttentionItemV2[]
  workingAgents: WorkingAgentSummaryV2[]
  envCheck: EnvironmentCheckReportV2
  logs: ProtectionLogEntryV2[]
  truncated?: boolean
  summaryOnly?: boolean
  omittedAccountCount?: number
}

// ---------------------------------------------------------------------------
// Legacy v1 types (kept strictly for read-only v1 -> v2 migration)
// ---------------------------------------------------------------------------

export interface AccountPolicyV1 {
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

export interface GuardConfigV1 {
  monitoringEnabled: boolean
  mode: GuardMode
  fallbackAccountId: string | null
  globalPausedUntil: number | null
  policies: Record<string, AccountPolicyV1>
}

export interface RawQuotaReadingV1 {
  accountId: string
  status: 'ok' | 'error' | 'unavailable' | 'unknown'
  sessionUsedPercent: number | null
  sessionResetsAt: number | null
  weeklyUsedPercent: number | null
  weeklyResetsAt: number | null
  updatedAt: number
  error: string | null
}

export interface ProtectionLogEntryV1 {
  id: string
  timestamp: number
  level: ProtectionLogLevel
  accountId: string | null
  maskedEmail: string | null
  title: string
  detail: string
}

export interface PersistedRuntimeStateV1 {
  latchedProtectedIds: string[]
  lastValidReadings: Record<string, RawQuotaReadingV1>
  logs: ProtectionLogEntryV1[]
}

// ---------------------------------------------------------------------------
// Constants & Normalization Helpers
// ---------------------------------------------------------------------------

export const MAX_CLOCK_SKEW_MS = 2 * 60_000
export const MAX_SNAPSHOT_BYTES = 220 * 1024

export const DEFAULT_SHORT_WINDOW_PERCENT: ThresholdRule = {
  warning: 35,
  protect: 30,
  reserve: 10,
  unit: '%',
  currency: null
}

export const DEFAULT_LONG_WINDOW_PERCENT: ThresholdRule = {
  warning: 20,
  protect: 15,
  reserve: 10,
  unit: '%',
  currency: null
}

export const DEFAULT_GLOBAL_POLICY: GlobalPolicyConfig = {
  monitoringEnabled: true,
  globalPausedUntil: null,
  statusBarMode: 'auto',
  pinnedTarget: null,
  defaultShortWindowPercent: { ...DEFAULT_SHORT_WINDOW_PERCENT },
  defaultLongWindowPercent: { ...DEFAULT_LONG_WINDOW_PERCENT },
  locale: 'auto'
}

export const DEFAULT_PROVIDER_POLICY: ProviderPolicyConfig = {
  mode: 'monitor_only',
  fallbackAccountKey: null,
  pausedUntil: null,
  hidden: false,
  allowCrossGroupSwitch: false
}

export const DEFAULT_ACCOUNT_POLICY_V2: AccountPolicyConfig = {
  protected: false,
  allowSwitchIn: false,
  crossWorkspaceConfirmed: false,
  confirmedWorkspaceCategory: null,
  autoRecover: true,
  pausedUntil: null,
  groupThresholds: {},
  archivedAt: null
}

export const DEFAULT_GUARD_SETTINGS_V2: GuardSettingsSnapshotV2 = {
  pollIntervalSeconds: 30,
  fastCheckIntervalSeconds: 12,
  notificationsEnabled: true,
  staleReadingMinutes: 15,
  switchGraceSeconds: 15,
  language: 'auto'
}

export function createEmptyConfigV2(batchId: string | null = null): GuardConfigV2 {
  return {
    schemaVersion: 2,
    global: {
      ...DEFAULT_GLOBAL_POLICY,
      defaultShortWindowPercent: { ...DEFAULT_SHORT_WINDOW_PERCENT },
      defaultLongWindowPercent: { ...DEFAULT_LONG_WINDOW_PERCENT }
    },
    providers: {},
    accounts: {},
    migration: {
      stage: 'none',
      batchId,
      migratedFromV1At: null,
      pendingAutoGrantAccountKeys: [],
      pendingReviewAccountKeys: [],
      conflictNotice: null
    }
  }
}

export function createEmptyRuntimeV2(batchId: string | null = null): PersistedRuntimeStateV2 {
  return {
    schemaVersion: 2,
    migrationBatchId: batchId,
    latchedProtectedGroups: [],
    pendingSelectionsByScope: {},
    knownActiveProviders: [],
    missingAccountStreaks: {},
    lastValidMetrics: {},
    logs: []
  }
}

export function runtimeKeyOf(runtime: RuntimeScope): string {
  if (runtime.kind === 'host') return 'host'
  if (runtime.kind === 'wsl') return `wsl:${runtime.distro || 'default'}`
  return 'unknown'
}

export function makeAccountKey(
  providerId: ProviderId,
  runtime: RuntimeScope,
  rawAccountId: string
): AccountKey {
  return `${providerId}:${runtimeKeyOf(runtime)}:${rawAccountId}`
}

export function makeSwitchScopeKey(
  providerId: ProviderId,
  runtime: RuntimeScope
): SwitchScopeKey {
  return `${providerId}:${runtimeKeyOf(runtime)}`
}

export function makeGroupLatchKey(accountKey: AccountKey, groupId: string): string {
  return `${accountKey}#${groupId}`
}

export function makeMetricCacheKey(
  accountKey: AccountKey,
  groupId: string,
  metricKey: string
): string {
  return `${accountKey}#${groupId}#${metricKey}`
}

export function parseRuntimeScope(rawRuntime: unknown, rawDistro?: unknown): RuntimeScope {
  if (rawRuntime === 'host') return { kind: 'host' }
  if (rawRuntime === 'wsl') {
    const distro = typeof rawDistro === 'string' && rawDistro.trim().length > 0 ? rawDistro.trim() : 'default'
    return { kind: 'wsl', distro }
  }
  return { kind: 'unknown' }
}

export function classifyWorkspaceCategory(
  workspaceLabel: string | null | undefined,
  authMethod?: string | null
): WorkspaceCategory {
  const auth = typeof authMethod === 'string' ? authMethod.trim().toLowerCase() : ''
  if (auth === 'enterprise' || auth === 'organization' || auth === 'workspace') {
    return 'organization'
  }

  const label = typeof workspaceLabel === 'string' ? workspaceLabel.trim() : ''
  if (label) {
    return /^personal(?:\s*\(\s*(?:free|go|plus|pro)\s*\))?$/i.test(label)
      ? 'personal'
      : 'organization'
  }
  return auth === 'consumer' || auth === 'personal' ? 'personal' : 'unknown'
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

export function sanitizeErrorText(raw: string | null | undefined, maxLen = 200): string {
  if (!raw || typeof raw !== 'string') return ''
  let text = raw.replace(/\s+/g, ' ').trim()
  // Mask email addresses
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => maskEmail(m))
  // Mask bearer/api-key/cookie-like tokens
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/gi, '[redacted]')
  // Mask local Unix/macOS user home paths
  text = text.replace(/\/(Users|home)\/[^/\s:'"]+/g, '/$1/[user]')
  // Mask local Windows user home paths
  text = text.replace(/[A-Za-z]:\\Users\\[^\\\s:'"]+/g, 'C:\\Users\\[user]')
  if (text.length > maxLen) {
    text = `${text.slice(0, Math.max(0, maxLen - 1))}…`
  }
  return text
}

export function isValidMetricValue(metric: Pick<RawMetricReading, 'semantic' | 'value'>): boolean {
  if (typeof metric.value !== 'number' || !Number.isFinite(metric.value)) return false
  if (metric.semantic === 'percent_remaining') {
    return metric.value >= 0 && metric.value <= 100
  }
  if (
    metric.semantic === 'count_remaining' ||
    metric.semantic === 'balance' ||
    metric.semantic === 'spend'
  ) {
    return metric.value >= 0
  }
  return false
}

export function classifyMetricWindow(
  windowMinutes: number | null,
  fallbackClass: 'short' | 'long' | 'none'
): 'short' | 'long' | 'none' {
  if (typeof windowMinutes === 'number' && Number.isFinite(windowMinutes) && windowMinutes > 0) {
    return windowMinutes <= 480 ? 'short' : 'long'
  }
  return fallbackClass
}

function clampNonNegative(value: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.min(max, value))
}

export function normalizeThresholdRule(
  partial: Partial<ThresholdRule> | null | undefined,
  direction: MetricDirection = 'higher_is_better',
  fallback: ThresholdRule = DEFAULT_SHORT_WINDOW_PERCENT
): ThresholdRule {
  const unit: ThresholdRule['unit'] =
    partial?.unit === '%' || partial?.unit === 'count' || partial?.unit === 'currency'
      ? partial.unit
      : fallback.unit
  const currency =
    unit === 'currency'
      ? typeof partial?.currency === 'string' && partial.currency.trim().length > 0
        ? partial.currency.trim().toUpperCase()
        : (fallback.currency ?? null)
      : null

  if (direction === 'lower_is_better') {
    const rawWarn = clampNonNegative(partial?.warning, fallback.warning)
    const rawProtect = clampNonNegative(partial?.protect, fallback.protect)
    const rawReserve = clampNonNegative(partial?.reserve, fallback.reserve)
    const warning = rawWarn
    const protect = Math.max(warning, rawProtect)
    const reserve = Math.max(protect, rawReserve)
    return {
      warning: unit === '%' ? Math.round(warning) : warning,
      protect: unit === '%' ? Math.round(protect) : protect,
      reserve: unit === '%' ? Math.round(reserve) : reserve,
      unit,
      currency
    }
  }

  if (unit === '%') {
    const reserve = Math.round(clampNonNegative(partial?.reserve, fallback.reserve, 80))
    const protect = Math.max(reserve, Math.round(clampNonNegative(partial?.protect, fallback.protect, 90)))
    const warning = Math.max(protect, Math.round(clampNonNegative(partial?.warning, fallback.warning, 95)))
    return { warning, protect, reserve, unit: '%', currency: null }
  }

  const reserve = clampNonNegative(partial?.reserve, fallback.reserve)
  const protect = Math.max(reserve, clampNonNegative(partial?.protect, fallback.protect))
  const warning = Math.max(protect, clampNonNegative(partial?.warning, fallback.warning))
  return { warning, protect, reserve, unit, currency }
}

export function normalizeProviderPolicy(
  partial?: Partial<ProviderPolicyConfig> | null
): ProviderPolicyConfig {
  return {
    mode: partial?.mode === 'auto_protect' ? 'auto_protect' : 'monitor_only',
    fallbackAccountKey:
      typeof partial?.fallbackAccountKey === 'string' && partial.fallbackAccountKey.length > 0
        ? partial.fallbackAccountKey
        : null,
    pausedUntil:
      typeof partial?.pausedUntil === 'number' && Number.isFinite(partial.pausedUntil)
        ? partial.pausedUntil
        : null,
    hidden: Boolean(partial?.hidden),
    allowCrossGroupSwitch: Boolean(partial?.allowCrossGroupSwitch)
  }
}

export function inferThresholdDirection(rule: Partial<ThresholdRule>): MetricDirection {
  return rule.unit !== '%' && typeof rule.warning === 'number' &&
    typeof rule.reserve === 'number' && rule.warning < rule.reserve
    ? 'lower_is_better'
    : 'higher_is_better'
}

export function normalizeAccountPolicyV2(
  partial?: Partial<AccountPolicyConfig> | null
): AccountPolicyConfig {
  const rawThresholds =
    partial?.groupThresholds && typeof partial.groupThresholds === 'object'
      ? partial.groupThresholds
      : {}
  const groupThresholds: Record<string, Record<string, ThresholdRule>> = {}
  for (const [groupId, metricsObj] of Object.entries(rawThresholds)) {
    if (!metricsObj || typeof metricsObj !== 'object') continue
    const cleanMetrics: Record<string, ThresholdRule> = {}
    for (const [metricKey, rule] of Object.entries(metricsObj)) {
      if (!rule || typeof rule !== 'object') continue
      const unit: ThresholdRule['unit'] =
        rule.unit === '%' || rule.unit === 'count' || rule.unit === 'currency' ? rule.unit : '%'
      const inferredDir = inferThresholdDirection({ ...rule, unit })
      cleanMetrics[metricKey] = normalizeThresholdRule(rule, inferredDir, {
        warning: 0,
        protect: 0,
        reserve: 0,
        unit,
        currency: rule.currency ?? null
      })
    }
    if (Object.keys(cleanMetrics).length > 0) {
      groupThresholds[groupId] = cleanMetrics
    }
  }

  const allowSwitchIn = Boolean(partial?.allowSwitchIn)
  const confirmedCategory =
    partial?.confirmedWorkspaceCategory === 'personal' ||
    partial?.confirmedWorkspaceCategory === 'organization' ||
    partial?.confirmedWorkspaceCategory === 'unknown'
      ? partial.confirmedWorkspaceCategory
      : null

  return {
    protected: Boolean(partial?.protected),
    allowSwitchIn,
    crossWorkspaceConfirmed: allowSwitchIn && Boolean(partial?.crossWorkspaceConfirmed),
    confirmedWorkspaceCategory: allowSwitchIn ? confirmedCategory : null,
    autoRecover: partial?.autoRecover !== false,
    pausedUntil:
      typeof partial?.pausedUntil === 'number' && Number.isFinite(partial.pausedUntil)
        ? partial.pausedUntil
        : null,
    groupThresholds,
    archivedAt:
      typeof partial?.archivedAt === 'number' && Number.isFinite(partial.archivedAt)
        ? partial.archivedAt
        : null
  }
}
