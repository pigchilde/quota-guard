import type {} from 'orca/frame'
import { formatMetricValue } from './i18n'
import { icons } from './icons'
import {
  classifyLogCategory,
  debouncedDrafts,
  filterAccounts,
  formatWindowLabel,
  groupChecksV2,
  sortAccountsActiveFirst,
  thresholdDraftManager,
  timeText,
  type ThresholdField
} from './panel-model'
import type { PausePreset } from './protocol'
import type {
  AccountKey,
  AccountPolicyPatchInput,
  AccountViewV2,
  EnvCheckStatus,
  GuardMode,
  GuardSnapshotV2,
  LocalePreference,
  MetricViewV2,
  ProtectionLogEntryV2,
  ProviderId,
  ProviderViewV2,
  QuotaGroupViewV2,
  ResolvedLocale,
  ThresholdRule
} from './types'

const css = document.createElement('link')
css.rel = 'stylesheet'
css.href = 'panel.css'
document.head.append(css)

const { plugin } = orca

let tab = 0
let logCategoryFilter = 'all'
let logProviderFilter = 'all'
let searchQuery = ''
let activeOnlyFilter = false
let expandedAccountKey: string | null | undefined
const collapsedProviders = new Set<ProviderId>()
let compatOpen = false
let confirmingClear = false
let pendingOrgConfirmKey: AccountKey | null = null
const detailCache = new Map<AccountKey, AccountViewV2>()

let snapshot: GuardSnapshotV2 | undefined
let pending = false
let dragging = false
let composing = false
let deferredRender = false
let commitDrag: (() => void) | undefined
let message = ''
let failed = false
let pushes = 0

type Child = Node | string | undefined | null | false
type Icon = keyof typeof icons

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...children: Child[]) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  for (const child of children) if (child) node.append(child)
  return node
}
const div = (cls: string, ...children: Child[]) => el('div', cls, ...children)
const grow = () => div('grow')
const sub = (...children: Child[]) => el('sub', '', ...children)
const row = (...children: Child[]) => div('row', ...children)
const heading = (text: string, right?: Child) => div('row label', el('h2', '', text), right)

function icon(name: Icon, size = 16) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  node.setAttribute('viewBox', '0 0 24 24')
  node.setAttribute('width', String(size))
  node.setAttribute('height', String(size))
  node.setAttribute('aria-hidden', 'true')
  node.innerHTML = icons[name]
  return node
}

function button(key: string, cls: string, fn: () => void, ...children: Child[]) {
  const node = el('button', cls, ...children)
  node.dataset.key = key
  node.onclick = fn
  return node
}

function action(key: string, cls: string, fn: () => void, ...children: Child[]) {
  const node = button(key, cls, fn, ...children)
  node.disabled = pending
  return node
}

function toggle(title: string, checked: boolean, change: (value: boolean) => void, label = title) {
  const btn = action(
    label,
    'toggle',
    () => change(!checked),
    title,
    el('i', checked ? 'switch active' : 'switch')
  )
  btn.setAttribute('role', 'switch')
  btn.setAttribute('aria-label', label)
  btn.setAttribute('aria-checked', String(checked))
  return btn
}

function select<T extends string>(
  label: string,
  options: [T, string][],
  value: T,
  change: (val: T) => void
) {
  const node = el('select', '', ...options.map(([id, text]) => new Option(text, id, false, id === value)))
  node.setAttribute('aria-label', label)
  node.dataset.key = label
  node.disabled = pending
  node.onchange = () => change(node.value as T)
  return node
}

function loc(): ResolvedLocale {
  return snapshot?.locale ?? 'zh-CN'
}

function zh(z: string, e: string): string {
  return loc() === 'en' ? e : z
}

function timeEl(at: number | null, future = false) {
  if (!at) return el('span', '', future ? zh('重置时间未知', 'Reset unknown') : zh('时间未知', 'Unknown'))
  const node = el('time', '', timeText(at, future, Date.now(), loc()))
  node.dataset.at = String(at)
  node.dataset.future = String(future)
  node.title = new Date(at).toLocaleString()
  return node
}

let timer: number | undefined
function updateTimes() {
  const locale = loc()
  document.querySelectorAll('time').forEach((node) => {
    const label = timeText(
      Number((node as HTMLElement).dataset.at),
      (node as HTMLElement).dataset.future === 'true',
      Date.now(),
      locale
    )
    if (node.textContent !== label) node.textContent = label
  })
}
const clock = new IntersectionObserver(([entry]) => {
  if (entry.isIntersecting) {
    updateTimes()
    if (!timer) timer = window.setInterval(updateTimes, 5000)
  } else {
    clearInterval(timer)
    timer = undefined
  }
})
clock.observe(document.body)

async function run(request: () => Promise<GuardSnapshotV2>, background = false) {
  if (!background && pending) return
  if (!background) {
    pending = true
    message = ''
    scheduleRender(true)
  }
  const revision = pushes
  try {
    const next = await request()
    if (pushes === revision || !snapshot || next.updatedAt > snapshot.updatedAt) {
      detailCache.clear()
      snapshot = next
    }
  } catch (err) {
    failed = true
    message =
      (background ? zh('阈值保存失败：', 'Failed to save thresholds: ') : zh('操作失败：', 'Action failed: ')) +
      (err instanceof Error ? err.message : String(err))
  } finally {
    if (!background) {
      pending = false
      scheduleRender(true)
    }
  }
}

const drafts = thresholdDraftManager(
  (accountKey, groupThresholds) =>
    run(() => plugin.request('guard.setAccountPolicy', { accountKey, patch: { groupThresholds } }), true),
  () => scheduleRender(false)
)

function updateAccountPolicy(accountKey: AccountKey, patch: AccountPolicyPatchInput) {
  void run(() => plugin.request('guard.setAccountPolicy', { accountKey, patch }))
}

function isTextInputFocused(): boolean {
  const active = document.activeElement
  if (!(active instanceof HTMLInputElement)) return false
  return active.type === 'search' || active.type === 'text' || active.type === 'number'
}

function scheduleRender(force = false) {
  if (dragging || composing) {
    deferredRender = true
    return
  }
  if (!force && isTextInputFocused()) {
    // Only update dynamic list when search input is focused; never detach focused input!
    if (tab === 0 && snapshot) {
      renderOverviewListOnly(snapshot)
      return
    }
    deferredRender = true
    return
  }
  deferredRender = false
  render()
}

function switchTab(index: number) {
  tab = index
  confirmingClear = false
  pendingOrgConfirmKey = null
  render()
  window.scrollTo(0, 0)
}

