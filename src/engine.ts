import type { OrcaStatusInfo, PairedEnvironmentInfo } from './cli'
import {
  maskEmail,
  normalizePolicy,
  type AccountHealthState,
  type AccountView,
  type EnvironmentCheckItem,
  type EnvironmentCheckReport,
  type GuardConfig,
  type GuardSettingsSnapshot,
  type ProtectionLogEntry,
  type RawOrcaAccountSnapshot,
  type RawQuotaReading
} from './types'

export interface GuardNotificationIntent {
  key: string
  title: string
  body: string
  level: 'info' | 'warning' | 'danger' | 'success'
}

export interface SwitchIntent {
  fromAccountId: string
  fromMaskedEmail: string
  toAccountId: string
  toMaskedEmail: string
  reason: 'threshold_protection' | 'anti_switch_back'
  detail: string
}

export interface StatusBarPresentation {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}

export interface EvaluateInput {
  random?: () => number
  now: number
  rawSnapshot: RawOrcaAccountSnapshot | null
  cliError: string | null
  config: GuardConfig
  settings: GuardSettingsSnapshot
  previousAccounts: AccountView[]
  latchedProtectedIds: ReadonlySet<string>
  lastValidReadings: Record<string, RawQuotaReading>
  lastSwitchAt: number | null
  lastSwitchTargetId: string | null
  orcaStatus: OrcaStatusInfo | null
  pairedEnvironments: PairedEnvironmentInfo[]
}

export interface EvaluateResult {
  accounts: AccountView[]
  nextLatchedProtectedIds: Set<string>
  nextLastValidReadings: Record<string, RawQuotaReading>
  switchIntent: SwitchIntent | null
  notifications: GuardNotificationIntent[]
  newLogs: ProtectionLogEntry[]
  envCheck: EnvironmentCheckReport
  statusBar: StatusBarPresentation
  needsWorkingAgentCheck: boolean
}

const RAPID_BURN_MIN_DELTA = 10
const RAPID_BURN_MIN_ELAPSED_MS = 10_000
const RAPID_BURN_MAX_ELAPSED_MS = 10 * 60_000

function toRemaining(usedPercent: number | null): number | null {
  if (usedPercent === null || !Number.isFinite(usedPercent)) return null
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)))
}

function isValidReading(r: RawQuotaReading | null | undefined): r is RawQuotaReading {
  if (!r) return false
  if (r.status !== 'ok') return false
  if (r.updatedAt <= 0) return false
  return r.sessionUsedPercent !== null || r.weeklyUsedPercent !== null
}

function isPostSwitchTransient(
  accountId: string,
  rawReading: RawQuotaReading | undefined,
  lastSwitchAt: number | null,
  lastSwitchTargetId: string | null,
  graceSeconds: number,
  now: number
): boolean {
  if (lastSwitchAt === null || lastSwitchTargetId !== accountId) return false
  if (now - lastSwitchAt > graceSeconds * 1000) return false
  if (!rawReading) return true
  return (
    rawReading.updatedAt === 0 &&
    rawReading.sessionUsedPercent === null &&
    rawReading.weeklyUsedPercent === null
  )
}

function detectRapidBurn(prev: RawQuotaReading | undefined, curr: RawQuotaReading): boolean {
  if (!prev || !isValidReading(prev)) return false
  if (prev.sessionUsedPercent === null || curr.sessionUsedPercent === null) return false
  // Only compare readings from the same 5h reset window.
  if (
    prev.sessionResetsAt !== null &&
    curr.sessionResetsAt !== null &&
    Math.abs(prev.sessionResetsAt - curr.sessionResetsAt) > 120_000
  ) {
    return false
  }
  const elapsed = curr.updatedAt - prev.updatedAt
  if (elapsed < RAPID_BURN_MIN_ELAPSED_MS || elapsed > RAPID_BURN_MAX_ELAPSED_MS) return false
  return curr.sessionUsedPercent - prev.sessionUsedPercent >= RAPID_BURN_MIN_DELTA
}

