import {
  classifyWorkspaceCategory,
  makeAccountKey,
  maskEmail,
  parseRuntimeScope,
  sanitizeErrorText,
  type AccountKey,
  type ProviderCapabilities,
  type RawAccountSnapshot,
  type RawMetricReading,
  type RawProviderParseResult,
  type RuntimeScope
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
  type FastCheckSelection,
  type ProviderAdapter,
  type SwitchVerificationResult
} from './types'

const CODEX_CAPABILITIES: ProviderCapabilities = {
  display: true,
  alert: true,
  manualSwitch: true,
  autoSwitch: true,
  launchBlock: true,
  multiAccount: true,
  quotaGroups: false,
  fastCheck: true,
  switchImpact: 'provider_next_launch'
}

interface ParsedCodexAccountEntry {
  rawId: string
  email: string
  runtime: RuntimeScope
  accountKey: AccountKey
  workspaceLabel: string | null
  providerAccountId: string | null
  workspaceAccountId: string | null
}

function parseCodexAccountEntries(codexNode: Record<string, unknown>): {
  entries: ParsedCodexAccountEntry[]
  hasWsl: boolean
} {
  const list = Array.isArray(codexNode.accounts) ? codexNode.accounts : []
  const hasRuntimeMap = asRecord(codexNode.activeAccountIdsByRuntime) !== null
  const entries: ParsedCodexAccountEntry[] = []
  let hasWsl = false

  for (const item of list) {
    const rec = asRecord(item)
    if (!rec) continue
    const rawId = asString(rec.id)
    if (!rawId) continue

    let runtime: RuntimeScope
    if (rec.managedHomeRuntime !== undefined) {
      runtime = parseRuntimeScope(rec.managedHomeRuntime, rec.wslDistro)
    } else if (asString(rec.wslDistro)) {
      runtime = parseRuntimeScope('wsl', rec.wslDistro)
    } else if (!hasRuntimeMap) {
      runtime = { kind: 'host' }
    } else {
      runtime = { kind: 'unknown' }
    }

    if (runtime.kind === 'wsl') hasWsl = true

    entries.push({
      rawId,
      email: asString(rec.email) ?? 'unknown',
      runtime,
      accountKey: makeAccountKey('codex', runtime, rawId),
      workspaceLabel: asString(rec.workspaceLabel),
      providerAccountId: asString(rec.providerAccountId),
      workspaceAccountId: asString(rec.workspaceAccountId)
    })
  }

  return { entries, hasWsl }
}

function resolveCodexHostActiveId(
  codexNode: Record<string, unknown>,
  entries: ParsedCodexAccountEntry[],
  rateLimitsNode?: Record<string, unknown> | null
): { activeRawId: string | null; runtimeCertain: boolean } {
  const byRuntime = asRecord(codexNode.activeAccountIdsByRuntime)
  if (byRuntime && 'host' in byRuntime) {
    const hostId = asString(byRuntime.host)
    return { activeRawId: hostId, runtimeCertain: true }
  }

  const targetNode = asRecord(rateLimitsNode?.codexTarget)
  const targetRuntime = asString(targetNode?.runtime)
  const fallbackActive = asString(codexNode.activeAccountId)
  const hasNonHost = entries.some((e) => e.runtime.kind !== 'host')

  if (targetRuntime === 'host') {
    return { activeRawId: fallbackActive, runtimeCertain: true }
  }
  if (targetRuntime && targetRuntime !== 'host') {
    return { activeRawId: null, runtimeCertain: false }
  }
  if (hasNonHost) {
    return { activeRawId: null, runtimeCertain: false }
  }
  return { activeRawId: fallbackActive, runtimeCertain: true }
}

function buildCodexShareKey(entry: ParsedCodexAccountEntry): string | null {
  if (entry.providerAccountId && entry.workspaceAccountId) {
    return `codex:${entry.providerAccountId}:${entry.workspaceAccountId}`
  }
  if (entry.providerAccountId) {
    return `codex:${entry.providerAccountId}`
  }
  return null
}

function matchesReadingRuntime(
  readingAccountNode: Record<string, unknown> | null,
  accRuntime: RuntimeScope
): boolean {
  if (!readingAccountNode) return true
  const rawRuntime = asString(readingAccountNode.runtime)
  if (!rawRuntime) return true
  if (rawRuntime === 'host') return accRuntime.kind === 'host'
  if (rawRuntime === 'wsl') {
    if (accRuntime.kind !== 'wsl') return false
    const distro = asString(readingAccountNode.wslDistro)
    return !distro || distro === accRuntime.distro
  }
  return false
}

