import { resolveLocale } from './i18n'
import {
  createEmptyConfigV2,
  createEmptyRuntimeV2,
  DEFAULT_GLOBAL_POLICY,
  DEFAULT_LONG_WINDOW_PERCENT,
  DEFAULT_PROVIDER_POLICY,
  DEFAULT_SHORT_WINDOW_PERCENT,
  makeAccountKey,
  makeGroupLatchKey,
  makeMetricCacheKey,
  normalizeAccountPolicyV2,
  normalizeProviderPolicy,
  normalizeThresholdRule,
  sanitizeErrorText,
  type AccountKey,
  type AccountPolicyV1,
  type GuardConfigV1,
  type GuardConfigV2,
  type PendingSelectionRecord,
  type PinnedTargetConfig,
  type ResolvedLocale,
  type PersistedRuntimeStateV1,
  type PersistedRuntimeStateV2,
  type ProtectionLogEntryV2,
  type ProviderId,
  type RawMetricReading,
  type RawProviderParseResult
} from './types'

export const CONFIG_V1_KEY = 'guard.config.v1'
export const RUNTIME_V1_KEY = 'guard.runtime.v1'
export const CONFIG_V2_KEY = 'guard.config.v2'
export const RUNTIME_V2_KEY = 'guard.runtime.v2'
export const RUNTIME_V2_BAK_KEY = 'guard.runtime.v2.bak'

const MAX_LOGS = 100
const NON_MANAGED_V1_IDS = new Set(['codex-system-default', 'system', 'default'])

export interface StorageLike {
  keys?(): Promise<string[]>
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export interface StorageBootstrapResult {
  config: GuardConfigV2
  runtime: PersistedRuntimeStateV2
  runtimeRecoveryRequired: boolean
  runtimeRecoveryNotice: string | null
  recoveryMessages?: Record<ResolvedLocale, string>
  configCommitPending?: boolean
  startupBranch:
    | 'config_corrupted_locked'
    | 'fresh_install'
    | 'migrated_v1'
    | 'loaded_v2'
    | 'runtime_corrupted_locked'
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0
}

function isValidV1Id(id: unknown): id is string {
  return isNonEmptyString(id) && !NON_MANAGED_V1_IDS.has(id)
}

export function validateRuntimeStateV2(
  raw: unknown,
  expectedBatchId: string | null
): PersistedRuntimeStateV2 | null {
  if (!isObject(raw)) return null
  if (raw.schemaVersion !== 2) return null
  if (expectedBatchId !== null && raw.migrationBatchId !== expectedBatchId) return null
  if (raw.migrationBatchId !== null && !isNonEmptyString(raw.migrationBatchId)) return null

  if (!Array.isArray(raw.latchedProtectedGroups)) return null
  if (!raw.latchedProtectedGroups.every((x) => typeof x === 'string')) return null

  if (!Array.isArray(raw.knownActiveProviders)) return null
  if (!raw.knownActiveProviders.every((x) => typeof x === 'string')) return null

  if (!isObject(raw.missingAccountStreaks)) return null
  const streaks: Record<AccountKey, number> = {}
  for (const [k, v] of Object.entries(raw.missingAccountStreaks)) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return null
    streaks[k] = v
  }

  if (!isObject(raw.pendingSelectionsByScope)) return null
  const pendingSelectionsByScope: Record<string, PendingSelectionRecord> = {}
  for (const [scopeKey, val] of Object.entries(raw.pendingSelectionsByScope)) {
    if (!isObject(val)) return null
    if (!isNonEmptyString(val.targetAccountKey)) return null
    if (typeof val.since !== 'number' || !Number.isFinite(val.since) || val.since <= 0) return null
    pendingSelectionsByScope[scopeKey] = {
      targetAccountKey: val.targetAccountKey,
      since: val.since
    }
  }

  if (!isObject(raw.lastValidMetrics)) return null
  const lastValidMetrics: Record<string, RawMetricReading> = {}
  for (const [k, v] of Object.entries(raw.lastValidMetrics)) {
    if (!isObject(v)) return null
    if (
      !isNonEmptyString(v.metricKey) ||
      typeof v.updatedAt !== 'number' ||
      !Number.isFinite(v.updatedAt)
    ) {
      return null
    }
    lastValidMetrics[k] = v as unknown as RawMetricReading
  }

