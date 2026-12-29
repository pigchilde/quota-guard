import {
  makeAccountKey,
  sanitizeErrorText,
  type ProviderCapabilities,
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

const ZCODE_CAPABILITIES: ProviderCapabilities = {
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

export const zcodeAdapter: ProviderAdapter = {
  id: 'zcode',
  displayName: 'ZCode',
  cliAgentName: null,
  baseCapabilities: ZCODE_CAPABILITIES,

  parseFullSnapshot(resultNode: Record<string, unknown>): RawProviderParseResult {
    const rateLimits = asRecord(resultNode.rateLimits)
    const rl = asRecord(rateLimits?.zcode)
    const configured = rateLimits?.zcodePlanApiKeyConfigured === true

    if (!rl && !configured) {
      return {
        providerId: 'zcode',
        displayName: 'ZCode',
        observation: 'unconfigured',
        observationReason: null,
        accountListAuthoritative: true,
        capabilities: ZCODE_CAPABILITIES,
        activeAccountKey: null,
        selectedAccountKey: null,
        hasWslAccounts: false,
        accounts: [],
        systemDefaultShareKey: null,
        systemDefaultMaskedLabel: null,
        parseError: null
      }
    }

    const quality = normalizeReadingQuality(rl?.status)
    const updatedAt = asFiniteNumber(rl?.updatedAt) ?? 0
    const error = asString(rl?.error) ? sanitizeErrorText(asString(rl?.error)) : null
    const planType = asString(rl?.planType)

    const metrics: RawMetricReading[] = []
    const sessionNode = asRecord(rl?.session)
    if (sessionNode) {
      metrics.push(
        buildPercentWindowMetric({
          metricKey: 'session',
          label: '5h',
          windowNode: sessionNode,
          defaultWindowClass: 'short',
          // Real ZCode session reading has usedPercent=0 & resetsAt=null when unused
          resetTimeRequirement: 'optional_when_unused',
          updatedAt,
          quality,
          error,
          stableIdentity: true
        })
      )
    }

    const weeklyNode = asRecord(rl?.weekly)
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
          stableIdentity: true
        })
      )
    }

    const monthlyNode = asRecord(rl?.monthly)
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
          stableIdentity: true
        })
      )
    }

    const hasValid = hasAnyValidMetric(metrics)
    const explicitNoQuota = isExplicitNoQuotaRateLimit(rl, configured)
    const hasNonSubError = !explicitNoQuota && quality === 'error'
    const missingCreds = isMissingCredentialsRateLimit(rl) && !configured

    const observation = missingCreds && !hasValid
      ? 'unconfigured'
      : determineObservation({
          hasValidReading: hasValid,
          parseError: null,
          hasNonSubscriptionError: hasNonSubError,
          hasExplicitNoQuotaEvidence: explicitNoQuota,
          hasAuthoritativeManagedAccount: false
        })

    const accountKey = makeAccountKey('zcode', { kind: 'host' }, '__platform__')
    const accounts =
      observation === 'unconfigured'
        ? []
        : [
            {
              accountKey,
              providerId: 'zcode' as const,
              rawAccountId: '__platform__',
              isPlatformLevel: true,
              runtime: { kind: 'host' as const },
              displayLabel: planType ? `ZCode (${planType})` : 'ZCode Plan',
              workspaceLabel: planType ? `Plan: ${planType}` : null,
              workspaceCategory: 'personal' as const,
              quotaShareKey: 'zcode:__platform__',
              isActive: true,
              isSelected: true,
              readingMatchesAccount: true,
              groups: [
                {
                  groupId: 'default',
                  label: 'ZCode',
                  requiredMetricKeys: metrics.map((m) => m.metricKey),
                  metrics,
                  sharedPoolId: null
                }
              ]
            }
          ]

    return {
      providerId: 'zcode',
      displayName: 'ZCode',
      observation,
      observationReason: observation === 'ready' ? null : error,
      accountListAuthoritative: true,
      capabilities: ZCODE_CAPABILITIES,
      activeAccountKey: accounts.length > 0 ? accountKey : null,
      selectedAccountKey: accounts.length > 0 ? accountKey : null,
      hasWslAccounts: false,
      accounts,
      systemDefaultShareKey: null,
      systemDefaultMaskedLabel: null,
      parseError: null
    }
  }
}