function waves() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'waves')
  svg.setAttribute('viewBox', '0 0 255 106')
  svg.setAttribute('aria-hidden', 'true')
  for (let k = 0; k < 21; k++) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', `M0 ${82 + k * 3} C115 ${82 + k * 2},95 ${-60 + k * 6},260 ${6 + k * 3}`)
    svg.append(path)
  }
  return svg
}

function stateLabel(state: AccountViewV2['state']): string {
  const map: Record<AccountViewV2['state'], [string, string]> = {
    normal: ['正常', 'Healthy'],
    paused: ['已暂停', 'Paused'],
    warning: ['预警', 'Warning'],
    protected: ['保护中', 'Protected'],
    breached: ['已越线', 'Breached'],
    unprotected: ['不限制', 'Unprotected'],
    data_error: ['异常', 'Error']
  }
  const pair = map[state]
  return zh(pair[0], pair[1])
}

function renderMetricBar(m: MetricViewV2, heroStyle: boolean) {
  const label = formatWindowLabel(m, loc())
  const valStr = formatMetricValue(m)
  const resetNode = m.resetsAt ? timeEl(m.resetsAt, true) : el('span', '', m.unit === '%' ? zh('未使用/无重置', 'Unused / no reset') : '')

  if (m.unit !== '%') {
    return div(
      'quota non-percent',
      el('span', '', label),
      el('strong', 'metric-val', valStr),
      m.resetsAt ? sub(resetNode) : null
    )
  }

  const fill = div('')
  fill.style.width = `${m.value ?? 0}%`
  const bar = div('bar', fill)
  if (m.state === 'breached' || m.state === 'protected') bar.classList.add('low')
  else if (m.state === 'warning') bar.classList.add('warn')

  if (heroStyle) {
    return div(
      '',
      row(label + zh('剩余', ' left')),
      el(
        'strong',
        '',
        m.value === null ? zh('未知', 'N/A') : String(Math.round(m.value)),
        m.value !== null && el('span', '', '%')
      ),
      bar,
      div('reset', icon('Clock3', 12), resetNode)
    )
  }

  return div(
    'quota',
    el('span', '', label),
    bar,
    el('strong', '', valStr),
    sub(resetNode)
  )
}

function renderAccountCard(prov: ProviderViewV2, a: AccountViewV2, useHero = false) {
  const runtimeBadge =
    a.runtime.kind === 'wsl'
      ? el('small', 'badge-wsl', `WSL (${a.runtime.distro})`)
      : a.runtime.kind === 'unknown'
        ? el('small', 'badge-wsl', zh('运行时未知', 'Unknown Runtime'))
        : null
  const wsBadge = a.workspaceLabel ? el('small', '', a.workspaceLabel) : null
  const fallbackBadge = a.isFallback ? el('small', '', zh('备用', 'Fallback')) : null
  const pendingBadge =
    a.isSelected && !a.isActive
      ? el('small', 'current', zh('下次启动生效', 'Next launch'))
      : null

  const canManualSwitch =
    prov.capabilities.manualSwitch &&
    a.runtime.kind === 'host' &&
    a.policy.archivedAt === null &&
    !a.isActive &&
    !a.isSelected

  const switchBtn = canManualSwitch
    ? action(
        `switch:${a.accountKey}`,
        'btn btn-xs',
        () =>
          run(async () => {
            const res = await plugin.request('guard.switchAccountNow', {
              providerId: prov.providerId,
              targetAccountKey: a.accountKey
            })
            message = res.message
            failed = !res.ok
            return res.snapshot
          }),
        icon('ArrowRightLeft', 13),
        zh('切换', 'Switch')
      )
    : null

  const protectToggle =
    a.runtime.kind === 'host' && a.policy.archivedAt === null
      ? toggle(
          zh('保护', 'Protect'),
          a.policy.protected,
          (checked) => updateAccountPolicy(a.accountKey, { protected: checked }),
          `${a.displayLabel} ${zh('额度保护', 'protection')}`
        )
      : null

  const info: string[] = []
  if (a.inSwitchGrace) info.push(zh('切号刷新中', 'Refreshing after switch'))
  else if (a.isStale) info.push(zh('数据已过期', 'Reading stale'))
  if (a.state !== 'normal' && a.state !== 'unprotected') {
    info.push(`${stateLabel(a.state)} · ${a.stateReason}`)
  }
  const desc = info.length ? div(`state ${a.state}`, info.join(' · ')) : null

  const loadDetailBtn = a.summaryOnly
    ? action(
        `detail:${a.accountKey}`,
        'link',
        async () => {
          const source = snapshot
          const full = await plugin.request('guard.getAccountDetail', { accountKey: a.accountKey })
          if (full && snapshot === source) {
            detailCache.set(a.accountKey, full)
            scheduleRender(true)
          }
        },
        zh('加载完整指标', 'Load full metrics')
      )
    : null

  const multiGroup = a.groups.length > 1

  if (useHero) {
    const heroNode = div(
      'hero',
      waves(),
      row(
        el('span', 'live', el('u'), zh('当前账号', 'Active')),
        wsBadge,
        fallbackBadge,
        grow(),
        protectToggle
      ),
      el('h1', '', a.displayLabel),
      desc,
      div(
        'heroBars',
        ...(a.groups[0]?.metrics ?? []).map((m) => renderMetricBar(m, true))
      ),
      loadDetailBtn
    )
    heroNode.dataset.accountKey = a.accountKey
    return heroNode
  }

  const groupNodes = a.groups.map((g: QuotaGroupViewV2) =>
    div(
      multiGroup ? 'quota-group' : '',
      multiGroup
        ? row(
            el('b', 'group-title', g.label),
            g.state !== 'normal' && g.state !== 'unprotected'
              ? el('small', `pill-${g.state}`, stateLabel(g.state))
              : null
          )
        : null,
      ...g.metrics.map((m) => renderMetricBar(m, false))
    )
  )

  const card = div(
    'account' + (a.isFallback ? ' backup' : '') + (a.isActive ? ' active-card' : ''),
    row(
      div(
        'identity',
        a.isActive && !a.isPlatformLevel ? el('span', 'live-dot', el('u')) : null,
        el('strong', '', a.displayLabel),
        wsBadge,
        runtimeBadge,
        fallbackBadge,
        pendingBadge,
        a.state === 'normal' && el('span', 'good', el('u'), zh('正常', 'OK'))
      ),
      div('row card-actions', switchBtn, protectToggle)
    ),
    desc,
    ...groupNodes,
    loadDetailBtn
  )
  card.dataset.accountKey = a.accountKey
  return card
}

