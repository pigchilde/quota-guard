import type { OrcaWorkerApi } from 'orca/worker'
import {
  OrcaCliClient,
  type OrcaStatusInfo,
  type PairedEnvironmentInfo
} from './cli'
import {
  buildEnvironmentCheckReport,
  computeStatusBar,
  evaluateSnapshot,
  isGlobalPaused,
  type GuardNotificationIntent,
  type SwitchToFallbackIntent
} from './engine'
import type { PausePreset, SwitchFallbackResult, UpdateAccountPolicyInput } from './protocol'
import {
  DEFAULT_GUARD_CONFIG,
  DEFAULT_GUARD_SETTINGS,
  normalizePolicy,
  type AccountView,
  type GuardConfig,
  type GuardMode,
  type GuardSettingsSnapshot,
  type GuardSnapshot,
  type PersistedRuntimeState,
  type ProtectionLogEntry,
  type RawOrcaAccountSnapshot,
  type RawQuotaReading,
  type WorkingAgentSummary
} from './types'

const CONFIG_STORAGE_KEY = 'guard.config.v1'
const RUNTIME_STORAGE_KEY = 'guard.runtime.v1'
const STATUS_BAR_ID = 'quota-guard-status'
const PLUGIN_VERSION = '1.0.0'
const MAX_LOGS = 100
const NOTIFICATION_COOLDOWN_MS = 3 * 60 * 1000
const ENV_CHECK_TTL_MS = 5 * 60 * 1000

export interface WorkerDependencies {
  cli?: OrcaCliClient
  now?: () => number
  startTimers?: boolean
  autoInitialRefresh?: boolean
}

export interface GuardWorkerController {
  refreshFull(forceEnvCheck?: boolean): Promise<GuardSnapshot>
  runFastCheck(): Promise<void>
  dispose(): void
}

let activeController: GuardWorkerController | null = null

function parseGuardConfig(raw: unknown): GuardConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_GUARD_CONFIG, policies: {} }
  const obj = raw as Record<string, unknown>
  const rawPolicies =
    obj.policies && typeof obj.policies === 'object'
      ? (obj.policies as Record<string, unknown>)
      : {}
  const policies: GuardConfig['policies'] = {}
  for (const [id, val] of Object.entries(rawPolicies)) {
    if (val && typeof val === 'object') {
      policies[id] = normalizePolicy(val as any)
    }
  }
  return {
    monitoringEnabled: obj.monitoringEnabled !== false,
    mode: obj.mode === 'auto_protect' ? 'auto_protect' : 'monitor_only',
    fallbackAccountId:
      typeof obj.fallbackAccountId === 'string' && obj.fallbackAccountId.length > 0
        ? obj.fallbackAccountId
        : null,
    globalPausedUntil:
      typeof obj.globalPausedUntil === 'number' && Number.isFinite(obj.globalPausedUntil)
        ? obj.globalPausedUntil
        : null,
    policies
  }
}

function parseRuntimeState(raw: unknown): PersistedRuntimeState {
  if (!raw || typeof raw !== 'object') {
    return { latchedProtectedIds: [], lastValidReadings: {}, logs: [] }
  }
  const obj = raw as Record<string, unknown>
  const latched = Array.isArray(obj.latchedProtectedIds)
    ? obj.latchedProtectedIds.filter((x): x is string => typeof x === 'string')
    : []
  const lastValid =
    obj.lastValidReadings && typeof obj.lastValidReadings === 'object'
      ? (obj.lastValidReadings as Record<string, RawQuotaReading>)
      : {}
  const logs = Array.isArray(obj.logs)
    ? (obj.logs as ProtectionLogEntry[]).slice(0, MAX_LOGS)
    : []
  return { latchedProtectedIds: latched, lastValidReadings: lastValid, logs }
}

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

