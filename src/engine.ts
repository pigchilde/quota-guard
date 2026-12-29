import type { OrcaStatusInfo, PairedEnvironmentInfo } from './cli'
import { formatMetricValue, tr } from './i18n'
import type { FastCheckSelection } from './providers/types'
import {
  classifyMetricWindow,
  createEmptyConfigV2,
  DEFAULT_PROVIDER_POLICY,
  isValidMetricValue,
  makeGroupLatchKey,
  makeMetricCacheKey,
  makeSwitchScopeKey,
  MAX_CLOCK_SKEW_MS,
  MAX_SNAPSHOT_BYTES,
  normalizeAccountPolicyV2,
  normalizeProviderPolicy,
  normalizeThresholdRule,
  type AccountHealthState,
  type AccountKey,
  type AccountPolicyConfig,
  type AccountViewV2,
  type AttentionItemV2,
  type DiscoveryStatus,
  type EnvironmentCheckItemV2,
  type EnvironmentCheckReportV2,
  type GuardConfigV2,
  type GuardSettingsSnapshotV2,
  type GuardSnapshotV2,
  type MetricViewV2,
  type PendingSelectionRecord,
  type ProtectionLogCategory,
  type ProtectionLogEntryV2,
  type ProtectionLogLevel,
  type ProviderCapabilities,
  type ProviderId,
  type ProviderObservation,
  type ProviderViewV2,
  type QuotaGroupViewV2,
  type RawAccountSnapshot,
  type RawFullSnapshotV2,
  type RawMetricReading,
  type RawProviderParseResult,
  type RawQuotaGroup,
  type ResolvedLocale,
  type SwitchScopeKey,
  type ThresholdRule
} from './types'

export interface GuardNotificationIntentV2 {
  key: string
  title: string
  body: string
  level: ProtectionLogLevel
}

export interface SwitchIntentV2 {
  scopeKey: SwitchScopeKey
  providerId: ProviderId
  fromAccountKey: AccountKey
  fromRawAccountId: string
  fromDisplayLabel: string
  toAccountKey: AccountKey
  toRawAccountId: string
  toDisplayLabel: string
  triggerGroupId: string
  reason: 'threshold_protection' | 'anti_switch_back'
  detail: string
}

export interface StatusBarPresentation {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}

export interface ScopeRuntimeState {
  lastSwitchAt: number | null
  lastSwitchTargetKey: AccountKey | null
  lastSwitchFromKey: AccountKey | null
  needsResync: boolean
}

export interface EvaluateInputV2 {
  random?: () => number
  now: number
  locale: ResolvedLocale
  cliOk: boolean
  cliError: string | null
  cliPath: string
  rawSnapshot: RawFullSnapshotV2 | null
  config: GuardConfigV2
  settings: GuardSettingsSnapshotV2
  runtimeRecoveryRequired: boolean
  // Only a fresh CLI list counts towards the two-observation archival threshold.
  freshObservation?: boolean
  previousProviders: ProviderViewV2[]
  latchedProtectedGroups: ReadonlySet<string>
  pendingSelectionsByScope: Record<SwitchScopeKey, PendingSelectionRecord>
  knownActiveProviders: ReadonlySet<ProviderId>
  missingAccountStreaks: Record<AccountKey, number>
  emptyProviderStreaks: Partial<Record<ProviderId, number>>
  lastValidMetrics: Record<string, RawMetricReading>
  scopeStates: Record<SwitchScopeKey, ScopeRuntimeState>
  orcaStatus: OrcaStatusInfo | null
  pairedEnvironments: PairedEnvironmentInfo[]
}

export interface EvaluateResultV2 {
  providers: ProviderViewV2[]
  attentionItems: AttentionItemV2[]
  nextConfigAccounts: Record<AccountKey, AccountPolicyConfig>
  configChanged: boolean
  nextLatchedProtectedGroups: Set<string>
  nextPendingSelectionsByScope: Record<SwitchScopeKey, PendingSelectionRecord>
  nextKnownActiveProviders: Set<ProviderId>
  nextMissingAccountStreaks: Record<AccountKey, number>
  nextEmptyProviderStreaks: Partial<Record<ProviderId, number>>
  nextLastValidMetrics: Record<string, RawMetricReading>
  switchIntents: SwitchIntentV2[]
  notifications: GuardNotificationIntentV2[]
  newLogs: ProtectionLogEntryV2[]
  envCheck: EnvironmentCheckReportV2
  statusBar: StatusBarPresentation
  providersNeedingWorkingAgentCheck: ProviderId[]
}

const RAPID_BURN_MIN_DELTA = 10
const RAPID_BURN_MIN_ELAPSED_MS = 10_000
const RAPID_BURN_MAX_ELAPSED_MS = 10 * 60_000
const ANTI_PING_PONG_WINDOW_MS = 5 * 60_000

const SEVERITY_RANK: Record<AccountHealthState, number> = {
  breached: 6,
  protected: 5,
  data_error: 4,
  warning: 3,
  paused: 2,
  normal: 1,
  unprotected: 0
}

export function isGlobalPaused(config: GuardConfigV2, now: number): boolean {
  return config.global.globalPausedUntil !== null && config.global.globalPausedUntil > now
}

export function isProviderPaused(config: GuardConfigV2, providerId: ProviderId, now: number): boolean {
  if (isGlobalPaused(config, now)) return true
  const pp = config.providers[providerId]
  return Boolean(pp && pp.pausedUntil !== null && pp.pausedUntil > now)
}

export function isAccountPaused(
  config: GuardConfigV2,
  providerId: ProviderId,
  policy: AccountPolicyConfig,
  now: number
): boolean {
  if (isProviderPaused(config, providerId, now)) return true
  return policy.pausedUntil !== null && policy.pausedUntil > now
}

/**
 * Strictly mutually exclusive 4-state discovery resolver (Design Doc Rev 3 Section 3.2)
 */
export function resolveDiscoveryStatus(input: {
  observation: ProviderObservation
  hasManagedAccounts: boolean
  wasKnownActive: boolean
  consecutiveAuthoritativeEmpty: number
}): DiscoveryStatus {
  const { observation, hasManagedAccounts, wasKnownActive, consecutiveAuthoritativeEmpty } = input
  if (observation === 'ready') return 'active'

  if (!wasKnownActive) {
    if (observation === 'unconfigured') return 'unconfigured'
    if (observation === 'configured_no_quota') return 'configured_no_quota'
    // observation === 'error'
    return hasManagedAccounts ? 'disconnected' : 'configured_no_quota'
  }

  // wasKnownActive === true
  if (observation === 'unconfigured') {
    if (!hasManagedAccounts && consecutiveAuthoritativeEmpty >= 2) {
      return 'unconfigured'
    }
    return 'disconnected'
  }
  // error or configured_no_quota after being active -> disconnected
  return 'disconnected'
}

export function resolveMetricThreshold(
  metric: RawMetricReading,
  groupId: string,
  policy: AccountPolicyConfig,
  config: GuardConfigV2
): { threshold: ThresholdRule | null; currencyMismatch: boolean } {
  const explicit = policy.groupThresholds[groupId]?.[metric.metricKey]
  if (explicit) {
    const normalized = normalizeThresholdRule(explicit, metric.direction, explicit)
    if (metric.unit === 'currency' || normalized.unit === 'currency') {
      if (!metric.currency || !normalized.currency || metric.currency !== normalized.currency) {
        return { threshold: normalized, currencyMismatch: true }
      }
    }
    if (metric.unit !== 'unknown' && normalized.unit !== metric.unit) {
      return { threshold: null, currencyMismatch: false }
    }
    return { threshold: normalized, currencyMismatch: false }
  }

  if (metric.semantic === 'percent_remaining' && metric.unit === '%') {
    const winClass = classifyMetricWindow(metric.windowMinutes, metric.windowClass)
    if (winClass === 'short') {
      return {
        threshold: normalizeThresholdRule(config.global.defaultShortWindowPercent, 'higher_is_better'),
        currencyMismatch: false
      }
    }
    if (winClass === 'long') {
      return {
        threshold: normalizeThresholdRule(config.global.defaultLongWindowPercent, 'higher_is_better'),
        currencyMismatch: false
      }
    }
  }

  // windowClass === 'none' or non-percent without explicit rule: never apply default % template
  return { threshold: null, currencyMismatch: false }
}

export function isMetricResetTimeValid(metric: RawMetricReading): boolean {
  if (metric.resetTimeRequirement === 'optional') return true
  if (metric.resetsAt !== null && Number.isFinite(metric.resetsAt)) return true
  if (metric.resetTimeRequirement === 'optional_when_unused') {
    return metric.semantic === 'percent_remaining' && metric.value === 100
  }
  return false
}

export function isMetricTrustedForWarning(params: {
  metric: RawMetricReading
  readingMatchesAccount: boolean
  currencyMismatch: boolean
  now: number
  staleMs: number
  inSwitchGrace: boolean
}): { trusted: boolean; isStale: boolean } {
  const { metric, readingMatchesAccount, currencyMismatch, now, staleMs, inSwitchGrace } = params
  const hasTimestamp = typeof metric.updatedAt === 'number' && Number.isFinite(metric.updatedAt) && metric.updatedAt > 0
  const futureSkew = hasTimestamp && metric.updatedAt > now + MAX_CLOCK_SKEW_MS
  const isStale = !inSwitchGrace && hasTimestamp && !futureSkew && now - metric.updatedAt > staleMs

  const trusted =
    isValidMetricValue(metric) &&
    metric.stableIdentity === true &&
    metric.semantic !== 'unknown' &&
    !currencyMismatch &&
    readingMatchesAccount === true &&
    metric.quality === 'ok' &&
    hasTimestamp &&
    !futureSkew &&
    !isStale

  return { trusted, isStale }
}

function metricHitsThreshold(
  metric: Pick<RawMetricReading, 'direction' | 'value'>,
  thresholdValue: number
): boolean {
  if (typeof metric.value !== 'number' || !Number.isFinite(metric.value)) return false
  if (metric.direction === 'lower_is_better') {
    return metric.value >= thresholdValue
  }
  return metric.value <= thresholdValue
}

