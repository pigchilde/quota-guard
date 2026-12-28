import type {} from 'orca/frame'
import type { PausePreset } from './protocol'
import type {
  AccountPolicy,
  AccountView,
  GuardSnapshot,
  GuardMode,
  EnvCheckStatus,
  ProtectionLogEntry
} from './types'
import {
  activeFirst,
  classifyLog,
  groupChecks,
  thresholdEdits,
  thresholds,
  timeText,
  windows,
  type Threshold
} from './panel-model'
import { icons } from './icons'

const css = document.createElement('link')
css.rel = 'stylesheet'
css.href = 'panel.css'
document.head.append(css)
document.documentElement.lang = 'zh-CN'
const { plugin } = orca
const tabs = [
  ['概览', 'LayoutDashboard'],
  ['策略', 'SlidersHorizontal'],
  ['检查', 'ClipboardCheck'],
  ['记录', 'History']
] as const
let tab = 0
let filter = '全部'
let expanded: string | null | undefined
let snapshot: GuardSnapshot | undefined
let pending = false
let dragging = false
let commitDrag: (() => void) | undefined
let confirmingClear = false
let message = ''
let failed = false
let pushes = 0

type Child = Node | string | undefined | null | false
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...children: Child[]) {
  const node = document.createElement(tag)
  node.className = cls
  // All account, CLI and log text is appended as text nodes, never parsed as markup.
  for (const child of children) if (child) node.append(child)
  return node
}
const div = (cls: string, ...children: Child[]) => el('div', cls, ...children)
const grow = () => div('grow')
const sub = (...children: Child[]) => el('sub', '', ...children)
const row = (...children: Child[]) => div('row', ...children)
const heading = (text: string, right?: Child) => div('row label', el('h2', '', text), right)
type Icon = keyof typeof icons
function icon(name: Icon, size = 16) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  node.setAttribute('viewBox', '0 0 24 24')
  node.setAttribute('width', String(size))
  node.setAttribute('height', String(size))
  node.setAttribute('aria-hidden', 'true')
  node.innerHTML = icons[name]
  return node
}
function button(key: string, cls: string, action: () => void, ...children: Child[]) {
  const node = el('button', cls, ...children)
  node.dataset.key = key
  node.onclick = action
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
function time(at: number | null, future = false) {
  if (!at) return el('span', '', future ? '重置时间未知' : '时间未知')
  const node = el('time', '', timeText(at, future))
  node.dataset.at = String(at)
  node.dataset.future = String(future)
  node.title = new Date(at).toLocaleString()
  return node
}
// Only update relative labels, preserving focus, open selects and range inputs.
const clock = new IntersectionObserver(([entry]) => {
  if (entry.isIntersecting) {
    updateTimes()
    if (!timer) timer = window.setInterval(updateTimes, 5000)
  } else {
    clearInterval(timer)
    timer = undefined
  }
})
let timer: number | undefined
function updateTimes() {
  document.querySelectorAll('time').forEach((node) => {
    const label = timeText(Number(node.dataset.at), node.dataset.future === 'true')
    if (node.textContent !== label) node.textContent = label
  })
}
clock.observe(document.body)
function switchTab(index: number) {
  tab = index
  confirmingClear = false
  render()
  window.scrollTo(0, 0)
}
async function run(request: () => Promise<GuardSnapshot>, background = false) {
  if (!background && pending) return
  if (!background) {
    pending = true
    message = ''
    render()
  }
  const revision = pushes
  try {
    const next = await request()
    if (pushes === revision || !snapshot || next.updatedAt > snapshot.updatedAt) snapshot = next
  } catch (err) {
    failed = true
    message =
      (background ? '阈值保存失败' : '操作失败') +
      '，' +
      (err instanceof Error ? err.message : String(err))
  } finally {
    if (!background) {
      pending = false
      render()
    }
  }
}
const edits = thresholdEdits(
  (accountId, patch) =>
    run(() => plugin.request('guard.updateAccountPolicy', { accountId, patch }), true),
  render
)
function updatePolicy(accountId: string, patch: Partial<AccountPolicy>) {
  void run(() => plugin.request('guard.updateAccountPolicy', { accountId, patch }))
}
function protection(a: AccountView) {
  return toggle(
    '保护',
    a.policy.protected,
    (checked) => updatePolicy(a.id, { protected: checked }),
    a.maskedEmail + ' 额度保护'
  )
}
function setMode(mode: GuardMode) {
  void run(() => plugin.request('guard.setMode', { mode }))
}

function meter(a: AccountView, w: (typeof windows)[number]) {
  const active = a.isActive
  const remaining = a[`${w}Remaining`]
  const reset = time(w === 'session' ? a.sessionResetsAt : a.weeklyResetsAt, true)
  const label = w === 'session' ? '5 小时' : '每周'
  const fill = div('')
  fill.style.width = (remaining ?? 0) + '%'
  const bar = div('bar', fill)
  if (remaining !== null && a.policy.protected) {
    if (remaining <= a.policy[`${w}ProtectPercent`]) bar.classList.add('low')
    else if (remaining <= a.policy[`${w}WarningPercent`]) bar.classList.add('warn')
  }
  if (active)
    return div(
      '',
      row(label + '剩余'),
      el(
        'strong',
        '',
        remaining === null ? '未知' : String(remaining),
        remaining !== null && el('span', '', '%')
      ),
      bar,
      div('reset', icon('Clock3', 12), reset)
    )
  return div(
    'quota',
    el('span', '', label),
    bar,
    el('strong', '', remaining === null ? '未知' : remaining + '%'),
    sub(reset)
  )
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
function account(a: AccountView) {
  const badge = a.isFallback && el('small', '', '备用')
  const state = {
    normal: '正常',
    paused: '已暂停',
    warning: '预警',
    protected: '保护中',
    breached: '已越线',
    unprotected: '不限制',
    data_error: '异常'
  }[a.state]
  const info = []
  if (a.inSwitchGrace) info.push('切号刷新中')
  else if (a.isStale || a.readingStatus !== 'ok') info.push(a.isStale ? '额度数据已过期' : '额度读取异常')
  if (a.state !== 'normal' && a.state !== 'unprotected') info.push(state + ' · ' + a.stateReason)
  if (a.rapidBurnDetected && !a.stateReason.includes('消耗')) info.push('短时消耗过快')
  const desc = info.length ? div('state ' + a.state, info.join(' · ')) : null
  const meters = windows.map((w) => meter(a, w))
  if (a.isActive)
    return div(
      'hero',
      waves(),
      row(el('span', 'live', el('u'), '当前账号'), badge, grow(), protection(a)),
      el('h1', '', a.maskedEmail),
      desc,
      div('heroBars', ...meters)
    )
  return div(
    'account' + (a.isFallback ? ' backup' : ''),
    row(
      div(
        'identity',
        el('strong', '', a.maskedEmail),
        badge,
        a.state === 'normal' && el('span', 'good', el('u'), '正常')
      ),
      protection(a)
    ),
    desc,
    ...meters
  )
}
function overview(data: GuardSnapshot) {
  const { monitoringEnabled: enabled, globalPausedUntil: until, fallbackAccountId, mode } = data.config
  const paused = !!until && until > Date.now()
  const pause = select<PausePreset | ''>(
    '临时暂停',
    [
      ['', paused ? '已暂停' : '暂停'],
      ...(paused ? [['none', '恢复监控'] as ['none', string]] : []),
      ['30m', '暂停 30 分钟'],
      ['1h', '暂停 1 小时'],
      ['tomorrow', '暂停至明天 00:00']
    ],
    '',
    (preset) => {
      if (preset) void run(() => plugin.request('guard.setPause', { preset }))
    }
  )
  pause.options[0].disabled = true
  pause.disabled = pending || !enabled
  const current = data.accounts.find((a) => a.isActive)
  const others = data.accounts.filter((a) => !a.isActive)
  const switchBack = action(
    'fallback',
    'btn',
    () =>
      run(async () => {
        const res = await plugin.request('guard.switchToFallbackNow')
        message = res.message
        failed = !res.ok
        return res.snapshot
      }),
    icon('ArrowRightLeft', 14),
    '切回备用'
  )
  switchBack.disabled = pending || !data.accounts.some((a) => a.isFallback && !a.isActive)
  const working = data.accounts.some((a) => a.latchedProtected) && data.workingCodexAgents.length > 0
  return el(
    'article',
    '',
    div(
      'row monitor',
      toggle('全局监控', enabled, (v) =>
        run(() => plugin.request('guard.setMonitoringEnabled', { enabled: v }))
      ),
      grow(),
      el(
        'label',
        'btn pause',
        icon(paused ? 'Play' : 'Pause', 14),
        paused ? '已暂停' : '暂停',
        icon('ChevronDown', 13),
        pause
      ),
      fallbackAccountId && switchBack
    ),
    !enabled
      ? div('notice', '全局监控已关闭，预警和自动切换已暂停。')
      : paused
      ? div('notice', '暂停至 ' + new Date(until).toLocaleString())
      : mode === 'monitor_only' &&
        div(
          'notice',
          '仅监控并预警，不会自动切换账号。',
          button('checks', 'link', () => switchTab(2), '检查环境'),
          action('enable', 'btn', () => setMode('auto_protect'), '开启自动保护')
        ),
    !fallbackAccountId &&
      div(
        'notice',
        '未设置备用账号，仍可随机切换到符合条件的账号。',
        button('setup', 'link', () => switchTab(1), '去设置')
      ),
    working &&
      div(
        'notice danger',
        '切换账号不会中断已打开的会话，请检查以下任务。',
        ...data.workingCodexAgents
          .slice(0, 5)
          .map((x) => div('task', [x.workspace, x.title].filter(Boolean).join(' · ')))
      ),
    current
      ? account(current)
      : div('notice', others.length ? '未选择当前账号' : '未检测到 Orca 托管账号'),
    others.length > 0 && heading(current ? '其他账号' : '托管账号', sub('共 ' + others.length + ' 个')),
    others.length > 0 && div('box', ...others.map(account)),
    div(
      'row foot',
      icon('RefreshCw', 13),
      el('span', '', time(data.updatedAt), '更新'),
      grow(),
      button('policy', 'link', () => switchTab(1), '查看阈值策略', icon('ArrowRight', 14))
    )
  )
}

function slider(a: AccountView, key: Threshold, title: string, min: number, max: number) {
  const input = el('input', 'slide')
  input.type = 'range'
  const value = edits.drafts.get(a.id)?.[key] ?? a.policy[key]
  input.min = String(Math.min(min, value))
  input.max = String(Math.max(max, value))
  input.step = '1'
  input.value = String(value)
  input.dataset.key = a.id + ':' + key
  input.setAttribute('aria-label', a.maskedEmail + ' ' + title)
  const output = el('b', 'value')
  function preview() {
    const percent = input.value + '%'
    const fraction = (input.valueAsNumber - Number(input.min)) / (Number(input.max) - Number(input.min))
    input.style.setProperty('--pos', fraction * 100 + '%')
    input.setAttribute('aria-valuetext', percent)
    output.textContent = percent
  }
  preview()
  input.onpointerdown = () => {
    dragging = true
  }
  input.oninput = () => {
    preview()
    // A pause mid-drag must not apply an intermediate threshold to the live worker.
    const commit = () => edits.edit(a.id, key, input.valueAsNumber)
    if (dragging) commitDrag = commit
    else commit()
  }
  return div('control', input, output)
}
function accountOptions(a: AccountView, open: boolean) {
  const title = button(
    'expand:' + a.id,
    'expand',
    () => {
      expanded = open ? null : a.id
      render()
    },
    icon(open ? 'ChevronDown' : 'ChevronRight'),
    div(
      'identity',
      el('strong', '', a.maskedEmail),
      a.isActive && el('small', 'current', '当前'),
      a.isFallback && el('small', '', '备用')
    )
  )
  title.setAttribute('aria-expanded', String(open))
  if (!open)
    return div(
      'row shut',
      title,
      sub(
        a.policy.protected
          ? `切换线 ${a.policy.sessionProtectPercent}% / ${a.policy.weeklyProtectPercent}%`
          : '未开启保护'
      )
    )
  const matrix = div(
    'matrix',
    div(''),
    el('b', '', icon('Clock3', 14), '5 小时'),
    el('b', '', icon('CalendarDays', 14), '每周')
  )
  for (const [kind, label, min, hMax, wMax] of thresholds) {
    matrix.append(
      el('span', '', label),
      slider(a, `session${kind}Percent`, '5 小时' + label, min, hMax),
      slider(a, `weekly${kind}Percent`, '每周' + label, min, wMax)
    )
  }
  return div(
    'open',
    row(title, protection(a)),
    a.policy.protected ? matrix : div('hint', '开启额度保护后可调整阈值。'),
    a.policy.protected &&
      div(
        'row recover',
        toggle('两个窗口均恢复后自动解除保护', a.policy.autoRecover, (v) =>
          updatePolicy(a.id, { autoRecover: v })
        )
      )
  )
}
function rules(data: GuardSnapshot) {
  const accounts = activeFirst(data.accounts)
  const { mode, fallbackAccountId } = data.config
  function option(m: GuardMode, label: string) {
    const btn = action(
      m,
      mode === m ? 'sel' : '',
      () => {
        if (mode !== m) setMode(m)
      },
      m === 'auto_protect' && icon('ShieldCheck', 14),
      label
    )
    btn.setAttribute('aria-pressed', String(m === mode))
    return btn
  }
  const options: [string, string][] = [['', '未设置备用账号']]
  for (const a of data.accounts) options.push([a.id, a.maskedEmail + (a.isActive ? '（当前）' : '')])
  if (fallbackAccountId && !data.accounts.some((a) => a.id === fallbackAccountId))
    options.push([fallbackAccountId, '原备用账号不可用'])
  const fallback = select('备用账号', options, fallbackAccountId ?? '', (id) =>
    run(() => plugin.request('guard.setFallbackAccount', { accountId: id || null }))
  )
  fallback.className = 'select'
  const selected = expanded === undefined ? accounts[0]?.id : expanded
  return el(
    'article',
    '',
    heading('保护设置'),
    div(
      'box rules',
      row(
        el('b', '', '保护模式'),
        div('seg', option('monitor_only', '仅监控'), option('auto_protect', '自动保护'))
      ),
      row(el('b', '', '备用账号'), fallback),
      div(
        'hint',
        mode === 'auto_protect'
          ? '优先随机选择两个窗口均高于预警线的账号。没有其他候选时才尝试符合条件的备用账号。'
          : '仅监控模式不会自动切号，建议先检查环境。',
        '选为备用会关闭该账号的保护。'
      )
    ),
    heading('账号阈值', sub('按剩余额度设置')),
    accounts.length
      ? div('box accs', ...accounts.map((a) => accountOptions(a, a.id === selected)))
      : div('notice', '暂无可配置的账号')
  )
}
const statusNames = { danger: '异常', warning: '风险', manual: '待确认', ok: '通过' }
const checkIcons: Record<string, Icon> = {
  'paired-environments': 'MonitorSmartphone',
  'orca-builtin-autoswitch': 'ArrowRightLeft',
  'existing-sessions-boundary': 'Terminal'
}
function checks(data: GuardSnapshot) {
  const { items, checkedAt, overall } = data.envCheck
  const groups = groupChecks(items)
  const attention = groups.filter((g) => g.status !== 'ok').flatMap((g) => g.items)
  const passed = items.filter((i) => i.status === 'ok')
  const counts = groups.filter((g) => g.items.length)
  const status: EnvCheckStatus =
    overall === 'ready' ? 'ok' : overall === 'not_ready' ? 'danger' : 'warning'
  const summary = div(
    'summary ' + status,
    row(
      icon(status === 'ok' ? 'ShieldCheck' : 'ShieldAlert', 24),
      el('h1', '', { ready: '环境正常', partial: '部分保护', not_ready: '保护未就绪' }[overall]),
      grow(),
      action(
        'recheck',
        'btn',
        () => run(() => plugin.request('guard.recheckEnvironment')),
        icon('RefreshCw', 14),
        '重新检查'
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
      ...counts.map((g) => el('span', g.status, g.items.length + ' 项' + statusNames[g.status])),
      grow(),
      sub(time(checkedAt), '检查')
    )
  )
  return el(
    'article',
    '',
    summary,
    attention.length > 0 && heading('需要关注'),
    attention.length > 0 &&
      div(
        'box notes',
        ...attention.map((i) =>
          div(
            'note ' + i.status,
            div('ico', icon(checkIcons[i.id] ?? (i.status === 'manual' ? 'Info' : 'TriangleAlert'), 17)),
            div(
              '',
              row(el('b', '', i.label), el('span', '', statusNames[i.status])),
              el('p', '', i.detail)
            )
          )
        )
      ),
    passed.length > 0 && heading('已通过', sub(passed.length + ' 项')),
    passed.length > 0 &&
      div(
        'box passed',
        ...passed.map((i) => row(icon('CircleCheck'), el('span', '', i.label), sub(i.detail)))
      )
  )
}
function eventItem(entry: ProtectionLogEntry) {
  const { timestamp, title, maskedEmail, level, detail } = entry
  const kind = classifyLog(entry)
  const glyph: Icon =
    level === 'danger'
      ? 'CircleAlert'
      : level === 'warning'
      ? 'TriangleAlert'
      : kind === '切换'
      ? 'ArrowRightLeft'
      : level === 'success'
      ? 'CircleCheck'
      : title.includes('模式')
      ? 'ShieldCheck'
      : 'UserRoundCog'
  const short = title === '额度预警' && detail.length < 24
  return div(
    'event ' + level,
    div('ico', icon(glyph)),
    div(
      '',
      row(
        el('b', '', title),
        short && el('strong', '', detail.replace(/^预警[：:]/, '').replace('5h', '5 小时')),
        sub(time(timestamp))
      ),
      maskedEmail && !detail.includes(maskedEmail) && el('p', '', maskedEmail),
      !short && el('p', '', detail)
    )
  )
}
function logs({ logs: entries }: GuardSnapshot) {
  const groups = new Map<string, ProtectionLogEntry[]>([['全部', entries]])
  for (const entry of entries) {
    const kind = classifyLog(entry)
    if (!groups.has(kind)) groups.set(kind, [])
    groups.get(kind)!.push(entry)
  }
  if (!groups.has(filter)) filter = '全部'
  const clear = action(
    'clear',
    'clear',
    () => {
      confirmingClear = true
      render()
    },
    icon('Trash2', 14),
    '清空记录'
  )
  clear.disabled = pending || !entries.length
  return el(
    'article',
    '',
    div('row label', el('h2', '', '保护记录 ', sub('共 ' + entries.length + ' 条')), clear),
    confirmingClear &&
      div(
        'notice danger',
        '清空全部保护记录？',
        button(
          'cancel',
          'link',
          () => {
            confirmingClear = false
            render()
          },
          '取消'
        ),
        action(
          'confirm',
          'btn',
          () => {
            confirmingClear = false
            void run(() => plugin.request('guard.clearLogs'))
          },
          '确认清空'
        )
      ),
    entries.length > 0 &&
      div(
        'row filters',
        ...Array.from(groups, ([key, items]) => {
          const btn = button(
            'filter:' + key,
            filter === key ? 'on' : '',
            () => {
              filter = key
              render()
            },
            key + '  ' + items.length
          )
          btn.setAttribute('aria-pressed', String(filter === key))
          return btn
        })
      ),
    entries.length
      ? div('box timeline', ...groups.get(filter)!.map(eventItem))
      : div('empty', icon('History', 28), '暂无保护记录'),
    div('foot', icon('LockKeyhole', 13), '仅保存脱敏摘要')
  )
}

function render() {
  // Never detach the pointer target while dragging, even on a worker broadcast.
  if (dragging) return
  const focused = (document.activeElement as HTMLElement | null)?.dataset.key
  const data = snapshot
  const logo = el('img')
  logo.src = '../assets/icon.png'
  logo.alt = ''
  const refresh = action(
    'refresh',
    'refresh',
    () => run(() => plugin.request('guard.refresh')),
    icon('RefreshCw')
  )
  refresh.title = '刷新额度'
  refresh.setAttribute('aria-label', refresh.title)
  const auto = data?.config.mode === 'auto_protect'
  const header = el(
    'header',
    '',
    logo,
    el('strong', '', 'Quota Guard'),
    grow(),
    data && el('b', 'mode', icon(auto ? 'ShieldCheck' : 'Info'), auto ? '自动保护' : '仅监控'),
    el('em'),
    refresh
  )
  const nav = el(
    'nav',
    '',
    ...tabs.map(([label, glyph], index) => {
      const btn = button(
        'tab:' + index,
        tab === index ? 'on' : '',
        () => switchTab(index),
        icon(glyph),
        label
      )
      if (tab === index) btn.setAttribute('aria-current', 'page')
      return btn
    })
  )
  nav.setAttribute('aria-label', 'Quota Guard 导航')
  const shell = el('main', '', div('top', header, nav))
  shell.id = ['overview', 'rules', 'checks', 'events'][tab]
  if (message) {
    const dismiss = button(
      'dismiss',
      '',
      () => {
        message = ''
        render()
      },
      icon('X')
    )
    dismiss.setAttribute('aria-label', '关闭消息')
    const notice = div('notice banner ' + (failed ? 'danger' : 'ok'), message, dismiss)
    notice.setAttribute('role', 'alert')
    shell.append(notice)
  }
  if (data && !data.cliOk)
    shell.append(div('notice banner danger', 'Orca 读取失败，' + (data.cliError ?? '请刷新重试')))
  if (data) shell.append([overview, rules, checks, logs][tab](data))
  else shell.append(div('empty', pending ? '正在读取账号额度…' : '请点击刷新重试'))
  document.body.replaceChildren(shell)
  if (focused)
    document
      .querySelector<HTMLElement>('[data-key="' + CSS.escape(focused) + '"]')
      ?.focus({ preventScroll: true })
}
function endDrag() {
  if (!dragging) return
  dragging = false
  commitDrag?.()
  commitDrag = undefined
  edits.flushAll()
  render()
}
window.addEventListener('pointerup', endDrag)
window.addEventListener('pointercancel', endDrag)
window.addEventListener('blur', endDrag)
window.addEventListener('pagehide', edits.flushAll)
plugin.on('guard.updated', (next) => {
  pushes++
  snapshot = next
  render()
})
void run(() => plugin.request('guard.getSnapshot'))
