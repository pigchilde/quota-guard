import {
  classifyMetricWindow,
  classifyWorkspaceCategory,
  makeAccountKey,
  maskEmail,
  sanitizeErrorText,
  type AccountKey,
  type ProviderCapabilities,
  type RawAccountSnapshot,
  type RawMetricReading,
  type RawProviderParseResult,
  type RawQuotaGroup
} from '../types'
import {
  asFiniteNumber,
  asRecord,
  asString,
  buildPercentWindowMetric,
  determineObservation,
  hasAnyValidMetric,
  isExplicitNoQuotaRateLimit,
  normalizeReadingQuality,
  toRemainingPercent,
  type FastCheckSelection,
  type ProviderAdapter,
  type SwitchVerificationResult
} from './types'

const ANTIGRAVITY_CAPABILITIES: ProviderCapabilities = {
  display: true,
  alert: true,
  manualSwitch: true,
  autoSwitch: false,
  launchBlock: false,
  multiAccount: true,
  quotaGroups: true,
  fastCheck: true,
  switchImpact: 'provider_next_launch'
}

function normalizeGroupId(groupLabel: string): string {
  const lower = groupLabel.trim().toLowerCase()
  if (lower.includes('gemini')) return 'gemini'
  if (lower.includes('claude') || lower.includes('gpt') || lower === '3p') return '3p'
  const slug = lower.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return slug || 'default'
}

function expectedRequiredKeysForGroup(groupId: string, presentKeys: string[]): string[] {
  if (groupId === 'gemini') return ['gemini-5h', 'gemini-weekly']
  if (groupId === '3p') return ['3p-5h', '3p-weekly']
  return presentKeys
}

function parseAntigravityGroups(
  rl: Record<string, unknown> | null,
  stableIdentity: boolean
): RawQuotaGroup[] {
  if (!rl) return []
  const quality = normalizeReadingQuality(rl.status)
  const updatedAt = asFiniteNumber(rl.updatedAt) ?? 0
  const error = asString(rl.error) ? sanitizeErrorText(asString(rl.error)) : null
  const buckets = Array.isArray(rl.buckets) ? rl.buckets : []

  if (buckets.length > 0) {
    const byGroup = new Map<string, { label: string; metrics: RawMetricReading[] }>()
    for (const rawBucket of buckets) {
      const b = asRecord(rawBucket)
      if (!b) continue
      const metricKey = asString(b.id)
      if (!metricKey) continue
      const groupLabel = asString(b.group) ?? 'Antigravity'
      const groupId = normalizeGroupId(groupLabel)
      const windowMinutes = asFiniteNumber(b.windowMinutes)
      const windowClass = classifyMetricWindow(
        windowMinutes,
        metricKey.includes('5h') ? 'short' : metricKey.includes('weekly') ? 'long' : 'none'
      )
      const value = toRemainingPercent(b.usedPercent)
      const resetsAt = asFiniteNumber(b.resetsAt)
      const label =
        asString(b.windowName) ??
        asString(b.name) ??
        (windowClass === 'short' ? '5h' : windowClass === 'long' ? 'Weekly' : metricKey)

      const metric: RawMetricReading = {
        metricKey,
        label,
        semantic: 'percent_remaining',
        direction: 'higher_is_better',
        value,
        unit: '%',
        currency: null,
        windowMinutes,
        windowClass,
        resetsAt,
        // Real Antigravity 3p-5h has usedPercent=0 & resetsAt=null when unused
        resetTimeRequirement: windowClass === 'short' ? 'optional_when_unused' : 'required',
        updatedAt,
        quality: value === null && quality === 'ok' ? 'unavailable' : quality,
        error,
        stableIdentity
      }

      if (!byGroup.has(groupId)) {
        byGroup.set(groupId, { label: groupLabel, metrics: [] })
      }
      byGroup.get(groupId)!.metrics.push(metric)
    }

    const groups: RawQuotaGroup[] = []
    for (const [groupId, entry] of byGroup.entries()) {
      // Order short window before long window for clean UI display
      entry.metrics.sort((a, b) => {
        const order = (c: string) => (c === 'short' ? 0 : c === 'long' ? 1 : 2)
        return order(a.windowClass) - order(b.windowClass)
      })
      groups.push({
        groupId,
        label: entry.label,
        requiredMetricKeys: expectedRequiredKeysForGroup(
          groupId,
          entry.metrics.map((m) => m.metricKey)
        ),
        metrics: entry.metrics,
        sharedPoolId: null
      })
    }
    return groups
  }

  // Fallback when buckets are absent/empty: parse top-level session/weekly as default group
  const metrics: RawMetricReading[] = []
  const sessionNode = asRecord(rl.session)
  if (sessionNode) {
    metrics.push(
      buildPercentWindowMetric({
        metricKey: 'session',
        label: '5h',
        windowNode: sessionNode,
        defaultWindowClass: 'short',
        resetTimeRequirement: 'optional_when_unused',
        updatedAt,
        quality,
        error,
        stableIdentity
      })
    )
  }
  const weeklyNode = asRecord(rl.weekly)
  if (weeklyNode) {
    metrics.push(
      buildPercentWindowMetric({
        metricKey: 'weekly',
        label: 'Weekly',
        windowNode: weeklyNode,
        defaultWindowClass: 'long',
        resetTimeRequirement: 'required',
        updatedAt,
        quality,
        error,
        stableIdentity
      })
    )
  }
  if (metrics.length === 0) {
    metrics.push({
      metricKey: 'session',
      label: '5h',
      semantic: 'percent_remaining',
      direction: 'higher_is_better',
      value: null,
      unit: '%',
      currency: null,
      windowMinutes: null,
      windowClass: 'short',
      resetsAt: null,
      resetTimeRequirement: 'optional_when_unused',
      updatedAt,
      quality,
      error,
      stableIdentity
    })
  }
  return [
    {
      groupId: 'default',
      label: 'Antigravity',
      requiredMetricKeys: ['session', 'weekly'],
      metrics,
      sharedPoolId: null
    }
  ]
}