function metricStrictlyBetterThan(
  metric: Pick<RawMetricReading, 'direction' | 'value'>,
  thresholdValue: number
): boolean {
  if (typeof metric.value !== 'number' || !Number.isFinite(metric.value)) return false
  if (metric.direction === 'lower_is_better') {
    return metric.value < thresholdValue
  }
  return metric.value > thresholdValue
}

function detectMetricRapidBurn(
  prev: RawMetricReading | undefined,
  curr: RawMetricReading
): boolean {
  if (!prev || curr.semantic !== 'percent_remaining' || prev.semantic !== 'percent_remaining') {
    return false
  }
  const winClass = classifyMetricWindow(curr.windowMinutes, curr.windowClass)
  if (winClass !== 'short') return false
  if (!isValidMetricValue(prev) || !isValidMetricValue(curr)) return false
  if (prev.quality !== 'ok' || curr.quality !== 'ok') return false
  // Rev 2/3 P1-4: require both resetsAt non-null and within 120s to prove same reset window
  if (
    prev.resetsAt === null ||
    curr.resetsAt === null ||
    !Number.isFinite(prev.resetsAt) ||
    !Number.isFinite(curr.resetsAt) ||
    Math.abs(prev.resetsAt - curr.resetsAt) > 120_000
  ) {
    return false
  }
  const elapsed = curr.updatedAt - prev.updatedAt
  if (elapsed < RAPID_BURN_MIN_ELAPSED_MS || elapsed > RAPID_BURN_MAX_ELAPSED_MS) return false
  // value is percent_remaining: consumption is prev.value - curr.value
  return prev.value! - curr.value! >= RAPID_BURN_MIN_DELTA
}

function isGroupCompleteAndHealthy(params: {
  group: QuotaGroupViewV2
  rawGroup: RawQuotaGroup
  readingMatchesAccount: boolean
  now: number
  staleMs: number
  inSwitchGrace: boolean
  checkMode: 'recovery' | 'candidate_trigger' | 'candidate_other'
}): boolean {
  const { group, rawGroup, readingMatchesAccount, now, staleMs, inSwitchGrace, checkMode } = params
  if (inSwitchGrace) return false
  if (!readingMatchesAccount) return false
  if (!rawGroup.requiredMetricKeys || rawGroup.requiredMetricKeys.length === 0) return false

  const viewByKey = new Map(group.metrics.map((m) => [m.metricKey, m]))
  const rawByKey = new Map(rawGroup.metrics.map((m) => [m.metricKey, m]))

  for (const reqKey of rawGroup.requiredMetricKeys) {
    const viewM = viewByKey.get(reqKey)
    const rawM = rawByKey.get(reqKey)
    if (!viewM || !rawM) return false

    const { trusted } = isMetricTrustedForWarning({
      metric: rawM,
      readingMatchesAccount,
      currencyMismatch: viewM.currencyMismatch,
      now,
      staleMs,
      inSwitchGrace: viewM.inSwitchGrace
    })
    if (!trusted) return false
    if (!isMetricResetTimeValid(rawM)) return false

    if (viewM.threshold) {
      if (checkMode === 'recovery') {
        if (!metricStrictlyBetterThan(rawM, viewM.threshold.protect)) return false
      } else if (checkMode === 'candidate_trigger') {
        if (!metricStrictlyBetterThan(rawM, viewM.threshold.warning)) return false
      } else {
        // candidate_other: must not be at/below protect
        if (!metricStrictlyBetterThan(rawM, viewM.threshold.protect)) return false
      }
    }
  }
  return true
}

function isCrossWorkspaceAllowed(source: AccountViewV2, candidate: AccountViewV2): boolean {
  if (!candidate.policy.allowSwitchIn) return false
  // Drift protection: candidate's confirmed category must match its current live category
  if (candidate.policy.confirmedWorkspaceCategory !== candidate.workspaceCategory) return false

  if (source.workspaceCategory === 'personal' && candidate.workspaceCategory === 'personal') {
    return true
  }
  return candidate.policy.crossWorkspaceConfirmed === true
}

export function isCandidateEligibleV2(params: {
  providerCapabilities: ProviderCapabilities
  source: AccountViewV2
  sourceGroup: QuotaGroupViewV2
  candidate: AccountViewV2
  rawCandidate: RawAccountSnapshot | undefined
  activeAccountKey: AccountKey | null
  selectedAccountKey: AccountKey | null
  knownAccountKeys?: ReadonlySet<AccountKey> | null
  scopeState?: ScopeRuntimeState
  config: GuardConfigV2
  now: number
  staleMs: number
}): boolean {
  const {
    providerCapabilities,
    source,
    sourceGroup,
    candidate,
    rawCandidate,
    activeAccountKey,
    selectedAccountKey,
    knownAccountKeys,
    scopeState,
    config,
    now,
    staleMs
  } = params

  // 1. Same provider, host runtime, known in fastCheck list (when provided)
  if (candidate.providerId !== source.providerId) return false
  if (candidate.runtime.kind !== 'host') return false
  if (knownAccountKeys && !knownAccountKeys.has(candidate.accountKey)) return false

  // 2. Not archived, allowSwitchIn, not paused
  if (candidate.policy.archivedAt !== null) return false
  if (!candidate.policy.allowSwitchIn) return false
  if (isAccountPaused(config, candidate.providerId, candidate.policy, now)) return false

  // 3. Not active, not selected, not source itself
  if (
    candidate.accountKey === source.accountKey ||
    candidate.accountKey === activeAccountKey ||
    candidate.accountKey === selectedAccountKey
  ) {
    return false
  }

  // 4. Dual-layer shared quota exclusion
  if (source.quotaShareKey !== null && candidate.quotaShareKey === source.quotaShareKey) {
    return false
  }
  const candGroup = candidate.groups.find((g) => g.groupId === sourceGroup.groupId)
  const rawCandGroup = rawCandidate?.groups.find((g) => g.groupId === sourceGroup.groupId)
  if (!candGroup || !rawCandGroup) return false
  if (sourceGroup.sharedPoolId !== null && candGroup.sharedPoolId === sourceGroup.sharedPoolId) {
    return false
  }

  // 5. Unified cross-workspace / organization authorization
  if (!isCrossWorkspaceAllowed(source, candidate)) return false

  // 6. Triggering group complete, healthy, not latched, not rapid-burning, strictly better than warning
  if (candGroup.latchedProtected || candGroup.rapidBurnDetected) return false
  if (
    !isGroupCompleteAndHealthy({
      group: candGroup,
      rawGroup: rawCandGroup,
      readingMatchesAccount: candidate.readingMatchesAccount,
      now,
      staleMs,
      inSwitchGrace: candidate.inSwitchGrace,
      checkMode: 'candidate_trigger'
    })
  ) {
    return false
  }

  // 7. Anti-ping-pong for provider-wide switches (multi-group providers like Antigravity)
  if (providerCapabilities.switchImpact === 'provider_next_launch') {
    for (const otherGroup of candidate.groups) {
      if (otherGroup.groupId === sourceGroup.groupId) continue
      if (otherGroup.latchedProtected || otherGroup.rapidBurnDetected) return false
      if (otherGroup.state === 'protected' || otherGroup.state === 'breached') return false
      const rawOther = rawCandidate?.groups.find((g) => g.groupId === otherGroup.groupId)
      if (rawOther && rawOther.requiredMetricKeys.length > 0) {
        if (
          !isGroupCompleteAndHealthy({
            group: otherGroup,
            rawGroup: rawOther,
            readingMatchesAccount: candidate.readingMatchesAccount,
            now,
            staleMs,
            inSwitchGrace: candidate.inSwitchGrace,
            checkMode: 'candidate_other'
          })
        ) {
          return false
        }
      }
    }

    if (
      scopeState?.lastSwitchFromKey === candidate.accountKey &&
      scopeState.lastSwitchAt !== null &&
      now - scopeState.lastSwitchAt < ANTI_PING_PONG_WINDOW_MS
    ) {
      return false
    }
  }

  return true
}

export function pickSwitchCandidateV2(params: {
  providerView: ProviderViewV2
  rawProvider: RawProviderParseResult
  source: AccountViewV2
  sourceGroup: QuotaGroupViewV2
  activeAccountKey: AccountKey | null
  selectedAccountKey: AccountKey | null
  knownAccountKeys?: ReadonlySet<AccountKey> | null
  scopeState?: ScopeRuntimeState
  config: GuardConfigV2
  now: number
  staleMs: number
  random: () => number
  preferredTargetKey?: AccountKey | null
}): AccountViewV2 | null {
  const {
    providerView,
    rawProvider,
    source,
    sourceGroup,
    activeAccountKey,
    selectedAccountKey,
    knownAccountKeys,
    scopeState,
    config,
    now,
    staleMs,
    random,
    preferredTargetKey
  } = params

  const rawByKey = new Map(rawProvider.accounts.map((a) => [a.accountKey, a]))
  const eligible = providerView.accounts.filter((candidate) =>
    isCandidateEligibleV2({
      providerCapabilities: providerView.capabilities,
      source,
      sourceGroup,
      candidate,
      rawCandidate: rawByKey.get(candidate.accountKey),
      activeAccountKey,
      selectedAccountKey,
      knownAccountKeys,
      scopeState,
      config,
      now,
      staleMs
    })
  )

  if (eligible.length === 0) return null

  if (preferredTargetKey) {
    const preferred = eligible.find((c) => c.accountKey === preferredTargetKey)
    if (preferred) return preferred
  }

  const nonFallback = eligible.filter((c) => !c.isFallback)
  if (nonFallback.length > 0) {
    return nonFallback[Math.floor(random() * nonFallback.length)] ?? nonFallback[0]
  }
  return eligible.find((c) => c.isFallback) ?? null
}

/**
 * Rev 3 P1-01: Synchronous last-mile re-evaluation right after fastCheck returns,
 * reusing the exact same 6.2 & 6.3 source-necessity and candidate eligibility logic.
 * Zero awaits between this check and `cli.selectAccount(...)`.
 */
