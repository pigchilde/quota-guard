import {
  classifyWorkspaceCategory,
  makeAccountKey,
  maskEmail,
  parseRuntimeScope,
  sanitizeErrorText,
  type ProviderCapabilities,
  type ProviderId,
  type RawAccountSnapshot,
  type RawMetricReading,
  type RawProviderParseResult
} from '../types'
import {
  asFiniteNumber,
  asRecord,
  asString,
  buildPercentWindowMetric,
  determineObservation,
  hasAnyValidMetric,
  isExplicitNoQuotaRateLimit,
  isMissingCredentialsRateLimit,
  normalizeReadingQuality,
  type ProviderAdapter
} from './types'

export interface PassiveProviderSpec {
  id: ProviderId
  displayName: string
  containerKey?: string
  rateLimitKey: string
  inactiveRateLimitKey?: string
  configuredFlagKeys?: string[]
  cliAgentName?: string | null
}

const PASSIVE_CAPABILITIES: ProviderCapabilities = {
  display: true,
  alert: true,
  manualSwitch: false,
  autoSwitch: false,
  launchBlock: false,
  multiAccount: false,
  quotaGroups: false,
  fastCheck: false,
  switchImpact: 'none'
}

function parseGenericMetrics(
  rl: Record<string, unknown> | null,
  stableIdentity: boolean
): RawMetricReading[] {
  if (!rl) return []
  const quality = normalizeReadingQuality(rl.status)
  const updatedAt = asFiniteNumber(rl.updatedAt) ?? 0
  const error = asString(rl.error) ? sanitizeErrorText(asString(rl.error)) : null
  const metrics: RawMetricReading[] = []

  const sessionNode = asRecord(rl.session)
  if (sessionNode) {
    metrics.push(
      buildPercentWindowMetric({
        metricKey: 'session',
        label: 'Session',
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

  const monthlyNode = asRecord(rl.monthly)
  if (monthlyNode) {
    metrics.push(
      buildPercentWindowMetric({
        metricKey: 'monthly',
        label: 'Monthly',
        windowNode: monthlyNode,
        defaultWindowClass: 'long',
        resetTimeRequirement: 'required',
        updatedAt,
        quality,
        error,
        stableIdentity
      })
    )
  }

  // Optional non-percent prepaid balance (e.g. DeepSeek)
  const balanceNode = asRecord(rl.prepaidBalance)
  if (balanceNode) {
    const amount = asFiniteNumber(balanceNode.amount ?? balanceNode.balance ?? balanceNode.remaining)
    const currency = asString(balanceNode.currency)?.toUpperCase() ?? null
    if (amount !== null) {
      metrics.push({
        metricKey: 'prepaid_balance',
        label: 'Balance',
        semantic: 'balance',
        direction: 'higher_is_better',
        value: amount,
        unit: currency ? 'currency' : 'unknown',
        currency,
        windowMinutes: null,
        windowClass: 'none',
        resetsAt: null,
        resetTimeRequirement: 'optional',
        updatedAt,
        quality,
        error,
        stableIdentity
      })
    }
  }

  // Optional API spend
  const spendNode = asRecord(rl.apiSpend)
  if (spendNode) {
    const amount = asFiniteNumber(spendNode.amount ?? spendNode.used ?? spendNode.spent)
    const currency = asString(spendNode.currency)?.toUpperCase() ?? null
    if (amount !== null) {
      metrics.push({
        metricKey: 'api_spend',
        label: 'Spend',
        semantic: 'spend',
        direction: 'lower_is_better',
        value: amount,
        unit: currency ? 'currency' : 'unknown',
        currency,
        windowMinutes: asFiniteNumber(spendNode.windowMinutes),
        windowClass: 'none',
        resetsAt: asFiniteNumber(spendNode.resetsAt),
        resetTimeRequirement: 'optional',
        updatedAt,
        quality,
        error,
        stableIdentity
      })
    }
  }

  return metrics
}

export function createPassiveAdapter(spec: PassiveProviderSpec): ProviderAdapter {
  const capabilities: ProviderCapabilities = {
    ...PASSIVE_CAPABILITIES,
    multiAccount: Boolean(spec.containerKey)
  }

  return {
    id: spec.id,
    displayName: spec.displayName,
    cliAgentName: spec.cliAgentName ?? null,
    baseCapabilities: capabilities,

    parseFullSnapshot(resultNode: Record<string, unknown>): RawProviderParseResult {
      const container = spec.containerKey ? asRecord(resultNode[spec.containerKey]) : null
      const rateLimits = asRecord(resultNode.rateLimits)
      const rl = asRecord(rateLimits?.[spec.rateLimitKey])
      const configuredFlag = (spec.configuredFlagKeys ?? []).some(
        (key) => rateLimits?.[key] === true
      )

      const rawList = container && Array.isArray(container.accounts) ? container.accounts : []
      const accountListAuthoritative = Boolean(
        (container && Array.isArray(container.accounts)) || (!spec.containerKey && rateLimits !== null)
      )

      const hasManagedAccounts = rawList.length > 0
      const inactiveList =
        spec.inactiveRateLimitKey && Array.isArray(rateLimits?.[spec.inactiveRateLimitKey])
          ? (rateLimits![spec.inactiveRateLimitKey] as unknown[])
          : []

      let anyValidReading = false
      let anyNonSubError = false
      let anyExplicitNoQuota = false
      let firstReason: string | null = null
      let hasWslAccounts = false

      const accounts: RawAccountSnapshot[] = []
      let activeAccountKey: string | null = null

      if (hasManagedAccounts) {
        const byRuntime = asRecord(container?.activeAccountIdsByRuntime)
        const hostActiveRawId =
          byRuntime && 'host' in byRuntime
            ? asString(byRuntime.host)
            : asString(container?.activeAccountId)

        const inactiveById = new Map<string, Record<string, unknown>>()
        for (const item of inactiveList) {
          const rec = asRecord(item)
          const accId = asString(rec?.accountId)
          const accRl = asRecord(rec?.rateLimits)
          if (accId && accRl) inactiveById.set(accId, accRl)
        }

        const topMeta = asRecord(rl?.usageMetadata)
        const topReadingAccId = asString(asRecord(topMeta?.readingAccount)?.accountId)

        for (const item of rawList) {
          const rec = asRecord(item)
          const rawId = asString(rec?.id)
          if (!rawId) continue
          const runtime =
            rec?.managedHomeRuntime !== undefined
              ? parseRuntimeScope(rec.managedHomeRuntime, rec.wslDistro)
              : { kind: 'host' as const }
          if (runtime.kind === 'wsl') hasWslAccounts = true

          const accountKey = makeAccountKey(spec.id, runtime, rawId)
          const isActive = runtime.kind === 'host' && rawId === hostActiveRawId
          if (isActive) activeAccountKey = accountKey

          let accRl: Record<string, unknown> | null = inactiveById.get(rawId) ?? null
          let readingMatchesAccount = accRl !== null
          if (!accRl && rl) {
            if (topReadingAccId === rawId) {
              accRl = rl
              readingMatchesAccount = true
            } else if (!topReadingAccId && (isActive || rawList.length === 1)) {
              accRl = rl
              readingMatchesAccount = false
            }
          }

          const metrics = parseGenericMetrics(accRl, runtime.kind !== 'unknown')
          const hasValid = hasAnyValidMetric(metrics)
          if (hasValid) anyValidReading = true

          if (accRl) {
            if (isExplicitNoQuotaRateLimit(accRl, configuredFlag)) {
              anyExplicitNoQuota = true
              if (!firstReason) firstReason = sanitizeErrorText(asString(accRl.error) ?? 'No subscription quota')
            } else if (asString(accRl.status) === 'error' && !isMissingCredentialsRateLimit(accRl)) {
              anyNonSubError = true
              if (!firstReason) firstReason = sanitizeErrorText(asString(accRl.error) ?? 'Reading error')
            }
          }

          const email = asString(rec?.email)
          const label = email ? maskEmail(email) : `${spec.displayName} (${rawId.slice(0, 6)})`
          const wsLabel = asString(rec?.workspaceLabel)

          accounts.push({
            accountKey,
            providerId: spec.id,
            rawAccountId: rawId,
            isPlatformLevel: false,
            runtime,
            displayLabel: label,
            workspaceLabel: wsLabel,
            workspaceCategory: classifyWorkspaceCategory(wsLabel),
            quotaShareKey: null,
            isActive,
            isSelected: isActive,
            readingMatchesAccount,
            groups: [
              {
                groupId: 'default',
                label: spec.displayName,
                requiredMetricKeys: metrics.map((m) => m.metricKey),
                metrics,
                sharedPoolId: null
              }
            ]
          })
        }
      } else if (rl || configuredFlag) {
        const metrics = parseGenericMetrics(rl, true)
        const hasValid = hasAnyValidMetric(metrics)
        if (hasValid) anyValidReading = true

        const explicitNoQuota = isExplicitNoQuotaRateLimit(rl, configuredFlag)
        const missingCreds = isMissingCredentialsRateLimit(rl) && !configuredFlag
        if (explicitNoQuota) {
          anyExplicitNoQuota = true
          firstReason = sanitizeErrorText(
            asString(rl?.error) ?? 'Configured without subscription quota'
          )
        } else if (!missingCreds && asString(rl?.status) === 'error') {
          anyNonSubError = true
          firstReason = sanitizeErrorText(asString(rl?.error) ?? 'Reading error')
        }

        if (hasValid) {
          const accountKey = makeAccountKey(spec.id, { kind: 'host' }, '__platform__')
          activeAccountKey = accountKey
          const planType = asString(rl?.planType)
          accounts.push({
            accountKey,
            providerId: spec.id,
            rawAccountId: '__platform__',
            isPlatformLevel: true,
            runtime: { kind: 'host' },
            displayLabel: planType ? `${spec.displayName} (${planType})` : spec.displayName,
            workspaceLabel: planType ? `Plan: ${planType}` : null,
            workspaceCategory: 'personal',
            quotaShareKey: `${spec.id}:__platform__`,
            isActive: true,
            isSelected: true,
            readingMatchesAccount: true,
            groups: [
              {
                groupId: 'default',
                label: spec.displayName,
                requiredMetricKeys: metrics.map((m) => m.metricKey),
                metrics,
                sharedPoolId: null
              }
            ]
          })
        }
      }

      const observation = determineObservation({
        hasValidReading: anyValidReading,
        parseError: null,
        hasNonSubscriptionError: anyNonSubError,
        hasExplicitNoQuotaEvidence: anyExplicitNoQuota,
        hasAuthoritativeManagedAccount: accountListAuthoritative && hasManagedAccounts
      })

      return {
        providerId: spec.id,
        displayName: spec.displayName,
        observation,
        observationReason: observation === 'ready' ? null : firstReason,
        accountListAuthoritative,
        capabilities,
        activeAccountKey,
        selectedAccountKey: activeAccountKey,
        hasWslAccounts,
        accounts,
        systemDefaultShareKey: null,
        systemDefaultMaskedLabel: null,
        parseError: null
      }
    }
  }
}

export const BUILTIN_PASSIVE_SPECS: PassiveProviderSpec[] = [
  {
    id: 'claude',
    displayName: 'Claude',
    containerKey: 'claude',
    rateLimitKey: 'claude',
    inactiveRateLimitKey: 'inactiveClaudeAccounts',
    cliAgentName: 'claude'
  },
  {
    id: 'copilot',
    displayName: 'GitHub Copilot',
    rateLimitKey: 'copilot',
    configuredFlagKeys: ['copilotAuthConfigured']
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    containerKey: 'opencode',
    rateLimitKey: 'opencodeGo',
    configuredFlagKeys: ['opencodeGoApiKeyConfigured'],
    cliAgentName: 'opencode'
  },
  {
    id: 'devin',
    displayName: 'Devin',
    containerKey: 'devin',
    rateLimitKey: 'devin',
    cliAgentName: 'devin'
  },
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    rateLimitKey: 'deepseek',
    configuredFlagKeys: ['deepseekApiKeyConfigured']
  },
  {
    id: 'kimi',
    displayName: 'Kimi',
    rateLimitKey: 'kimi'
  },
  {
    id: 'minimax',
    displayName: 'MiniMax',
    rateLimitKey: 'minimax',
    configuredFlagKeys: ['minimaxCookieConfigured', 'minimaxApiKeyConfigured']
  },
  {
    id: 'cursor',
    displayName: 'Cursor',
    rateLimitKey: 'cursor',
    configuredFlagKeys: ['cursorAuthConfigured']
  },
  {
    id: 'grok',
    displayName: 'Grok',
    rateLimitKey: 'grok',
    configuredFlagKeys: ['grokAuthConfigured']
  },
  {
    id: 'gemini',
    displayName: 'Gemini',
    rateLimitKey: 'gemini'
  },
  {
    id: 'muse',
    displayName: 'Muse',
    containerKey: 'muse',
    rateLimitKey: 'muse'
  },
  {
    id: 'mistral-vibe',
    displayName: 'Mistral Vibe',
    rateLimitKey: 'mistralVibe'
  }
]