export const antigravityAdapter: ProviderAdapter = {
  id: 'antigravity',
  displayName: 'Antigravity',
  cliAgentName: 'antigravity',
  baseCapabilities: ANTIGRAVITY_CAPABILITIES,

  parseFullSnapshot(resultNode: Record<string, unknown>): RawProviderParseResult {
    const agyNode = asRecord(resultNode.antigravity)
    const rateLimits = asRecord(resultNode.rateLimits)
    const accountListAuthoritative = Boolean(agyNode && Array.isArray(agyNode.accounts))

    if (!agyNode) {
      return {
        providerId: 'antigravity',
        displayName: 'Antigravity',
        observation: 'unconfigured',
        observationReason: null,
        accountListAuthoritative: false,
        capabilities: ANTIGRAVITY_CAPABILITIES,
        activeAccountKey: null,
        selectedAccountKey: null,
        hasWslAccounts: false,
        accounts: [],
        systemDefaultShareKey: null,
        systemDefaultMaskedLabel: null,
        parseError: null
      }
    }

    const rawAccounts = Array.isArray(agyNode.accounts) ? agyNode.accounts : []
    const entries: Array<{
      rawId: string
      email: string
      authMethod: string | null
      accountKey: AccountKey
    }> = []

    for (const item of rawAccounts) {
      const rec = asRecord(item)
      if (!rec) continue
      const rawId = asString(rec.id)
      if (!rawId) continue
      entries.push({
        rawId,
        email: asString(rec.email) ?? 'unknown',
        authMethod: asString(rec.authMethod),
        accountKey: makeAccountKey('antigravity', { kind: 'host' }, rawId)
      })
    }

    const knownById = new Map(entries.map((e) => [e.rawId, e]))
    const activeRawId = asString(agyNode.activeAccountId)
    const selectedRawId = asString(agyNode.selectedAccountId) ?? activeRawId
    const activeAccountKey = activeRawId && knownById.has(activeRawId)
      ? knownById.get(activeRawId)!.accountKey
      : null
    const selectedAccountKey = selectedRawId && knownById.has(selectedRawId)
      ? knownById.get(selectedRawId)!.accountKey
      : null

    const readingByAccountKey = new Map<
      AccountKey,
      { rl: Record<string, unknown>; matchesAccount: boolean }
    >()

    // 1. Per-account readings from rateLimits.antigravityAccounts
    const agyAccReads = Array.isArray(rateLimits?.antigravityAccounts)
      ? rateLimits!.antigravityAccounts
      : []
    for (const item of agyAccReads) {
      const rec = asRecord(item)
      if (!rec) continue
      const accId = asString(rec.accountId)
      if (!accId) continue
      const entry = knownById.get(accId)
      if (!entry) continue
      const rl = asRecord(rec.rateLimits)
      if (!rl) continue
      const meta = asRecord(rl.usageMetadata)
      const readingAccId =
        asString(asRecord(meta?.readingAccount)?.accountId) ??
        asString(asRecord(meta?.account)?.id)
      const matches = !readingAccId || readingAccId === accId
      readingByAccountKey.set(entry.accountKey, { rl, matchesAccount: matches })
    }

    // 2. Inactive readings from rateLimits.inactiveAntigravityReads
    const inactiveReads = Array.isArray(rateLimits?.inactiveAntigravityReads)
      ? rateLimits!.inactiveAntigravityReads
      : []
    for (const item of inactiveReads) {
      const rec = asRecord(item)
      if (!rec) continue
      const accId = asString(rec.accountId)
      if (!accId) continue
      const entry = knownById.get(accId)
      if (!entry || readingByAccountKey.has(entry.accountKey)) continue
      const rl = asRecord(rec.rateLimits)
      if (!rl) continue
      const meta = asRecord(rl.usageMetadata)
      const readingAccId =
        asString(asRecord(meta?.readingAccount)?.accountId) ??
        asString(asRecord(meta?.account)?.id)
      const matches = !readingAccId || readingAccId === accId
      readingByAccountKey.set(entry.accountKey, { rl, matchesAccount: matches })
    }

    // 3. Top-level rateLimits.antigravity matched strictly by readingAccount/account.id
    const topRl = asRecord(rateLimits?.antigravity)
    if (topRl) {
      const meta = asRecord(topRl.usageMetadata)
      const readingAccId =
        asString(asRecord(meta?.readingAccount)?.accountId) ??
        asString(asRecord(meta?.account)?.id)
      if (readingAccId) {
        const entry = knownById.get(readingAccId)
        if (entry && !readingByAccountKey.has(entry.accountKey)) {
          readingByAccountKey.set(entry.accountKey, { rl: topRl, matchesAccount: true })
        }
      } else if (activeAccountKey && !readingByAccountKey.has(activeAccountKey)) {
        readingByAccountKey.set(activeAccountKey, { rl: topRl, matchesAccount: false })
      }
    }

    let anyValidReading = false
    let anyNonSubError = false
    let anyExplicitNoQuota = false
    let firstErrorReason: string | null = null

    const accounts: RawAccountSnapshot[] = entries.map((entry) => {
      const mapped = readingByAccountKey.get(entry.accountKey)
      const rl = mapped?.rl ?? null
      const readingMatchesAccount = mapped?.matchesAccount ?? false
      const groups = parseAntigravityGroups(rl, true)
      const hasValid =
        readingMatchesAccount && groups.some((g) => hasAnyValidMetric(g.metrics))
      if (hasValid) anyValidReading = true

      if (rl) {
        if (isExplicitNoQuotaRateLimit(rl, false)) {
          anyExplicitNoQuota = true
          if (!firstErrorReason) firstErrorReason = sanitizeErrorText(asString(rl.error) ?? 'No subscription quota')
        } else if (asString(rl.status) === 'error') {
          anyNonSubError = true
          if (!firstErrorReason) firstErrorReason = sanitizeErrorText(asString(rl.error) ?? 'Reading error')
        }
      }

      return {
        accountKey: entry.accountKey,
        providerId: 'antigravity',
        rawAccountId: entry.rawId,
        isPlatformLevel: false,
        runtime: { kind: 'host' },
        displayLabel: maskEmail(entry.email),
        workspaceLabel: entry.authMethod === 'consumer' ? 'Personal' : entry.authMethod,
        workspaceCategory: classifyWorkspaceCategory(null, entry.authMethod),
        quotaShareKey: `antigravity:${entry.rawId}`,
        isActive: entry.accountKey === activeAccountKey,
        isSelected: entry.accountKey === selectedAccountKey,
        readingMatchesAccount,
        groups
      }
    })

    const observation = determineObservation({
      hasValidReading: anyValidReading,
      parseError: null,
      hasNonSubscriptionError: anyNonSubError,
      hasExplicitNoQuotaEvidence: anyExplicitNoQuota,
      hasAuthoritativeManagedAccount: accountListAuthoritative && entries.length > 0
    })

    return {
      providerId: 'antigravity',
      displayName: 'Antigravity',
      observation,
      observationReason: observation === 'ready' ? null : firstErrorReason,
      accountListAuthoritative,
      capabilities: ANTIGRAVITY_CAPABILITIES,
      activeAccountKey,
      selectedAccountKey,
      hasWslAccounts: false,
      accounts,
      systemDefaultShareKey: null,
      systemDefaultMaskedLabel: null,
      parseError: null
    }
  },

  parseFastCheck(resultNode: Record<string, unknown>): FastCheckSelection | null {
    if (!Array.isArray(resultNode.accounts)) return null
    const knownAccountKeys: AccountKey[] = []
    const knownIds = new Set<string>()
    for (const item of resultNode.accounts) {
      const rec = asRecord(item)
      const id = asString(rec?.id)
      if (!id) continue
      knownIds.add(id)
      knownAccountKeys.push(makeAccountKey('antigravity', { kind: 'host' }, id))
    }
    const activeId = asString(resultNode.activeAccountId)
    const selectedId = asString(resultNode.selectedAccountId) ?? activeId
    return {
      activeAccountKey:
        activeId && knownIds.has(activeId)
          ? makeAccountKey('antigravity', { kind: 'host' }, activeId)
          : null,
      selectedAccountKey:
        selectedId && knownIds.has(selectedId)
          ? makeAccountKey('antigravity', { kind: 'host' }, selectedId)
          : null,
      runtimeCertain: true,
      knownAccountKeys
    }
  },

  verifySwitchResult(
    targetAccountKey: AccountKey,
    selection: FastCheckSelection | null
  ): SwitchVerificationResult {
    if (!selection || !selection.runtimeCertain) {
      return {
        state: 'verify_failed',
        observedActiveKey: selection?.activeAccountKey ?? null,
        observedSelectedKey: selection?.selectedAccountKey ?? null,
        detail: 'Unable to read Antigravity selection after switch'
      }
    }
    if (selection.activeAccountKey === targetAccountKey) {
      return {
        state: 'confirmed_active',
        observedActiveKey: selection.activeAccountKey,
        observedSelectedKey: selection.selectedAccountKey,
        detail: 'Antigravity active account confirmed'
      }
    }
    if (selection.selectedAccountKey === targetAccountKey) {
      return {
        state: 'selected_pending_launch',
        observedActiveKey: selection.activeAccountKey,
        observedSelectedKey: selection.selectedAccountKey,
        detail: 'Antigravity selection updated; takes effect on next launch'
      }
    }
    return {
      state: 'mismatch',
      observedActiveKey: selection.activeAccountKey,
      observedSelectedKey: selection.selectedAccountKey,
      detail: `Expected ${targetAccountKey}, observed selected=${selection.selectedAccountKey ?? 'none'}`
    }
  },

  matchesWorkingAgent(agentName: string): boolean {
    const lower = agentName.toLowerCase()
    return lower === 'antigravity' || lower === 'agy'
  }
}