function makeLog(
  now: number,
  seq: number,
  level: ProtectionLogEntry['level'],
  accountId: string | null,
  maskedEmail: string | null,
  title: string,
  detail: string
): ProtectionLogEntry {
  return {
    id: `${now}-${seq}-${accountId ?? 'global'}`,
    timestamp: now,
    level,
    accountId,
    maskedEmail,
    title,
    detail
  }
}

export function isGlobalPaused(config: GuardConfig, now: number): boolean {
  return config.globalPausedUntil !== null && config.globalPausedUntil > now
}

export function buildEnvironmentCheckReport(input: {
  now: number
  rawSnapshot: RawOrcaAccountSnapshot | null
  accounts: AccountView[]
  config: GuardConfig
  orcaStatus: OrcaStatusInfo | null
  pairedEnvironments: PairedEnvironmentInfo[]
  cliError: string | null
}): EnvironmentCheckReport {
  const { now, rawSnapshot, accounts, config, orcaStatus, pairedEnvironments, cliError } = input
  const items: EnvironmentCheckItem[] = []

  // 1. Orca runtime status
  if (orcaStatus?.ok && orcaStatus.running && orcaStatus.reachable) {
    items.push({
      id: 'orca-runtime',
      label: 'Orca 运行状态',
      status: 'ok',
      detail: `运行正常（v${orcaStatus.appVersion ?? 'unknown'}）`
    })
  } else {
    items.push({
      id: 'orca-runtime',
      label: 'Orca 运行状态',
      status: 'danger',
      detail: orcaStatus?.error ? `不可达：${orcaStatus.error}` : '无法连接 Orca runtime'
    })
  }

  // 2. Codex accounts detected
  if (accounts.length > 0) {
    const protectedCount = accounts.filter((a) => a.policy.protected).length
    items.push({
      id: 'codex-accounts',
      label: 'Codex 托管账号',
      status: 'ok',
      detail: `已识别 ${accounts.length} 个账号，其中 ${protectedCount} 个已开启保护`
    })
  } else {
    items.push({
      id: 'codex-accounts',
      label: 'Codex 托管账号',
      status: 'danger',
      detail: cliError ? `读取失败：${cliError}` : '未检测到 Orca 托管 Codex 账号'
    })
  }

  // 3. Fallback account configured and safe
  const fallback = accounts.find((a) => a.id === config.fallbackAccountId)
  if (!fallback) {
    items.push({
      id: 'fallback-account',
      label: '我的备用账号',
      status: 'warning',
      detail: '未设置备用账号，仍可随机切换到符合条件的其他账号'
    })
  } else if (fallback.policy.protected) {
    items.push({
      id: 'fallback-account',
      label: '我的备用账号',
      status: 'warning',
      detail: `备用账号 ${fallback.maskedEmail} 同时开启了保护，建议将其设为“不限制”`
    })
  } else {
    items.push({
      id: 'fallback-account',
      label: '我的备用账号',
      status: 'ok',
      detail: `已配置为 ${fallback.maskedEmail}`
    })
  }

  // 4. Quota readings health
  const protectedAccounts = accounts.filter((a) => a.policy.protected)
  const brokenProtected = protectedAccounts.filter(
    (a) => a.state === 'data_error' || a.isStale || (a.sessionRemaining === null && a.weeklyRemaining === null)
  )
  if (cliError) {
    items.push({
      id: 'quota-readings',
      label: '额度数据读取',
      status: 'danger',
      detail: `最近刷新失败：${cliError}`
    })
  } else if (brokenProtected.length > 0) {
    items.push({
      id: 'quota-readings',
      label: '额度数据读取',
      status: 'warning',
      detail: `${brokenProtected.length} 个受保护账号数据异常或已过期（已禁止自动解除保护）`
    })
  } else {
    items.push({
      id: 'quota-readings',
      label: '额度数据读取',
      status: 'ok',
      detail: '全部账号额度读数有效'
    })
  }

  // 5. System default account conflict check
  const sysEmail = rawSnapshot?.systemDefaultEmail ?? null
  if (sysEmail) {
    const rawProtectedMatches = (rawSnapshot?.accounts ?? []).filter(
      (a) => a.email.toLowerCase() === sysEmail.toLowerCase() && Boolean(config.policies[a.id]?.protected)
    )
    if (rawProtectedMatches.length > 0) {
      items.push({
        id: 'system-default',
        label: '系统默认 Codex 账号',
        status: 'warning',
        detail: `本机系统默认登录为受保护账号 ${maskEmail(sysEmail)}，外部终端直接运行 codex 会绕过保护，建议切回自己的账号`
      })
    } else {
      items.push({
        id: 'system-default',
        label: '系统默认 Codex 账号',
        status: 'ok',
        detail: `当前为 ${maskEmail(sysEmail)}，未与受保护账号冲突`
      })
    }
  } else {
    items.push({
      id: 'system-default',
      label: '系统默认 Codex 账号',
      status: 'ok',
      detail: '未检测到冲突的系统默认登录'
    })
  }

  // 6. Paired remote Orca hosts
  if (pairedEnvironments.length > 0) {
    const names = pairedEnvironments.map((e) => e.name).join('、')
    items.push({
      id: 'paired-environments',
      label: '跨设备 / 远程主机风险',
      status: 'warning',
      detail: `检测到 ${pairedEnvironments.length} 个配对环境（${names}），本插件仅监控本机，无法拦截其他设备消耗`
    })
  } else {
    items.push({
      id: 'paired-environments',
      label: '跨设备 / 远程主机风险',
      status: 'ok',
      detail: '未检测到其他已配对的远程 Orca 主机'
    })
  }

  // 7. Orca built-in auto-continue/switch setting (manual confirmation required)
  items.push({
    id: 'orca-builtin-autoswitch',
    label: 'Orca 内置自动切号设置',
    status: 'manual',
    detail: '请在 Orca 设置中确认“额度耗尽自动切换/续跑”不会自动切回受保护的朋友账号（该设置无法通过官方 CLI 自动核验）'
  })

  // 8. Existing sessions note
  items.push({
    id: 'existing-sessions-boundary',
    label: '运行中与已打开会话边界',
    status: 'manual',
    detail: 'orca account select 仅对之后新启动的会话生效，已打开的 Codex 对话仍沿用启动账号，越线时需人工停止'
  })

  const hasDanger = items.some((i) => i.status === 'danger')
  const hasWarningOrManual = items.some((i) => i.status === 'warning' || i.status === 'manual')
  const overall: EnvironmentCheckReport['overall'] = hasDanger
    ? 'not_ready'
    : hasWarningOrManual
      ? 'partial'
      : 'ready'

  const summary =
    overall === 'not_ready'
      ? '未就绪：请先处理红色阻塞项再开启自动保护'
      : overall === 'partial'
        ? '部分保护：存在需关注的环境风险或人工确认项'
        : '保护环境就绪'

  return { checkedAt: now, overall, summary, items }
}