  if (!Array.isArray(raw.logs)) return null
  const logs: ProtectionLogEntryV2[] = []
  for (const item of raw.logs.slice(0, MAX_LOGS)) {
    if (!isObject(item) || !isNonEmptyString(item.id) || typeof item.timestamp !== 'number') {
      return null
    }
    logs.push(item as unknown as ProtectionLogEntryV2)
  }

  return {
    schemaVersion: 2,
    migrationBatchId: raw.migrationBatchId as string | null,
    latchedProtectedGroups: [...(raw.latchedProtectedGroups as string[])],
    pendingSelectionsByScope,
    knownActiveProviders: [...(raw.knownActiveProviders as ProviderId[])],
    missingAccountStreaks: streaks,
    lastValidMetrics,
    logs
  }
}

export function normalizePinnedTarget(raw: unknown): PinnedTargetConfig | null {
  if (!isObject(raw) || !isNonEmptyString(raw.providerId) || !raw.providerId.trim()) return null
  return {
    providerId: raw.providerId.trim(),
    accountKey: isNonEmptyString(raw.accountKey) ? raw.accountKey : null,
    groupId: isNonEmptyString(raw.groupId) ? raw.groupId : null,
    metricKey: isNonEmptyString(raw.metricKey) ? raw.metricKey : null
  }
}

export function validateConfigV2(raw: unknown): GuardConfigV2 | null {
  if (!isObject(raw) || raw.schemaVersion !== 2) return null
  const rawMigration = isObject(raw.migration) ? raw.migration : null
  if (!rawMigration) return null
  if (rawMigration.stage !== 'none' && rawMigration.stage !== 'completed') return null
  if (!isNonEmptyString(rawMigration.batchId)) return null

  if (!isObject(raw.global) || !isObject(raw.accounts) || !isObject(raw.providers)) return null
  const rawGlobal = raw.global
  const global = {
    monitoringEnabled: rawGlobal.monitoringEnabled !== false,
    globalPausedUntil:
      typeof rawGlobal.globalPausedUntil === 'number' && Number.isFinite(rawGlobal.globalPausedUntil)
        ? rawGlobal.globalPausedUntil
        : null,
    statusBarMode: rawGlobal.statusBarMode === 'pinned' ? ('pinned' as const) : ('auto' as const),
    pinnedTarget: normalizePinnedTarget(rawGlobal.pinnedTarget),
    defaultShortWindowPercent: normalizeThresholdRule(
      isObject(rawGlobal.defaultShortWindowPercent)
        ? (rawGlobal.defaultShortWindowPercent as any)
        : null,
      'higher_is_better',
      DEFAULT_SHORT_WINDOW_PERCENT
    ),
    defaultLongWindowPercent: normalizeThresholdRule(
      isObject(rawGlobal.defaultLongWindowPercent) ? (rawGlobal.defaultLongWindowPercent as any) : null,
      'higher_is_better',
      DEFAULT_LONG_WINDOW_PERCENT
    ),
    locale:
      rawGlobal.locale === 'zh-CN' || rawGlobal.locale === 'en' || rawGlobal.locale === 'auto'
        ? rawGlobal.locale
        : DEFAULT_GLOBAL_POLICY.locale
  }

  const providers: GuardConfigV2['providers'] = {}
  if (isObject(raw.providers)) {
    for (const [pid, pval] of Object.entries(raw.providers)) {
      if (isObject(pval)) {
        providers[pid as ProviderId] = normalizeProviderPolicy(pval as any)
      }
    }
  }

  const accounts: Record<AccountKey, ReturnType<typeof normalizeAccountPolicyV2>> = {}
  if (isObject(raw.accounts)) {
    for (const [key, aval] of Object.entries(raw.accounts)) {
      if (isObject(aval)) {
        accounts[key] = normalizeAccountPolicyV2(aval as any)
      }
    }
  }

  return {
    schemaVersion: 2,
    global,
    providers,
    accounts,
    migration: {
      stage: rawMigration.stage,
      batchId: rawMigration.batchId,
      migratedFromV1At:
        typeof rawMigration.migratedFromV1At === 'number' &&
        Number.isFinite(rawMigration.migratedFromV1At)
          ? rawMigration.migratedFromV1At
          : null,
      pendingAutoGrantAccountKeys: Array.isArray(rawMigration.pendingAutoGrantAccountKeys)
        ? rawMigration.pendingAutoGrantAccountKeys.filter(isNonEmptyString)
        : [],
      pendingReviewAccountKeys: Array.isArray(rawMigration.pendingReviewAccountKeys)
        ? rawMigration.pendingReviewAccountKeys.filter(isNonEmptyString)
        : [],
      conflictMessages:
        isObject(rawMigration.conflictMessages) &&
        isNonEmptyString(rawMigration.conflictMessages['zh-CN']) &&
        isNonEmptyString(rawMigration.conflictMessages.en)
          ? {
              'zh-CN': sanitizeErrorText(rawMigration.conflictMessages['zh-CN'], 300),
              en: sanitizeErrorText(rawMigration.conflictMessages.en, 300)
            }
          : null,
      conflictNotice: isNonEmptyString(rawMigration.conflictNotice)
        ? sanitizeErrorText(rawMigration.conflictNotice, 300)
        : null
    }
  }
}