export function createGuardWorker(
  orca: OrcaWorkerApi,
  deps: WorkerDependencies = {}
): GuardWorkerController {
  const cli = deps.cli ?? new OrcaCliClient()
  const now = deps.now ?? (() => Date.now())
  const startTimers = deps.startTimers !== false
  const autoInitialRefresh = deps.autoInitialRefresh !== false

  let disposed = false
  let loaded = false
  let loadPromise: Promise<void> | null = null
  let fullRefreshInFlight: Promise<GuardSnapshot> | null = null
  let fastCheckInFlight = false
  let switchInFlight = false

  let config: GuardConfig = { ...DEFAULT_GUARD_CONFIG, policies: {} }
  let settings: GuardSettingsSnapshot = { ...DEFAULT_GUARD_SETTINGS }
  let latchedProtectedIds = new Set<string>()
  let lastValidReadings: Record<string, RawQuotaReading> = {}
  let logs: ProtectionLogEntry[] = []

  let rawSnapshot: RawOrcaAccountSnapshot | null = null
  let cliOk = false
  let cliError: string | null = null
  let cliDurationMs: number | null = null
  let accounts: AccountView[] = []
  let workingCodexAgents: WorkingAgentSummary[] = []
  let orcaStatus: OrcaStatusInfo | null = null
  let pairedEnvironments: PairedEnvironmentInfo[] = []
  let lastEnvCheckAt = 0
  let lastSwitchAt: number | null = null
  let lastSwitchTargetId: string | null = null

  const lastNotificationAt = new Map<string, number>()

  let fullPollTimer: ReturnType<typeof setInterval> | null = null
  let fastCheckTimer: ReturnType<typeof setInterval> | null = null
  let postSwitchTimer: ReturnType<typeof setTimeout> | null = null
  let agentDoneTimer: ReturnType<typeof setTimeout> | null = null
  let logSeq = 0

  function addLog(
    level: ProtectionLogEntry['level'],
    accountId: string | null,
    maskedEmail: string | null,
    title: string,
    detail: string
  ): void {
    const entry: ProtectionLogEntry = {
      id: `${now()}-${++logSeq}-${accountId ?? 'global'}`,
      timestamp: now(),
      level,
      accountId,
      maskedEmail,
      title,
      detail
    }
    logs = [entry, ...logs].slice(0, MAX_LOGS)
  }

  async function persistConfig(): Promise<void> {
    if (disposed) return
    await orca.storage.set(CONFIG_STORAGE_KEY, config as any)
  }

  async function persistRuntime(): Promise<void> {
    if (disposed) return
    const payload: PersistedRuntimeState = {
      latchedProtectedIds: Array.from(latchedProtectedIds),
      lastValidReadings,
      logs: logs.slice(0, MAX_LOGS)
    }
    await orca.storage.set(RUNTIME_STORAGE_KEY, payload as any)
  }

  async function loadSettings(): Promise<void> {
    const all = await orca.settings.get()
    settings = {
      pollIntervalSeconds: clampInt(
        all.pollIntervalSeconds,
        DEFAULT_GUARD_SETTINGS.pollIntervalSeconds,
        15,
        300
      ),
      fastCheckIntervalSeconds: clampInt(
        all.fastCheckIntervalSeconds,
        DEFAULT_GUARD_SETTINGS.fastCheckIntervalSeconds,
        5,
        60
      ),
      notificationsEnabled:
        typeof all.notificationsEnabled === 'boolean'
          ? all.notificationsEnabled
          : DEFAULT_GUARD_SETTINGS.notificationsEnabled,
      staleReadingMinutes: clampInt(
        all.staleReadingMinutes,
        DEFAULT_GUARD_SETTINGS.staleReadingMinutes,
        3,
        60
      ),
      switchGraceSeconds: clampInt(
        all.switchGraceSeconds,
        DEFAULT_GUARD_SETTINGS.switchGraceSeconds,
        5,
        60
      )
    }
  }

  async function ensureLoaded(): Promise<void> {
    if (loaded) return
    if (loadPromise) return loadPromise
    loadPromise = (async () => {
      const [rawConfig, rawRuntime] = await Promise.all([
        orca.storage.get(CONFIG_STORAGE_KEY),
        orca.storage.get(RUNTIME_STORAGE_KEY),
        loadSettings()
      ])
      config = parseGuardConfig(rawConfig)
      const rt = parseRuntimeState(rawRuntime)
      latchedProtectedIds = new Set(rt.latchedProtectedIds)
      lastValidReadings = rt.lastValidReadings
      logs = rt.logs
      loaded = true
    })()
    await loadPromise
  }

  function buildCurrentSnapshot(): GuardSnapshot {
    const currentNow = now()
    const envCheck = buildEnvironmentCheckReport({
      now: currentNow,
      rawSnapshot,
      accounts,
      config,
      orcaStatus,
      pairedEnvironments,
      cliError
    })
    return {
      version: PLUGIN_VERSION,
      updatedAt: rawSnapshot?.fetchedAt ?? currentNow,
      cliOk,
      cliError,
      cliDurationMs,
      config,
      settings,
      activeAccountId: rawSnapshot?.activeAccountId ?? null,
      accounts,
      workingCodexAgents,
      envCheck,
      logs
    }
  }

  async function updateStatusBar(): Promise<void> {
    if (disposed) return
    const bar = computeStatusBar({
      config,
      now: now(),
      cliError,
      accounts
    })
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: bar.text.slice(0, 64),
        tone: bar.tone,
        tooltip: bar.tooltip.slice(0, 256)
      })
    } catch {
      // Desktop status bar may be unavailable in headless tests or during shutdown.
    }
  }

  async function sendNotification(intent: GuardNotificationIntent): Promise<void> {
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
      // Ignore notification delivery errors so monitoring continues unaffected.
    }
  }

  function broadcastSnapshot(): GuardSnapshot {
    const snap = buildCurrentSnapshot()
    if (!disposed) {
      orca.panels.post('guard.updated', snap)
    }
    return snap
  }

  async function executeSwitch(intent: SwitchToFallbackIntent): Promise<boolean> {
    if (switchInFlight || disposed) return false
    switchInFlight = true
    try {
      const res = await cli.selectCodexAccount(intent.toAccountId)
      if (res.ok) {
        lastSwitchAt = now()
        lastSwitchTargetId = intent.toAccountId
        if (rawSnapshot) {
          rawSnapshot = { ...rawSnapshot, activeAccountId: intent.toAccountId }
        }
        const title =
          intent.reason === 'anti_switch_back' ? '防回切纠正' : '已自动切换备用账号'
        addLog('danger', intent.fromAccountId, intent.fromMaskedEmail, title, intent.detail)
        orca.log(
          `[guard] switched ${intent.fromMaskedEmail} -> ${intent.toMaskedEmail} (${intent.reason})`
        )
        await sendNotification({
          key: `switch:${intent.reason}:${intent.fromAccountId}`,
          title: `Quota Guard：${title}`,
          body: intent.detail,
          level: 'danger'
        })
        if (startTimers && !disposed) {
          if (postSwitchTimer) clearTimeout(postSwitchTimer)
          postSwitchTimer = setTimeout(() => {
            void refreshFull(false)
          }, 4000)
          postSwitchTimer.unref?.()
        }
        return true
      }

      const failDetail = `自动切回 ${intent.toMaskedEmail} 失败（${res.errorCode ?? 'unknown'}）：${res.errorMessage ?? ''}`
      addLog('danger', intent.fromAccountId, intent.fromMaskedEmail, '自动切号失败', failDetail)
      orca.log(`[guard] switch failed code=${res.errorCode ?? 'unknown'}`)
      await sendNotification({
        key: `switch-fail:${intent.fromAccountId}`,
        title: 'Quota Guard 自动切号失败',
        body: failDetail,
        level: 'danger'
      })
      return false
    } finally {
      switchInFlight = false
    }
  }

  async function reevaluateAndEmit(): Promise<GuardSnapshot> {
    const currentNow = now()
    const evalResult = evaluateSnapshot({
      now: currentNow,
      rawSnapshot,
      cliError,
      config,
      settings,
      previousAccounts: accounts,
      latchedProtectedIds,
      lastValidReadings,
      lastSwitchAt,
      lastSwitchTargetId,
      orcaStatus,
      pairedEnvironments
    })

    accounts = evalResult.accounts
    latchedProtectedIds = evalResult.nextLatchedProtectedIds
    lastValidReadings = evalResult.nextLastValidReadings
    if (evalResult.newLogs.length > 0) {
      logs = [...evalResult.newLogs.reverse(), ...logs].slice(0, MAX_LOGS)
    }

    if (evalResult.needsWorkingAgentCheck) {
      workingCodexAgents = await cli.fetchWorkingCodexAgents()
    } else {
      workingCodexAgents = []
    }

    for (const note of evalResult.notifications) {
      await sendNotification(note)
    }

    if (evalResult.switchIntent) {
      const switched = await executeSwitch(evalResult.switchIntent)
      if (switched) {
        // Re-compute account active flags and status bar after local switch.
        const afterSwitch = evaluateSnapshot({
          now: now(),
          rawSnapshot,
          cliError,
          config,
          settings,
          previousAccounts: accounts,
          latchedProtectedIds,
          lastValidReadings,
          lastSwitchAt,
          lastSwitchTargetId,
          orcaStatus,
          pairedEnvironments
        })
        accounts = afterSwitch.accounts
        latchedProtectedIds = afterSwitch.nextLatchedProtectedIds
        lastValidReadings = afterSwitch.nextLastValidReadings
      }
    }

    await persistRuntime()
    await updateStatusBar()
    return broadcastSnapshot()
  }

  async function refreshFull(forceEnvCheck = false): Promise<GuardSnapshot> {
    await ensureLoaded()
    if (fullRefreshInFlight) return fullRefreshInFlight

    fullRefreshInFlight = (async () => {
      const currentNow = now()
      const shouldCheckEnv = forceEnvCheck || currentNow - lastEnvCheckAt >= ENV_CHECK_TTL_MS

      const [accountRes, statusRes, envsRes] = await Promise.all([
        cli.fetchFullAccountList(currentNow),
        shouldCheckEnv ? cli.fetchOrcaStatus() : Promise.resolve(orcaStatus),
        shouldCheckEnv ? cli.fetchPairedEnvironments() : Promise.resolve(pairedEnvironments)
      ])

      if (shouldCheckEnv) {
        orcaStatus = statusRes
        pairedEnvironments = envsRes
        lastEnvCheckAt = currentNow
      }

      if (accountRes.ok) {
        rawSnapshot = accountRes.snapshot
        cliOk = true
        cliError = null
        cliDurationMs = accountRes.snapshot.durationMs
      } else {
        cliOk = false
        cliError = accountRes.error
        cliDurationMs = accountRes.durationMs
        orca.log(`[guard] account list error: ${accountRes.error}`)
      }

      return reevaluateAndEmit()
    })()

    try {
      return await fullRefreshInFlight
    } finally {
      fullRefreshInFlight = null
    }
  }

  async function runFastCheck(): Promise<void> {
    await ensureLoaded()
    if (disposed || fastCheckInFlight || fullRefreshInFlight || switchInFlight) return
    if (!config.monitoringEnabled || config.mode !== 'auto_protect') return
    if (isGlobalPaused(config, now())) return
    if (latchedProtectedIds.size === 0 || !config.fallbackAccountId) return

    fastCheckInFlight = true
    try {
      const res = await cli.fetchFastCodexSelection()
      if (!res.ok || !res.data.activeAccountId) return
      const activeId = res.data.activeAccountId
      const policy = normalizePolicy(config.policies[activeId])
      const isAccountPaused = policy.pausedUntil !== null && policy.pausedUntil > now()
      if (policy.protected && !isAccountPaused && latchedProtectedIds.has(activeId)) {
        const activeView = accounts.find((a) => a.id === activeId)
        const fallbackView = accounts.find((a) => a.id === config.fallbackAccountId)
        if (fallbackView && fallbackView.id !== activeId && !fallbackView.latchedProtected) {
          if (rawSnapshot) {
            rawSnapshot = { ...rawSnapshot, activeAccountId: activeId }
          }
          await executeSwitch({
            fromAccountId: activeId,
            fromMaskedEmail: activeView?.maskedEmail ?? activeId.slice(0, 8),
            toAccountId: fallbackView.id,
            toMaskedEmail: fallbackView.maskedEmail,
            reason: 'anti_switch_back',
            detail: `快检发现受保护账号 ${activeView?.maskedEmail ?? activeId.slice(0, 8)} 被重新选中，已立即切回 ${fallbackView.maskedEmail}`
          })
          await reevaluateAndEmit()
        }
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

  // Register panel RPC handlers
  orca.panels.handle('guard.getSnapshot', async () => {
    await ensureLoaded()
    if (!rawSnapshot && !cliError) {
      return refreshFull(true)
    }
    return buildCurrentSnapshot()
  })

  orca.panels.handle('guard.refresh', async () => {
    return refreshFull(false)
  })

  orca.panels.handle('guard.recheckEnvironment', async () => {
    return refreshFull(true)
  })

  orca.panels.handle('guard.setMonitoringEnabled', async ({ enabled }) => {
    await ensureLoaded()
    config = { ...config, monitoringEnabled: Boolean(enabled) }
    addLog(
      'info',
      null,
      null,
      enabled ? '已开启全局监控' : '已关闭全局监控',
      enabled ? 'Quota Guard 已恢复定时检测' : 'Quota Guard 已停止预警和自动干预'
    )
    await persistConfig()
    return reevaluateAndEmit()
  })

  orca.panels.handle('guard.setMode', async ({ mode }: { mode: GuardMode }) => {
    await ensureLoaded()
    const nextMode: GuardMode = mode === 'auto_protect' ? 'auto_protect' : 'monitor_only'
    config = { ...config, mode: nextMode }
    addLog(
      'info',
      null,
      null,
      nextMode === 'auto_protect' ? '切换为自动保护模式' : '切换为仅监控模式',
      nextMode === 'auto_protect'
        ? '受保护账号触发阈值后将自动切回备用账号并启用防回切'
        : '仅监控并预警，不会自动切换默认账号'
    )
    await persistConfig()
    return reevaluateAndEmit()
  })

  orca.panels.handle('guard.setPause', async ({ preset }: { preset: PausePreset }) => {
    await ensureLoaded()
    const until = computePauseUntil(preset, now())
    config = { ...config, globalPausedUntil: until }
    addLog(
      'info',
      null,
      null,
      until ? '已暂停全局监控' : '已恢复全局监控',
      until ? `监控将暂停至 ${new Date(until).toLocaleTimeString()}` : '已立即恢复额度监控'
    )
    await persistConfig()
    return reevaluateAndEmit()
  })

  orca.panels.handle('guard.setFallbackAccount', async ({ accountId }) => {
    await ensureLoaded()
    const nextId = typeof accountId === 'string' && accountId.length > 0 ? accountId : null
    const nextPolicies = { ...config.policies }
    // When choosing a fallback account, default it to unprotected if no explicit policy exists.
    if (nextId && nextPolicies[nextId]?.protected) {
      nextPolicies[nextId] = { ...nextPolicies[nextId], protected: false }
      latchedProtectedIds.delete(nextId)
    }
    config = { ...config, fallbackAccountId: nextId, policies: nextPolicies }
    const target = accounts.find((a) => a.id === nextId)
    addLog(
      'info',
      nextId,
      target?.maskedEmail ?? null,
      '更新备用账号',
      target ? `我的备用账号已设为 ${target.maskedEmail}` : '已清除备用账号设置'
    )
    await persistConfig()
    return reevaluateAndEmit()
  })

  orca.panels.handle('guard.updateAccountPolicy', async ({ accountId, patch }: UpdateAccountPolicyInput) => {
    await ensureLoaded()
    const current = normalizePolicy(config.policies[accountId])
    const updated = normalizePolicy({ ...current, ...patch })
    const nextPolicies = { ...config.policies, [accountId]: updated }
    if (!updated.protected) {
      latchedProtectedIds.delete(accountId)
    }
    config = { ...config, policies: nextPolicies }
    await persistConfig()
    return reevaluateAndEmit()
  })

  orca.panels.handle('guard.clearLogs', async () => {
    await ensureLoaded()
    logs = []
    await persistRuntime()
    return broadcastSnapshot()
  })

  orca.panels.handle('guard.switchToFallbackNow', async (): Promise<SwitchFallbackResult> => {
    await ensureLoaded()
    if (!config.fallbackAccountId) {
      return { ok: false, message: '请先在“策略”中设置我的备用账号', snapshot: buildCurrentSnapshot() }
    }
    const target = accounts.find((a) => a.id === config.fallbackAccountId)
    const res = await cli.selectCodexAccount(config.fallbackAccountId)
    if (!res.ok) {
      addLog(
        'danger',
        config.fallbackAccountId,
        target?.maskedEmail ?? null,
        '手动切回备用账号失败',
        `${res.errorCode ?? 'error'}: ${res.errorMessage ?? ''}`
      )
      await persistRuntime()
      return {
        ok: false,
        message: res.errorMessage ?? '切换失败',
        snapshot: broadcastSnapshot()
      }
    }
    lastSwitchAt = now()
    lastSwitchTargetId = config.fallbackAccountId
    if (rawSnapshot) {
      rawSnapshot = { ...rawSnapshot, activeAccountId: config.fallbackAccountId }
    }
    addLog(
      'success',
      config.fallbackAccountId,
      target?.maskedEmail ?? null,
      '已手动切回备用账号',
      `默认 Codex 账号已切回 ${target?.maskedEmail ?? config.fallbackAccountId}`
    )
    const snap = await reevaluateAndEmit()
    return {
      ok: true,
      message: `已切回 ${target?.maskedEmail ?? '备用账号'}`,
      snapshot: snap
    }
  })

  // Register Orca commands
  orca.commands.register('quota-guard.refresh', async () => {
    const snap = await refreshFull(false)
    return snap.cliOk
      ? `Quota Guard 已刷新（${snap.cliDurationMs ?? 0}ms）`
      : `Quota Guard 刷新失败：${snap.cliError ?? '未知错误'}`
  })

  orca.commands.register('quota-guard.toggle-monitoring', async () => {
    await ensureLoaded()
    config = { ...config, monitoringEnabled: !config.monitoringEnabled }
    await persistConfig()
    await reevaluateAndEmit()
    return config.monitoringEnabled ? 'Quota Guard 监控已开启' : 'Quota Guard 监控已关闭'
  })

  orca.commands.register('quota-guard.toggle-auto-protect', async () => {
    await ensureLoaded()
    config = {
      ...config,
      mode: config.mode === 'auto_protect' ? 'monitor_only' : 'auto_protect'
    }
    await persistConfig()
    await reevaluateAndEmit()
    return config.mode === 'auto_protect'
      ? 'Quota Guard 已切换为自动保护模式'
      : 'Quota Guard 已切换为仅监控模式'
  })

  // React to terminal agent completion to accelerate quota refresh
  orca.events.on('agent.status.changed', (payload) => {
    if (disposed || !config.monitoringEnabled || isGlobalPaused(config, now())) return
    if (payload.state !== 'done') return
    if (agentDoneTimer) clearTimeout(agentDoneTimer)
    agentDoneTimer = setTimeout(() => {
      void refreshFull(false)
    }, 2000)
    agentDoneTimer.unref?.()
  })

  // Synchronous pre-launch guard for terminal Codex agents (must never await before deciding)
  orca.hooks.on('agent.launch.before', (event) => {
    if (event.agent !== 'codex') return
    if (!config.monitoringEnabled || config.mode !== 'auto_protect') return
    if (isGlobalPaused(config, now())) return
    const activeAcc = accounts.find((a) => a.isActive)
    if (!activeAcc || !activeAcc.policy.protected || activeAcc.state === 'paused') return
    const blocked =
      activeAcc.state === 'protected' ||
      activeAcc.state === 'breached' ||
      activeAcc.latchedProtected
    if (!blocked) return

    addLog(
      'danger',
      activeAcc.id,
      activeAcc.maskedEmail,
      '已拦截新终端 Codex 启动',
      `受保护账号 ${activeAcc.maskedEmail} 当前处于${activeAcc.state === 'breached' ? '已越线' : '保护中'}状态，已阻止启动新终端任务`
    )
    void persistRuntime()
    void broadcastSnapshot()

    return {
      deny: `Quota Guard：受保护账号 ${activeAcc.maskedEmail} 已触发额度保护（${activeAcc.stateReason}），请先切回备用账号后再启动 Codex。`
    }
  })

  // Listen to settings changes
  const settingsSub = orca.settings.onDidChange(() => {
    void loadSettings().then(() => {
      restartTimers()
      if (!disposed) void reevaluateAndEmit()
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
      if (postSwitchTimer) clearTimeout(postSwitchTimer)
      if (agentDoneTimer) clearTimeout(agentDoneTimer)
      fullPollTimer = null
      fastCheckTimer = null
      postSwitchTimer = null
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