function renderProviderSection(data: GuardSnapshotV2, prov: ProviderViewV2) {
  const collapsed = collapsedProviders.has(prov.providerId)
  const paused =
    prov.policy.pausedUntil !== null && prov.policy.pausedUntil > Date.now()
  const isPinned =
    data.config.global.statusBarMode === 'pinned' &&
    data.config.global.pinnedTarget?.providerId === prov.providerId

  const filtered = filterAccounts(
    sortAccountsActiveFirst(prov.accounts),
    searchQuery,
    activeOnlyFilter
  ).map((account) => detailCache.get(account.accountKey) ?? account)
  if ((searchQuery.trim() || activeOnlyFilter) && filtered.length === 0 && prov.discoveryStatus === 'active') {
    return null
  }

  const headerBtn = button(
    `collapse:${prov.providerId}`,
    'expand provider-toggle',
    () => {
      if (collapsed) collapsedProviders.delete(prov.providerId)
      else collapsedProviders.add(prov.providerId)
      scheduleRender(true)
    },
    icon(collapsed ? 'ChevronRight' : 'ChevronDown', 15),
    el('strong', '', prov.displayName),
    el(
      'small',
      !data.runtimeRecoveryRequired && prov.policy.mode === 'auto_protect' ? 'current' : '',
      !data.runtimeRecoveryRequired && prov.policy.mode === 'auto_protect' ? zh('自动保护', 'Auto') : zh('仅监控', 'Monitor')
    ),
    prov.discoveryStatus === 'disconnected'
      ? el('small', 'pill-danger', zh('失联', 'Disconnected'))
      : null,
    sub(
      prov.accounts.length === 1 && prov.accounts[0].isPlatformLevel
        ? zh('平台级', 'Platform')
        : zh(`${prov.accounts.length} 账号`, `${prov.accounts.length} acct`)
    )
  )
  headerBtn.setAttribute('aria-expanded', String(!collapsed))

  const pinBtn = action(
    `pin:${prov.providerId}`,
    'btn btn-xs' + (isPinned ? ' sel-pin' : ''),
    () =>
      run(() =>
        plugin.request('guard.setGlobalPolicy', {
          statusBarMode: isPinned ? 'auto' : 'pinned',
          pinnedTarget: isPinned ? null : { providerId: prov.providerId }
        })
      ),
    isPinned ? zh('已固定', 'Pinned') : zh('固定状态栏', 'Pin')
  )

  const hideBtn = action(
    `hide:${prov.providerId}`,
    'link',
    () =>
      run(() =>
        plugin.request('guard.setProviderPolicy', {
          providerId: prov.providerId,
          patch: { hidden: true }
        })
      ),
    zh('隐藏', 'Hide')
  )

  const section = div(
    'provider-section',
    div('row provider-head', headerBtn, pinBtn, hideBtn)
  )
  section.dataset.providerSection = prov.providerId

  if (collapsed) return section

  if (prov.discoveryStatus === 'disconnected') {
    section.append(
      div(
        'notice danger',
        prov.observationReason ?? zh('读取失败或已失联，已暂停自动操作。', 'Disconnected; auto actions paused.'),
        action(
          `dismiss:${prov.providerId}`,
          'btn btn-xs',
          () => run(() => plugin.request('guard.dismissDisconnectedProvider', { providerId: prov.providerId })),
          zh('忽略失联记录', 'Dismiss')
        )
      )
    )
  }

  if (paused) {
    section.append(
      div(
        'notice',
        zh(`该平台已暂停至 ${new Date(prov.policy.pausedUntil!).toLocaleTimeString()}`, `Paused until ${new Date(prov.policy.pausedUntil!).toLocaleTimeString()}`),
        action(
          `resume-prov:${prov.providerId}`,
          'link',
          () => run(() => plugin.request('guard.setProviderPause', { providerId: prov.providerId, preset: 'none' })),
          zh('立即恢复', 'Resume')
        )
      )
    )
  }

  if (prov.pendingSelection) {
    section.append(
      div(
        'notice',
        zh('已选定新账号，将在下次启动新会话时生效。', 'New account selected; takes effect on next launch.')
      )
    )
  }

  if (filtered.length > 0) {
    const heroAcc =
      filtered[0].isActive &&
      !filtered[0].isPlatformLevel &&
      filtered[0].groups.length === 1 &&
      filtered[0].groups[0].metrics.length > 0 &&
      filtered[0].groups[0].metrics.every((metric) => metric.unit === '%') &&
      filtered[0].groups[0].metrics.length <= 2
        ? filtered[0]
        : null

    if (heroAcc) {
      section.append(renderAccountCard(prov, heroAcc, true))
      const rest = filtered.slice(1)
      if (rest.length > 0) {
        section.append(div('box', ...rest.map((a) => renderAccountCard(prov, a))))
      }
    } else {
      section.append(div('box', ...filtered.map((a) => renderAccountCard(prov, a))))
    }
  } else {
    section.append(div('notice', zh('暂无匹配账号', 'No matching accounts')))
  }

  if (prov.omittedAccountCount && prov.omittedAccountCount > 0) {
    section.append(
      div(
        'hint',
        zh(
          `因快照体积限制已折叠 ${prov.omittedAccountCount} 个正常账号，可搜索或刷新查看。`,
          `${prov.omittedAccountCount} healthy account(s) omitted for snapshot size budget.`
        )
      )
    )
  }

  return section
}