function buildMigratedV2FromV1(
  rawConfigV1: unknown,
  rawRuntimeV1: unknown,
  now: number,
  batchId: string
): { config: GuardConfigV2; runtime: PersistedRuntimeStateV2 } {
  const v1Config: Partial<GuardConfigV1> = isObject(rawConfigV1) ? (rawConfigV1 as any) : {}
  const v1Runtime: Partial<PersistedRuntimeStateV1> = isObject(rawRuntimeV1)
    ? (rawRuntimeV1 as any)
    : {}

  const historicalIdSet = new Set<string>()
  const v1Policies = isObject(v1Config.policies) ? (v1Config.policies as Record<string, any>) : {}
  for (const id of Object.keys(v1Policies)) {
    if (isValidV1Id(id)) historicalIdSet.add(id)
  }
  if (isValidV1Id(v1Config.fallbackAccountId)) {
    historicalIdSet.add(v1Config.fallbackAccountId)
  }
  const v1LastValid = isObject(v1Runtime.lastValidReadings)
    ? (v1Runtime.lastValidReadings as Record<string, any>)
    : {}
  for (const id of Object.keys(v1LastValid)) {
    if (isValidV1Id(id)) historicalIdSet.add(id)
  }
  const v1Latched = Array.isArray(v1Runtime.latchedProtectedIds)
    ? v1Runtime.latchedProtectedIds.filter(isValidV1Id)
    : []
  for (const id of v1Latched) {
    historicalIdSet.add(id)
  }

  const config = createEmptyConfigV2(batchId)
  config.global.monitoringEnabled = v1Config.monitoringEnabled !== false
  config.global.globalPausedUntil =
    typeof v1Config.globalPausedUntil === 'number' && Number.isFinite(v1Config.globalPausedUntil)
      ? v1Config.globalPausedUntil
      : null

  const v1Mode = v1Config.mode === 'auto_protect' ? 'auto_protect' : 'monitor_only'
  config.providers.codex = {
    ...DEFAULT_PROVIDER_POLICY,
    mode: v1Mode,
    fallbackAccountKey: isValidV1Id(v1Config.fallbackAccountId)
      ? makeAccountKey('codex', { kind: 'host' }, v1Config.fallbackAccountId)
      : null
  }

  const pendingAutoGrantKeys: AccountKey[] = []
  for (const rawId of historicalIdSet) {
    const accountKey = makeAccountKey('codex', { kind: 'host' }, rawId)
    const p: Partial<AccountPolicyV1> = isObject(v1Policies[rawId]) ? v1Policies[rawId] : {}
    const sessionRule = normalizeThresholdRule(
      {
        warning: p.sessionWarningPercent,
        protect: p.sessionProtectPercent,
        reserve: p.sessionReservePercent,
        unit: '%'
      },
      'higher_is_better',
      DEFAULT_SHORT_WINDOW_PERCENT
    )
    const weeklyRule = normalizeThresholdRule(
      {
        warning: p.weeklyWarningPercent,
        protect: p.weeklyProtectPercent,
        reserve: p.weeklyReservePercent,
        unit: '%'
      },
      'higher_is_better',
      DEFAULT_LONG_WINDOW_PERCENT
    )

    // Rev 3 P1-03: All migrated accounts start with allowSwitchIn=false until first authoritative live check!
    config.accounts[accountKey] = normalizeAccountPolicyV2({
      protected: Boolean(p.protected),
      allowSwitchIn: false,
      crossWorkspaceConfirmed: false,
      confirmedWorkspaceCategory: null,
      autoRecover: p.autoRecover !== false,
      pausedUntil:
        typeof p.pausedUntil === 'number' && Number.isFinite(p.pausedUntil) ? p.pausedUntil : null,
      groupThresholds: {
        default: {
          session: sessionRule,
          weekly: weeklyRule
        }
      },
      archivedAt: null
    })

    if (v1Mode === 'auto_protect') {
      pendingAutoGrantKeys.push(accountKey)
    }
  }

  config.migration = {
    stage: 'completed',
    batchId,
    migratedFromV1At: now,
    pendingAutoGrantAccountKeys: pendingAutoGrantKeys,
    pendingReviewAccountKeys: [],
    conflictNotice: null
  }

  const runtime = createEmptyRuntimeV2(batchId)
  if (historicalIdSet.size > 0) {
    runtime.knownActiveProviders = ['codex']
  }
  runtime.latchedProtectedGroups = v1Latched.map((id) =>
    makeGroupLatchKey(makeAccountKey('codex', { kind: 'host' }, id), 'default')
  )

  for (const [rawId, reading] of Object.entries(v1LastValid)) {
    if (!isValidV1Id(rawId) || !isObject(reading)) continue
    const accountKey = makeAccountKey('codex', { kind: 'host' }, rawId)
    const updatedAt =
      typeof reading.updatedAt === 'number' && Number.isFinite(reading.updatedAt)
        ? reading.updatedAt
        : 0
    if (reading.status !== 'ok' || updatedAt <= 0) continue

    if (typeof reading.sessionUsedPercent === 'number' && Number.isFinite(reading.sessionUsedPercent)) {
      const rem = Math.max(0, Math.min(100, Math.round(100 - reading.sessionUsedPercent)))
      runtime.lastValidMetrics[makeMetricCacheKey(accountKey, 'default', 'session')] = {
        metricKey: 'session',
        label: '5h',
        semantic: 'percent_remaining',
        direction: 'higher_is_better',
        value: rem,
        unit: '%',
        currency: null,
        windowMinutes: 300,
        windowClass: 'short',
        resetsAt: typeof reading.sessionResetsAt === 'number' ? reading.sessionResetsAt : null,
        resetTimeRequirement: 'required',
        updatedAt,
        quality: 'ok',
        error: null,
        stableIdentity: true
      }
    }
    if (typeof reading.weeklyUsedPercent === 'number' && Number.isFinite(reading.weeklyUsedPercent)) {
      const rem = Math.max(0, Math.min(100, Math.round(100 - reading.weeklyUsedPercent)))
      runtime.lastValidMetrics[makeMetricCacheKey(accountKey, 'default', 'weekly')] = {
        metricKey: 'weekly',
        label: 'Weekly',
        semantic: 'percent_remaining',
        direction: 'higher_is_better',
        value: rem,
        unit: '%',
        currency: null,
        windowMinutes: 10080,
        windowClass: 'long',
        resetsAt: typeof reading.weeklyResetsAt === 'number' ? reading.weeklyResetsAt : null,
        resetTimeRequirement: 'required',
        updatedAt,
        quality: 'ok',
        error: null,
        stableIdentity: true
      }
    }
  }

  const v1Logs = Array.isArray(v1Runtime.logs) ? v1Runtime.logs : []
  runtime.logs = v1Logs
    .filter(
      (entry) => isObject(entry) && isNonEmptyString(entry.id) && typeof entry.timestamp === 'number'
    )
    .slice(0, MAX_LOGS)
    .map((entry) => ({
      id: String(entry.id),
      timestamp: Number(entry.timestamp),
      level:
        entry.level === 'warning' || entry.level === 'danger' || entry.level === 'success'
          ? entry.level
          : 'info',
      category: 'system' as const,
      providerId: 'codex' as const,
      accountKey: isValidV1Id(entry.accountId)
        ? makeAccountKey('codex', { kind: 'host' }, entry.accountId)
        : null,
      displayLabel: typeof entry.maskedEmail === 'string' ? entry.maskedEmail : null,
      title: sanitizeErrorText(String(entry.title ?? ''), 80),
      detail: sanitizeErrorText(String(entry.detail ?? ''), 200)
    }))

  return { config, runtime }
}