function parseCodexMetrics(
  rl: Record<string, unknown> | null,
  stableIdentity: boolean
): RawMetricReading[] {
  // Orca can keep the managed account while omitting its entire reading after
  // switching. Represent that gap explicitly so an empty group cannot look healthy.
  const quality = rl ? normalizeReadingQuality(rl.status) : 'unavailable'
  const updatedAt = asFiniteNumber(rl?.updatedAt) ?? 0
  const error = asString(rl?.error) ? sanitizeErrorText(asString(rl?.error)) : null
  const session = asRecord(rl?.session)
  const weekly = asRecord(rl?.weekly)
  const missingBoth = !session && !weekly
  const common = {
    updatedAt,
    quality,
    error,
    stableIdentity,
    resetTimeRequirement: 'required' as const
  }
  const metrics: RawMetricReading[] = []
  if (session || missingBoth) {
    metrics.push(
      buildPercentWindowMetric({
        ...common,
        metricKey: 'session',
        label: '5h',
        windowNode: session,
        defaultWindowClass: 'short'
      })
    )
  }
  if (weekly || missingBoth) {
    metrics.push(
      buildPercentWindowMetric({
        ...common,
        metricKey: 'weekly',
        label: 'Weekly',
        windowNode: weekly,
        defaultWindowClass: 'long'
      })
    )
  }
  return metrics
}