function buildOverviewListNodes(data: GuardSnapshotV2): Child[] {
  const nodes: Child[] = []
  const { monitoringEnabled: enabled, globalPausedUntil: until } = data.config.global
  const paused = !!until && until > Date.now()

  if (data.runtimeRecoveryRequired) {
    nodes.push(
      div(
        'notice danger',
        data.runtimeRecoveryNotice ??
          zh(
            '运行态记录缺失或已修复，已锁定为仅监控，请核对受保护账号后确认恢复。',
            'Runtime state missing/repaired; locked to monitor-only until confirmed.'
          ),
        action(
          'ack-recovery',
          'btn',
          () => run(() => plugin.request('guard.acknowledgeRuntimeRecovery')),
          data.configRecoveryRequired
            ? zh('确认重建配置和运行态', 'Confirm storage rebuild')
            : zh('已核对，恢复自动保护', 'Confirm & Unlock')
        )
      )
    )
  }

  if (
    data.config.migration.pendingReviewAccountKeys.length > 0 ||
    data.config.migration.conflictNotice
  ) {
    nodes.push(
      div(
        'notice',
        data.config.migration.conflictNotice ??
          zh(
            `升级迁移已完成：已沿用 ${data.config.migration.pendingReviewAccountKeys.length} 个历史个人账号的切入权限，请在“策略”中核对。`,
            `Migration completed: carried over ${data.config.migration.pendingReviewAccountKeys.length} historical personal account(s). Review in Policy.`
          ),
        action(
          'ack-migration',
          'link',
          () => run(() => plugin.request('guard.acknowledgeMigrationReview')),
          zh('已知晓', 'Dismiss')
        )
      )
    )
  }

  if (!enabled) {
    nodes.push(div('notice', zh('全局监控已关闭，预警和自动切换已暂停。', 'Global monitoring is disabled.')))
  } else if (paused) {
    nodes.push(
      div('notice', zh(`全局暂停至 ${new Date(until!).toLocaleString()}`, `Paused globally until ${new Date(until!).toLocaleString()}`))
    )
  }

  if (data.workingAgents.length > 0) {
    nodes.push(
      div(
        'notice danger',
        zh('切换账号不会中断已打开的会话，请检查以下运行中任务：', 'Switching accounts does not stop open sessions. Check active tasks:'),
        ...data.workingAgents
          .slice(0, 5)
          .map((x) => div('task', [x.agent, x.workspace, x.title].filter(Boolean).join(' · ')))
      )
    )
  }

  // Pinned Attention Card with click-to-jump
  if (data.attentionItems.length > 0) {
    nodes.push(
      div(
        'box attention-card',
        div('row attention-head', el('b', '', zh(`需处理事项 (${data.attentionItems.length})`, `Needs Attention (${data.attentionItems.length})`))),
        ...data.attentionItems.slice(0, 6).map((item) =>
          button(
            `jump:${item.id}`,
            `attention-row ${item.severity}`,
            () => {
              collapsedProviders.delete(item.providerId)
              scheduleRender(true)
              if (item.accountKey) {
                const target = document.querySelector<HTMLElement>(
                  `[data-account-key="${CSS.escape(item.accountKey)}"]`
                )
                target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              }
            },
            el('small', `pill-${item.severity}`, item.providerName),
            el('strong', '', item.displayLabel),
            el('span', 'att-reason', item.reason)
          )
        )
      )
    )
  }

  const visibleActive = data.providers.filter(
    (p) => (p.discoveryStatus === 'active' || p.discoveryStatus === 'disconnected') && !p.policy.hidden
  )
  const compatProviders = data.providers.filter(
    (p) => p.discoveryStatus === 'configured_no_quota' || (p.policy.hidden && (p.discoveryStatus === 'active' || p.discoveryStatus === 'disconnected'))
  )

  if (visibleActive.length === 0) {
    nodes.push(
      div(
        'empty',
        icon('LayoutDashboard', 26),
        zh('当前未检测到活跃平台或托管账号', 'No active providers or managed accounts found')
      )
    )
  } else {
    for (const prov of visibleActive) {
      const sec = renderProviderSection(data, prov)
      if (sec) nodes.push(sec)
    }
  }

  // Compatibility / No-Quota & Hidden foldout
  if (compatProviders.length > 0) {
    const foldBtn = button(
      'toggle-compat',
      'expand compat-toggle',
      () => {
        compatOpen = !compatOpen
        scheduleRender(true)
      },
      icon(compatOpen ? 'ChevronDown' : 'ChevronRight', 15),
      el('span', '', zh(`已配置无订阅额度 / 已隐藏 (${compatProviders.length})`, `Configured No-Quota / Hidden (${compatProviders.length})`))
    )
    const compatBox = div('box compat-box', foldBtn)
    if (compatOpen) {
      for (const cp of compatProviders) {
        compatBox.append(
          div(
            'row compat-row',
            el('strong', '', cp.displayName),
            sub(
              cp.policy.hidden
                ? zh('已手动隐藏', 'Hidden')
                : cp.observationReason ?? zh('已配置但无订阅额度', 'Configured without subscription quota')
            ),
            cp.policy.hidden
              ? action(
                  `unhide:${cp.providerId}`,
                  'link',
                  () =>
                    run(() =>
                      plugin.request('guard.setProviderPolicy', {
                        providerId: cp.providerId,
                        patch: { hidden: false }
                      })
                    ),
                  zh('显示', 'Show')
                )
              : null,
            cp.discoveryStatus === 'disconnected'
              ? action(
                  `dismiss:${cp.providerId}`,
                  'link',
                  () => run(() => plugin.request('guard.dismissDisconnectedProvider', { providerId: cp.providerId })),
                  zh('忽略失联记录', 'Dismiss')
                )
              : null
          )
        )
      }
    }
    nodes.push(compatBox)
  }

  nodes.push(
    div(
      'row foot',
      icon('RefreshCw', 13),
      el('span', '', timeEl(data.updatedAt), zh(' 更新', ' updated')),
      grow(),
      button('goto-policy', 'link', () => switchTab(1), zh('管理策略与阈值', 'Manage Policies'), icon('ArrowRight', 14))
    )
  )

  return nodes
}

function renderOverviewListOnly(data: GuardSnapshotV2) {
  const container = document.getElementById('overview-list')
  if (!container) return
  container.replaceChildren(...buildOverviewListNodes(data).filter((x): x is Node | string => Boolean(x)))
}