export function reevaluateSwitchAtLastMile(params: {
  intent: SwitchIntentV2
  fast: FastCheckSelection | null
  providerView: ProviderViewV2 | undefined
  rawProvider: RawProviderParseResult | undefined
  config: GuardConfigV2
  settings: GuardSettingsSnapshotV2
  runtimeRecoveryRequired: boolean
  latchedProtectedGroups: ReadonlySet<string>
  pendingSelection: PendingSelectionRecord | undefined
  scopeState: ScopeRuntimeState | undefined
  now: number
  random?: () => number
}): { ok: true; intent: SwitchIntentV2 } | { ok: false; reason: string; needsResync: boolean } {
  const {
    intent,
    fast,
    providerView,
    rawProvider,
    config,
    settings,
    runtimeRecoveryRequired,
    latchedProtectedGroups,
    scopeState,
    now,
    random = Math.random
  } = params

  if (runtimeRecoveryRequired) {
    return { ok: false, reason: 'runtime_recovery_locked', needsResync: false }
  }
  if (!config.global.monitoringEnabled || isGlobalPaused(config, now)) {
    return { ok: false, reason: 'global_disabled_or_paused', needsResync: false }
  }
  if (!fast || !fast.runtimeCertain) {
    return { ok: false, reason: 'fast_check_uncertain', needsResync: true }
  }
  if (!providerView || !rawProvider) {
    return { ok: false, reason: 'provider_unavailable', needsResync: true }
  }
  if (!providerView.capabilities.autoSwitch) {
    return { ok: false, reason: 'provider_autoswitch_disabled', needsResync: false }
  }

  const pPolicy = normalizeProviderPolicy(config.providers[intent.providerId])
  if (pPolicy.mode !== 'auto_protect' || isProviderPaused(config, intent.providerId, now)) {
    return { ok: false, reason: 'provider_monitor_or_paused', needsResync: false }
  }
  if (providerView.capabilities.quotaGroups && !pPolicy.allowCrossGroupSwitch) {
    return { ok: false, reason: 'cross_group_switch_revoked', needsResync: false }
  }
  if (scopeState?.needsResync) {
    return { ok: false, reason: 'scope_needs_resync', needsResync: true }
  }

  const knownKeys = new Set<AccountKey>(fast.knownAccountKeys)
  const observedSourceKey = fast.selectedAccountKey ?? fast.activeAccountKey
  if (!observedSourceKey) {
    return { ok: false, reason: 'no_active_source', needsResync: false }
  }

  // A selected next-launch account can itself breach. Check its live policy and
  // latch below just like an active source, even when it is still pending.
  if (!knownKeys.has(observedSourceKey)) {
    return { ok: false, reason: 'source_missing_in_fast_check', needsResync: true }
  }

  // Verify the original target did not vanish from fastCheck when source didn't change
  if (observedSourceKey === intent.fromAccountKey && !knownKeys.has(intent.toAccountKey)) {
    return { ok: false, reason: 'target_missing_in_fast_check', needsResync: true }
  }

  // Re-evaluate source account with latest policies and latches
  const sourceView = providerView.accounts.find((a) => a.accountKey === observedSourceKey)
  const rawSource = rawProvider.accounts.find((a) => a.accountKey === observedSourceKey)
  if (!sourceView || !rawSource || sourceView.runtime.kind !== 'host') {
    return { ok: false, reason: 'source_not_host_or_missing', needsResync: true }
  }

  const latestSourcePolicy = normalizeAccountPolicyV2(config.accounts[observedSourceKey])
  if (
    !latestSourcePolicy.protected ||
    latestSourcePolicy.archivedAt !== null ||
    isAccountPaused(config, intent.providerId, latestSourcePolicy, now)
  ) {
    return { ok: false, reason: 'source_not_protected_or_paused', needsResync: false }
  }

  const staleMs = settings.staleReadingMinutes * 60_000

  // Determine whether observed source CURRENTLY requires switching (not merely protected===true!)
  let triggeringGroup: QuotaGroupViewV2 | null = null
  let sourceWasLatched = false
  for (const grp of sourceView.groups) {
    const latchKey = makeGroupLatchKey(observedSourceKey, grp.groupId)
    const isLatched = latchedProtectedGroups.has(latchKey)
    if (isLatched) {
      triggeringGroup = grp
      sourceWasLatched = true
      break
    }
    const rawGrp = rawSource.groups.find((g) => g.groupId === grp.groupId)
    if (!rawGrp) continue
    for (const rawM of rawGrp.metrics) {
      if (!rawGrp.requiredMetricKeys.includes(rawM.metricKey)) continue
      const { threshold, currencyMismatch } = resolveMetricThreshold(
        rawM,
        grp.groupId,
        latestSourcePolicy,
        config
      )
      if (!threshold || currencyMismatch) continue
      const { trusted } = isMetricTrustedForWarning({
        metric: rawM,
        readingMatchesAccount: rawSource.readingMatchesAccount,
        currencyMismatch,
        now,
        staleMs,
        inSwitchGrace: sourceView.inSwitchGrace
      })
      if (trusted && !sourceView.inSwitchGrace && metricHitsThreshold(rawM, threshold.protect)) {
        triggeringGroup = grp
        break
      }
    }
    if (triggeringGroup) break
  }

  if (!triggeringGroup) {
    return { ok: false, reason: 'source_recovered_or_healthy', needsResync: false }
  }

  // Refresh candidate account policies in providerView from latest config before picking
  const refreshedAccounts: AccountViewV2[] = providerView.accounts.map((acc) => {
    const latestPol = normalizeAccountPolicyV2(config.accounts[acc.accountKey])
    const rawAcc = rawProvider.accounts.find((r) => r.accountKey === acc.accountKey)
    const groups = acc.groups.map((grp) => {
      const rawGrp = rawAcc?.groups.find((rg) => rg.groupId === grp.groupId)
      const metrics = grp.metrics.map((m) => {
        const rawM = rawGrp?.metrics.find((rm) => rm.metricKey === m.metricKey)
        if (!rawM) return m
        const { threshold, currencyMismatch } = resolveMetricThreshold(
          rawM,
          grp.groupId,
          latestPol,
          config
        )
        return { ...m, threshold, currencyMismatch }
      })
      return {
        ...grp,
        latchedProtected: latchedProtectedGroups.has(makeGroupLatchKey(acc.accountKey, grp.groupId)),
        metrics
      }
    })
    return {
      ...acc,
      isFallback: pPolicy.fallbackAccountKey === acc.accountKey,
      policy: latestPol,
      latchedProtected: groups.some((g) => g.latchedProtected),
      groups
    }
  })

  const refreshedProviderView: ProviderViewV2 = {
    ...providerView,
    policy: pPolicy,
    activeAccountKey: fast.activeAccountKey,
    selectedAccountKey: fast.selectedAccountKey,
    accounts: refreshedAccounts
  }
  const refreshedSource = refreshedAccounts.find((a) => a.accountKey === observedSourceKey)!
  const refreshedGroup = refreshedSource.groups.find((g) => g.groupId === triggeringGroup!.groupId)!

  const preferredTarget =
    observedSourceKey === intent.fromAccountKey ? intent.toAccountKey : null

  const candidate = pickSwitchCandidateV2({
    providerView: refreshedProviderView,
    rawProvider,
    source: refreshedSource,
    sourceGroup: refreshedGroup,
    activeAccountKey: fast.activeAccountKey,
    selectedAccountKey: fast.selectedAccountKey,
    knownAccountKeys: knownKeys,
    scopeState,
    config,
    now,
    staleMs,
    random,
    preferredTargetKey: preferredTarget
  })

  if (!candidate) {
    return { ok: false, reason: 'no_eligible_candidate_on_recheck', needsResync: false }
  }

  const reason: SwitchIntentV2['reason'] =
    sourceWasLatched && observedSourceKey !== intent.fromAccountKey
      ? 'anti_switch_back'
      : intent.reason

  return {
    ok: true,
    intent: {
      scopeKey: makeSwitchScopeKey(intent.providerId, { kind: 'host' }),
      providerId: intent.providerId,
      fromAccountKey: refreshedSource.accountKey,
      fromRawAccountId: refreshedSource.rawAccountId,
      fromDisplayLabel: refreshedSource.displayLabel,
      toAccountKey: candidate.accountKey,
      toRawAccountId: candidate.rawAccountId,
      toDisplayLabel: candidate.displayLabel,
      triggerGroupId: refreshedGroup.groupId,
      reason,
      detail: `${refreshedSource.displayLabel} → ${candidate.displayLabel}`
    }
  }
}

function makeLog(
  now: number,
  seq: number,
  level: ProtectionLogLevel,
  category: ProtectionLogCategory,
  providerId: ProviderId | null,
  accountKey: AccountKey | null,
  displayLabel: string | null,
  title: string,
  detail: string
): ProtectionLogEntryV2 {
  return {
    id: `${now}-${seq}-${accountKey ?? providerId ?? 'global'}`,
    timestamp: now,
    level,
    category,
    providerId,
    accountKey,
    displayLabel,
    title,
    detail
  }
}

function isPostSwitchTransientMetric(
  accountKey: AccountKey,
  rawMetric: RawMetricReading,
  scopeState: ScopeRuntimeState | undefined,
  graceSeconds: number,
  now: number
): boolean {
  if (!scopeState || scopeState.lastSwitchAt === null || scopeState.lastSwitchTargetKey !== accountKey) {
    return false
  }
  if (now - scopeState.lastSwitchAt > graceSeconds * 1000) return false
  return rawMetric.updatedAt === 0 && rawMetric.value === null
}

