import type { OrcaWorkerApi } from 'orca/worker'
import { OrcaCliClient, type OrcaStatusInfo, type PairedEnvironmentInfo } from './cli'
import {
  buildEnvironmentCheckReportV2,
  computeStatusBarV2,
  enforceSnapshotByteBudget,
  evaluateSnapshotV2,
  isGlobalPaused,
  isProviderPaused,
  reevaluateSwitchAtLastMile,
  type GuardNotificationIntentV2,
  type ScopeRuntimeState,
  type SwitchIntentV2
} from './engine'
import { localized, resolveLocale } from './i18n'
import type {
  PausePreset,
  SetAccountPolicyInput,
  SetProviderPauseInput,
  SetProviderPolicyInput,
  SwitchAccountNowInput,
  SwitchAccountNowResult
} from './protocol'
import { createDefaultRegistry, type ProviderRegistry } from './providers/registry'
import type { FastCheckSelection, SwitchVerifyState } from './providers/types'
import {
  applyDeferredCodexMigrationGrants,
  loadAndMigrateStorage,
  normalizePinnedTarget,
  saveConfigV2,
  saveRuntimeStateV2,
  type StorageLike
} from './storage'
import {
  createEmptyConfigV2,
  DEFAULT_GUARD_SETTINGS_V2,
  DEFAULT_LONG_WINDOW_PERCENT,
  DEFAULT_PROVIDER_POLICY,
  DEFAULT_SHORT_WINDOW_PERCENT,
  inferThresholdDirection,
  makeMetricCacheKey,
  makeSwitchScopeKey,
  normalizeAccountPolicyV2,
  normalizeProviderPolicy,
  normalizeThresholdRule,
  sanitizeErrorText,
  type AccountKey,
  type AccountViewV2,
  type AttentionItemV2,
  type GlobalPolicyConfig,
  type GuardConfigV2,
  type GuardSettingsSnapshotV2,
  type GuardSnapshotV2,
  type LocalePreference,
  type PendingSelectionRecord,
  type PersistedRuntimeStateV2,
  type ProtectionLogCategory,
  type ProtectionLogEntryV2,
  type ProtectionLogLevel,
  type ProviderId,
  type ProviderViewV2,
  type RawFullSnapshotV2,
  type RawMetricReading,
  type ResolvedLocale,
  type SwitchScopeKey,
  type WorkingAgentSummaryV2
} from './types'

const STATUS_BAR_ID = 'quota-guard-status'
export const PLUGIN_VERSION = '2.0.1'
const MAX_LOGS = 100
const NOTIFICATION_COOLDOWN_MS = 3 * 60 * 1000
const ENV_CHECK_TTL_MS = 5 * 60 * 1000
const MAX_FAST_CHECK_CONCURRENCY = 2
const MAX_FAST_CHECK_BACKOFF_MS = 5 * 60 * 1000

export interface WorkerDependencies {
  cli?: OrcaCliClient
  registry?: ProviderRegistry
  now?: () => number
  random?: () => number
  startTimers?: boolean
  autoInitialRefresh?: boolean
}

export interface GuardWorkerController {
  refreshFull(forceEnvCheck?: boolean): Promise<GuardSnapshotV2>
  runFastCheck(): Promise<void>
  dispose(): void
}

let activeController: GuardWorkerController | null = null

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(min, Math.min(max, Math.round(raw)))
}

function computePauseUntil(preset: PausePreset, now: number): number | null {
  if (preset === 'none') return null
  if (preset === '30m') return now + 30 * 60 * 1000
  if (preset === '1h') return now + 60 * 60 * 1000
  const tomorrow = new Date(now)
  tomorrow.setHours(24, 0, 0, 0)
  return tomorrow.getTime()
}

function getEffectiveLocale(config: GuardConfigV2, settings: GuardSettingsSnapshotV2): ResolvedLocale {
  const pref: LocalePreference =
    config.global.locale !== 'auto' ? config.global.locale : settings.language
  return resolveLocale(pref)
}