function overview(data: GuardSnapshotV2) {
  const { monitoringEnabled: enabled, globalPausedUntil: until } = data.config.global
  const paused = !!until && until > Date.now()
  const pauseSelect = select<PausePreset | ''>(
    zh('临时暂停', 'Pause'),
    [
      ['', paused ? zh('已暂停', 'Paused') : zh('暂停', 'Pause')],
      ...(paused ? [['none', zh('恢复监控', 'Resume')] as ['none', string]] : []),
      ['30m', zh('暂停 30 分钟', 'Pause 30m')],
      ['1h', zh('暂停 1 小时', 'Pause 1h')],
      ['tomorrow', zh('暂停至明天 00:00', 'Until tomorrow')]
    ],
    '',
    (preset) => {
      if (preset) void run(() => plugin.request('guard.setGlobalPause', { preset }))
    }
  )
  pauseSelect.options[0].disabled = true
  pauseSelect.disabled = pending || !enabled

  // Stable search input with IME composition support
  const searchInput = el('input', 'search-input')
  searchInput.type = 'search'
  searchInput.placeholder = zh('搜索平台、账号或工作区…', 'Filter providers, accounts, workspaces…')
  searchInput.value = searchQuery
  searchInput.dataset.key = 'overview-search'
  searchInput.addEventListener('compositionstart', () => {
    composing = true
  })
  searchInput.addEventListener('compositionend', () => {
    composing = false
    searchQuery = searchInput.value
    if (snapshot) renderOverviewListOnly(snapshot)
  })
  searchInput.addEventListener('input', () => {
    if (composing) return
    searchQuery = searchInput.value
    if (snapshot) renderOverviewListOnly(snapshot)
  })
  searchInput.addEventListener('blur', () => {
    if (deferredRender) scheduleRender(true)
  })

  const activeOnlyBtn = button(
    'active-only',
    'btn btn-xs' + (activeOnlyFilter ? ' sel-pin' : ''),
    () => {
      activeOnlyFilter = !activeOnlyFilter
      if (snapshot) renderOverviewListOnly(snapshot)
      activeOnlyBtn.classList.toggle('sel-pin', activeOnlyFilter)
    },
    zh('只看当前账号', 'Active only')
  )

  const listWrap = div('overview-list', ...buildOverviewListNodes(data))
  listWrap.id = 'overview-list'

  return el(
    'article',
    '',
    div(
      'row monitor',
      toggle(zh('全局监控', 'Monitoring'), enabled, (v) =>
        run(() => plugin.request('guard.setGlobalPolicy', { monitoringEnabled: v }))
      ),
      grow(),
      el(
        'label',
        'btn pause',
        icon(paused ? 'Play' : 'Pause', 14),
        paused ? zh('已暂停', 'Paused') : zh('暂停', 'Pause'),
        icon('ChevronDown', 13),
        pauseSelect
      )
    ),
    div('row filter-bar', searchInput, activeOnlyBtn),
    listWrap
  )
}

function percentControl(
  key: string,
  label: string,
  field: ThresholdField,
  value: number,
  change: (value: number) => void
) {
  const input = el('input', 'slide')
  input.type = 'range'
  const min = 0
  const max = field === 'reserve' ? 80 : field === 'protect' ? 90 : 95
  input.min = String(min)
  input.max = String(max)
  input.step = '1'
  input.value = String(value)
  input.dataset.key = key
  input.setAttribute('aria-label', label)
  const output = el('b', 'value')
  const preview = () => {
    const pct = `${input.value}%`
    const frac = (input.valueAsNumber - min) / (max - min)
    input.style.setProperty('--pos', `${frac * 100}%`)
    input.setAttribute('aria-valuetext', pct)
    output.textContent = pct
  }
  preview()
  input.onpointerdown = () => {
    dragging = true
  }
  input.oninput = () => {
    preview()
    const commit = () => change(input.valueAsNumber)
    if (dragging) commitDrag = commit
    else commit()
  }
  return div('control', input, output)
}

type DefaultWindowKey = 'defaultShortWindowPercent' | 'defaultLongWindowPercent'

const defaultDrafts = debouncedDrafts<DefaultWindowKey, ThresholdRule>(
  (key, rule) => run(() => plugin.request('guard.setGlobalPolicy', { [key]: rule }), true),
  () => scheduleRender(false)
)

function defaultThresholds(
  data: GuardSnapshotV2,
  key: DefaultWindowKey,
  title: string
) {
  const rule = defaultDrafts.get(key) ?? data.config.global[key]
  const fields: [ThresholdField, string][] = [
    ['warning', zh('预警', 'Warn')],
    ['protect', zh('保护/切换', 'Protect')],
    ['reserve', zh('最低保留', 'Reserve')]
  ]
  return div(
    'metric-rule-box',
    el('b', '', title),
    ...fields.map(([field, label]) => div(
      'row rule-row',
      el('span', '', label),
      percentControl(`${key}:${field}`, `${title} ${label}`, field, rule[field], (value) =>
        defaultDrafts.set(key, { ...(defaultDrafts.get(key) ?? rule), [field]: value })
      )
    ))
  )
}

function renderThresholdControl(
  a: AccountViewV2,
  groupId: string,
  metric: MetricViewV2,
  field: ThresholdField,
  fieldLabel: string
) {
  const baseRule: ThresholdRule = metric.threshold ?? {
    warning: metric.direction === 'lower_is_better' ? 1 : metric.unit === '%' ? 35 : 10,
    protect: metric.unit === '%' ? 30 : 5,
    reserve: metric.unit === '%' || metric.direction === 'lower_is_better' ? 10 : 1,
    unit: metric.unit === 'unknown' ? '%' : metric.unit,
    currency: metric.currency
  }
  const currentRule = drafts.get(a.accountKey, groupId, metric.metricKey) ?? baseRule
  const value = currentRule[field]

  if (metric.unit === '%') {
    return percentControl(
      `${a.accountKey}:${groupId}:${metric.metricKey}:${field}`,
      `${a.displayLabel} ${metric.label} ${fieldLabel}`,
      field, value,
      (next) => drafts.edit(a.accountKey, groupId, metric.metricKey, baseRule, field, next)
    )
  }

  // Non-percent numeric input (balance / count / spend)
  const numInput = el('input', 'num-input')
  numInput.type = 'number'
  numInput.min = '0'
  numInput.step = metric.unit === 'currency' ? '0.5' : '1'
  numInput.value = String(value)
  numInput.dataset.key = `${a.accountKey}:${groupId}:${metric.metricKey}:${field}`
  numInput.setAttribute('aria-label', `${a.displayLabel} ${metric.label} ${fieldLabel}`)
  numInput.onblur = () => {
    // Let focus move to the next control before applying a deferred push.
    setTimeout(() => { if (deferredRender) scheduleRender(false) }, 0)
  }
  numInput.onchange = () => {
    const v = numInput.valueAsNumber
    if (Number.isFinite(v) && v >= 0) {
      drafts.edit(a.accountKey, groupId, metric.metricKey, baseRule, field, v)
    }
  }
  const unitTag = el('span', 'unit-tag', metric.currency ?? (metric.unit === 'count' ? 'cnt' : ''))
  return div('control', numInput, unitTag)
}