export async function saveRuntimeStateV2(
  storage: StorageLike,
  runtime: PersistedRuntimeStateV2
): Promise<boolean> {
  const payload: PersistedRuntimeStateV2 = {
    ...runtime,
    schemaVersion: 2,
    logs: runtime.logs.slice(0, MAX_LOGS)
  }
  await storage.set(RUNTIME_V2_KEY, payload)
  const verified = validateRuntimeStateV2(await storage.get(RUNTIME_V2_KEY), payload.migrationBatchId)
  if (!verified) return false
  try {
    await storage.set(RUNTIME_V2_BAK_KEY, payload)
  } catch {
    // Rolling backup failure does not invalidate a verified primary write
  }
  return true
}

export async function saveConfigV2(storage: StorageLike, config: GuardConfigV2): Promise<boolean> {
  await storage.set(CONFIG_V2_KEY, config)
  const verified = validateConfigV2(await storage.get(CONFIG_V2_KEY))
  return verified !== null && verified.migration.batchId === config.migration.batchId
}

/**
 * Startup & migration state machine (Design Doc Rev 3 Section 7.2):
 * 1. Fresh install (no v1, no v2) -> paired init with stage='none'
 * 2. Incomplete v1 migration (v1 exists, config.v2 absent) -> two-phase commit
 *    A present but invalid config is locked separately. Never migrate over it.
 * 3. Valid active v2 (config.v2 valid & runtime.v2 passes full validation) -> load v2 (never touch v1)
 * 4. Active v2 with missing/corrupted/mismatched runtime.v2 -> NEVER read frozen v1; keep config.v2,
 *    try validated runtime.v2.bak as baseline, and lock auto-protect (runtimeRecoveryRequired=true)
 */