export function createGuardWorker(
  orca: OrcaWorkerApi,
  deps: WorkerDependencies = {}
): GuardWorkerController {
  const cli = deps.cli ?? new OrcaCliClient()
  const registry = deps.registry ?? createDefaultRegistry()
  const now = deps.now ?? (() => Date.now())
  const random = deps.random ?? Math.random
  const startTimers = deps.startTimers !== false
  const autoInitialRefresh = deps.autoInitialRefresh !== false

  const storage: StorageLike = {
    get: (key) => orca.storage.get(key),
    keys: () => orca.storage.keys(),
    set: (key, value) => orca.storage.set(key, value as any)
  }

  let disposed = false
  let loaded = false
  let loadPromise: Promise<void> | null = null
  let fullRefreshInFlight: Promise<GuardSnapshotV2> | null = null
  let fastCheckInFlight = false

  let config: GuardConfigV2 = createEmptyConfigV2()
  let settings: GuardSettingsSnapshotV2 = { ...DEFAULT_GUARD_SETTINGS_V2 }
  const msg = (zh: string, en: string) => localized(getEffectiveLocale(config, settings), zh, en)
  let configRecoveryRequired = false
  let runtimeRecoveryRequired = false
  let recoveryMessages: Record<ResolvedLocale, string> | undefined
  let configCommitPending = false

  let latchedProtectedGroups = new Set<string>()
  let pendingSelectionsByScope: Record<SwitchScopeKey, PendingSelectionRecord> = {}
  let knownActiveProviders = new Set<ProviderId>()
  let missingAccountStreaks: Record<AccountKey, number> = {}
  let emptyProviderStreaks: Partial<Record<ProviderId, number>> = {}
  let lastValidMetrics: Record<string, RawMetricReading> = {}
  let logs: ProtectionLogEntryV2[] = []

  let rawSnapshot: RawFullSnapshotV2 | null = null
  let cliOk = false
  let cliError: string | null = null
  let cliDurationMs: number | null = null
  let providers: ProviderViewV2[] = []
  let attentionItems: AttentionItemV2[] = []
  let workingAgents: WorkingAgentSummaryV2[] = []
  let orcaStatus: OrcaStatusInfo | null = null
  let pairedEnvironments: PairedEnvironmentInfo[] = []
  let lastEnvCheckAt = 0

  // Per-SwitchScopeKey concurrency & state isolation
  const switchInFlightByScope = new Set<SwitchScopeKey>()
  const scopeStates: Record<SwitchScopeKey, ScopeRuntimeState> = {}
  const postSwitchTimerByScope = new Map<SwitchScopeKey, ReturnType<typeof setTimeout>>()

  // Per-provider fastCheck backoff
  const fastCheckFailures = new Map<ProviderId, number>()
  const fastCheckBackoffUntil = new Map<ProviderId, number>()

  const lastNotificationAt = new Map<string, number>()

  let fullPollTimer: ReturnType<typeof setInterval> | null = null
  let fastCheckTimer: ReturnType<typeof setInterval> | null = null
  let agentDoneTimer: ReturnType<typeof setTimeout> | null = null
  let logSeq = 0

  function getOrCreateScopeState(scopeKey: SwitchScopeKey): ScopeRuntimeState {
    if (!scopeStates[scopeKey]) {
      scopeStates[scopeKey] = {
        lastSwitchAt: null,
        lastSwitchTargetKey: null,
        lastSwitchFromKey: null,
        needsResync: false
      }
    }
    return scopeStates[scopeKey]
  }

  function addLog(
    level: ProtectionLogLevel,
    category: ProtectionLogCategory,
    providerId: ProviderId | null,
    accountKey: AccountKey | null,
    displayLabel: string | null,
    title: string,
    detail: string
  ): void {
    const entry: ProtectionLogEntryV2 = {
      id: `${now()}-${++logSeq}-${accountKey ?? providerId ?? 'global'}`,
      timestamp: now(),
      level,
      category,
      providerId,
      accountKey,
      displayLabel,
      title: sanitizeErrorText(title, 80),
      detail: sanitizeErrorText(detail, 200)
    }
    logs = [entry, ...logs].slice(0, MAX_LOGS)
  }

  // Keep read-back verification and rolling backup in the same ordered write.
  // A failed operation must not poison the queue for later retries.
  function serialQueue() {
    let tail = Promise.resolve()
    return <T>(operation: () => Promise<T>): Promise<T> => {
      const result = tail.then(operation)
      tail = result.then(
        () => undefined,
        () => undefined
      )
      return result
    }
  }
  const writeStorage = serialQueue()
  const runEvaluation = serialQueue()

  async function persistConfig(): Promise<void> {
    if (disposed || configCommitPending) return
    const next = config
    await writeStorage(() => saveConfigV2(storage, next))
  }

  async function persistRuntime(confirmRecovery = false): Promise<boolean> {
    if (disposed || (runtimeRecoveryRequired && !confirmRecovery)) return false
    const payload: PersistedRuntimeStateV2 = {
      schemaVersion: 2,
      migrationBatchId: config.migration.batchId,
      latchedProtectedGroups: Array.from(latchedProtectedGroups),
      pendingSelectionsByScope: { ...pendingSelectionsByScope },
      knownActiveProviders: Array.from(knownActiveProviders),
      missingAccountStreaks: { ...missingAccountStreaks },
      lastValidMetrics: { ...lastValidMetrics },
      logs: logs.slice(0, MAX_LOGS)
    }
    return writeStorage(async () => {
      if (!(await saveRuntimeStateV2(storage, payload))) return false
      // Repair a failed initialization or a damaged configuration only on explicit confirmation.
      return !configCommitPending || saveConfigV2(storage, config)
    })
  }

  async function loadSettings(): Promise<void> {
    const all = await orca.settings.get()
    const rawLang = all.language
    const language: LocalePreference =
      rawLang === 'zh-CN' || rawLang === 'en' || rawLang === 'auto'
        ? rawLang
        : DEFAULT_GUARD_SETTINGS_V2.language
    settings = {
      pollIntervalSeconds: clampInt(
        all.pollIntervalSeconds,
        DEFAULT_GUARD_SETTINGS_V2.pollIntervalSeconds,
        15,
        300
      ),
      fastCheckIntervalSeconds: clampInt(
        all.fastCheckIntervalSeconds,
        DEFAULT_GUARD_SETTINGS_V2.fastCheckIntervalSeconds,
        5,
        60
      ),
      notificationsEnabled:
        typeof all.notificationsEnabled === 'boolean'
          ? all.notificationsEnabled
          : DEFAULT_GUARD_SETTINGS_V2.notificationsEnabled,
      staleReadingMinutes: clampInt(
        all.staleReadingMinutes,
        DEFAULT_GUARD_SETTINGS_V2.staleReadingMinutes,
        3,
        60
      ),
      switchGraceSeconds: clampInt(
        all.switchGraceSeconds,
        DEFAULT_GUARD_SETTINGS_V2.switchGraceSeconds,
        5,
        60
      ),
      language
    }
  }

  async function ensureLoaded(): Promise<void> {
    if (loaded) return
    if (loadPromise) return loadPromise
    loadPromise = (async () => {
      await loadSettings()
      const boot = await loadAndMigrateStorage(storage, now(), resolveLocale(settings.language))
      configRecoveryRequired = boot.startupBranch === 'config_corrupted_locked'
      config = boot.config
      runtimeRecoveryRequired = boot.runtimeRecoveryRequired
      recoveryMessages = boot.recoveryMessages
      configCommitPending = configRecoveryRequired || Boolean(boot.configCommitPending)
      latchedProtectedGroups = new Set(boot.runtime.latchedProtectedGroups)
      pendingSelectionsByScope = { ...boot.runtime.pendingSelectionsByScope }
      knownActiveProviders = new Set(boot.runtime.knownActiveProviders)
      missingAccountStreaks = { ...boot.runtime.missingAccountStreaks }
      lastValidMetrics = { ...boot.runtime.lastValidMetrics }
      logs = [...boot.runtime.logs]
      loaded = true
    })()
    await loadPromise
  }

  function buildCurrentSnapshot(): GuardSnapshotV2 {
    const currentNow = now()
    const locale = getEffectiveLocale(config, settings)
    const envCheck = buildEnvironmentCheckReportV2({
      now: currentNow,
      locale,
      cliOk,
      cliError,
      cliPath: sanitizeErrorText(cli.cliPath, 120),
      runtimeRecoveryRequired,
      rawSnapshot,
      providers,
      config,
      orcaStatus,
      pairedEnvironments
    })
    const fullSnap: GuardSnapshotV2 = {
      schemaVersion: 2,
      version: PLUGIN_VERSION,
      updatedAt: rawSnapshot?.fetchedAt ?? currentNow,
      locale,
      cliOk,
      cliError,
      cliPath: sanitizeErrorText(cli.cliPath, 120),
      cliDurationMs,
      runtimeRecoveryRequired,
      runtimeRecoveryNotice: recoveryMessages?.[locale] ?? null,
      configRecoveryRequired,
      config: config.migration.conflictMessages
        ? {
            ...config,
            migration: {
              ...config.migration,
              conflictNotice: config.migration.conflictMessages[locale]
            }
          }
        : config,
      settings,
      providers,
      attentionItems,
      workingAgents,
      envCheck,
      logs
    }
    return enforceSnapshotByteBudget(fullSnap)
  }

  async function updateStatusBar(): Promise<void> {
    if (disposed) return
    const bar = computeStatusBarV2({
      config,
      locale: getEffectiveLocale(config, settings),
      now: now(),
      cliOk,
      cliError,
      runtimeRecoveryRequired,
      providers,
      attentionItems
    })
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: bar.text.slice(0, 64),
        tone: bar.tone,
        tooltip: bar.tooltip.slice(0, 256)
      })
    } catch {
      // Status bar may be unavailable in headless tests
    }
  }

  async function sendNotification(intent: GuardNotificationIntentV2): Promise<void> {
    if (disposed || !settings.notificationsEnabled) return
    const currentNow = now()
    const prev = lastNotificationAt.get(intent.key) ?? 0
    if (currentNow - prev < NOTIFICATION_COOLDOWN_MS) return
    lastNotificationAt.set(intent.key, currentNow)
    try {
      await orca.host.call('notifications.show', {
        title: intent.title,
        body: intent.body
      })
    } catch {
      // Ignore notification delivery errors
    }
  }

  function broadcastSnapshot(): GuardSnapshotV2 {
    const snap = buildCurrentSnapshot()
    if (!disposed) {
      orca.panels.post('guard.updated', snap)
    }
    return snap
  }

  function patchRawProviderSelection(
    providerId: ProviderId,
    activeKey: AccountKey | null,
    selectedKey: AccountKey | null
  ): void {
    if (!rawSnapshot) return
    rawSnapshot = {
      ...rawSnapshot,
      providers: rawSnapshot.providers.map((p) => {
        if (p.providerId !== providerId) return p
        return {
          ...p,
          activeAccountKey: activeKey,
          selectedAccountKey: selectedKey,
          accounts: p.accounts.map((a) => ({
            ...a,
            isActive: a.runtime.kind === 'host' ? a.accountKey === activeKey : a.isActive,
            isSelected: a.runtime.kind === 'host' ? a.accountKey === selectedKey : a.isSelected
          }))
        }
      })
    }
  }

  async function fetchParsedFastCheck(providerId: ProviderId): Promise<FastCheckSelection | null> {
    const adapter = registry.get(providerId)
    if (!adapter || !adapter.cliAgentName || !adapter.parseFastCheck) return null
    const raw = await cli.fetchFastAgentSelectionRaw(adapter.cliAgentName)
    if (!raw.ok) return null
    try {
      return adapter.parseFastCheck(raw.result)
    } catch {
      return null
    }
  }

  function schedulePostSwitchRefresh(scopeKey: SwitchScopeKey): void {
    if (!startTimers || disposed) return
    const previous = postSwitchTimerByScope.get(scopeKey)
    if (previous) clearTimeout(previous)
    const timer = setTimeout(() => {
      postSwitchTimerByScope.delete(scopeKey)
      void refreshFull(false)
    }, 4000)
    timer.unref?.()
    postSwitchTimerByScope.set(scopeKey, timer)
  }

  async function executeSwitchForScope(intent: SwitchIntentV2): Promise<boolean> {
    const { scopeKey, providerId } = intent
    if (disposed || switchInFlightByScope.has(scopeKey)) return false
    const adapter = registry.get(providerId)
    if (!adapter || !adapter.cliAgentName || !adapter.baseCapabilities.autoSwitch) return false

    const scopeState = getOrCreateScopeState(scopeKey)
    if (scopeState.needsResync) return false

    switchInFlightByScope.add(scopeKey)
    try {
      // Step 1: Pre-switch fastCheck (no extra full CLI call)
      const fast = await fetchParsedFastCheck(providerId)
      if (disposed || !cliOk) return false

      // Step 2: Synchronous last-mile re-evaluation using latest config, latches, fastCheck & now (Rev 3 P1-01)
      const provView = providers.find((p) => p.providerId === providerId)
      const rawProv = rawSnapshot?.providers.find((p) => p.providerId === providerId)
      if (provView?.discoveryStatus !== 'active' || rawProv?.observation !== 'ready') return false
      const check = reevaluateSwitchAtLastMile({
        intent,
        fast,
        providerView: provView,
        rawProvider: rawProv,
        config,
        settings,
        runtimeRecoveryRequired,
        latchedProtectedGroups,
        pendingSelection: pendingSelectionsByScope[scopeKey],
        scopeState,
        now: now(),
        random
      })

      if (!check.ok) {
        if (check.needsResync) {
          scopeState.needsResync = true
        }
        orca.log(`[guard] cancelled pre-switch for ${scopeKey}: ${check.reason}`)
        return false
      }

      const finalIntent = check.intent

      // Step 3: Submit select command immediately with ZERO awaits since last-mile validation
      const selectRes = await cli.selectAccount(adapter.cliAgentName, finalIntent.toRawAccountId)
      if (!selectRes.ok) {
        scopeState.needsResync = true
        const failDetail = msg(
          `自动切换到 ${finalIntent.toDisplayLabel} 失败（${selectRes.errorCode ?? 'unknown'}）：${selectRes.errorMessage ?? ''}`,
          `Auto-switch to ${finalIntent.toDisplayLabel} failed (${selectRes.errorCode ?? 'unknown'}): ${selectRes.errorMessage ?? ''}`
        )
        addLog(
          'danger',
          'switch',
          providerId,
          finalIntent.fromAccountKey,
          finalIntent.fromDisplayLabel,
          msg('自动切号失败', 'Auto-switch failed'),
          failDetail
        )
        await sendNotification({
          key: `switch-fail:${scopeKey}`,
          title: msg(
            `Quota Guard: ${adapter.displayName} 自动切号失败`,
            `Quota Guard: ${adapter.displayName} auto-switch failed`
          ),
          body: failDetail,
          level: 'danger'
        })
        return false
      }

      // Step 4: Post-switch verification readback
      const postFast = await fetchParsedFastCheck(providerId)
      const verify = adapter.verifySwitchResult
        ? adapter.verifySwitchResult(finalIntent.toAccountKey, postFast)
        : {
            state: 'confirmed_active' as SwitchVerifyState,
            observedActiveKey: finalIntent.toAccountKey,
            observedSelectedKey: finalIntent.toAccountKey,
            detail: 'Switched'
          }

      if (verify.state === 'confirmed_active') {
        delete pendingSelectionsByScope[scopeKey]
        scopeState.lastSwitchAt = now()
        scopeState.lastSwitchTargetKey = finalIntent.toAccountKey
        scopeState.lastSwitchFromKey = finalIntent.fromAccountKey
        scopeState.needsResync = false
        patchRawProviderSelection(providerId, finalIntent.toAccountKey, finalIntent.toAccountKey)

        const title =
          finalIntent.reason === 'anti_switch_back'
            ? msg('防回切纠正', 'Prevented switch-back')
            : msg('已自动切换账号', 'Account switched automatically')
        addLog(
          'danger',
          'switch',
          providerId,
          finalIntent.fromAccountKey,
          finalIntent.fromDisplayLabel,
          title,
          finalIntent.detail
        )
        await sendNotification({
          key: `switch:${finalIntent.reason}:${finalIntent.fromAccountKey}`,
          title: `Quota Guard: ${title}`,
          body: finalIntent.detail,
          level: 'danger'
        })
        schedulePostSwitchRefresh(scopeKey)
        return true
      }

      if (verify.state === 'selected_pending_launch') {
        pendingSelectionsByScope[scopeKey] = {
          targetAccountKey: finalIntent.toAccountKey,
          since: now()
        }
        scopeState.lastSwitchAt = now()
        scopeState.lastSwitchTargetKey = finalIntent.toAccountKey
        scopeState.lastSwitchFromKey = finalIntent.fromAccountKey
        scopeState.needsResync = false
        patchRawProviderSelection(
          providerId,
          verify.observedActiveKey ?? rawProv?.activeAccountKey ?? null,
          finalIntent.toAccountKey
        )
        addLog(
          'danger',
          'switch',
          providerId,
          finalIntent.fromAccountKey,
          finalIntent.fromDisplayLabel,
          msg('已选择新账号（下次启动生效）', 'New account selected for next launch'),
          finalIntent.detail
        )
        await sendNotification({
          key: `switch-pending:${scopeKey}:${finalIntent.toAccountKey}`,
          title: msg(
            `Quota Guard：${adapter.displayName} 下次启动生效`,
            `Quota Guard: ${adapter.displayName} changes on next launch`
          ),
          body: finalIntent.detail,
          level: 'warning'
        })
        return true
      }

      // mismatch or verify_failed -> require full resync before any retry
      scopeState.needsResync = true
      const mismatchDetail = msg(
        `切后回读异常（${verify.state}）：${verify.detail}，已暂停自动切号等待全量重同步`,
        `Verification failed (${verify.state}): ${verify.detail}. Auto-switch paused until refresh.`
      )
      addLog(
        'danger',
        'switch',
        providerId,
        finalIntent.fromAccountKey,
        finalIntent.fromDisplayLabel,
        msg('切后回读异常', 'Switch verification failed'),
        mismatchDetail
      )
      await sendNotification({
        key: `switch-verify-fail:${scopeKey}`,
        title: msg(
          `Quota Guard：${adapter.displayName} 切后回读异常`,
          `Quota Guard: ${adapter.displayName} verification failed`
        ),
        body: mismatchDetail,
        level: 'danger'
      })
      return false
    } finally {
      switchInFlightByScope.delete(scopeKey)
    }
  }

  async function evaluateCurrent(freshObservation: boolean): Promise<SwitchIntentV2[]> {
    if (disposed) return []
    const currentNow = now()
    const locale = getEffectiveLocale(config, settings)

    // One-shot deferred Codex migration verification on first authoritative live snapshot (Rev 3 P1-03)
    if (cliOk && rawSnapshot && config.migration.pendingAutoGrantAccountKeys.length > 0) {
      const codexRaw = rawSnapshot.providers.find((p) => p.providerId === 'codex')
      const migrated = applyDeferredCodexMigrationGrants(config, codexRaw, locale)
      if (migrated.changed) {
        config = migrated.config
        await persistConfig()
      }
    }

    const evalResult = evaluateSnapshotV2({
      freshObservation,
      random,
      now: currentNow,
      locale,
      cliOk,
      cliError,
      cliPath: sanitizeErrorText(cli.cliPath, 120),
      rawSnapshot,
      config,
      settings,
      runtimeRecoveryRequired,
      previousProviders: providers,
      latchedProtectedGroups,
      pendingSelectionsByScope,
      knownActiveProviders,
      missingAccountStreaks,
      emptyProviderStreaks,
      lastValidMetrics,
      scopeStates,
      orcaStatus,
      pairedEnvironments
    })

    providers = evalResult.providers
    attentionItems = evalResult.attentionItems
    latchedProtectedGroups = evalResult.nextLatchedProtectedGroups
    pendingSelectionsByScope = evalResult.nextPendingSelectionsByScope
    knownActiveProviders = evalResult.nextKnownActiveProviders
    missingAccountStreaks = evalResult.nextMissingAccountStreaks
    emptyProviderStreaks = evalResult.nextEmptyProviderStreaks
    lastValidMetrics = evalResult.nextLastValidMetrics

    if (evalResult.configChanged) {
      config = { ...config, accounts: evalResult.nextConfigAccounts }
      await persistConfig()
    }

    if (evalResult.newLogs.length > 0) {
      logs = [...evalResult.newLogs.reverse(), ...logs].slice(0, MAX_LOGS)
    }

    if (evalResult.providersNeedingWorkingAgentCheck.length > 0) {
      const allWorking = await cli.fetchWorkingAgents()
      workingAgents = allWorking
        .map((w) => {
          const matched = registry.findByWorkingAgent(w.agent)
          return { ...w, providerId: matched?.id ?? null }
        })
        .filter(
          (w) =>
            w.providerId !== null && evalResult.providersNeedingWorkingAgentCheck.includes(w.providerId)
        )
    } else {
      workingAgents = []
    }

    for (const note of evalResult.notifications) {
      await sendNotification(note)
    }

    return evalResult.switchIntents
  }

  async function reevaluateAndEmit(
    allowAutoSwitch = true,
    freshObservation = false
  ): Promise<GuardSnapshotV2> {
    const intents = await runEvaluation(() => evaluateCurrent(freshObservation))
    // Do not hold the evaluation queue across the CLI fast check. Policy changes
    // must be applied before last-mile validation, including revocations.
    const switched =
      allowAutoSwitch &&
      intents.length > 0 &&
      (await Promise.all(intents.map(executeSwitchForScope))).some(Boolean)
    return runEvaluation(async () => {
      if (switched) await evaluateCurrent(false)
      await persistRuntime()
      await updateStatusBar()
      return broadcastSnapshot()
    })
  }

  async function refreshFull(forceEnvCheck = false): Promise<GuardSnapshotV2> {
    await ensureLoaded()
    if (fullRefreshInFlight) return fullRefreshInFlight

    fullRefreshInFlight = (async () => {
      const currentNow = now()
      const shouldCheckEnv = forceEnvCheck || currentNow - lastEnvCheckAt >= ENV_CHECK_TTL_MS

      const [accountRes, statusRes, envsRes] = await Promise.all([
        cli.fetchFullAccountListRaw(currentNow),
        shouldCheckEnv ? cli.fetchOrcaStatus() : Promise.resolve(orcaStatus),
        shouldCheckEnv ? cli.fetchPairedEnvironments() : Promise.resolve(pairedEnvironments)
      ])

      if (shouldCheckEnv) {
        orcaStatus = statusRes
        pairedEnvironments = envsRes
        lastEnvCheckAt = currentNow
      }

      if (accountRes.ok) {
        rawSnapshot = registry.parseFullSnapshot(
          accountRes.result,
          accountRes.fetchedAt,
          accountRes.durationMs
        )
        cliOk = true
        cliError = null
        cliDurationMs = accountRes.durationMs
        // Authoritative full refresh clears needsResync for scopes whose provider parsed cleanly
        for (const rp of rawSnapshot.providers) {
          if (rp.parseError === null && rp.accountListAuthoritative) {
            const key = makeSwitchScopeKey(rp.providerId, { kind: 'host' })
            if (scopeStates[key]) scopeStates[key].needsResync = false
          }
        }
      } else {
        cliOk = false
        cliError = accountRes.error
        cliDurationMs = accountRes.durationMs
        orca.log(`[guard] account list error: ${accountRes.error}`)
      }

      return reevaluateAndEmit(true, accountRes.ok)
    })()

    try {
      return await fullRefreshInFlight
    } finally {
      fullRefreshInFlight = null
    }
  }

  async function runFastCheck(): Promise<void> {
    await ensureLoaded()
    if (disposed || fastCheckInFlight || fullRefreshInFlight) return
    if (runtimeRecoveryRequired) return
    if (!config.global.monitoringEnabled || isGlobalPaused(config, now())) return
    if (latchedProtectedGroups.size === 0) return

    const currentNow = now()
    const eligibleProviders: ProviderId[] = []
    for (const adapter of registry.all()) {
      if (!adapter.baseCapabilities.fastCheck || !adapter.baseCapabilities.autoSwitch) continue
      const pPolicy = normalizeProviderPolicy(config.providers[adapter.id])
      if (pPolicy.mode !== 'auto_protect') continue
      if (isProviderPaused(config, adapter.id, currentNow)) continue
      const scopeKey = makeSwitchScopeKey(adapter.id, { kind: 'host' })
      if (switchInFlightByScope.has(scopeKey) || scopeStates[scopeKey]?.needsResync) continue
      const hasLatched = Array.from(latchedProtectedGroups).some((k) => k.startsWith(`${adapter.id}:`))
      if (!hasLatched) continue
      const backoffUntil = fastCheckBackoffUntil.get(adapter.id) ?? 0
      if (currentNow < backoffUntil) continue
      eligibleProviders.push(adapter.id)
    }

    if (eligibleProviders.length === 0) return

    fastCheckInFlight = true
    try {
      let needsReeval = false
      // Enforce MAX_FAST_CHECK_CONCURRENCY = 2
      for (let i = 0; i < eligibleProviders.length; i += MAX_FAST_CHECK_CONCURRENCY) {
        const batch = eligibleProviders.slice(i, i + MAX_FAST_CHECK_CONCURRENCY)
        await Promise.all(
          batch.map(async (pid) => {
            const fast = await fetchParsedFastCheck(pid)
            if (!fast || !fast.runtimeCertain) {
              const fails = (fastCheckFailures.get(pid) ?? 0) + 1
              fastCheckFailures.set(pid, fails)
              const factor = Math.min(4, 2 ** (fails - 1))
              const delayMs = Math.min(
                MAX_FAST_CHECK_BACKOFF_MS,
                settings.fastCheckIntervalSeconds * 1000 * factor
              )
              fastCheckBackoffUntil.set(pid, now() + delayMs)
              return
            }
            fastCheckFailures.set(pid, 0)
            fastCheckBackoffUntil.delete(pid)

            const observedKey = fast.selectedAccountKey ?? fast.activeAccountKey
            if (!observedKey) return
            const isLatched = Array.from(latchedProtectedGroups).some((lk) =>
              lk.startsWith(`${observedKey}#`)
            )
            if (isLatched && rawSnapshot) {
              patchRawProviderSelection(pid, fast.activeAccountKey, fast.selectedAccountKey)
              needsReeval = true
            }
          })
        )
      }

      if (needsReeval && !disposed) {
        await reevaluateAndEmit(true)
      }
    } finally {
      fastCheckInFlight = false
    }
  }

  function restartTimers(): void {
    if (fullPollTimer) {
      clearInterval(fullPollTimer)
      fullPollTimer = null
    }
    if (fastCheckTimer) {
      clearInterval(fastCheckTimer)
      fastCheckTimer = null
    }
    if (!startTimers || disposed) return

    fullPollTimer = setInterval(() => {
      void refreshFull(false)
    }, settings.pollIntervalSeconds * 1000)
    fullPollTimer.unref?.()

    fastCheckTimer = setInterval(() => {
      void runFastCheck()
    }, settings.fastCheckIntervalSeconds * 1000)
    fastCheckTimer.unref?.()
  }

  // -------------------------------------------------------------------------
  // Panel RPC Handlers
  // -------------------------------------------------------------------------

  orca.panels.handle('guard.getSnapshot', async () => {
    await ensureLoaded()
    if (!rawSnapshot && !cliError) {
      return refreshFull(true)
    }
    return buildCurrentSnapshot()
  })

  orca.panels.handle('guard.refresh', async () => refreshFull(false))

  orca.panels.handle('guard.recheckEnvironment', async () => refreshFull(true))

  orca.panels.handle('guard.setGlobalPolicy', async (patch: Partial<GlobalPolicyConfig>) => {
    await ensureLoaded()
    const nextGlobal: GlobalPolicyConfig = {
      ...config.global,
      monitoringEnabled:
        typeof patch.monitoringEnabled === 'boolean'
          ? patch.monitoringEnabled
          : config.global.monitoringEnabled,
      globalPausedUntil:
        patch.globalPausedUntil === undefined
          ? config.global.globalPausedUntil
          : typeof patch.globalPausedUntil === 'number' && Number.isFinite(patch.globalPausedUntil)
            ? patch.globalPausedUntil
            : null,
      statusBarMode:
        patch.statusBarMode === 'pinned' || patch.statusBarMode === 'auto'
          ? patch.statusBarMode
          : config.global.statusBarMode,
      pinnedTarget:
        patch.pinnedTarget === undefined
          ? config.global.pinnedTarget
          : normalizePinnedTarget(patch.pinnedTarget),
      defaultShortWindowPercent: patch.defaultShortWindowPercent
        ? normalizeThresholdRule(
            patch.defaultShortWindowPercent,
            'higher_is_better',
            DEFAULT_SHORT_WINDOW_PERCENT
          )
        : config.global.defaultShortWindowPercent,
      defaultLongWindowPercent: patch.defaultLongWindowPercent
        ? normalizeThresholdRule(
            patch.defaultLongWindowPercent,
            'higher_is_better',
            DEFAULT_LONG_WINDOW_PERCENT
          )
        : config.global.defaultLongWindowPercent,
      locale:
        patch.locale === 'auto' || patch.locale === 'zh-CN' || patch.locale === 'en'
          ? patch.locale
          : config.global.locale
    }
    config = { ...config, global: nextGlobal }
    addLog(
      'info',
      'config',
      null,
      null,
      null,
      msg('更新全局配置', 'Global settings updated'),
      msg('全局监控与状态栏策略已更新', 'Monitoring and status bar settings updated')
    )
    await persistConfig()
    return reevaluateAndEmit(true)
  })

  orca.panels.handle('guard.setGlobalPause', async ({ preset }: { preset: PausePreset }) => {
    await ensureLoaded()
    const until = computePauseUntil(preset, now())
    config = {
      ...config,
      global: { ...config.global, globalPausedUntil: until }
    }
    addLog(
      'info',
      'config',
      null,
      null,
      null,
      until
        ? msg('已暂停全局监控', 'Global monitoring paused')
        : msg('已恢复全局监控', 'Global monitoring resumed'),
      until
        ? msg(
            `监控将暂停至 ${new Date(until).toLocaleTimeString()}`,
            `Monitoring paused until ${new Date(until).toLocaleTimeString('en')}`
          )
        : msg('已立即恢复额度监控', 'Quota monitoring resumed')
    )
    await persistConfig()
    return reevaluateAndEmit(true)
  })

  orca.panels.handle(
    'guard.setProviderPolicy',
    async ({ providerId, patch }: SetProviderPolicyInput) => {
      await ensureLoaded()
      const current = normalizeProviderPolicy(config.providers[providerId] ?? DEFAULT_PROVIDER_POLICY)
      const adapter = registry.get(providerId)
      const requestedMode = patch.mode ?? current.mode
      const safeMode =
        requestedMode === 'auto_protect' && adapter?.baseCapabilities.autoSwitch
          ? 'auto_protect'
          : 'monitor_only'

      const nextPolicy = normalizeProviderPolicy({
        ...current,
        ...patch,
        mode: safeMode
      })

      config = {
        ...config,
        providers: { ...config.providers, [providerId]: nextPolicy }
      }
      addLog(
        'info',
        'config',
        providerId,
        null,
        adapter?.displayName ?? providerId,
        msg(
          `更新 ${adapter?.displayName ?? providerId} 策略`,
          `${adapter?.displayName ?? providerId} policy updated`
        ),
        msg(
          `模式：${safeMode === 'auto_protect' ? '自动保护' : '仅监控'}`,
          `Mode: ${safeMode === 'auto_protect' ? 'Auto-protect' : 'Monitor only'}`
        )
      )
      await persistConfig()
      return reevaluateAndEmit(true)
    }
  )

  orca.panels.handle(
    'guard.setProviderPause',
    async ({ providerId, preset }: SetProviderPauseInput) => {
      await ensureLoaded()
      const current = normalizeProviderPolicy(config.providers[providerId] ?? DEFAULT_PROVIDER_POLICY)
      const until = computePauseUntil(preset, now())
      config = {
        ...config,
        providers: {
          ...config.providers,
          [providerId]: { ...current, pausedUntil: until }
        }
      }
      addLog(
        'info',
        'config',
        providerId,
        null,
        registry.get(providerId)?.displayName ?? providerId,
        until
          ? msg('已暂停平台监控', 'Provider monitoring paused')
          : msg('已恢复平台监控', 'Provider monitoring resumed'),
        until
          ? msg(
              `暂停至 ${new Date(until).toLocaleTimeString()}`,
              `Paused until ${new Date(until).toLocaleTimeString('en')}`
            )
          : msg('已恢复监控', 'Monitoring resumed')
      )
      await persistConfig()
      return reevaluateAndEmit(true)
    }
  )

  orca.panels.handle('guard.setAccountPolicy', async ({ accountKey, patch }: SetAccountPolicyInput) => {
    await ensureLoaded()
    const current = normalizeAccountPolicyV2(config.accounts[accountKey])

    // Strip read-only system-maintained fields regardless of runtime payload
    const rawPatch = patch as Record<string, unknown>
    const {
      archivedAt: _ignoredArchived,
      confirmedWorkspaceCategory: _ignoredCategory,
      ...safePatch
    } = rawPatch

    // Find live account to validate workspace category when granting allowSwitchIn
    const liveAcc = rawSnapshot?.providers
      .flatMap((p) => p.accounts)
      .find((a) => a.accountKey === accountKey)

    let nextAllowSwitchIn =
      typeof safePatch.allowSwitchIn === 'boolean' ? safePatch.allowSwitchIn : current.allowSwitchIn
    let nextCrossConfirmed =
      typeof safePatch.crossWorkspaceConfirmed === 'boolean'
        ? safePatch.crossWorkspaceConfirmed
        : current.crossWorkspaceConfirmed
    let nextConfirmedCategory = current.confirmedWorkspaceCategory

    if (!liveAcc || !cliOk) {
      // Without a live identity, allow revocation but never grant or change a workspace.
      nextAllowSwitchIn = current.allowSwitchIn && safePatch.allowSwitchIn !== false
      nextCrossConfirmed =
        current.crossWorkspaceConfirmed && safePatch.crossWorkspaceConfirmed !== false
      // Only a verified personal workspace can keep an independent switch-in grant.
      if (!nextCrossConfirmed && nextConfirmedCategory !== 'personal') nextAllowSwitchIn = false
      if (!nextAllowSwitchIn) {
        nextCrossConfirmed = false
        nextConfirmedCategory = null
      }
    } else if (nextAllowSwitchIn) {
      const liveCat = liveAcc.workspaceCategory
      if (liveCat === 'personal') {
        nextConfirmedCategory = 'personal'
      } else if (nextCrossConfirmed) {
        nextConfirmedCategory = liveCat
      } else {
        // Reject unconfirmed organization / unknown workspace switch-in
        nextAllowSwitchIn = false
        nextCrossConfirmed = false
        nextConfirmedCategory = null
      }
    } else {
      nextCrossConfirmed = false
      nextConfirmedCategory = null
    }

    // Normalize thresholds using metric direction from live snapshot when available
    let mergedGroupThresholds = current.groupThresholds
    if (safePatch.groupThresholds && typeof safePatch.groupThresholds === 'object') {
      mergedGroupThresholds = { ...current.groupThresholds }
      for (const [gid, mMap] of Object.entries(
        safePatch.groupThresholds as Record<string, Record<string, any>>
      )) {
        if (!mMap || typeof mMap !== 'object') continue
        const liveGrp = liveAcc?.groups.find((g) => g.groupId === gid)
        const existingGrp = { ...(mergedGroupThresholds[gid] ?? {}) }
        for (const [mKey, rule] of Object.entries(mMap)) {
          if (!rule || typeof rule !== 'object') continue
          const liveMetric = liveGrp?.metrics.find((m) => m.metricKey === mKey)
          const cached = lastValidMetrics[makeMetricCacheKey(accountKey, gid, mKey)]
          const direction =
            liveMetric?.direction ??
            cached?.direction ??
            (mKey === 'api_spend' || mKey === 'spend'
              ? 'lower_is_better'
              : inferThresholdDirection(rule))
          existingGrp[mKey] = normalizeThresholdRule(rule, direction, existingGrp[mKey])
        }
        mergedGroupThresholds[gid] = existingGrp
      }
    }

    const updated = normalizeAccountPolicyV2({
      ...current,
      ...safePatch,
      allowSwitchIn: nextAllowSwitchIn,
      crossWorkspaceConfirmed: nextCrossConfirmed,
      confirmedWorkspaceCategory: nextConfirmedCategory,
      groupThresholds: mergedGroupThresholds,
      archivedAt: current.archivedAt
    })

    // Disabling protection immediately clears latches for this account
    if (!updated.protected) {
      for (const lk of Array.from(latchedProtectedGroups)) {
        if (lk.startsWith(`${accountKey}#`)) latchedProtectedGroups.delete(lk)
      }
    }

    config = {
      ...config,
      accounts: { ...config.accounts, [accountKey]: updated }
    }
    await persistConfig()
    return reevaluateAndEmit(true)
  })

  orca.panels.handle(
    'guard.switchAccountNow',
    async ({
      providerId,
      targetAccountKey
    }: SwitchAccountNowInput): Promise<SwitchAccountNowResult> => {
      await ensureLoaded()
      const adapter = registry.get(providerId)
      if (!adapter || !adapter.baseCapabilities.manualSwitch || !adapter.cliAgentName) {
        return {
          ok: false,
          verifyState: null,
          message: msg('当前平台不支持手动切换账号', 'This provider does not support manual switching'),
          snapshot: buildCurrentSnapshot()
        }
      }

      const provView = providers.find((p) => p.providerId === providerId)
      const targetAcc = provView?.accounts.find((a) => a.accountKey === targetAccountKey)
      if (!targetAcc) {
        return {
          ok: false,
          verifyState: null,
          message: msg('目标账号不存在或当前不可用', 'Target account is unavailable'),
          snapshot: buildCurrentSnapshot()
        }
      }
      if (targetAcc.runtime.kind !== 'host') {
        return {
          ok: false,
          verifyState: null,
          message: msg(
            '非 host 运行时（如 WSL）账号为只读，禁止切换',
            'Non-host accounts (including WSL) are read-only'
          ),
          snapshot: buildCurrentSnapshot()
        }
      }
      if (targetAcc.policy.archivedAt !== null) {
        return {
          ok: false,
          verifyState: null,
          message: msg('目标账号已归档，禁止切换', 'Cannot switch to an archived account'),
          snapshot: buildCurrentSnapshot()
        }
      }

      const scopeKey = makeSwitchScopeKey(providerId, { kind: 'host' })
      if (switchInFlightByScope.has(scopeKey)) {
        return {
          ok: false,
          verifyState: null,
          message: msg(
            '该平台正在执行切换，请稍后重试',
            'A switch is already in progress. Try again shortly.'
          ),
          snapshot: buildCurrentSnapshot()
        }
      }

      switchInFlightByScope.add(scopeKey)
      try {
        const res = await cli.selectAccount(adapter.cliAgentName, targetAcc.rawAccountId)
        const scopeState = getOrCreateScopeState(scopeKey)
        if (!res.ok) {
          scopeState.needsResync = true
          addLog(
            'danger',
            'switch',
            providerId,
            targetAccountKey,
            targetAcc.displayLabel,
            msg('手动切换失败', 'Manual switch failed'),
            `${res.errorCode ?? 'error'}: ${res.errorMessage ?? ''}`
          )
          await persistRuntime()
          return {
            ok: false,
            verifyState: 'verify_failed',
            message: res.errorMessage ?? msg('切换失败', 'Switch failed'),
            snapshot: broadcastSnapshot()
          }
        }

        const postFast = await fetchParsedFastCheck(providerId)
        const verify = adapter.verifySwitchResult
          ? adapter.verifySwitchResult(targetAccountKey, postFast)
          : {
              state: 'confirmed_active' as SwitchVerifyState,
              observedActiveKey: targetAccountKey,
              observedSelectedKey: targetAccountKey,
              detail: 'Switched'
            }

        if (verify.state === 'confirmed_active') {
          delete pendingSelectionsByScope[scopeKey]
          scopeState.lastSwitchAt = now()
          scopeState.lastSwitchTargetKey = targetAccountKey
          scopeState.lastSwitchFromKey =
            provView?.selectedAccountKey ?? provView?.activeAccountKey ?? null
          scopeState.needsResync = false
          patchRawProviderSelection(providerId, targetAccountKey, targetAccountKey)
          schedulePostSwitchRefresh(scopeKey)
          addLog(
            'success',
            'switch',
            providerId,
            targetAccountKey,
            targetAcc.displayLabel,
            msg('已手动切换账号', 'Account switched manually'),
            msg(
              `${adapter.displayName} 默认账号已切换为 ${targetAcc.displayLabel}`,
              `${adapter.displayName} default account changed to ${targetAcc.displayLabel}`
            )
          )
          const snap = await reevaluateAndEmit(false)
          return {
            ok: true,
            verifyState: 'confirmed_active',
            message: msg(`已切换到 ${targetAcc.displayLabel}`, `Switched to ${targetAcc.displayLabel}`),
            snapshot: snap
          }
        }

        if (verify.state === 'selected_pending_launch') {
          pendingSelectionsByScope[scopeKey] = {
            targetAccountKey,
            since: now()
          }
          scopeState.lastSwitchAt = now()
          scopeState.lastSwitchTargetKey = targetAccountKey
          scopeState.lastSwitchFromKey =
            provView?.selectedAccountKey ?? provView?.activeAccountKey ?? null
          scopeState.needsResync = false
          patchRawProviderSelection(
            providerId,
            verify.observedActiveKey ?? provView?.activeAccountKey ?? null,
            targetAccountKey
          )
          addLog(
            'success',
            'switch',
            providerId,
            targetAccountKey,
            targetAcc.displayLabel,
            msg('已选择账号（下次启动生效）', 'Account selected for next launch'),
            msg(
              `${adapter.displayName} 已选中 ${targetAcc.displayLabel}，将在下次启动时生效`,
              `${adapter.displayName} will use ${targetAcc.displayLabel} on next launch`
            )
          )
          const snap = await reevaluateAndEmit(false)
          return {
            ok: true,
            verifyState: 'selected_pending_launch',
            message: msg(
              `已选择 ${targetAcc.displayLabel}（下次启动生效）`,
              `Selected ${targetAcc.displayLabel} for next launch`
            ),
            snapshot: snap
          }
        }

        scopeState.needsResync = true
        addLog(
          'warning',
          'switch',
          providerId,
          targetAccountKey,
          targetAcc.displayLabel,
          msg('手动切号回读异常', 'Manual switch verification failed'),
          verify.detail
        )
        const snap = await reevaluateAndEmit(false)
        return {
          ok: false,
          verifyState: verify.state,
          message: msg(
            `回读异常（${verify.state}），请刷新同步状态`,
            `Verification failed (${verify.state}). Refresh to resync.`
          ),
          snapshot: snap
        }
      } finally {
        switchInFlightByScope.delete(scopeKey)
      }
    }
  )

  orca.panels.handle('guard.acknowledgeMigrationReview', async () => {
    await ensureLoaded()
    config = {
      ...config,
      migration: {
        ...config.migration,
        pendingReviewAccountKeys: [],
        conflictMessages: null,
        conflictNotice: null
      }
    }
    await persistConfig()
    return broadcastSnapshot()
  })

  orca.panels.handle('guard.acknowledgeRuntimeRecovery', async () => {
    await ensureLoaded()
    if (!runtimeRecoveryRequired) return buildCurrentSnapshot()
    if (!(await persistRuntime(true))) {
      throw new Error(
        msg('恢复写入校验失败，仍处于锁定状态', 'Recovery verification failed. Monitoring only.')
      )
    }
    configRecoveryRequired = false
    runtimeRecoveryRequired = false
    recoveryMessages = undefined
    configCommitPending = false
    addLog(
      'info',
      'system',
      null,
      null,
      null,
      msg('已确认恢复自动保护', 'Recovery confirmed'),
      msg(
        '用户已核对受保护账号状态，解除运行态恢复锁定',
        'Protected accounts reviewed. Recovery lock cleared.'
      )
    )
    return reevaluateAndEmit(true)
  })

  orca.panels.handle('guard.getAccountDetail', async ({ accountKey }) => {
    await ensureLoaded()
    for (const p of providers) {
      const acc = p.accounts.find((a) => a.accountKey === accountKey)
      if (acc) return acc
    }
    return null
  })

  orca.panels.handle('guard.dismissDisconnectedProvider', async ({ providerId }) => {
    await ensureLoaded()
    // Recheck discovery inside the queue so a recovered provider cannot be dismissed.
    return runEvaluation(async () => {
      if (!providers.some((p) => p.providerId === providerId && p.discoveryStatus === 'disconnected')) {
        return buildCurrentSnapshot()
      }
      attentionItems = attentionItems.filter((item) => item.providerId !== providerId)
      knownActiveProviders.delete(providerId)
      delete emptyProviderStreaks[providerId]
      providers = providers.filter((p) => p.providerId !== providerId)
      addLog(
        'info',
        'system',
        providerId,
        null,
        providerId,
        msg('已清除失联平台记录', 'Disconnected provider dismissed'),
        msg(`已手动忽略 ${providerId} 的失联状态`, `Dismissed disconnected provider ${providerId}`)
      )
      await persistRuntime()
      await updateStatusBar()
      return broadcastSnapshot()
    })
  })

  orca.panels.handle('guard.clearLogs', async () => {
    await ensureLoaded()
    logs = []
    await persistRuntime()
    return broadcastSnapshot()
  })

  // -------------------------------------------------------------------------
  // Orca Commands
  // -------------------------------------------------------------------------

  orca.commands.register('quota-guard.refresh', async () => {
    const snap = await refreshFull(false)
    return snap.cliOk
      ? msg(
          `Quota Guard 已刷新（${snap.cliDurationMs ?? 0}ms）`,
          `Quota Guard refreshed (${snap.cliDurationMs ?? 0}ms)`
        )
      : msg(
          `Quota Guard 刷新失败：${snap.cliError ?? '未知错误'}`,
          `Quota Guard refresh failed: ${snap.cliError ?? 'Unknown error'}`
        )
  })

  orca.commands.register('quota-guard.toggle-monitoring', async () => {
    await ensureLoaded()
    const nextEnabled = !config.global.monitoringEnabled
    config = {
      ...config,
      global: { ...config.global, monitoringEnabled: nextEnabled }
    }
    await persistConfig()
    await reevaluateAndEmit(true)
    return nextEnabled
      ? msg('Quota Guard 监控已开启', 'Quota Guard monitoring enabled')
      : msg('Quota Guard 监控已关闭', 'Quota Guard monitoring disabled')
  })

  orca.commands.register('quota-guard.toggle-auto-protect', async () => {
    await ensureLoaded()
    const activeAutoSwitch = providers.filter(
      (p) => p.discoveryStatus === 'active' && p.capabilities.autoSwitch
    )
    if (activeAutoSwitch.length === 0) {
      return msg(
        'Quota Guard：当前没有支持自动保护的活跃平台',
        'Quota Guard: No active provider supports auto-protect'
      )
    }
    if (activeAutoSwitch.length > 1) {
      return msg(
        'Quota Guard：存在多个支持自动保护的平台，请在侧边栏“策略”中按平台分别控制',
        'Quota Guard: Multiple providers support auto-protect. Configure each in Policy.'
      )
    }
    const target = activeAutoSwitch[0]
    const current = normalizeProviderPolicy(config.providers[target.providerId])
    const nextMode = current.mode === 'auto_protect' ? 'monitor_only' : 'auto_protect'
    config = {
      ...config,
      providers: {
        ...config.providers,
        [target.providerId]: { ...current, mode: nextMode }
      }
    }
    await persistConfig()
    await reevaluateAndEmit(true)
    return nextMode === 'auto_protect'
      ? msg(
          `Quota Guard：${target.displayName} 已切换为自动保护模式`,
          `Quota Guard: Auto-protect enabled for ${target.displayName}`
        )
      : msg(
          `Quota Guard：${target.displayName} 已切换为仅监控模式`,
          `Quota Guard: ${target.displayName} set to monitor only`
        )
  })

  // -------------------------------------------------------------------------
  // Events & Synchronous Launch Hook
  // -------------------------------------------------------------------------

  orca.events.on('agent.status.changed', (payload) => {
    if (disposed || !config.global.monitoringEnabled || isGlobalPaused(config, now())) return
    if (payload.state !== 'done') return
    if (agentDoneTimer) clearTimeout(agentDoneTimer)
    agentDoneTimer = setTimeout(() => {
      void refreshFull(false)
    }, 2000)
    agentDoneTimer.unref?.()
  })

  // Synchronous pre-launch guard for terminal CLI launches (never blocks structured Chat sessions)
  orca.hooks.on('agent.launch.before', (event) => {
    if (runtimeRecoveryRequired) return
    if (!config.global.monitoringEnabled || isGlobalPaused(config, now())) return

    const adapter = registry.findByLaunchAgent(event.agent)
    if (!adapter || !adapter.baseCapabilities.launchBlock) return

    const pPolicy = normalizeProviderPolicy(config.providers[adapter.id])
    if (pPolicy.mode !== 'auto_protect' || isProviderPaused(config, adapter.id, now())) return

    const provView = providers.find((p) => p.providerId === adapter.id)
    if (!provView || provView.discoveryStatus !== 'active') return

    // Avoid falsely blocking WSL terminal launches in hybrid host/WSL environments
    const envObj = event.env as Record<string, string | undefined> | undefined
    const isLikelyWsl = Boolean(envObj?.WSL_DISTRO_NAME) || /\bwsl(\.exe)?\b/i.test(event.command ?? '')
    if (provView.hasWslAccounts && isLikelyWsl) return

    const activeHostAcc = provView.accounts.find(
      (a) => a.runtime.kind === 'host' && a.accountKey === provView.activeAccountKey
    )
    if (!activeHostAcc || !activeHostAcc.policy.protected || activeHostAcc.state === 'paused') return
    const blocked =
      activeHostAcc.state === 'protected' ||
      activeHostAcc.state === 'breached' ||
      activeHostAcc.latchedProtected
    if (!blocked) return

    addLog(
      'danger',
      'protect',
      adapter.id,
      activeHostAcc.accountKey,
      activeHostAcc.displayLabel,
      msg(
        `已拦截新终端 ${adapter.displayName} 启动`,
        `Blocked new ${adapter.displayName} terminal launch`
      ),
      msg(
        `受保护账号 ${activeHostAcc.displayLabel} 当前处于${activeHostAcc.state === 'breached' ? '已越线' : '保护中'}状态，已阻止启动新终端任务`,
        `Quota protection for ${activeHostAcc.displayLabel} blocked a new terminal task`
      )
    )
    void persistRuntime()
    void broadcastSnapshot()

    return {
      deny: msg(
        `Quota Guard：${adapter.displayName} 受保护账号 ${activeHostAcc.displayLabel} 已触发额度保护（${activeHostAcc.stateReason}），请先切换到可用账号后再启动。`,
        `Quota Guard: ${adapter.displayName} account ${activeHostAcc.displayLabel} is protected (${activeHostAcc.stateReason}). Switch accounts before launching.`
      )
    }
  })

  // Listen to settings changes
  const settingsSub = orca.settings.onDidChange(() => {
    void loadSettings().then(() => {
      restartTimers()
      if (!disposed) void reevaluateAndEmit(false)
    })
  })

  // Startup bootstrap
  void ensureLoaded().then(() => {
    if (disposed) return
    restartTimers()
    if (autoInitialRefresh) {
      void refreshFull(true)
    }
  })

  return {
    refreshFull,
    runFastCheck,
    dispose() {
      disposed = true
      settingsSub.dispose()
      if (fullPollTimer) clearInterval(fullPollTimer)
      if (fastCheckTimer) clearInterval(fastCheckTimer)
      if (agentDoneTimer) clearTimeout(agentDoneTimer)
      for (const timer of postSwitchTimerByScope.values()) {
        clearTimeout(timer)
      }
      postSwitchTimerByScope.clear()
      fullPollTimer = null
      fastCheckTimer = null
      agentDoneTimer = null
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  activeController?.dispose()
  activeController = createGuardWorker(orca)
}

export async function deactivate(): Promise<void> {
  activeController?.dispose()
  activeController = null
}