function renderAccountPolicyRow(prov: ProviderViewV2, a: AccountViewV2, open: boolean) {
  const title = button(
    `expand:${a.accountKey}`,
    'expand',
    () => {
      expandedAccountKey = open ? null : a.accountKey
      pendingOrgConfirmKey = null
      scheduleRender(true)
    },
    icon(open ? 'ChevronDown' : 'ChevronRight'),
    div(
      'identity',
      el('strong', '', a.displayLabel),
      a.isActive && !a.isPlatformLevel ? el('small', 'current', zh('当前', 'Active')) : null,
      a.isFallback ? el('small', '', zh('备用', 'Fallback')) : null,
      a.workspaceCategory === 'organization' ? el('small', 'pill-warning', zh('组织', 'Org')) : null,
      a.runtime.kind === 'wsl' ? el('small', 'badge-wsl', 'WSL') : null
    )
  )
  title.setAttribute('aria-expanded', String(open))

  if (!open) {
    return div(
      'row shut',
      title,
      sub(
        [
          a.policy.protected ? zh('已保护', 'Protected') : zh('未保护', 'Off'),
          prov.capabilities.multiAccount && a.runtime.kind === 'host'
            ? a.policy.allowSwitchIn
              ? zh('允许切入', 'Switch-in ON')
              : zh('禁切入', 'No switch-in')
            : null
        ]
          .filter(Boolean)
          .join(' · ')
      )
    )
  }

  const canSwitchIn = prov.capabilities.multiAccount && a.runtime.kind === 'host'
  const needsOrgConfirm = a.workspaceCategory !== 'personal'

  const switchInToggle = canSwitchIn
    ? toggle(
        zh('允许自动切入', 'Allow Switch-In'),
        a.policy.allowSwitchIn,
        (checked) => {
          if (checked && needsOrgConfirm) {
            pendingOrgConfirmKey = a.accountKey
            scheduleRender(true)
            return
          }
          pendingOrgConfirmKey = null
          updateAccountPolicy(a.accountKey, {
            allowSwitchIn: checked,
            crossWorkspaceConfirmed: false
          })
        },
        `${a.displayLabel} allow switch-in`
      )
    : null

  const orgConfirmBox =
    pendingOrgConfirmKey === a.accountKey
      ? div(
          'notice danger',
          zh(
            `安全确认：${a.displayLabel} 属于${a.workspaceCategory === 'organization' ? '组织/团队' : '未知类别'}工作区，确认允许自动切换并切入此账号？`,
            `Confirm: ${a.displayLabel} has workspace category "${a.workspaceCategory}". Allow auto switch-in?`
          ),
          button(
            'cancel-org',
            'link',
            () => {
              pendingOrgConfirmKey = null
              scheduleRender(true)
            },
            zh('取消', 'Cancel')
          ),
          action(
            'confirm-org',
            'btn btn-xs',
            () => {
              pendingOrgConfirmKey = null
              updateAccountPolicy(a.accountKey, {
                allowSwitchIn: true,
                crossWorkspaceConfirmed: true
              })
            },
            zh('确认允许切入', 'Confirm Switch-In')
          )
        )
      : null

  const thresholdBlocks: Child[] = []
  if (a.policy.protected) {
    const fields: [ThresholdField, string][] = [
      ['warning', zh('预警', 'Warn')],
      ['protect', zh('保护/切换', 'Protect')],
      ['reserve', zh('最低保留', 'Reserve')]
    ]
    for (const grp of a.groups) {
      if (a.groups.length > 1) {
        thresholdBlocks.push(div('group-subhead', el('b', '', grp.label)))
      }
      for (const m of grp.metrics) {
        if (m.semantic === 'unknown') continue
        thresholdBlocks.push(
          div(
            'metric-rule-box',
            div('metric-rule-title', el('b', '', formatWindowLabel(m, loc())), sub(m.direction === 'lower_is_better' ? zh('越低越安全', 'lower is better') : zh('越高越安全', 'higher is better'))),
            ...fields.map(([fKey, fLabel]) =>
              div('row rule-row', el('span', '', fLabel), renderThresholdControl(a, grp.groupId, m, fKey, fLabel))
            )
          )
        )
      }
    }
  }

  return div(
    'open',
    row(title),
    div(
      'row policy-toggles',
      a.runtime.kind === 'host'
        ? toggle(zh('保护此账号', 'Protect Account'), a.policy.protected, (checked) =>
            updateAccountPolicy(a.accountKey, { protected: checked })
          )
        : sub(zh('WSL 账号仅只读监控', 'WSL account is read-only')),
      switchInToggle
    ),
    orgConfirmBox,
    a.policy.protected ? div('', ...thresholdBlocks) : div('hint', zh('开启“保护此账号”后可自定义阈值。', 'Enable protection to customize thresholds.')),
    a.policy.protected &&
      div(
        'row recover',
        toggle(zh('全部必需窗口恢复后自动解除保护', 'Auto-recover when all required windows heal'), a.policy.autoRecover, (v) =>
          updateAccountPolicy(a.accountKey, { autoRecover: v })
        )
      )
  )
}