export async function loadAndMigrateStorage(
  storage: StorageLike,
  now: number,
  systemLocale: ResolvedLocale = resolveLocale('auto')
): Promise<StorageBootstrapResult> {
  const [rawConfigV2, rawRuntimeV2, rawRuntimeBakV2] = await Promise.all([
    storage.get(CONFIG_V2_KEY),
    storage.get(RUNTIME_V2_KEY),
    storage.get(RUNTIME_V2_BAK_KEY)
  ])
  const configV2 = validateConfigV2(rawConfigV2)
  const pref = configV2?.global.locale
  const locale = pref && pref !== 'auto' ? pref : systemLocale
  function notice(zh: string, en: string, error?: unknown) {
    const detail = error
      ? ' ' + sanitizeErrorText(error instanceof Error ? error.message : String(error))
      : ''
    const recoveryMessages = { 'zh-CN': zh + detail, en: en + detail }
    return { runtimeRecoveryNotice: recoveryMessages[locale], recoveryMessages }
  }

  // Orca returns null for an absent key. Check keys() to distinguish stored JSON null.
  if (!configV2 && (rawConfigV2 != null || (await storage.keys?.())?.includes(CONFIG_V2_KEY))) {
    const batchId = `v2-recovery-${now}`
    return {
      config: createEmptyConfigV2(batchId),
      runtime: createEmptyRuntimeV2(batchId),
      runtimeRecoveryRequired: true,
      ...notice(
        'V2 配置损坏，已锁定为仅监控。原记录暂未覆盖。确认后将用当前策略重建配置和运行态，旧锁存无法自动恢复。',
        'V2 configuration is damaged. Monitoring only. Original records are untouched. Confirm to rebuild storage from current policies. Old latches cannot be restored automatically.'
      ),
      startupBranch: 'config_corrupted_locked'
    }
  }

  // Branch 3 & Branch 4: Active v2 config already committed ('completed' or 'none')
  if (configV2 && (configV2.migration.stage === 'completed' || configV2.migration.stage === 'none')) {
    const validRuntime = validateRuntimeStateV2(rawRuntimeV2, configV2.migration.batchId)
    if (validRuntime) {
      return {
        config: configV2,
        runtime: validRuntime,
        runtimeRecoveryRequired: false,
        runtimeRecoveryNotice: null,
        startupBranch: 'loaded_v2'
      }
    }

    // Branch 4: Post-deployment runtime corruption/loss — NEVER rebuild from frozen v1.runtime!
    const backupRuntime = validateRuntimeStateV2(rawRuntimeBakV2, configV2.migration.batchId)
    const recoveredRuntime = backupRuntime ?? createEmptyRuntimeV2(configV2.migration.batchId)
    return {
      config: configV2,
      runtime: recoveredRuntime,
      runtimeRecoveryRequired: true,
      ...(backupRuntime
        ? notice(
            '检测到运行态主记录异常，已从最近备份恢复锁存基准并锁定为仅监控，请核对受保护账号后确认恢复自动保护。',
            'Restored latches from backup. Monitoring only until you review protected accounts and confirm recovery.'
          )
        : notice(
            '检测到保护运行态记录缺失或损坏，已锁定为仅监控以防误解除锁存，请核对受保护账号后确认恢复自动保护。',
            'Protection state is missing or damaged. Monitoring only until you review protected accounts and confirm recovery.'
          )),
      startupBranch: 'runtime_corrupted_locked'
    }
  }

  // Branch 2: First-time v1 -> v2 migration (or retry after interrupted Step 1 before config.v2 commit)
  const [rawConfigV1, rawRuntimeV1] = await Promise.all([
    storage.get(CONFIG_V1_KEY),
    storage.get(RUNTIME_V1_KEY)
  ])
  if (isObject(rawConfigV1) || isObject(rawRuntimeV1)) {
    const batchId = `v1-${now}`
    const { config, runtime } = buildMigratedV2FromV1(rawConfigV1, rawRuntimeV1, now, batchId)
    try {
      const rtOk = await saveRuntimeStateV2(storage, runtime)
      if (!rtOk) {
        return {
          config,
          runtime,
          configCommitPending: true,
          runtimeRecoveryRequired: true,
          ...notice(
            'v1 → v2 运行态迁移校验未通过，已锁定为仅监控。',
            'Runtime migration verification failed. Monitoring only.'
          ),
          startupBranch: 'runtime_corrupted_locked'
        }
      }
      const cfgOk = await saveConfigV2(storage, config)
      if (!cfgOk) {
        return {
          config,
          runtime,
          configCommitPending: true,
          runtimeRecoveryRequired: true,
          ...notice(
            'v1 → v2 配置提交校验未通过，已锁定为仅监控。',
            'Configuration migration verification failed. Monitoring only.'
          ),
          startupBranch: 'runtime_corrupted_locked'
        }
      }
      return {
        config,
        runtime,
        runtimeRecoveryRequired: false,
        runtimeRecoveryNotice: null,
        startupBranch: 'migrated_v1'
      }
    } catch (err) {
      return {
        config,
        runtime,
        configCommitPending: true,
        runtimeRecoveryRequired: true,
        ...notice(
          'v1 → v2 迁移写入失败，已锁定为仅监控。',
          'Migration write failed. Monitoring only.',
          err
        ),
        startupBranch: 'runtime_corrupted_locked'
      }
    }
  }

  // Branch 1: Fresh install (no v1, no v2)
  const batchId = `v2-init-${now}`
  const config = createEmptyConfigV2(batchId)
  const runtime = createEmptyRuntimeV2(batchId)
  try {
    const rtOk = await saveRuntimeStateV2(storage, runtime)
    const cfgOk = rtOk ? await saveConfigV2(storage, config) : false
    if (!rtOk || !cfgOk) {
      return {
        config,
        runtime,
        configCommitPending: true,
        runtimeRecoveryRequired: true,
        ...notice(
          '首次初始化存储校验失败，已锁定为仅监控。',
          'Storage initialization failed verification. Monitoring only.'
        ),
        startupBranch: 'runtime_corrupted_locked'
      }
    }
  } catch (err) {
    return {
      config,
      runtime,
      configCommitPending: true,
      runtimeRecoveryRequired: true,
      ...notice(
        '首次初始化存储写入失败，已锁定为仅监控。',
        'Storage initialization failed. Monitoring only.',
        err
      ),
      startupBranch: 'runtime_corrupted_locked'
    }
  }

  return {
    config,
    runtime,
    runtimeRecoveryRequired: false,
    runtimeRecoveryNotice: null,
    startupBranch: 'fresh_install'
  }
}