export function buildEnvironmentCheckReportV2(input: {
  now: number
  locale: ResolvedLocale
  cliOk: boolean
  cliError: string | null
  cliPath: string
  runtimeRecoveryRequired: boolean
  rawSnapshot: RawFullSnapshotV2 | null
  providers: ProviderViewV2[]
  config: GuardConfigV2
  orcaStatus: OrcaStatusInfo | null
  pairedEnvironments: PairedEnvironmentInfo[]
}): EnvironmentCheckReportV2 {
  const {
    now,
    locale,
    cliOk,
    cliError,
    cliPath,
    runtimeRecoveryRequired,
    rawSnapshot,
    providers,
    config,
    orcaStatus,
    pairedEnvironments
  } = input
  const zh = locale === 'zh-CN'
  const items: EnvironmentCheckItemV2[] = []

  // 1. Orca runtime status
  if (orcaStatus?.ok && orcaStatus.running && orcaStatus.reachable) {
    items.push({
      id: 'orca-runtime',
      scope: 'global',
      label: zh ? 'Orca 运行状态' : 'Orca Runtime',
      status: 'ok',
      detail: zh
        ? `运行正常（v${orcaStatus.appVersion ?? 'unknown'}）· CLI: ${cliPath}`
        : `Running (v${orcaStatus.appVersion ?? 'unknown'}) · CLI: ${cliPath}`
    })
  } else {
    items.push({
      id: 'orca-runtime',
      scope: 'global',
      label: zh ? 'Orca 运行状态' : 'Orca Runtime',
      status: 'danger',
      detail: orcaStatus?.error
        ? `${zh ? '不可达' : 'Unreachable'}: ${orcaStatus.error}`
        : zh
          ? `无法连接 Orca runtime（CLI: ${cliPath}）`
          : `Cannot reach Orca runtime (CLI: ${cliPath})`
    })
  }

  // 2. Runtime recovery lock
  if (runtimeRecoveryRequired) {
    items.push({
      id: 'runtime-recovery-lock',
      scope: 'global',
      label: zh ? '运行态一致性保护锁' : 'Runtime Recovery Lock',
      status: 'danger',
      detail: zh
        ? '运行态记录缺失或损坏，自动保护已锁定为仅监控，请核对受保护账号后确认恢复。'
        : 'Runtime state missing or corrupted; auto-protect is locked to monitor-only until confirmed.'
    })
  }

  // 3. CLI reading health
  const activeProviders = providers.filter((p) => p.discoveryStatus === 'active')
  if (!cliOk) {
    items.push({
      id: 'cli-fetch',
      scope: 'global',
      label: zh ? '额度采集状态' : 'Quota Collection',
      status: 'danger',
      detail: zh ? `最近刷新失败：${cliError ?? '未知错误'}` : `Last refresh failed: ${cliError ?? 'unknown'}`
    })
  } else if (activeProviders.length === 0) {
    items.push({
      id: 'cli-fetch',
      scope: 'global',
      label: zh ? '活跃平台发现' : 'Active Providers',
      status: 'warning',
      detail: zh
        ? '当前未发现有有效额度或托管账号的平台，请在 Orca 中登录对应账号。'
        : 'No active provider with quota readings or managed accounts found.'
    })
  } else {
    items.push({
      id: 'cli-fetch',
      scope: 'global',
      label: zh ? '活跃平台发现' : 'Active Providers',
      status: 'ok',
      detail: zh
        ? `已发现 ${activeProviders.length} 个活跃平台（${activeProviders.map((p) => p.displayName).join('、')}）`
        : `Discovered ${activeProviders.length} active provider(s): ${activeProviders.map((p) => p.displayName).join(', ')}`
    })
  }

  // 4. Per-provider checks (Codex systemDefault, WSL/Hook boundaries, broken protected accounts)
  for (const p of providers) {
    if (p.discoveryStatus !== 'active' && p.discoveryStatus !== 'disconnected') continue
    const rawP = rawSnapshot?.providers.find((rp) => rp.providerId === p.providerId)

    if (p.discoveryStatus === 'disconnected') {
      items.push({
        id: `provider-disconnected:${p.providerId}`,
        scope: p.providerId,
        label: `${p.displayName} ${zh ? '读取状态' : 'Connectivity'}`,
        status: 'warning',
        detail: p.observationReason ?? (zh ? '平台失联，已暂停自动动作' : 'Provider disconnected; auto actions paused')
      })
    }

    const brokenProtected = p.accounts.filter(
      (a) => a.policy.protected && (a.state === 'data_error' || a.isStale)
    )
    if (brokenProtected.length > 0) {
      items.push({
        id: `provider-data:${p.providerId}`,
        scope: p.providerId,
        label: `${p.displayName} ${zh ? '受保护账号读数' : 'Protected Readings'}`,
        status: 'warning',
        detail: zh
          ? `${brokenProtected.length} 个受保护账号数据异常或已过期（已禁止自动解除保护）`
          : `${brokenProtected.length} protected account(s) have invalid/stale readings (auto-recovery blocked)`
      })
    }

    if (rawP?.systemDefaultShareKey) {
      const conflicts = p.accounts.filter(
        (a) => a.policy.protected && a.quotaShareKey === rawP.systemDefaultShareKey
      )
      if (conflicts.length > 0) {
        items.push({
          id: `system-default:${p.providerId}`,
          scope: p.providerId,
          label: `${p.displayName} ${zh ? '系统默认账号冲突' : 'System Default Conflict'}`,
          status: 'warning',
          detail: zh
            ? `本机系统默认登录为受保护账号 ${rawP.systemDefaultMaskedLabel ?? ''}，外部终端直接运行 CLI 会绕过保护。`
            : `System default login matches protected account ${rawP.systemDefaultMaskedLabel ?? ''}; external terminals may bypass protection.`
        })
      }
    }

    if (p.hasWslAccounts) {
      items.push({
        id: `wsl-boundary:${p.providerId}`,
        scope: p.providerId,
        label: `${p.displayName} ${zh ? 'WSL 与混合运行时边界' : 'WSL & Hybrid Runtime Boundary'}`,
        status: 'warning',
        detail: zh
          ? '检测到 host 与 WSL 混合账号：WSL 账号保持只读不自动切号；终端启动拦截在无法区分运行时覆盖受限。'
          : 'Hybrid host + WSL accounts detected: WSL accounts remain read-only; terminal launch block coverage is limited when runtime is ambiguous.'
      })
    }
  }

  // 5. Paired remote environments
  if (pairedEnvironments.length > 0) {
    const names = pairedEnvironments.map((e) => e.name).join(zh ? '、' : ', ')
    items.push({
      id: 'paired-environments',
      scope: 'global',
      label: zh ? '跨设备 / 远程主机风险' : 'Remote / Paired Hosts',
      status: 'warning',
      detail: zh
        ? `检测到 ${pairedEnvironments.length} 个配对环境（${names}），本插件仅监控本机，无法拦截其他设备消耗。`
        : `${pairedEnvironments.length} paired environment(s) (${names}) detected; Quota Guard only monitors this host.`
    })
  } else {
    items.push({
      id: 'paired-environments',
      scope: 'global',
      label: zh ? '跨设备 / 远程主机风险' : 'Remote / Paired Hosts',
      status: 'ok',
      detail: zh ? '未检测到其他已配对的远程 Orca 主机' : 'No paired remote Orca hosts detected'
    })
  }

  // 6. Hook & Chat launch boundary (explicit public disclosure)
  items.push({
    id: 'chat-launch-boundary',
    scope: 'global',
    label: zh ? 'Chat 与终端拦截边界' : 'Chat vs Terminal Launch Boundary',
    status: 'manual',
    detail: zh
      ? 'agent.launch.before 仅在终端启动 Agent CLI 时触发，不拦截结构化 Chat 会话或已打开会话；切号仅影响后续新启动任务。'
      : 'agent.launch.before only intercepts terminal CLI launches, not structured Chat sessions or already-open sessions; switching only affects subsequent launches.'
  })

  // 7. Orca built-in auto-switch manual verification
  items.push({
    id: 'orca-builtin-autoswitch',
    scope: 'global',
    label: zh ? 'Orca 内置自动切号设置' : 'Orca Built-in Auto-Switch',
    status: 'manual',
    detail: zh
      ? '请在 Orca 设置中确认内置自动切号/续跑不会切回受保护账号（该设置无法通过官方 CLI 自动核验）。'
      : 'Verify in Orca settings that built-in auto-switch will not switch back to protected accounts (cannot be verified via CLI).'
  })

  const hasDanger = items.some((i) => i.status === 'danger')
  const hasWarn = items.some((i) => i.status === 'warning' || i.status === 'manual')
  const overall: EnvironmentCheckReportV2['overall'] = hasDanger
    ? 'not_ready'
    : hasWarn
      ? 'partial'
      : 'ready'

  const summary =
    overall === 'not_ready'
      ? zh
        ? '未就绪：请先处理红色阻塞项'
        : 'Not Ready: resolve critical issues first'
      : overall === 'partial'
        ? zh
          ? '部分保护：存在需关注的环境风险或人工确认项'
          : 'Partial Protection: review warnings and manual boundaries'
        : zh
          ? '保护环境就绪'
          : 'Environment Ready'

  return { checkedAt: now, overall, summary, items }
}

// De-emphasize only confirmed inactive host accounts with no known shared quota.
function otherAccountKeys(providers: ProviderViewV2[], config: GuardConfigV2): Set<AccountKey> {
  const keys = new Set<AccountKey>()
  const pinnedKey = config.global.statusBarMode === 'pinned' ? config.global.pinnedTarget?.accountKey : null
  for (const p of providers) {
    const current = p.accounts.find((a) => a.isActive && a.accountKey === p.activeAccountKey)
    if (!current || current.runtime.kind !== 'host' || p.needsResync) continue
    const pools = new Set(current.groups.map((g) => g.sharedPoolId).filter(Boolean))
    for (const a of p.accounts) {
      if (a.isActive || a.isSelected || a.isPlatformLevel || a.runtime.kind !== 'host') continue
      if (a.accountKey === pinnedKey || a.accountKey === p.pendingSelection?.targetAccountKey) continue
      if (a.quotaShareKey && a.quotaShareKey === current.quotaShareKey) continue
      if (a.groups.some((g) => pools.has(g.sharedPoolId))) continue
      keys.add(a.accountKey)
    }
  }
  return keys
}