function rules(data: GuardSnapshotV2) {
  const activeProviders = data.providers.filter((p) => p.discoveryStatus === 'active')

  const langSelect = select<LocalePreference>(
    zh('界面语言', 'Language'),
    [
      ['auto', zh('跟随系统', 'Auto')],
      ['zh-CN', '简体中文'],
      ['en', 'English']
    ],
    data.config.global.locale,
    (locale) => run(() => plugin.request('guard.setGlobalPolicy', { locale }))
  )
  langSelect.className = 'select'

  const nodes: Child[] = [
    heading(zh('全局设置', 'Global Settings')),
    div(
      'box rules',
      row(el('b', '', zh('界面语言', 'Language')), langSelect),
      defaultThresholds(data, 'defaultShortWindowPercent', zh('短周期默认阈值', 'Short window defaults')),
      defaultThresholds(data, 'defaultLongWindowPercent', zh('长周期默认阈值', 'Long window defaults'))
    )
  ]

  for (const prov of activeProviders) {
    const paused = (prov.policy.pausedUntil ?? 0) > Date.now()
    const pause = select<PausePreset | ''>(
      `${prov.displayName} ${zh('平台暂停', 'Pause provider')}`,
      [
        ['', paused ? zh('已暂停', 'Paused') : zh('监控中', 'Monitoring')],
        ['30m', zh('暂停 30 分钟', 'Pause 30 min')],
        ['1h', zh('暂停 1 小时', 'Pause 1 hour')],
        ['tomorrow', zh('暂停至明天', 'Pause until tomorrow')],
        ...(paused ? [['none', zh('立即恢复', 'Resume now')] as ['none', string]] : [])
      ],
      '',
      (preset) => {
        if (preset) void run(() => plugin.request('guard.setProviderPause', { providerId: prov.providerId, preset }))
      }
    )
    pause.options[0].disabled = true
    pause.className = 'select'
    const mode = prov.policy.mode
    const modeBtn = (m: GuardMode, label: string) => {
      const btn = action(
        `${prov.providerId}:${m}`,
        mode === m ? 'sel' : '',
        () => {
          if (mode !== m) {
            void run(() =>
              plugin.request('guard.setProviderPolicy', {
                providerId: prov.providerId,
                patch: { mode: m }
              })
            )
          }
        },
        m === 'auto_protect' ? icon('ShieldCheck', 14) : null,
        label
      )
      if (m === 'auto_protect' && !prov.capabilities.autoSwitch) btn.disabled = true
      btn.setAttribute('aria-pressed', String(m === mode))
      return btn
    }

    const hostAccounts = sortAccountsActiveFirst(prov.accounts).filter((a) => a.runtime.kind === 'host')
    const fbOptions: [string, string][] = [['', zh('未设置备用账号', 'No fallback account')]]
    for (const a of hostAccounts) {
      fbOptions.push([a.accountKey, a.displayLabel + (a.isActive ? zh('（当前）', ' (Active)') : '')])
    }
    const fbSelect =
      prov.capabilities.multiAccount && prov.capabilities.autoSwitch
        ? select(
            `${prov.displayName} ${zh('备用账号', 'Fallback')}`,
            fbOptions,
            prov.policy.fallbackAccountKey ?? '',
            (key) =>
              run(() =>
                plugin.request('guard.setProviderPolicy', {
                  providerId: prov.providerId,
                  patch: { fallbackAccountKey: key || null }
                })
              )
          )
        : null
    if (fbSelect) fbSelect.className = 'select'

    const accounts = sortAccountsActiveFirst(prov.accounts)
    if (expandedAccountKey === undefined && accounts.length > 0) {
      expandedAccountKey = accounts[0].accountKey
    }

    nodes.push(
      heading(prov.displayName, sub(prov.capabilities.autoSwitch ? zh('支持自动保护', 'Auto-protect ready') : zh('仅监控 / 手动', 'Monitor only'))),
      div(
        'box rules',
        row(
          el('b', '', zh('保护模式', 'Mode')),
          div('seg', modeBtn('monitor_only', zh('仅监控', 'Monitor')), modeBtn('auto_protect', zh('自动保护', 'Auto')))
        ),
        row(el('b', '', zh('平台暂停', 'Pause provider')), pause),
        fbSelect ? row(el('b', '', zh('备用账号', 'Fallback')), fbSelect) : null,
        !prov.capabilities.autoSwitch
          ? div('hint', zh('该平台当前版本保持只读监控/告警，未开放自动切号。', 'Auto-switching is disabled for this provider in 2.0.'))
          : div('hint', zh('新增账号默认不加入自动切换池，需在下方手动开启“允许自动切入”。', 'New accounts stay out of the switch pool until you enable Allow Switch-In.'))
      ),
      accounts.length > 0
        ? div(
            'box accs',
            ...accounts.map((a) => renderAccountPolicyRow(prov, a, a.accountKey === expandedAccountKey))
          )
        : null
    )
  }

  if (activeProviders.length === 0) {
    nodes.push(div('notice', zh('暂无可配置的活跃平台', 'No active providers to configure')))
  }

  return el('article', '', ...nodes)
}

function checks(data: GuardSnapshotV2) {
  const { items, checkedAt, overall } = data.envCheck
  const groups = groupChecksV2(items)
  const attention = groups.filter((g) => g.status !== 'ok').flatMap((g) => g.items)
  const passed = items.filter((i) => i.status === 'ok')
  const counts = groups.filter((g) => g.items.length > 0)
  const status: EnvCheckStatus =
    overall === 'ready' ? 'ok' : overall === 'not_ready' ? 'danger' : 'warning'

  const statusNames: Record<EnvCheckStatus, string> = {
    danger: zh('异常', 'Error'),
    warning: zh('风险', 'Warning'),
    manual: zh('待确认', 'Manual'),
    ok: zh('通过', 'Pass')
  }

  const summary = div(
    'summary ' + status,
    row(
      icon(status === 'ok' ? 'ShieldCheck' : 'ShieldAlert', 24),
      el(
        'h1',
        '',
        overall === 'ready'
          ? zh('环境正常', 'Ready')
          : overall === 'not_ready'
            ? zh('保护未就绪', 'Not Ready')
            : zh('部分保护', 'Partial')
      ),
      grow(),
      action(
        'recheck',
        'btn',
        () => run(() => plugin.request('guard.recheckEnvironment')),
        icon('RefreshCw', 14),
        zh('重新检查', 'Recheck')
      )
    ),
    div(
      'parts',
      ...counts.map((g) => {
        const block = div(g.status)
        block.style.flex = String(g.items.length)
        return block
      })
    ),
    row(
      ...counts.map((g) => el('span', g.status, `${g.items.length} ${statusNames[g.status]}`)),
      grow(),
      sub(timeEl(checkedAt), zh(' 检查', ' checked'))
    )
  )

  return el(
    'article',
    '',
    summary,
    attention.length > 0 && heading(zh('需要关注', 'Attention Required')),
    attention.length > 0 &&
      div(
        'box notes',
        ...attention.map((i) =>
          div(
            'note ' + i.status,
            div('ico', icon(i.status === 'manual' ? 'Info' : 'TriangleAlert', 17)),
            div(
              '',
              row(
                el('b', '', i.label),
                el('small', '', i.scope === 'global' ? zh('全局', 'Global') : i.scope),
                el('span', '', statusNames[i.status])
              ),
              el('p', '', i.detail)
            )
          )
        )
      ),
    passed.length > 0 && heading(zh('已通过', 'Passed'), sub(String(passed.length))),
    passed.length > 0 &&
      div(
        'box passed',
        ...passed.map((i) => row(icon('CircleCheck'), el('span', '', i.label), sub(i.detail)))
      )
  )
}

function eventItem(entry: ProtectionLogEntryV2) {
  const glyph: Icon =
    entry.level === 'danger'
      ? 'CircleAlert'
      : entry.level === 'warning'
        ? 'TriangleAlert'
        : entry.category === 'switch'
          ? 'ArrowRightLeft'
          : entry.level === 'success'
            ? 'CircleCheck'
            : 'UserRoundCog'

  return div(
    'event ' + entry.level,
    div('ico', icon(glyph)),
    div(
      '',
      row(
        entry.providerId ? el('small', '', entry.providerId) : null,
        el('b', '', entry.title),
        sub(timeEl(entry.timestamp))
      ),
      entry.displayLabel && !entry.detail.includes(entry.displayLabel)
        ? el('p', '', entry.displayLabel)
        : null,
      el('p', '', entry.detail)
    )
  )
}