/**
 * Rev 3 P1-03: Deferred one-shot verification of historical Codex allowSwitchIn grants
 * on the first authoritative live snapshot.
 */
export function applyDeferredCodexMigrationGrants(
  config: GuardConfigV2,
  codexRaw: RawProviderParseResult | undefined,
  locale: ResolvedLocale = resolveLocale(config.global.locale)
): { config: GuardConfigV2; changed: boolean } {
  const pending = config.migration.pendingAutoGrantAccountKeys
  if (!pending.length) return { config, changed: false }
  if (!codexRaw || !codexRaw.accountListAuthoritative || codexRaw.parseError !== null) {
    return { config, changed: false }
  }

  const byKey = new Map(codexRaw.accounts.map((a) => [a.accountKey, a]))
  const nextAccounts = { ...config.accounts }

  // Verify source workspace categories: all historical protected accounts & current active host account must be verified 'personal'
  const sourceKeys = new Set<AccountKey>()
  for (const key of pending) {
    if (nextAccounts[key]?.protected) sourceKeys.add(key)
  }
  if (codexRaw.activeAccountKey) {
    sourceKeys.add(codexRaw.activeAccountKey)
  }

  let allSourcesPersonal = true
  for (const sk of sourceKeys) {
    const acc = byKey.get(sk)
    if (!acc || acc.runtime.kind !== 'host' || acc.workspaceCategory !== 'personal') {
      allSourcesPersonal = false
      break
    }
  }

  const grantedKeys: AccountKey[] = []
  const skippedReasons: Record<ResolvedLocale, string[]> = { 'zh-CN': [], en: [] }
  function skip(label: string, zh: string, en: string) {
    skippedReasons['zh-CN'].push(`${label}（${zh}）`)
    skippedReasons.en.push(`${label} (${en})`)
  }

  for (const key of pending) {
    const acc = byKey.get(key)
    const existing = nextAccounts[key]
    if (!existing) continue

    if (!allSourcesPersonal) {
      skip(
        acc?.displayLabel ?? key,
        '来源含非个人或未知工作区',
        'non-personal or unknown source workspace'
      )
      continue
    }
    if (!acc) {
      skip(key, '未出现在当前权威账号清单', 'missing from current account list')
      continue
    }
    if (acc.runtime.kind !== 'host') {
      skip(acc.displayLabel, '非 host 运行时', 'non-host runtime')
      continue
    }
    if (acc.workspaceCategory !== 'personal') {
      if (acc.workspaceCategory === 'organization') skip(acc.displayLabel, '组织工作区', 'organization')
      else skip(acc.displayLabel, '未知工作区类别', 'unknown workspace')
      continue
    }

    nextAccounts[key] = {
      ...existing,
      allowSwitchIn: true,
      crossWorkspaceConfirmed: false,
      confirmedWorkspaceCategory: 'personal'
    }
    grantedKeys.push(key)
  }

  const nextReview = Array.from(new Set([...config.migration.pendingReviewAccountKeys, ...grantedKeys]))
  const conflictMessages =
    skippedReasons.en.length > 0
      ? {
          'zh-CN': sanitizeErrorText(
            '升级核验已跳过以下账号的自动切入授权，请按需手动确认：' +
              skippedReasons['zh-CN'].slice(0, 4).join('、'),
            300
          ),
          en: sanitizeErrorText(
            'Automatic switch-in skipped. Review these accounts manually. ' +
              skippedReasons.en.slice(0, 4).join(', '),
            300
          )
        }
      : config.migration.conflictMessages
  const conflictNotice = conflictMessages?.[locale] ?? config.migration.conflictNotice

  return {
    changed: true,
    config: {
      ...config,
      accounts: nextAccounts,
      migration: {
        ...config.migration,
        pendingAutoGrantAccountKeys: [],
        pendingReviewAccountKeys: nextReview,
        conflictMessages: conflictMessages ?? null,
        conflictNotice
      }
    }
  }
}