export function computeStatusBarV2(input: {
  config: GuardConfigV2
  locale: ResolvedLocale
  now: number
  cliOk: boolean
  cliError: string | null
  runtimeRecoveryRequired: boolean
  providers: ProviderViewV2[]
  attentionItems: AttentionItemV2[]
}): StatusBarPresentation {
  const {
    config,
    locale,
    now,
    cliOk,
    cliError,
    runtimeRecoveryRequired,
    providers,
    attentionItems
  } = input
  const zh = locale === 'zh-CN'

  if (!config.global.monitoringEnabled) {
    return {
      text: tr(locale, 'status.off').slice(0, 64),
      tone: 'neutral',
      tooltip: tr(locale, 'status.off.tip').slice(0, 256)
    }
  }

  if (isGlobalPaused(config, now)) {
    return {
      text: tr(locale, 'status.paused').slice(0, 64),
      tone: 'neutral',
      tooltip: tr(locale, 'status.paused.tip').slice(0, 256)
    }
  }

  if (runtimeRecoveryRequired) {
    return {
      text: tr(locale, 'status.recovery').slice(0, 64),
      tone: 'danger',
      tooltip: tr(locale, 'status.recovery.tip').slice(0, 256)
    }
  }

  const activeProviders = providers.filter(
    (p) => p.discoveryStatus === 'active' && !p.policy.hidden
  )
  const hasCachedData = activeProviders.some((p) => p.accounts.length > 0)
  const alertText = (key: string, n: number) =>
    tr(locale, locale === 'en' && n === 1 ? `${key}.one` : key, { n })

  // Rev 2/3 P2-04: Offline MUST NEVER show "normal", even with cached snapshots!
  if (!cliOk) {
    if (!hasCachedData) {
      return {
        text: tr(locale, 'status.offline').slice(0, 64),
        tone: 'danger',
        tooltip: `${zh ? 'Quota Guard 离线' : 'Quota Guard Offline'}: ${cliError ?? 'CLI unavailable'}`.slice(
          0,
          256
        )
      }
    }
    if (attentionItems.length > 0) {
      return {
        text: alertText('status.offline.alert', attentionItems.length).slice(0, 64),
        tone: 'danger',
        tooltip: `${zh ? 'CLI 离线（展示缓存）' : 'CLI Offline (cached)'} · ${cliError ?? ''}`.slice(0, 256)
      }
    }
    return {
      text: tr(locale, 'status.offline.cache').slice(0, 64),
      tone: 'warning',
      tooltip: `${zh ? 'CLI 离线（展示上次缓存）' : 'CLI Offline (showing last cache)'} · ${cliError ?? ''}`.slice(
        0,
        256
      )
    }
  }

  // Prioritize current alerts without changing the panel's list or protection state.
  if (attentionItems.length > 0) {
    const otherKeys = otherAccountKeys(activeProviders, config)
    const primary: AttentionItemV2[] = []
    const other: AttentionItemV2[] = []
    for (const item of attentionItems) {
      if (item.accountKey && otherKeys.has(item.accountKey)) other.push(item)
      else primary.push(item)
    }
    const otherLabel = tr(locale, 'status.other')
    const topLines = [...primary, ...other]
      .slice(0, 3)
      .map((a, index) => {
        const prefix = index >= primary.length ? `${otherLabel} · ` : ''
        return `${prefix}${a.providerName} ${a.displayLabel}: ${a.reason}`
      })
      .join(' | ')
    const summary = primary.length
      ? alertText('status.alert', primary.length)
      : alertText('status.other.alert', other.length)
    const hasDanger = primary.some((a) => a.severity === 'danger')
    return {
      text: summary.slice(0, 64),
      tone: hasDanger ? 'danger' : primary.length ? 'warning' : 'neutral',
      tooltip: `Quota Guard · ${topLines}`.slice(0, 256)
    }
  }

  // Pinned target
  if (config.global.statusBarMode === 'pinned' && config.global.pinnedTarget) {
    const pin = config.global.pinnedTarget
    const prov = activeProviders.find((p) => p.providerId === pin.providerId)
    const acc =
      prov?.accounts.find((a) => (pin.accountKey ? a.accountKey === pin.accountKey : a.isActive)) ??
      prov?.accounts[0]
    const grp =
      acc?.groups.find((g) => (pin.groupId ? g.groupId === pin.groupId : true)) ?? acc?.groups[0]
    const met =
      grp?.metrics.find((m) => (pin.metricKey ? m.metricKey === pin.metricKey : true)) ??
      grp?.metrics[0]
    if (prov && met) {
      const val = formatMetricValue(met)
      return {
        text: `QG ${prov.displayName} ${val}`.slice(0, 64),
        tone: 'success',
        tooltip: `Quota Guard · ${prov.displayName} (${acc?.displayLabel ?? ''}) ${met.label}: ${val}`.slice(
          0,
          256
        )
      }
    }
  }

  // Single active provider with a primary metric
  if (activeProviders.length === 1) {
    const prov = activeProviders[0]
    const acc = prov.accounts.find((a) => a.isActive) ?? prov.accounts[0]
    const primaryMetric = acc?.groups[0]?.metrics[0]
    if (primaryMetric && primaryMetric.value !== null) {
      const val = formatMetricValue(primaryMetric)
      return {
        text: `QG ${val}`.slice(0, 64),
        tone: 'success',
        tooltip: `Quota Guard · ${prov.displayName} ${acc.displayLabel}: ${primaryMetric.label} ${val}`.slice(
          0,
          256
        )
      }
    }
  }

  if (activeProviders.length > 0) {
    return {
      text: tr(locale, 'status.ok.multi', { n: activeProviders.length }).slice(0, 64),
      tone: 'success',
      tooltip: `Quota Guard · ${activeProviders.map((p) => p.displayName).join(', ')}`.slice(0, 256)
    }
  }

  return {
    text: tr(locale, 'status.ok.waiting').slice(0, 64),
    tone: 'neutral',
    tooltip: zh ? 'Quota Guard：等待平台额度数据' : 'Quota Guard: Waiting for provider quota data'
  }
}

/**
 * Rev 3 P2-04: Deterministic 4-tier snapshot byte budget enforcement (< 220 KiB UTF-8).
 */
export function enforceSnapshotByteBudget(
  snapshot: GuardSnapshotV2,
  maxBytes = MAX_SNAPSHOT_BYTES
): GuardSnapshotV2 {
  const byteSize = (obj: unknown) => Buffer.byteLength(JSON.stringify(obj), 'utf8')
  if (byteSize(snapshot) < maxBytes) return snapshot

  // Tier 1: truncate log detail to 200 chars
  let working: GuardSnapshotV2 = {
    ...snapshot,
    truncated: true,
    logs: snapshot.logs.map((l) => ({
      ...l,
      detail: l.detail.length > 200 ? `${l.detail.slice(0, 199)}…` : l.detail
    }))
  }
  if (byteSize(working) < maxBytes) return working

  // Tier 2: trim log count (100 -> 40 -> 15 -> 0)
  for (const limit of [40, 15, 0]) {
    working = { ...working, logs: working.logs.slice(0, limit), truncated: true }
    if (byteSize(working) < maxBytes) return working
  }

  // Tier 3: collapse inactive, healthy account details
  working = {
    ...working,
    truncated: true,
    providers: working.providers.map((p) => ({
      ...p,
      accounts: p.accounts.map((a) => {
        if (a.isActive || a.isSelected || a.state !== 'normal') return a
        return {
          ...a,
          summaryOnly: true,
          stateReason: a.stateReason.slice(0, 48),
          groups: a.groups.map((g) => ({
            ...g,
            stateReason: '',
            metrics: g.metrics.slice(0, 2).map((m) => ({
              ...m,
              error: null
            }))
          }))
        }
      })
    }))
  }
  if (byteSize(working) < maxBytes) return working

  // Tier 4 (Final guaranteed fallback): bounded summary-only payload
  let totalOmitted = 0
  const summarizedProviders: ProviderViewV2[] = working.providers.map((p) => {
    const important = p.accounts.filter(
      (a) =>
        a.isActive ||
        a.isSelected ||
        a.state === 'breached' ||
        a.state === 'protected' ||
        a.state === 'warning'
    )
    const kept = important.slice(0, 12).map((a) => ({
      ...a,
      summaryOnly: true,
      groups: a.groups.slice(0, 2).map((g) => ({
        ...g,
        stateReason: g.stateReason.slice(0, 40),
        metrics: g.metrics.slice(0, 2).map((m) => ({ ...m, error: null }))
      }))
    }))
    const omitted = Math.max(0, p.accounts.length - kept.length)
    totalOmitted += omitted
    return {
      ...p,
      accounts: kept,
      omittedAccountCount: omitted
    }
  })

  working = {
    ...working,
    truncated: true,
    summaryOnly: true,
    omittedAccountCount: totalOmitted,
    logs: [],
    attentionItems: working.attentionItems.slice(0, 20),
    workingAgents: working.workingAgents.slice(0, 10),
    providers: summarizedProviders
  }

  // Account policies also appear on the account views. Avoid transmitting a
  // second unbounded copy or the migration queues in a summary snapshot.
  if (byteSize(working) >= maxBytes) {
    working = {
      ...working,
      config: {
        ...working.config,
        accounts: {},
        migration: {
          ...working.config.migration,
          pendingAutoGrantAccountKeys: [],
          pendingReviewAccountKeys: working.config.migration.pendingReviewAccountKeys.slice(0, 20)
        }
      }
    }
  }
  // Bound the remaining nested fields, including individual custom policies.
  if (byteSize(working) >= maxBytes) {
    working = {
      ...working,
      omittedAccountCount: snapshot.providers.reduce((sum, p) => sum + p.accounts.length, 0),
      providers: working.providers.map((p) => ({
        ...p,
        omittedAccountCount: (p.omittedAccountCount ?? 0) + p.accounts.length,
        accounts: []
      })),
      envCheck: {
        ...working.envCheck,
        items: working.envCheck.items.slice(0, 10)
      }
    }
  }

  if (byteSize(working) >= maxBytes) {
    // Even a single provider, alert or environment check can exceed the budget.
    const config = createEmptyConfigV2()
    config.global = { ...working.config.global, pinnedTarget: null }
    working = {
      ...working,
      config,
      providers: [],
      attentionItems: [],
      workingAgents: [],
      cliPath: working.cliPath.slice(0, 120),
      cliError: working.cliError?.slice(0, 200) ?? null,
      runtimeRecoveryNotice: working.runtimeRecoveryNotice?.slice(0, 300) ?? null,
      envCheck: { ...working.envCheck, items: [], summary: working.envCheck.summary.slice(0, 120) }
    }
  }
  if (byteSize(working) >= maxBytes) throw new RangeError('Snapshot budget below minimum payload')
  return working
}