export function computeStatusBar(input: {
  config: GuardConfig
  now: number
  cliError: string | null
  accounts: AccountView[]
}): StatusBarPresentation {
  const { config, now, cliError, accounts } = input

  if (!config.monitoringEnabled) {
    return {
      text: 'QG OFF',
      tone: 'neutral',
      tooltip: 'Quota Guard：监控已关闭'
    }
  }

  if (isGlobalPaused(config, now)) {
    return {
      text: 'QG 暂停',
      tone: 'neutral',
      tooltip: 'Quota Guard：监控已临时暂停'
    }
  }

  if (cliError && accounts.length === 0) {
    return {
      text: 'QG 异常',
      tone: 'danger',
      tooltip: `Quota Guard：额度获取失败（${cliError}）`
    }
  }

  const activeAcc = accounts.find((a) => a.isActive) ?? null
  const anyBreached = accounts.some((a) => a.state === 'breached')
  const anyDataError = accounts.some((a) => a.policy.protected && a.state === 'data_error')
  const modeLabel = config.mode === 'auto_protect' ? '自动保护' : '仅监控'

  if (anyBreached) {
    const label = activeAcc?.sessionRemaining !== null && activeAcc?.sessionRemaining !== undefined
      ? `QG 越线 ${activeAcc.sessionRemaining}%`
      : 'QG 越线'
    return {
      text: label,
      tone: 'danger',
      tooltip: `Quota Guard（${modeLabel}）：有受保护账号已跌破最低保留线，请立即检查运行中会话`
    }
  }

  if (activeAcc?.policy.protected && activeAcc.state === 'protected') {
    return {
      text: `QG 保护 ${activeAcc.sessionRemaining ?? '?'}%`,
      tone: 'danger',
      tooltip: `Quota Guard（${modeLabel}）：当前受保护账号 ${activeAcc.maskedEmail} 已触发保护阈值`
    }
  }

  if (anyDataError || cliError) {
    return {
      text: 'QG 异常',
      tone: 'warning',
      tooltip: `Quota Guard（${modeLabel}）：部分受保护账号数据异常或已过期`
    }
  }

  if (activeAcc?.state === 'warning') {
    return {
      text: `QG ${activeAcc.sessionRemaining ?? '?'}%`,
      tone: 'warning',
      tooltip: `Quota Guard（${modeLabel}）：${activeAcc.maskedEmail} 接近保护阈值（5h ${activeAcc.sessionRemaining ?? '?'}% / 7d ${activeAcc.weeklyRemaining ?? '?'}%）`
    }
  }

  const pct = activeAcc?.sessionRemaining
  return {
    text: pct !== null && pct !== undefined ? `QG ${pct}%` : 'QG --',
    tone: 'success',
    tooltip: activeAcc
      ? `Quota Guard（${modeLabel}）：${activeAcc.maskedEmail} · 5h 剩余 ${activeAcc.sessionRemaining ?? '?'}% · 每周剩余 ${activeAcc.weeklyRemaining ?? '?'}%`
      : `Quota Guard（${modeLabel}）：等待额度数据`
  }
}