function logsView(data: GuardSnapshotV2) {
  const entries = data.logs
  const providerSet = new Set<string>()
  for (const e of entries) if (e.providerId) providerSet.add(e.providerId)

  if (providerSet.size <= 1 || !providerSet.has(logProviderFilter)) logProviderFilter = 'all'
  const byProv =
    logProviderFilter === 'all'
      ? entries
      : entries.filter((e) => e.providerId === logProviderFilter)

  const catGroups = new Map<string, { label: string; items: ProtectionLogEntryV2[] }>([
    ['all', { label: zh('全部', 'All'), items: byProv }]
  ])
  for (const entry of byProv) {
    const c = classifyLogCategory(entry, loc())
    if (!catGroups.has(c.key)) catGroups.set(c.key, { label: c.label, items: [] })
    catGroups.get(c.key)!.items.push(entry)
  }
  if (!catGroups.has(logCategoryFilter)) logCategoryFilter = 'all'

  const clear = action(
    'clear',
    'clear',
    () => {
      confirmingClear = true
      scheduleRender(true)
    },
    icon('Trash2', 14),
    zh('清空记录', 'Clear')
  )
  clear.disabled = pending || entries.length === 0

  const filteredLogs = catGroups.get(logCategoryFilter)?.items ?? []

  return el(
    'article',
    '',
    div('row label', el('h2', '', zh('保护记录 ', 'Logs '), sub(String(entries.length))), clear),
    confirmingClear &&
      div(
        'notice danger',
        zh('清空全部保护记录？', 'Clear all protection logs?'),
        button(
          'cancel-clear',
          'link',
          () => {
            confirmingClear = false
            scheduleRender(true)
          },
          zh('取消', 'Cancel')
        ),
        action(
          'confirm-clear',
          'btn',
          () => {
            confirmingClear = false
            void run(() => plugin.request('guard.clearLogs'))
          },
          zh('确认清空', 'Confirm Clear')
        )
      ),
    providerSet.size > 1 &&
      div(
        'row filters',
        ...['all', ...Array.from(providerSet)].map((pKey) =>
          button(
            `log-prov:${pKey}`,
            logProviderFilter === pKey ? 'on' : '',
            () => {
              logProviderFilter = pKey
              scheduleRender(true)
            },
            pKey === 'all' ? zh('全部平台', 'All Providers') : pKey
          )
        )
      ),
    entries.length > 0 &&
      div(
        'row filters',
        ...Array.from(catGroups.entries()).map(([key, grp]) => {
          const btn = button(
            `filter:${key}`,
            logCategoryFilter === key ? 'on' : '',
            () => {
              logCategoryFilter = key
              scheduleRender(true)
            },
            `${grp.label}  ${grp.items.length}`
          )
          btn.setAttribute('aria-pressed', String(logCategoryFilter === key))
          return btn
        })
      ),
    filteredLogs.length > 0
      ? div('box timeline', ...filteredLogs.map(eventItem))
      : div('empty', icon('History', 28), zh('暂无保护记录', 'No logs yet')),
    div('foot', icon('LockKeyhole', 13), zh('仅保存脱敏摘要', 'Redacted summary only'))
  )
}

function render() {
  if (dragging || composing) return
  const focused = (document.activeElement as HTMLElement | null)?.dataset.key
  const data = snapshot
  document.documentElement.lang = loc()

  const tabDefs: [string, Icon][] = [
    [zh('概览', 'Overview'), 'LayoutDashboard'],
    [zh('策略', 'Policy'), 'SlidersHorizontal'],
    [zh('检查', 'Checks'), 'ClipboardCheck'],
    [zh('记录', 'Logs'), 'History']
  ]

  const logo = el('img')
  logo.src = '../assets/icon.png'
  logo.alt = ''
  const refresh = action(
    'refresh',
    'refresh',
    () => run(() => plugin.request('guard.refresh')),
    icon('RefreshCw')
  )
  refresh.title = zh('刷新额度', 'Refresh Quotas')
  refresh.setAttribute('aria-label', refresh.title)

  const activeAutoCount =
    data?.providers.filter(
      (p) => !data.runtimeRecoveryRequired && p.discoveryStatus === 'active' && p.policy.mode === 'auto_protect'
    ).length ?? 0

  const header = el(
    'header',
    '',
    logo,
    el('strong', '', 'Quota Guard'),
    grow(),
    data &&
      el(
        'b',
        'mode',
        icon(activeAutoCount > 0 ? 'ShieldCheck' : 'Info'),
        activeAutoCount > 0
          ? zh(`自动保护 (${activeAutoCount})`, `Auto (${activeAutoCount})`)
          : zh('仅监控', 'Monitor')
      ),
    el('em'),
    refresh
  )

  const nav = el(
    'nav',
    '',
    ...tabDefs.map(([label, glyph], index) => {
      const btn = button(
        `tab:${index}`,
        tab === index ? 'on' : '',
        () => switchTab(index),
        icon(glyph),
        label
      )
      if (tab === index) btn.setAttribute('aria-current', 'page')
      return btn
    })
  )
  nav.setAttribute('aria-label', 'Quota Guard Navigation')

  const shell = el('main', '', div('top', header, nav))
  shell.id = ['overview', 'rules', 'checks', 'events'][tab]

  if (message) {
    const dismiss = button(
      'dismiss',
      '',
      () => {
        message = ''
        scheduleRender(true)
      },
      icon('X')
    )
    dismiss.setAttribute('aria-label', zh('关闭消息', 'Dismiss'))
    const notice = div('notice banner ' + (failed ? 'danger' : 'ok'), message, dismiss)
    notice.setAttribute('role', 'alert')
    shell.append(notice)
  }

  if (data && !data.cliOk) {
    shell.append(
      div(
        'notice banner danger',
        zh('Orca 离线/读取失败：', 'Orca offline / read failed: ') +
          (data.cliError ?? zh('请刷新重试', 'Please retry'))
      )
    )
  }

  if (data) {
    shell.append([overview, rules, checks, logsView][tab](data))
  } else {
    shell.append(div('empty', pending ? zh('正在读取多平台额度…', 'Loading quotas…') : zh('请点击刷新重试', 'Click refresh to retry')))
  }

  document.body.replaceChildren(shell)
  if (focused) {
    document
      .querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)
      ?.focus({ preventScroll: true })
  }
}

function flushThresholds() {
  drafts.flushAll()
  defaultDrafts.flushAll()
}

function endDrag() {
  if (!dragging) return
  dragging = false
  commitDrag?.()
  commitDrag = undefined
  flushThresholds()
  scheduleRender(true)
}

window.addEventListener('pointerup', endDrag)
window.addEventListener('pointercancel', endDrag)
window.addEventListener('blur', endDrag)
window.addEventListener('pagehide', flushThresholds)

plugin.on('guard.updated', (next) => {
  pushes++
  detailCache.clear()
  snapshot = next
  scheduleRender(false)
})

void run(() => plugin.request('guard.getSnapshot'))