export function evaluateSnapshotV2(input: EvaluateInputV2): EvaluateResultV2 {
  const {
    now,
    locale,
    cliOk,
    cliError,
    cliPath,
    rawSnapshot,
    config,
    settings,
    runtimeRecoveryRequired,
    previousProviders,
    latchedProtectedGroups,
    pendingSelectionsByScope,
    knownActiveProviders,
    missingAccountStreaks,
    emptyProviderStreaks,
    lastValidMetrics,
    scopeStates,
    orcaStatus,
    pairedEnvironments
  } = input

  const random = input.random ?? Math.random
  const zh = locale === 'zh-CN'
  const staleMs = settings.staleReadingMinutes * 60_000
  const nextLatched = new Set<string>(latchedProtectedGroups)
  const nextPendingSelections: Record<SwitchScopeKey, PendingSelectionRecord> = {
    ...pendingSelectionsByScope
  }
  const nextKnownActive = new Set<ProviderId>(knownActiveProviders)
  const nextMissingStreaks: Record<AccountKey, number> = { ...missingAccountStreaks }
  const nextEmptyStreaks: Partial<Record<ProviderId, number>> = { ...emptyProviderStreaks }
  const nextLastValid: Record<string, RawMetricReading> = { ...lastValidMetrics }
  const nextConfigAccounts: Record<AccountKey, AccountPolicyConfig> = { ...config.accounts }
  let configChanged = false

  const prevProviderById = new Map(previousProviders.map((p) => [p.providerId, p]))
  const providers: ProviderViewV2[] = []
  const attentionItems: AttentionItemV2[] = []
  const switchIntents: SwitchIntentV2[] = []
  const notifications: GuardNotificationIntentV2[] = []
  const newLogs: ProtectionLogEntryV2[] = []
  const providersNeedingWorkingAgentCheck: ProviderId[] = []
  let logSeq = 0

  const globallyPaused = isGlobalPaused(config, now)

  if (!rawSnapshot) {
    // Offline with no new raw snapshot: preserve previous providers in cached/offline state
    const cachedProviders = previousProviders.map((p) => ({ ...p }))
    for (const p of cachedProviders) {
      if (p.discoveryStatus !== 'active') continue
      for (const acc of p.accounts) {
        if (acc.state === 'breached' || acc.state === 'protected' || acc.state === 'warning') {
          attentionItems.push({
            id: `att:${acc.accountKey}`,
            severity: acc.state === 'warning' ? 'warning' : 'danger',
            providerId: p.providerId,
            providerName: p.displayName,
            accountKey: acc.accountKey,
            displayLabel: acc.displayLabel,
            groupId: acc.groups[0]?.groupId ?? null,
            reason: acc.stateReason
          })
        }
      }
    }
    const envCheck = buildEnvironmentCheckReportV2({
      now,
      locale,
      cliOk,
      cliError,
      cliPath,
      runtimeRecoveryRequired,
      rawSnapshot: null,
      providers: cachedProviders,
      config,
      orcaStatus,
      pairedEnvironments
    })
    const statusBar = computeStatusBarV2({
      config,
      locale,
      now,
      cliOk,
      cliError,
      runtimeRecoveryRequired,
      providers: cachedProviders,
      attentionItems
    })
    return {
      providers: cachedProviders,
      attentionItems,
      nextConfigAccounts,
      configChanged: false,
      nextLatchedProtectedGroups: nextLatched,
      nextPendingSelectionsByScope: nextPendingSelections,
      nextKnownActiveProviders: nextKnownActive,
      nextMissingAccountStreaks: nextMissingStreaks,
      nextEmptyProviderStreaks: nextEmptyStreaks,
      nextLastValidMetrics: nextLastValid,
      switchIntents,
      notifications,
      newLogs,
      envCheck,
      statusBar,
      providersNeedingWorkingAgentCheck
    }
  }

  for (const rawProv of rawSnapshot.providers) {
    const pid = rawProv.providerId
    const prevProv = prevProviderById.get(pid)
    const prevAccByKey = new Map((prevProv?.accounts ?? []).map((a) => [a.accountKey, a]))
    const pPolicy = normalizeProviderPolicy(config.providers[pid] ?? DEFAULT_PROVIDER_POLICY)
    const wasKnownActive = nextKnownActive.has(pid)
    const hasManagedAccounts = rawProv.accounts.some((a) => !a.isPlatformLevel)

    // Track consecutive authoritative empty rounds for active -> unconfigured cleanup
    if (
      input.freshObservation !== false &&
      cliOk &&
      rawProv.parseError === null &&
      rawProv.accountListAuthoritative &&
      rawProv.observation === 'unconfigured' &&
      !hasManagedAccounts
    ) {
      nextEmptyStreaks[pid] = (nextEmptyStreaks[pid] ?? 0) + 1
    } else if (rawProv.observation !== 'unconfigured') {
      nextEmptyStreaks[pid] = 0
    }

    const discoveryStatus = resolveDiscoveryStatus({
      observation: rawProv.observation,
      hasManagedAccounts,
      wasKnownActive,
      consecutiveAuthoritativeEmpty: nextEmptyStreaks[pid] ?? 0
    })

    if (discoveryStatus === 'active') {
      nextKnownActive.add(pid)
    } else if (discoveryStatus === 'unconfigured' && wasKnownActive) {
      nextKnownActive.delete(pid)
    }

    // Authoritative missing-account archiving (Rev 3 Section 3.3)
    const presentKeys = new Set(rawProv.accounts.map((a) => a.accountKey))
    const canTrackMissing =
      input.freshObservation !== false && cliOk && rawProv.parseError === null && rawProv.accountListAuthoritative === true

    if (canTrackMissing) {
      for (const key of presentKeys) {
        if (nextMissingStreaks[key]) {
          delete nextMissingStreaks[key]
        }
        // Reappearance of previously archived account: clear archivedAt, reset allowSwitchIn!
        const existingPol = nextConfigAccounts[key]
        if (existingPol && existingPol.archivedAt !== null) {
          nextConfigAccounts[key] = {
            ...existingPol,
            archivedAt: null,
            allowSwitchIn: false,
            crossWorkspaceConfirmed: false,
            confirmedWorkspaceCategory: null
          }
          configChanged = true
          newLogs.push(
            makeLog(
              now,
              ++logSeq,
              'warning',
              'config',
              pid,
              key,
              rawProv.accounts.find((a) => a.accountKey === key)?.displayLabel ?? key,
              zh ? '已归档账号重新出现' : 'Archived account reappeared',
              zh
                ? '已恢复监控策略，并重置自动切入授权，需手动重新确认。'
                : 'Restored protection policy; auto switch-in reset and requires confirmation.'
            )
          )
        }
      }

      for (const [key, pol] of Object.entries(nextConfigAccounts)) {
        if (!key.startsWith(`${pid}:`)) continue
        if (presentKeys.has(key)) continue
        if (pol.archivedAt !== null) continue
        const streak = (nextMissingStreaks[key] ?? 0) + 1
        nextMissingStreaks[key] = streak
        if (streak >= 2) {
          nextConfigAccounts[key] = { ...pol, archivedAt: now }
          configChanged = true
          // Clear latches for archived account
          for (const lKey of Array.from(nextLatched)) {
            if (lKey.startsWith(`${key}#`)) nextLatched.delete(lKey)
          }
          newLogs.push(
            makeLog(
              now,
              ++logSeq,
              'info',
              'system',
              pid,
              key,
              null,
              zh ? '账号已归档' : 'Account archived',
              zh
                ? '连续 2 轮权威清单未出现该账号，已归档并移出候选池。'
                : 'Absent across 2 authoritative snapshots; archived and excluded from switching.'
            )
          )
        }
      }
    }

    // Reconcile pending selection (selected_pending_launch) across ticks and restarts
    const hostScopeKey = makeSwitchScopeKey(pid, { kind: 'host' })
    const hostScopeState = scopeStates[hostScopeKey]
    let pendingSel: PendingSelectionRecord | null = nextPendingSelections[hostScopeKey] ?? null

    if (pendingSel) {
      const targetStillPresent = presentKeys.has(pendingSel.targetAccountKey)
      if (
        !targetStillPresent ||
        rawProv.activeAccountKey === pendingSel.targetAccountKey ||
        (rawProv.selectedAccountKey !== null &&
          rawProv.selectedAccountKey !== pendingSel.targetAccountKey)
      ) {
        delete nextPendingSelections[hostScopeKey]
        pendingSel = null
      }
    } else if (
      rawProv.selectedAccountKey !== null &&
      rawProv.activeAccountKey !== null &&
      rawProv.selectedAccountKey !== rawProv.activeAccountKey &&
      presentKeys.has(rawProv.selectedAccountKey)
    ) {
      // Rebuild pending-launch selection state after restart
      pendingSel = { targetAccountKey: rawProv.selectedAccountKey, since: now }
      nextPendingSelections[hostScopeKey] = pendingSel
    }

    // A complete reading outage can still include the managed account list.
    if (discoveryStatus === 'disconnected' && !pPolicy.hidden) {
      attentionItems.push({
        id: `att:disconnected:${pid}`,
        severity: 'warning',
        providerId: pid,
        providerName: rawProv.displayName,
        accountKey: null,
        displayLabel: rawProv.displayName,
        groupId: null,
        reason: rawProv.observationReason ?? (zh ? '读取失败/已失联' : 'Disconnected / read failed')
      })
    }
    if (discoveryStatus === 'disconnected' && rawProv.accounts.length === 0 && prevProv) {
      providers.push({
        ...prevProv,
        discoveryStatus: 'disconnected',
        observation: rawProv.observation,
        observationReason: rawProv.observationReason,
        policy: pPolicy,
        pendingSelection: pendingSel,
        needsResync: Boolean(hostScopeState?.needsResync)
      })
      continue
    }

    const accountViews: AccountViewV2[] = []

    for (const rawAcc of rawProv.accounts) {
      const accKey = rawAcc.accountKey
      const prevAcc = prevAccByKey.get(accKey)
      let policy = normalizeAccountPolicyV2(nextConfigAccounts[accKey])

      // Drift check: if live workspaceCategory changed from confirmedWorkspaceCategory, revoke allowSwitchIn!
      if (
        policy.allowSwitchIn &&
        policy.confirmedWorkspaceCategory !== null &&
        policy.confirmedWorkspaceCategory !== rawAcc.workspaceCategory
      ) {
        policy = {
          ...policy,
          allowSwitchIn: false,
          crossWorkspaceConfirmed: false,
          confirmedWorkspaceCategory: null
        }
        nextConfigAccounts[accKey] = policy
        configChanged = true
        newLogs.push(
          makeLog(
            now,
            ++logSeq,
            'warning',
            'config',
            pid,
            accKey,
            rawAcc.displayLabel,
            zh ? '工作区类别变更，已撤销切入授权' : 'Workspace category changed; switch-in revoked',
            zh
              ? `${rawAcc.displayLabel} 工作区类别发生变更，已自动关闭允许切入。`
              : `${rawAcc.displayLabel} workspace category drifted; allowSwitchIn disabled.`
          )
        )
      }

      const accScopeKey = makeSwitchScopeKey(pid, rawAcc.runtime)
      const accScopeState = scopeStates[accScopeKey]
      const accountPaused = isAccountPaused(config, pid, policy, now)
      const isFallback = pPolicy.fallbackAccountKey === accKey

      const groupViews: QuotaGroupViewV2[] = []
      let accInSwitchGrace = false
      let accIsStale = false
      let accRapidBurn = false
      let accLatestUpdatedAt = 0

      for (const rawGrp of rawAcc.groups) {
        const latchKey = makeGroupLatchKey(accKey, rawGrp.groupId)
        const prevGrp = prevAcc?.groups.find((g) => g.groupId === rawGrp.groupId)
        const wasLatched = nextLatched.has(latchKey)

        // If protection is disabled, immediately clear latch and never rebuild it
        if (!policy.protected) {
          nextLatched.delete(latchKey)
        }

        let grpInGrace = false
        let grpRapidBurn = false
        const metricViews: MetricViewV2[] = []
        const effectiveRawMetrics: RawMetricReading[] = []

        for (const rawM of rawGrp.metrics) {
          const cacheKey = makeMetricCacheKey(accKey, rawGrp.groupId, rawM.metricKey)
          const inGrace = isPostSwitchTransientMetric(
            accKey,
            rawM,
            accScopeState,
            settings.switchGraceSeconds,
            now
          )
          if (inGrace) grpInGrace = true

          const cached = nextLastValid[cacheKey]
          const effM: RawMetricReading = inGrace && cached ? cached : rawM
          effectiveRawMetrics.push(effM)

          const { threshold, currencyMismatch } = resolveMetricThreshold(
            effM,
            rawGrp.groupId,
            policy,
            config
          )
          const { trusted, isStale } = isMetricTrustedForWarning({
            metric: effM,
            readingMatchesAccount: rawAcc.readingMatchesAccount,
            currencyMismatch,
            now,
            staleMs,
            inSwitchGrace: inGrace
          })

          if (isStale) accIsStale = true
          if (effM.updatedAt > accLatestUpdatedAt) accLatestUpdatedAt = effM.updatedAt

          const rapid =
            !inGrace &&
            trusted &&
            (detectMetricRapidBurn(lastValidMetrics[cacheKey], effM) ||
              (prevGrp?.rapidBurnDetected === true &&
                prevGrp.metrics.find((pm) => pm.metricKey === effM.metricKey)?.updatedAt ===
                  effM.updatedAt))
          if (rapid) grpRapidBurn = true

          if (!inGrace && trusted) {
            nextLastValid[cacheKey] = effM
          }

          let mState: AccountHealthState = 'normal'
          if (!policy.protected) {
            mState = 'unprotected'
          } else if (!config.global.monitoringEnabled || accountPaused) {
            mState = 'paused'
          } else if (inGrace && !currencyMismatch) {
            // Cached values are display-only. Never trust an unverified live identity
            // or turn a transient empty reading into an error or threshold event.
            mState = 'normal'
          } else if (currencyMismatch || !trusted) {
            mState = 'data_error'
          } else if (threshold) {
            if (metricHitsThreshold(effM, threshold.reserve)) mState = 'breached'
            else if (metricHitsThreshold(effM, threshold.protect)) mState = 'protected'
            else if (metricHitsThreshold(effM, threshold.warning)) mState = 'warning'
            else mState = 'normal'
          }

          metricViews.push({
            metricKey: effM.metricKey,
            label: effM.label,
            semantic: effM.semantic,
            direction: effM.direction,
            value: effM.value,
            unit: effM.unit,
            currency: effM.currency,
            windowMinutes: effM.windowMinutes,
            windowClass: classifyMetricWindow(effM.windowMinutes, effM.windowClass),
            resetsAt: effM.resetsAt,
            resetTimeRequirement: effM.resetTimeRequirement,
            updatedAt: effM.updatedAt,
            quality: inGrace ? 'refreshing' : effM.quality,
            error: inGrace ? null : effM.error,
            isStale,
            inSwitchGrace: inGrace,
            currencyMismatch,
            threshold,
            state: mState
          })
        }

        if (grpInGrace) accInSwitchGrace = true
        if (grpRapidBurn) accRapidBurn = true

        // Group-level state & latch transitions (Rev 3 Section 6.2: single valid metric latches; full required set recovers)
        let grpState: AccountHealthState
        let grpReason: string

        if (!policy.protected) {
          nextLatched.delete(latchKey)
          grpState = 'unprotected'
          grpReason = isFallback ? tr(locale, 'reason.fallback') : tr(locale, 'reason.unprotected')
        } else if (!config.global.monitoringEnabled || accountPaused) {
          grpState = 'paused'
          grpReason = !config.global.monitoringEnabled
            ? tr(locale, 'reason.globalOff')
            : tr(locale, 'reason.paused')
        } else {
          const requiredSet = new Set(rawGrp.requiredMetricKeys)
          const reqMetrics = metricViews.filter((m) =>
            requiredSet.size > 0 ? requiredSet.has(m.metricKey) : true
          )

          const breachedMetrics = reqMetrics.filter(
            (m) => m.state === 'breached' && !m.inSwitchGrace
          )
          const protectMetrics = reqMetrics.filter(
            (m) => m.state === 'protected' && !m.inSwitchGrace
          )
          const warnMetrics = reqMetrics.filter((m) => m.state === 'warning')
          const invalidMetrics = reqMetrics.filter((m) => m.state === 'data_error')

          const tempGroupView: QuotaGroupViewV2 = {
            groupId: rawGrp.groupId,
            label: rawGrp.label,
            requiredMetricKeys: rawGrp.requiredMetricKeys,
            sharedPoolId: rawGrp.sharedPoolId,
            state: 'normal',
            latchedProtected: wasLatched,
            rapidBurnDetected: grpRapidBurn,
            stateReason: '',
            metrics: metricViews
          }
          const effectiveRawGroup: RawQuotaGroup = {
            ...rawGrp,
            metrics: effectiveRawMetrics
          }

          if (breachedMetrics.length > 0 && policy.archivedAt === null) {
            nextLatched.add(latchKey)
            grpState = 'breached'
            grpReason = breachedMetrics
              .map((m) => `${m.label} ${formatMetricValue(m)}`)
              .join(zh ? '，' : ', ')
            grpReason = zh ? `已跌破保留线（${grpReason}）` : `Breached reserve (${grpReason})`

            if (prevGrp?.state !== 'breached') {
              newLogs.push(
                makeLog(
                  now,
                  ++logSeq,
                  'danger',
                  'protect',
                  pid,
                  accKey,
                  rawAcc.displayLabel,
                  zh ? '额度已越线' : 'Quota Breached',
                  grpReason
                )
              )
              notifications.push({
                key: `breached:${latchKey}`,
                title: `Quota Guard: ${rawProv.displayName} ${rawAcc.displayLabel}`,
                body: grpReason,
                level: 'danger'
              })
            }
          } else if (protectMetrics.length > 0 && policy.archivedAt === null) {
            nextLatched.add(latchKey)
            grpState = 'protected'
            grpReason = protectMetrics
              .map((m) => `${m.label} ${formatMetricValue(m)}`)
              .join(zh ? '，' : ', ')
            grpReason = zh ? `触发保护阈值（${grpReason}）` : `Hit protect threshold (${grpReason})`

            if (!wasLatched) {
              newLogs.push(
                makeLog(
                  now,
                  ++logSeq,
                  'danger',
                  'protect',
                  pid,
                  accKey,
                  rawAcc.displayLabel,
                  zh ? '触发额度保护' : 'Protection Triggered',
                  grpReason
                )
              )
              if (pPolicy.mode === 'monitor_only' || !rawProv.capabilities.autoSwitch) {
                notifications.push({
                  key: `protect-monitor:${latchKey}`,
                  title: `Quota Guard: ${rawProv.displayName} ${rawAcc.displayLabel}`,
                  body: grpReason,
                  level: 'warning'
                })
              }
            }
          } else if (wasLatched) {
            const canRecover =
              policy.autoRecover &&
              isGroupCompleteAndHealthy({
                group: tempGroupView,
                rawGroup: effectiveRawGroup,
                readingMatchesAccount: rawAcc.readingMatchesAccount,
                now,
                staleMs,
                inSwitchGrace: grpInGrace,
                checkMode: 'recovery'
              })

            if (canRecover) {
              nextLatched.delete(latchKey)
              grpState = warnMetrics.length > 0 || grpRapidBurn ? 'warning' : 'normal'
              grpReason = tr(locale, 'reason.recovered')
              newLogs.push(
                makeLog(
                  now,
                  ++logSeq,
                  'success',
                  'recover',
                  pid,
                  accKey,
                  rawAcc.displayLabel,
                  zh ? '已解除保护' : 'Protection Cleared',
                  grpReason
                )
              )
              notifications.push({
                key: `recovered:${latchKey}`,
                title: `Quota Guard: ${rawProv.displayName} ${rawAcc.displayLabel}`,
                body: grpReason,
                level: 'success'
              })
            } else {
              grpState = invalidMetrics.length > 0 ? 'data_error' : 'protected'
              grpReason =
                invalidMetrics.length > 0
                  ? tr(locale, 'reason.stale')
                  : policy.autoRecover
                    ? tr(locale, 'reason.waitRecover')
                    : tr(locale, 'reason.locked')
            }
          } else if (invalidMetrics.length > 0) {
            grpState = 'data_error'
            const mismatch = invalidMetrics.some((m) => m.currencyMismatch)
            grpReason = mismatch
              ? tr(locale, 'reason.currencyMismatch')
              : invalidMetrics.some((m) => m.isStale)
                ? tr(locale, 'reason.stale')
                : zh
                  ? `额度读取异常（${invalidMetrics[0].error ?? invalidMetrics[0].quality}）`
                  : `Reading invalid (${invalidMetrics[0].error ?? invalidMetrics[0].quality})`
            if (prevGrp && prevGrp.state !== 'data_error') {
              newLogs.push(
                makeLog(
                  now,
                  ++logSeq,
                  'warning',
                  'warn',
                  pid,
                  accKey,
                  rawAcc.displayLabel,
                  zh ? '额度数据异常' : 'Quota Data Error',
                  grpReason
                )
              )
            }
          } else if (warnMetrics.length > 0 || grpRapidBurn) {
            grpState = 'warning'
            const parts = warnMetrics.map((m) => `${m.label} ${formatMetricValue(m)}`)
            if (grpRapidBurn) parts.push(tr(locale, 'reason.rapidBurn'))
            grpReason = zh ? `预警：${parts.join('，')}` : `Warning: ${parts.join(', ')}`

            if (prevGrp?.state !== 'warning' || (grpRapidBurn && !prevGrp?.rapidBurnDetected)) {
              newLogs.push(
                makeLog(
                  now,
                  ++logSeq,
                  'warning',
                  'warn',
                  pid,
                  accKey,
                  rawAcc.displayLabel,
                  zh ? '额度预警' : 'Quota Warning',
                  grpReason
                )
              )
              notifications.push({
                key: `warn:${latchKey}:${grpRapidBurn ? 'burn' : 'threshold'}`,
                title: `Quota Guard: ${rawProv.displayName} ${rawAcc.displayLabel}`,
                body: grpReason,
                level: 'warning'
              })
            }
          } else {
            grpState = 'normal'
            grpReason = grpInGrace ? tr(locale, 'reason.refreshing') : tr(locale, 'reason.normal')
          }
        }

        groupViews.push({
          groupId: rawGrp.groupId,
          label: rawGrp.label,
          requiredMetricKeys: rawGrp.requiredMetricKeys,
          sharedPoolId: rawGrp.sharedPoolId,
          state: grpState,
          latchedProtected: nextLatched.has(latchKey),
          rapidBurnDetected: grpRapidBurn,
          stateReason: grpReason,
          metrics: metricViews
        })
      }

      // Account-level summary state = highest severity group
      let worstGroup = groupViews[0]
      for (const g of groupViews) {
        if (!worstGroup || SEVERITY_RANK[g.state] > SEVERITY_RANK[worstGroup.state]) {
          worstGroup = g
        }
      }
      const accState: AccountHealthState = worstGroup?.state ?? (policy.protected ? 'data_error' : 'unprotected')
      const accReason = worstGroup?.stateReason ?? tr(locale, 'reason.normal')
      const accLatched = groupViews.some((g) => g.latchedProtected)

      const accView: AccountViewV2 = {
        accountKey: accKey,
        providerId: pid,
        rawAccountId: rawAcc.rawAccountId,
        isPlatformLevel: rawAcc.isPlatformLevel,
        runtime: rawAcc.runtime,
        displayLabel: rawAcc.displayLabel,
        workspaceLabel: rawAcc.workspaceLabel,
        workspaceCategory: rawAcc.workspaceCategory,
        quotaShareKey: rawAcc.quotaShareKey,
        isActive: rawAcc.isActive,
        isSelected: rawAcc.isSelected,
        isFallback,
        readingMatchesAccount: rawAcc.readingMatchesAccount,
        policy,
        state: accState,
        latchedProtected: accLatched,
        isStale: accIsStale,
        inSwitchGrace: accInSwitchGrace,
        rapidBurnDetected: accRapidBurn,
        stateReason: accReason,
        readingUpdatedAt: accLatestUpdatedAt,
        groups: groupViews
      }
      accountViews.push(accView)

      if (
        discoveryStatus === 'active' &&
        (accState === 'breached' ||
          accState === 'protected' ||
          accState === 'warning' ||
          (policy.protected && accState === 'data_error'))
      ) {
        attentionItems.push({
          id: `att:${accKey}`,
          severity: accState === 'breached' || accState === 'protected' ? 'danger' : 'warning',
          providerId: pid,
          providerName: rawProv.displayName,
          accountKey: accKey,
          displayLabel: accView.displayLabel,
          groupId: worstGroup?.groupId ?? null,
          reason: accReason
        })
      }
    }

    const provView: ProviderViewV2 = {
      providerId: pid,
      displayName: rawProv.displayName,
      discoveryStatus,
      observation: rawProv.observation,
      observationReason: rawProv.observationReason,
      capabilities: rawProv.capabilities,
      policy: pPolicy,
      activeAccountKey: rawProv.activeAccountKey,
      selectedAccountKey: rawProv.selectedAccountKey,
      pendingSelection: pendingSel,
      needsResync: Boolean(hostScopeState?.needsResync),
      hasWslAccounts: rawProv.hasWslAccounts,
      accounts: accountViews
    }
    providers.push(provView)

    if (
      accountViews.some(
        (a) =>
          a.policy.protected &&
          (a.state === 'protected' || a.state === 'breached' || a.latchedProtected)
      )
    ) {
      providersNeedingWorkingAgentCheck.push(pid)
    }

    // Decide whether to emit a SwitchIntent for this provider's host scope
    const canAutoSwitch =
      !runtimeRecoveryRequired &&
      cliOk &&
      discoveryStatus === 'active' &&
      config.global.monitoringEnabled &&
      !globallyPaused &&
      rawProv.capabilities.autoSwitch &&
      pPolicy.mode === 'auto_protect' &&
      !isProviderPaused(config, pid, now) &&
      !hostScopeState?.needsResync &&
      (!rawProv.capabilities.quotaGroups || pPolicy.allowCrossGroupSwitch)

    if (canAutoSwitch) {
      // Evaluate against selectedAccountKey (next-launch target) if pending, else activeAccountKey
      const effectiveSourceKey =
        pendingSel?.targetAccountKey ?? rawProv.selectedAccountKey ?? rawProv.activeAccountKey
      const sourceAcc = effectiveSourceKey
        ? accountViews.find((a) => a.accountKey === effectiveSourceKey)
        : undefined

      const triggeringGroup = sourceAcc?.groups.find(
        (g) =>
          sourceAcc.policy.protected &&
          sourceAcc.runtime.kind === 'host' &&
          sourceAcc.state !== 'paused' &&
          (g.state === 'protected' || g.state === 'breached' || g.latchedProtected)
      )

      if (sourceAcc && triggeringGroup) {
        const candidate = pickSwitchCandidateV2({
          providerView: provView,
          rawProvider: rawProv,
          source: sourceAcc,
          sourceGroup: triggeringGroup,
          activeAccountKey: rawProv.activeAccountKey,
          selectedAccountKey: rawProv.selectedAccountKey,
          scopeState: hostScopeState,
          config,
          now,
          staleMs,
          random
        })

        if (candidate) {
          const latchKey = makeGroupLatchKey(sourceAcc.accountKey, triggeringGroup.groupId)
          const wasAlreadyLatched = latchedProtectedGroups.has(latchKey)
          const reason: SwitchIntentV2['reason'] = wasAlreadyLatched
            ? 'anti_switch_back'
            : 'threshold_protection'
          const detail = zh
            ? `${sourceAcc.displayLabel} ${wasAlreadyLatched ? '被重新选中' : triggeringGroup.stateReason}，${candidate.isFallback ? '切换到备用账号' : '切换到'} ${candidate.displayLabel}`
            : `${sourceAcc.displayLabel} ${wasAlreadyLatched ? 're-selected while latched' : triggeringGroup.stateReason}; switching to ${candidate.displayLabel}`
          switchIntents.push({
            scopeKey: hostScopeKey,
            providerId: pid,
            fromAccountKey: sourceAcc.accountKey,
            fromRawAccountId: sourceAcc.rawAccountId,
            fromDisplayLabel: sourceAcc.displayLabel,
            toAccountKey: candidate.accountKey,
            toRawAccountId: candidate.rawAccountId,
            toDisplayLabel: candidate.displayLabel,
            triggerGroupId: triggeringGroup.groupId,
            reason,
            detail
          })
        } else {
          notifications.push({
            key: `no-target:${sourceAcc.accountKey}`,
            title: zh ? 'Quota Guard 无法自动切号' : 'Quota Guard: No Eligible Target',
            body: zh
              ? `${rawProv.displayName} ${sourceAcc.displayLabel} 已触发保护，当前没有满足安全与授权条件的候选账号。`
              : `${rawProv.displayName} ${sourceAcc.displayLabel} triggered protection, but no eligible authorized candidate is available.`,
            level: 'danger'
          })
        }
      }
    }
  }

  // Sort attention items: danger before warning
  attentionItems.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'danger' ? -1 : 1))

  const envCheck = buildEnvironmentCheckReportV2({
    now,
    locale,
    cliOk,
    cliError,
    cliPath,
    runtimeRecoveryRequired,
    rawSnapshot,
    providers,
    config,
    orcaStatus,
    pairedEnvironments
  })

  const statusBar = computeStatusBarV2({
    config,
    locale,
    now,
    cliOk,
    cliError,
    runtimeRecoveryRequired,
    providers,
    attentionItems
  })

  return {
    providers,
    attentionItems,
    nextConfigAccounts,
    configChanged,
    nextLatchedProtectedGroups: nextLatched,
    nextPendingSelectionsByScope: nextPendingSelections,
    nextKnownActiveProviders: nextKnownActive,
    nextMissingAccountStreaks: nextMissingStreaks,
    nextEmptyProviderStreaks: nextEmptyStreaks,
    nextLastValidMetrics: nextLastValid,
    switchIntents,
    notifications,
    newLogs,
    envCheck,
    statusBar,
    providersNeedingWorkingAgentCheck
  }
}