export const codexAdapter: ProviderAdapter = {
  id: 'codex',
  displayName: 'Codex',
  cliAgentName: 'codex',
  baseCapabilities: CODEX_CAPABILITIES,

  parseFullSnapshot(resultNode: Record<string, unknown>): RawProviderParseResult {
    const codexNode = asRecord(resultNode.codex)
    const rateLimits = asRecord(resultNode.rateLimits)
    const accountListAuthoritative = Boolean(codexNode && Array.isArray(codexNode.accounts))

    if (!codexNode) {
      return {
        providerId: 'codex',
        displayName: 'Codex',
        observation: 'unconfigured',
        observationReason: null,
        accountListAuthoritative: false,
        capabilities: CODEX_CAPABILITIES,
        activeAccountKey: null,
        selectedAccountKey: null,
        hasWslAccounts: false,
        accounts: [],
        systemDefaultShareKey: null,
        systemDefaultMaskedLabel: null,
        parseError: null
      }
    }

    const { entries, hasWsl } = parseCodexAccountEntries(codexNode)
    const { activeRawId, runtimeCertain } = resolveCodexHostActiveId(codexNode, entries, rateLimits)
    const knownHostById = new Map<string, ParsedCodexAccountEntry>()
    const knownById = new Map<string, ParsedCodexAccountEntry>()
    for (const e of entries) {
      knownById.set(e.rawId, e)
      if (e.runtime.kind === 'host') knownHostById.set(e.rawId, e)
    }

    const wslActiveRawIds = new Set<string>()
    const byRuntime = asRecord(codexNode.activeAccountIdsByRuntime)
    const wslMap = asRecord(byRuntime?.wsl)
    if (wslMap) {
      for (const v of Object.values(wslMap)) {
        const id = asString(v)
        if (id) wslActiveRawIds.add(id)
      }
    }

    const activeHostEntry =
      runtimeCertain && activeRawId ? (knownHostById.get(activeRawId) ?? null) : null
    const activeAccountKey = activeHostEntry?.accountKey ?? null

    // Map readings strictly by accountId (ignore codex-system-default and unknown IDs)
    const readingByAccountKey = new Map<
      AccountKey,
      { rl: Record<string, unknown>; matchesAccount: boolean }
    >()

    const inactiveList = Array.isArray(rateLimits?.inactiveCodexAccounts)
      ? rateLimits!.inactiveCodexAccounts
      : []
    for (const item of inactiveList) {
      const rec = asRecord(item)
      if (!rec) continue
      const accId = asString(rec.accountId)
      if (!accId) continue
      const entry = knownById.get(accId)
      if (!entry) continue // ignores codex-system-default
      const rl = asRecord(rec.rateLimits)
      if (!rl) continue
      const usageMeta = asRecord(rl.usageMetadata)
      const readingAcc = asRecord(usageMeta?.readingAccount)
      const readingAccId = asString(readingAcc?.accountId)
      const matches =
        (!readingAccId || readingAccId === accId) && matchesReadingRuntime(readingAcc, entry.runtime)
      readingByAccountKey.set(entry.accountKey, { rl, matchesAccount: matches })
    }

    const activeRl = asRecord(rateLimits?.codex)
    if (activeRl) {
      const usageMeta = asRecord(activeRl.usageMetadata)
      const readingAcc = asRecord(usageMeta?.readingAccount)
      const attemptedAcc = asRecord(usageMeta?.attemptedAccount)
      const readingAccId = asString(readingAcc?.accountId)
      const attemptedAccId = asString(attemptedAcc?.accountId)

      if (readingAccId) {
        const entry = knownById.get(readingAccId)
        if (entry) {
          const runtimeMatches = matchesReadingRuntime(readingAcc, entry.runtime)
          readingByAccountKey.set(entry.accountKey, {
            rl: activeRl,
            matchesAccount: runtimeMatches
          })
        }
      } else if (attemptedAccId) {
        const entry = knownById.get(attemptedAccId)
        if (entry && !readingByAccountKey.has(entry.accountKey)) {
          // Transient empty reading after switch or unverified readingAccount: keep visible but untrusted
          readingByAccountKey.set(entry.accountKey, { rl: activeRl, matchesAccount: false })
        }
      } else if (activeHostEntry && !readingByAccountKey.has(activeHostEntry.accountKey)) {
        readingByAccountKey.set(activeHostEntry.accountKey, { rl: activeRl, matchesAccount: false })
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
      const metrics = parseCodexMetrics(rl, entry.runtime.kind !== 'unknown')
      const hasValid = readingMatchesAccount && hasAnyValidMetric(metrics)
      if (hasValid) anyValidReading = true

      if (rl) {
        if (isExplicitNoQuotaRateLimit(rl, false)) {
          anyExplicitNoQuota = true
          if (!firstErrorReason)
            firstErrorReason = sanitizeErrorText(asString(rl.error) ?? 'No subscription quota')
        } else if (asString(rl.status) === 'error') {
          anyNonSubError = true
          if (!firstErrorReason)
            firstErrorReason = sanitizeErrorText(asString(rl.error) ?? 'Reading error')
        }
      }

      const isActive =
        entry.runtime.kind === 'host'
          ? entry.accountKey === activeAccountKey
          : entry.runtime.kind === 'wsl'
            ? wslActiveRawIds.has(entry.rawId)
            : false

      return {
        accountKey: entry.accountKey,
        providerId: 'codex',
        rawAccountId: entry.rawId,
        isPlatformLevel: false,
        runtime: entry.runtime,
        displayLabel: maskEmail(entry.email),
        workspaceLabel: entry.workspaceLabel,
        workspaceCategory: classifyWorkspaceCategory(entry.workspaceLabel),
        quotaShareKey: buildCodexShareKey(entry),
        isActive,
        isSelected: isActive,
        readingMatchesAccount,
        groups: [
          {
            groupId: 'default',
            label: 'Codex',
            requiredMetricKeys: ['session', 'weekly'],
            metrics,
            sharedPoolId: null
          }
        ]
      }
    })

    // System default conflict info (redacted, no raw email stored)
    const sysDef = asRecord(codexNode.systemDefault)
    let systemDefaultShareKey: string | null = null
    let systemDefaultMaskedLabel: string | null = null
    if (sysDef && sysDef.hasAuth !== false) {
      const sysEmail = asString(sysDef.email)
      const sysProviderAccId = asString(sysDef.providerAccountId)
      if (sysEmail) systemDefaultMaskedLabel = maskEmail(sysEmail)
      if (sysProviderAccId) {
        const matched = entries.find((e) => e.providerAccountId === sysProviderAccId)
        systemDefaultShareKey = matched ? buildCodexShareKey(matched) : `codex:${sysProviderAccId}`
      } else if (sysEmail) {
        const matched = entries.find((e) => e.email.toLowerCase() === sysEmail.toLowerCase())
        if (matched)
          systemDefaultShareKey = buildCodexShareKey(matched) ?? `codex-email:${matched.rawId}`
      }
    }

    const observation = determineObservation({
      hasValidReading: anyValidReading,
      parseError: null,
      hasNonSubscriptionError: anyNonSubError,
      hasExplicitNoQuotaEvidence: anyExplicitNoQuota,
      hasAuthoritativeManagedAccount: accountListAuthoritative && entries.length > 0
    })

    return {
      providerId: 'codex',
      displayName: 'Codex',
      observation,
      observationReason: observation === 'ready' ? null : firstErrorReason,
      accountListAuthoritative,
      capabilities: CODEX_CAPABILITIES,
      activeAccountKey,
      selectedAccountKey: activeAccountKey,
      hasWslAccounts: hasWsl,
      accounts,
      systemDefaultShareKey,
      systemDefaultMaskedLabel,
      parseError: null
    }
  },

  parseFastCheck(resultNode: Record<string, unknown>): FastCheckSelection | null {
    if (!Array.isArray(resultNode.accounts)) return null
    const { entries } = parseCodexAccountEntries(resultNode)
    const { activeRawId, runtimeCertain } = resolveCodexHostActiveId(resultNode, entries, null)
    const hostEntries = entries.filter((e) => e.runtime.kind === 'host')
    const activeHost =
      runtimeCertain && activeRawId ? (hostEntries.find((e) => e.rawId === activeRawId) ?? null) : null
    const activeKey = activeHost?.accountKey ?? null
    return {
      activeAccountKey: activeKey,
      selectedAccountKey: activeKey,
      runtimeCertain,
      knownAccountKeys: entries.map((e) => e.accountKey)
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
        detail: 'Unable to confirm host runtime selection after switch'
      }
    }
    if (selection.activeAccountKey === targetAccountKey) {
      return {
        state: 'confirmed_active',
        observedActiveKey: selection.activeAccountKey,
        observedSelectedKey: selection.selectedAccountKey,
        detail: 'Host active account confirmed'
      }
    }
    return {
      state: 'mismatch',
      observedActiveKey: selection.activeAccountKey,
      observedSelectedKey: selection.selectedAccountKey,
      detail: `Expected ${targetAccountKey}, observed ${selection.activeAccountKey ?? 'none'}`
    }
  },

  matchesLaunchAgent(agentName: string): boolean {
    return agentName === 'codex'
  },

  matchesWorkingAgent(agentName: string): boolean {
    return agentName === 'codex'
  }
}