function chooseSwitchTarget(accounts: AccountView[], now: number, random: () => number) {
  // Unprotected accounts also need two fresh readings above their warning thresholds.
  const eligible = accounts.filter((a) =>
    !a.isActive && !a.latchedProtected && !a.rapidBurnDetected &&
    (a.policy.pausedUntil === null || a.policy.pausedUntil <= now) &&
    a.readingStatus === 'ok' && !a.isStale && !a.inSwitchGrace &&
    a.sessionRemaining !== null && a.sessionRemaining > a.policy.sessionWarningPercent &&
    a.weeklyRemaining !== null && a.weeklyRemaining > a.policy.weeklyWarningPercent
  )
  const pool = eligible.filter((a) => !a.isFallback)
  return pool.length ? pool[Math.floor(random() * pool.length)] : eligible.find((a) => a.isFallback)
}

export function evaluateSnapshot(input: EvaluateInput): EvaluateResult {
  const {
    now,
    rawSnapshot,
    cliError,
    config,
    settings,
    previousAccounts,
    latchedProtectedIds,
    lastValidReadings,
    lastSwitchAt,
    lastSwitchTargetId,
    orcaStatus,
    pairedEnvironments
  } = input

  const prevById = new Map<string, AccountView>(previousAccounts.map((a) => [a.id, a]))
  const nextLatched = new Set<string>(latchedProtectedIds)
  const nextLastValid: Record<string, RawQuotaReading> = { ...lastValidReadings }
  const notifications: GuardNotificationIntent[] = []
  const newLogs: ProtectionLogEntry[] = []
  let logSeq = 0

  const globallyPaused = isGlobalPaused(config, now)
  const rawAccounts = rawSnapshot?.accounts ?? []
  const activeAccountId = rawSnapshot?.activeAccountId ?? null
  const accounts: AccountView[] = []

  // Drop stale latched IDs for accounts that no longer exist in Orca.
  const currentIds = new Set(rawAccounts.map((a) => a.id))
  for (const id of Array.from(nextLatched)) {
    if (!currentIds.has(id)) nextLatched.delete(id)
  }

  for (const acc of rawAccounts) {
    const policy = normalizePolicy(config.policies[acc.id])
    const maskedEmail = maskEmail(acc.email)
    const isActive = acc.id === activeAccountId
    const isFallback = acc.id === config.fallbackAccountId
    const prevView = prevById.get(acc.id)
    const wasLatched = nextLatched.has(acc.id)

    const rawReading = rawSnapshot?.readingsByAccountId[acc.id]
    const inSwitchGrace = isPostSwitchTransient(
      acc.id,
      rawReading,
      lastSwitchAt,
      lastSwitchTargetId,
      settings.switchGraceSeconds,
      now
    )

    const effectiveReading: RawQuotaReading | undefined = inSwitchGrace
      ? nextLastValid[acc.id]
      : rawReading

    const valid = isValidReading(effectiveReading)
    const staleMs = settings.staleReadingMinutes * 60 * 1000
    const isStale =
      !inSwitchGrace &&
      Boolean(effectiveReading && effectiveReading.updatedAt > 0 && now - effectiveReading.updatedAt > staleMs)

    const sessionRemaining = valid ? toRemaining(effectiveReading.sessionUsedPercent) : null
    const weeklyRemaining = valid ? toRemaining(effectiveReading.weeklyUsedPercent) : null
    const rapidBurnDetected =
      !inSwitchGrace && valid &&
      (detectRapidBurn(lastValidReadings[acc.id], effectiveReading) ||
        (prevView?.rapidBurnDetected === true && prevView.readingUpdatedAt === effectiveReading.updatedAt))

    if (!inSwitchGrace && valid) {
      nextLastValid[acc.id] = effectiveReading
    }

    const accountPaused =
      globallyPaused || (policy.pausedUntil !== null && policy.pausedUntil > now)

    let state: AccountHealthState
    let stateReason = '正常监控中'

    if (!policy.protected) {
      nextLatched.delete(acc.id)
      state = 'unprotected'
      stateReason = isFallback ? '备用账号（不限制额度）' : '未开启保护'
    } else if (!config.monitoringEnabled || accountPaused) {
      state = 'paused'
      stateReason = !config.monitoringEnabled ? '全局监控已关闭' : '监控已临时暂停'
    } else if (!valid || isStale) {
      // Never treat error/stale readings as 100% remaining, and never auto-recover while invalid/stale.
      state = 'data_error'
      stateReason = isStale
        ? '额度数据已过期，保留既有保护状态'
        : `额度读取失败（${effectiveReading?.error ?? effectiveReading?.status ?? '未知'}）`
      if (prevView && prevView.state !== 'data_error') {
        newLogs.push(
          makeLog(now, ++logSeq, 'warning', acc.id, maskedEmail, '额度数据异常', stateReason)
        )
      }
    } else {
      const sessionBreached =
        sessionRemaining !== null && sessionRemaining <= policy.sessionReservePercent
      const weeklyBreached =
        weeklyRemaining !== null && weeklyRemaining <= policy.weeklyReservePercent
      const sessionProtectHit =
        sessionRemaining !== null && sessionRemaining <= policy.sessionProtectPercent
      const weeklyProtectHit =
        weeklyRemaining !== null && weeklyRemaining <= policy.weeklyProtectPercent
      const sessionWarnHit =
        sessionRemaining !== null && sessionRemaining <= policy.sessionWarningPercent
      const weeklyWarnHit =
        weeklyRemaining !== null && weeklyRemaining <= policy.weeklyWarningPercent

      const bothWindowsHealthyForRecovery =
        !sessionBreached &&
        !weeklyBreached &&
        !sessionProtectHit &&
        !weeklyProtectHit &&
        (sessionRemaining === null || sessionRemaining > policy.sessionProtectPercent) &&
        (weeklyRemaining === null || weeklyRemaining > policy.weeklyProtectPercent)

      if (sessionBreached || weeklyBreached) {
        nextLatched.add(acc.id)
        state = 'breached'
        const reasons: string[] = []
        if (sessionBreached) reasons.push(`5h 剩余 ${sessionRemaining}% ≤ ${policy.sessionReservePercent}%`)
        if (weeklyBreached) reasons.push(`每周剩余 ${weeklyRemaining}% ≤ ${policy.weeklyReservePercent}%`)
        stateReason = `已跌破保留线（${reasons.join('，')}）`

        if (prevView?.state !== 'breached') {
          newLogs.push(makeLog(now, ++logSeq, 'danger', acc.id, maskedEmail, '额度已越线', stateReason))
          notifications.push({
            key: `breached:${acc.id}`,
            title: `Quota Guard 紧急提醒：${maskedEmail}`,
            body: `${stateReason}。请立即检查正在运行的 Codex 会话。`,
            level: 'danger'
          })
        }
      } else if (sessionProtectHit || weeklyProtectHit) {
        nextLatched.add(acc.id)
        state = 'protected'
        const reasons: string[] = []
        if (sessionProtectHit) reasons.push(`5h 剩余 ${sessionRemaining}% ≤ ${policy.sessionProtectPercent}%`)
        if (weeklyProtectHit) reasons.push(`每周剩余 ${weeklyRemaining}% ≤ ${policy.weeklyProtectPercent}%`)
        stateReason = `触发保护阈值（${reasons.join('，')}）`

        if (!wasLatched) {
          newLogs.push(makeLog(now, ++logSeq, 'danger', acc.id, maskedEmail, '触发额度保护', stateReason))
          if (config.mode === 'monitor_only') {
            notifications.push({
              key: `protect-monitor:${acc.id}`,
              title: `Quota Guard 保护提醒：${maskedEmail}`,
              body: `${stateReason}（当前为仅监控模式，未自动切换账号）`,
              level: 'warning'
            })
          }
        }
      } else if (wasLatched) {
        if (policy.autoRecover && bothWindowsHealthyForRecovery) {
          nextLatched.delete(acc.id)
          state = sessionWarnHit || weeklyWarnHit ? 'warning' : 'normal'
          stateReason = '5h 与每周额度均已恢复，已解除保护（不会自动切回该账号）'
          newLogs.push(makeLog(now, ++logSeq, 'success', acc.id, maskedEmail, '已解除保护', stateReason))
          notifications.push({
            key: `recovered:${acc.id}`,
            title: `Quota Guard 解除保护：${maskedEmail}`,
            body: '5 小时与每周额度均已恢复至安全范围（不会自动切回该账号）。',
            level: 'success'
          })
        } else {
          state = 'protected'
          stateReason = policy.autoRecover
            ? '等待 5h 与每周双窗口均恢复后再解除保护'
            : '保护已锁定（未开启自动恢复）'
        }
      } else if (sessionWarnHit || weeklyWarnHit || rapidBurnDetected) {
        state = 'warning'
        const reasons: string[] = []
        if (sessionWarnHit) reasons.push(`5h 剩余 ${sessionRemaining}%`)
        if (weeklyWarnHit) reasons.push(`每周剩余 ${weeklyRemaining}%`)
        if (rapidBurnDetected) reasons.push('短时消耗过快（≥10%）')
        stateReason = `预警：${reasons.join('，')}`

        if (prevView?.state !== 'warning' || (rapidBurnDetected && !prevView?.rapidBurnDetected)) {
          newLogs.push(makeLog(now, ++logSeq, 'warning', acc.id, maskedEmail, '额度预警', stateReason))
          notifications.push({
            key: `warn:${acc.id}:${rapidBurnDetected ? 'burn' : 'threshold'}`,
            title: `Quota Guard 预警：${maskedEmail}`,
            body: stateReason,
            level: 'warning'
          })
        }
      } else {
        state = 'normal'
        stateReason = '额度充足'
      }
    }

    accounts.push({
      id: acc.id,
      maskedEmail,
      workspaceLabel: acc.workspaceLabel,
      isActive,
      isFallback,
      policy,
      state,
      latchedProtected: nextLatched.has(acc.id),
      sessionRemaining,
      sessionResetsAt: valid ? effectiveReading.sessionResetsAt : null,
      weeklyRemaining,
      weeklyResetsAt: valid ? effectiveReading.weeklyResetsAt : null,
      readingUpdatedAt: effectiveReading?.updatedAt ?? 0,
      readingStatus: inSwitchGrace ? 'refreshing' : effectiveReading?.status ?? 'unknown',
      readingError: inSwitchGrace ? null : effectiveReading?.error ?? null,
      isStale,
      inSwitchGrace,
      rapidBurnDetected,
      stateReason
    })
  }

  // Decide whether to auto-switch away from a protected/latched active account.
  let switchIntent: SwitchIntent | null = null
  if (config.monitoringEnabled && !globallyPaused && config.mode === 'auto_protect') {
    const activeAcc = accounts.find((a) => a.isActive)

    const activeNeedsProtection =
      activeAcc &&
      activeAcc.policy.protected &&
      activeAcc.state !== 'paused' &&
      (activeAcc.state === 'protected' || activeAcc.state === 'breached' || activeAcc.latchedProtected)

    if (activeNeedsProtection) {
      const target = cliError ? undefined : chooseSwitchTarget(accounts, now, input.random ?? Math.random)
      if (target) {
        const wasAlreadyLatched = latchedProtectedIds.has(activeAcc.id)
        const cause = wasAlreadyLatched
          ? `检测到受保护账号 ${activeAcc.maskedEmail} 被重新选中`
          : `${activeAcc.maskedEmail} ${activeAcc.stateReason}`
        switchIntent = {
          fromAccountId: activeAcc.id,
          fromMaskedEmail: activeAcc.maskedEmail,
          toAccountId: target.id,
          toMaskedEmail: target.maskedEmail,
          reason: wasAlreadyLatched ? 'anti_switch_back' : 'threshold_protection',
          detail: `${cause}，${target.isFallback ? '切换到备用账号' : '随机切换到'} ${target.maskedEmail}`
        }
      } else {
        notifications.push({
          key: `no-target:${activeAcc.id}`,
          title: 'Quota Guard 无法自动切号',
          body: `${activeAcc.maskedEmail} 已触发保护，当前没有可安全切换的账号，请检查额度和读数。`,
          level: 'danger'
        })
      }
    }
  }

  const needsWorkingAgentCheck = accounts.some(
    (a) => a.policy.protected && (a.state === 'protected' || a.state === 'breached' || a.latchedProtected)
  )

  const envCheck = buildEnvironmentCheckReport({
    now,
    rawSnapshot,
    accounts,
    config,
    orcaStatus,
    pairedEnvironments,
    cliError
  })

  const statusBar = computeStatusBar({
    config,
    now,
    cliError,
    accounts
  })

  return {
    accounts,
    nextLatchedProtectedIds: nextLatched,
    nextLastValidReadings: nextLastValid,
    switchIntent,
    notifications,
    newLogs,
    envCheck,
    statusBar,
    needsWorkingAgentCheck
  }
}
