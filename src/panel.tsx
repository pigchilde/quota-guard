import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Image,
  List,
  ListItem,
  plugin,
  Progress,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Slider,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type IconName,
  type PanelContext,
  type Tone
} from 'orca'
import type { PausePreset } from './protocol'
import type {
  AccountHealthState,
  AccountPolicy,
  AccountView,
  EnvCheckStatus,
  GuardMode,
  GuardSnapshot,
  ProtectionLogLevel
} from './types'

const snapshotAtom = atom<GuardSnapshot | null>(null)
const busyAtom = atom(false)
const activeTabAtom = atom('activeTab', 'overview')
const noticeAtom = atom<{ tone: Tone; text: string } | null>(null)

function stateLabel(state: AccountHealthState): string {
  switch (state) {
    case 'normal':
      return '正常'
    case 'warning':
      return '预警'
    case 'protected':
      return '保护中'
    case 'breached':
      return '已越线'
    case 'data_error':
      return '数据异常'
    case 'paused':
      return '已暂停'
    case 'unprotected':
      return '不限制'
  }
}

function stateTone(state: AccountHealthState): Tone {
  switch (state) {
    case 'normal':
      return 'success'
    case 'warning':
      return 'warning'
    case 'protected':
    case 'breached':
      return 'danger'
    case 'data_error':
      return 'warning'
    case 'paused':
    case 'unprotected':
      return 'neutral'
  }
}

function envStatusTone(status: EnvCheckStatus): Tone {
  switch (status) {
    case 'ok':
      return 'success'
    case 'warning':
      return 'warning'
    case 'danger':
      return 'danger'
    case 'manual':
      return 'accent'
  }
}

function envStatusText(status: EnvCheckStatus): string {
  switch (status) {
    case 'ok':
      return '通过'
    case 'warning':
      return '风险'
    case 'danger':
      return '阻塞'
    case 'manual':
      return '待确认'
  }
}

function envStatusIcon(status: EnvCheckStatus): IconName {
  switch (status) {
    case 'ok':
      return 'check'
    case 'warning':
      return 'warning'
    case 'danger':
      return 'error'
    case 'manual':
      return 'info'
  }
}

function logIcon(level: ProtectionLogLevel): IconName {
  switch (level) {
    case 'success':
      return 'check'
    case 'warning':
      return 'warning'
    case 'danger':
      return 'error'
    case 'info':
      return 'info'
  }
}

function formatResetTime(resetsAt: number | null): string {
  if (!resetsAt || resetsAt <= 0) return '未知'
  const diffMs = resetsAt - Date.now()
  if (diffMs <= 0) return '即将重置'
  const totalMinutes = Math.ceil(diffMs / 60_000)
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const mins = totalMinutes % 60
  if (days > 0) return `${days}天${hours}小时后`
  if (hours > 0) return `${hours}小时${mins}分后`
  return `${mins}分钟后`
}

async function runAction<T>(fn: () => Promise<T>): Promise<T | null> {
  set(busyAtom, true)
  try {
    return await fn()
  } catch (err: any) {
    set(noticeAtom, {
      tone: 'danger',
      text: `操作失败：${String(err?.message ?? err)}`
    })
    return null
  } finally {
    set(busyAtom, false)
  }
}

async function refreshNow(): Promise<void> {
  set(noticeAtom, null)
  const next = await runAction(() => plugin.request('guard.refresh'))
  if (next) set(snapshotAtom, next)
}

async function recheckEnvironment(): Promise<void> {
  set(noticeAtom, null)
  const next = await runAction(() => plugin.request('guard.recheckEnvironment'))
  if (next) set(snapshotAtom, next)
}

async function toggleMonitoring(enabled: boolean): Promise<void> {
  const next = await runAction(() => plugin.request('guard.setMonitoringEnabled', { enabled }))
  if (next) set(snapshotAtom, next)
}

async function changeMode(mode: GuardMode): Promise<void> {
  const next = await runAction(() => plugin.request('guard.setMode', { mode }))
  if (next) set(snapshotAtom, next)
}

async function applyPause(preset: PausePreset): Promise<void> {
  const next = await runAction(() => plugin.request('guard.setPause', { preset }))
  if (next) set(snapshotAtom, next)
}

async function selectFallback(accountId: string): Promise<void> {
  const next = await runAction(() =>
    plugin.request('guard.setFallbackAccount', {
      accountId: accountId && accountId !== '__none__' ? accountId : null
    })
  )
  if (next) set(snapshotAtom, next)
}

// Keep edits visible across background snapshots until the latest save completes.
const draftsAtom = atom<Record<string, Partial<AccountPolicy>>>({})
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const saving = new Set<string>()

function editThreshold(id: string, patch: Partial<AccountPolicy>) {
  const drafts = read(draftsAtom)
  set(draftsAtom, { ...drafts, [id]: { ...drafts[id], ...patch } })
  clearTimeout(timers.get(id))
  timers.set(id, setTimeout(() => {
    timers.delete(id)
    void saveThresholds(id)
  }, 250))
}

async function saveThresholds(id: string): Promise<void> {
  const patch = read(draftsAtom)[id]
  if (!patch || saving.has(id)) return
  saving.add(id)
  try {
    const next = await plugin.request('guard.updateAccountPolicy', { accountId: id, patch })
    const current = read(snapshotAtom)
    if (!current || next.updatedAt >= current.updatedAt) set(snapshotAtom, next)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: `阈值保存失败：${String(err)}` })
  } finally {
    saving.delete(id)
    const drafts = read(draftsAtom)
    if (drafts[id] === patch) {
      const remaining = { ...drafts }
      delete remaining[id]
      set(draftsAtom, remaining)
    } else if (!timers.has(id)) {
      void saveThresholds(id)
    }
  }
}

async function updatePolicy(accountId: string, patch: Partial<AccountPolicy>): Promise<void> {
  const next = await runAction(() =>
    plugin.request('guard.updateAccountPolicy', { accountId, patch })
  )
  if (next) set(snapshotAtom, next)
}

async function switchToFallbackNow(): Promise<void> {
  const res = await runAction(() => plugin.request('guard.switchToFallbackNow'))
  if (!res) return
  set(snapshotAtom, res.snapshot)
  set(noticeAtom, {
    tone: res.ok ? 'success' : 'danger',
    text: res.message
  })
}

async function clearLogs(): Promise<void> {
  const next = await runAction(() => plugin.request('guard.clearLogs'))
  if (next) set(snapshotAtom, next)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    { dispose() {
      for (const [id, timer] of timers) {
        clearTimeout(timer)
        timers.delete(id)
        void saveThresholds(id)
      }
    } },
    plugin.on('guard.updated', (next) => {
      set(snapshotAtom, next)
    })
  )
  void plugin
    .request('guard.getSnapshot')
    .then((next) => set(snapshotAtom, next))
    .catch((err) => {
      set(noticeAtom, {
        tone: 'danger',
        text: `初始化失败：${String(err?.message ?? err)}`
      })
    })
}

function AccountCard({ account, busy }: { account: AccountView; busy: boolean }) {
  const sessionText =
    account.sessionRemaining !== null ? `${account.sessionRemaining}%` : '未知'
  const weeklyText =
    account.weeklyRemaining !== null ? `${account.weeklyRemaining}%` : '未知'

  return (
    <Card
      title={account.maskedEmail}
      description={account.stateReason}
    >
      <Stack gap="sm">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" wrap>
            <Badge tone={stateTone(account.state)}>{stateLabel(account.state)}</Badge>
            {account.isActive && <Badge tone="accent">使用中</Badge>}
            {account.isFallback && <Badge tone="success">我的备用</Badge>}
            {account.inSwitchGrace && <Badge tone="neutral">切号刷新中</Badge>}
            {account.rapidBurnDetected && <Badge tone="warning">消耗偏快</Badge>}
          </Row>
          <Switch
            label="保护"
            checked={account.policy.protected}
            disabled={busy}
            onChange={(checked) => void updatePolicy(account.id, { protected: checked })}
          />
        </Row>

        <Stack gap="xs">
          <Row justify="between">
            <Text size="xs" muted>
              5 小时剩余（重置：{formatResetTime(account.sessionResetsAt)}）
            </Text>
            <Text
              size="xs"
              weight="semibold"
              tone={
                account.sessionRemaining !== null &&
                account.policy.protected &&
                account.sessionRemaining <= account.policy.sessionProtectPercent
                  ? 'danger'
                  : 'neutral'
              }
            >
              {sessionText}
            </Text>
          </Row>
          <Progress
            label={`${account.maskedEmail} 5小时剩余`}
            labelHidden
            value={account.sessionRemaining ?? 0}
          />
        </Stack>

        <Stack gap="xs">
          <Row justify="between">
            <Text size="xs" muted>
              每周剩余（重置：{formatResetTime(account.weeklyResetsAt)}）
            </Text>
            <Text
              size="xs"
              weight="semibold"
              tone={
                account.weeklyRemaining !== null &&
                account.policy.protected &&
                account.weeklyRemaining <= account.policy.weeklyProtectPercent
                  ? 'danger'
                  : 'neutral'
              }
            >
              {weeklyText}
            </Text>
          </Row>
          <Progress
            label={`${account.maskedEmail} 每周剩余`}
            labelHidden
            value={account.weeklyRemaining ?? 0}
          />
        </Stack>

        {account.policy.protected && (
          <Text size="xs" muted>
            阈值：5h 留 {account.policy.sessionReservePercent}% / 切{' '}
            {account.policy.sessionProtectPercent}% / 警 {account.policy.sessionWarningPercent}%
            {' · '}每周留 {account.policy.weeklyReservePercent}% / 切{' '}
            {account.policy.weeklyProtectPercent}%
          </Text>
        )}
      </Stack>
    </Card>
  )
}

function OverviewTab({ data, busy }: { data: GuardSnapshot; busy: boolean }) {
  const paused =
    data.config.globalPausedUntil !== null && data.config.globalPausedUntil > Date.now()
  const hasProtected = data.accounts.some((a) => a.policy.protected)
  const anyTriggered = data.accounts.some(
    (a) => a.policy.protected && (a.state === 'protected' || a.state === 'breached' || a.latchedProtected)
  )

  return (
    <Stack gap="sm">
      {!data.cliOk && data.cliError && (
        <Callout tone="danger" title="Orca CLI 读取失败" icon="error">
          <Text size="xs">{data.cliError}</Text>
        </Callout>
      )}

      {!data.config.fallbackAccountId && (
        <Callout tone="warning" title="未设置备用账号" icon="warning">
          <Text size="xs">
            仍可随机切换到符合条件的账号。可在“策略”页设置备用账号。
          </Text>
        </Callout>
      )}

      {data.config.mode === 'monitor_only' && hasProtected && (
        <Callout tone="accent" title="当前为仅监控模式" icon="info">
          <Stack gap="xs">
            <Text size="xs">
              现在只会展示和预警，不会自动切号。确认环境检查无误后可切换为自动保护。
            </Text>
            <Row gap="xs">
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onPress={() => void changeMode('auto_protect')}
              >
                开启自动保护
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onPress={() => set(activeTabAtom, 'check')}
              >
                查看环境检查
              </Button>
            </Row>
          </Stack>
        </Callout>
      )}

      {anyTriggered && data.workingCodexAgents.length > 0 && (
        <Callout tone="danger" title="检测到运行中的 Codex 会话" icon="warning">
          <Stack gap="xs">
            <Text size="xs">
              切换默认账号不会中断已打开的会话，请检查以下仍在运行的任务，避免继续消耗受保护账号：
            </Text>
            {data.workingCodexAgents.slice(0, 5).map((agent) => (
              <Text key={agent.sessionId} size="xs">
                • {agent.workspace ? `[${agent.workspace}] ` : ''}
                {agent.title}
              </Text>
            ))}
          </Stack>
        </Callout>
      )}

      <Box padding="sm" border radius="md" background="card">
        <Stack gap="xs">
          <Row justify="between" align="center">
            <Switch
              label="全局额度监控"
              checked={data.config.monitoringEnabled}
              disabled={busy}
              onChange={(checked) => void toggleMonitoring(checked)}
            />
            {data.config.fallbackAccountId && (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onPress={() => void switchToFallbackNow()}
              >
                立即切回备用
              </Button>
            )}
          </Row>

          <Row justify="between" align="center" wrap>
            <Text size="xs" muted>
              上次更新：<RelativeTime at={data.updatedAt} />
            </Text>
            <Select
              label="临时暂停"
              labelHidden
              value={paused ? 'paused' : 'none'}
              disabled={busy || !data.config.monitoringEnabled}
              options={[
                { value: 'none', label: paused ? '恢复监控' : '暂停监控...' },
                ...(paused ? [{ value: 'paused', label: '已暂停中', disabled: true }] : []),
                { value: '30m', label: '暂停 30 分钟' },
                { value: '1h', label: '暂停 1 小时' },
                { value: 'tomorrow', label: '暂停至明天 00:00' }
              ]}
              onChange={(val) => {
                if (val === 'none' || val === '30m' || val === '1h' || val === 'tomorrow') {
                  void applyPause(val)
                }
              }}
            />
          </Row>
        </Stack>
      </Box>

      {data.accounts.length === 0 ? (
        <EmptyState
          icon="agent"
          title="未检测到 Codex 账号"
          description="请确认 Orca 已登录托管 Codex 账号后点击右上角刷新。"
        />
      ) : (
        <Stack gap="sm">
          {data.accounts.map((acc) => (
            <AccountCard key={acc.id} account={acc} busy={busy} />
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function RulesTab({ data, busy }: { data: GuardSnapshot; busy: boolean }) {
  const drafts = read(draftsAtom)
  const fallbackOptions = [
    { value: '__none__', label: '未设置备用账号' },
    ...data.accounts.map((a) => ({
      value: a.id,
      label: `${a.maskedEmail}${a.isActive ? '（当前）' : ''}`
    }))
  ]

  return (
    <Stack gap="md">
      <Card title="保护模式" description="首次使用建议先仅监控，核对环境检查后再开启自动保护。">
        <RadioGroup
          label="运行模式"
          labelHidden
          value={data.config.mode}
          disabled={busy}
          options={[
            {
              value: 'monitor_only',
              label: '仅监控模式',
              description: '只展示额度、预警、异常消耗提醒，不自动切号'
            },
            {
              value: 'auto_protect',
              label: '自动保护模式',
              description: '触发保护后随机切换到可用账号 + 防回切纠正 + 终端新任务拦截'
            }
          ]}
          onChange={(val) => {
            if (val === 'monitor_only' || val === 'auto_protect') {
              void changeMode(val)
            }
          }}
        />
      </Card>

      <Card
        title="我的备用账号"
        description="优先随机选择两个窗口剩余额度均高于预警线的其他账号。没有候选时才尝试备用账号，备用账号也须满足相同条件。选为备用后自动关闭该账号的额度保护。"
      >
        <Select
          label="备用账号"
          labelHidden
          value={data.config.fallbackAccountId ?? '__none__'}
          disabled={busy}
          options={fallbackOptions}
          onChange={(val) => void selectFallback(val)}
        />
      </Card>

      <Separator />

      <Heading level={3}>分账号独立阈值</Heading>
      {data.accounts.length === 0 ? (
        <EmptyState title="暂无账号可配置" description="请先在概览页刷新账号列表。" />
      ) : (
        <Stack gap="sm">
          {data.accounts.map((acc) => (
            <Collapsible
              key={acc.id}
              title={acc.maskedEmail}
              description={
                acc.policy.protected
                  ? `受保护 · 5h 切${acc.policy.sessionProtectPercent}% / 7d 切${acc.policy.weeklyProtectPercent}%`
                  : acc.isFallback
                    ? '我的备用账号（不限制）'
                    : '未开启保护'
              }
              defaultOpen={acc.policy.protected}
            >
              <Stack gap="sm">
                <Switch
                  label="开启该账号额度保护"
                  checked={acc.policy.protected}
                  disabled={busy}
                  onChange={(checked) => void updatePolicy(acc.id, { protected: checked })}
                />

                {acc.policy.protected && (
                  <Stack gap="sm">
                    <Slider
                      label="5 小时预警阈值（剩余 %）"
                      value={drafts[acc.id]?.sessionWarningPercent ?? acc.policy.sessionWarningPercent}
                      min={10}
                      max={60}
                      step={1}
                      showValue
                      disabled={busy}
                      onChange={(value) =>
                        editThreshold(acc.id, { sessionWarningPercent: value })
                      }
                    />
                    <Slider
                      label="5 小时自动切换阈值（剩余 %）"
                      value={drafts[acc.id]?.sessionProtectPercent ?? acc.policy.sessionProtectPercent}
                      min={5}
                      max={50}
                      step={1}
                      showValue
                      disabled={busy}
                      onChange={(value) =>
                        editThreshold(acc.id, { sessionProtectPercent: value })
                      }
                    />
                    <Slider
                      label="5 小时最低保留线（越线强提醒 %）"
                      value={drafts[acc.id]?.sessionReservePercent ?? acc.policy.sessionReservePercent}
                      min={5}
                      max={30}
                      step={1}
                      showValue
                      disabled={busy}
                      onChange={(value) =>
                        editThreshold(acc.id, { sessionReservePercent: value })
                      }
                    />
                    <Separator />
                    <Slider
                      label="每周预警阈值（剩余 %）"
                      value={drafts[acc.id]?.weeklyWarningPercent ?? acc.policy.weeklyWarningPercent}
                      min={10}
                      max={50}
                      step={1}
                      showValue
                      disabled={busy}
                      onChange={(value) =>
                        editThreshold(acc.id, { weeklyWarningPercent: value })
                      }
                    />
                    <Slider
                      label="每周自动切换阈值（剩余 %）"
                      value={drafts[acc.id]?.weeklyProtectPercent ?? acc.policy.weeklyProtectPercent}
                      min={5}
                      max={40}
                      step={1}
                      showValue
                      disabled={busy}
                      onChange={(value) =>
                        editThreshold(acc.id, { weeklyProtectPercent: value })
                      }
                    />
                    <Slider
                      label="每周最低保留线（越线强提醒 %）"
                      value={drafts[acc.id]?.weeklyReservePercent ?? acc.policy.weeklyReservePercent}
                      min={5}
                      max={30}
                      step={1}
                      showValue
                      disabled={busy}
                      onChange={(value) =>
                        editThreshold(acc.id, { weeklyReservePercent: value })
                      }
                    />
                    <Switch
                      label="5h 与每周双窗口均恢复后自动解除保护（不自动切回）"
                      checked={acc.policy.autoRecover}
                      disabled={busy}
                      onChange={(checked) => void updatePolicy(acc.id, { autoRecover: checked })}
                    />
                  </Stack>
                )}
              </Stack>
            </Collapsible>
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function EnvCheckTab({ data, busy }: { data: GuardSnapshot; busy: boolean }) {
  const report = data.envCheck
  const overallTone: Tone =
    report.overall === 'ready'
      ? 'success'
      : report.overall === 'partial'
        ? 'warning'
        : 'danger'

  return (
    <Stack gap="sm">
      <Callout tone={overallTone} title={report.summary} icon={overallTone === 'success' ? 'check' : 'warning'}>
        <Row justify="between" align="center">
          <Text size="xs" muted>
            检查时间：<RelativeTime at={report.checkedAt} />
          </Text>
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={busy}
            onPress={() => void recheckEnvironment()}
          >
            重新检查
          </Button>
        </Row>
      </Callout>

      <List label="保护环境检查项">
        {report.items.map((item) => (
          <ListItem
            key={item.id}
            icon={envStatusIcon(item.status)}
            title={item.label}
            description={item.detail}
          >
            <Badge tone={envStatusTone(item.status)}>{envStatusText(item.status)}</Badge>
          </ListItem>
        ))}
      </List>
    </Stack>
  )
}

function LogsTab({ data, busy }: { data: GuardSnapshot; busy: boolean }) {
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Text size="xs" muted>
          共 {data.logs.length} 条记录（仅保存脱敏摘要）
        </Text>
        <Button
          size="xs"
          variant="ghost"
          icon="delete"
          disabled={busy || data.logs.length === 0}
          onPress={() => void clearLogs()}
        >
          清空记录
        </Button>
      </Row>

      {data.logs.length === 0 ? (
        <EmptyState
          icon="file-text"
          title="暂无保护记录"
          description="触发预警、自动切号、防回切或解除保护时会记录在这里。"
        />
      ) : (
        <List label="保护记录">
          {data.logs.map((entry) => (
            <ListItem
              key={entry.id}
              icon={logIcon(entry.level)}
              title={entry.maskedEmail ? `${entry.title} · ${entry.maskedEmail}` : entry.title}
              description={entry.detail}
            >
              <RelativeTime at={entry.timestamp} muted />
            </ListItem>
          ))}
        </List>
      )}
    </Stack>
  )
}

export default function Panel() {
  const data = read(snapshotAtom)
  const busy = read(busyAtom)
  const activeTab = read(activeTabAtom)
  const notice = read(noticeAtom)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="sm" align="center">
          <Image src="assets/quota-guard-icon.png" alt="" size="xs" fit="contain" />
          <Row gap="xs" align="center" wrap>
            <Heading level={2}>Quota Guard</Heading>
            {data && (
              <Badge tone={data.config.mode === 'auto_protect' ? 'accent' : 'neutral'}>
                {data.config.mode === 'auto_protect' ? '自动保护' : '仅监控'}
              </Badge>
            )}
          </Row>
        </Row>
        <IconButton
          icon="refresh"
          label="刷新额度"
          tooltip="立即刷新 Codex 账号额度"
          variant="ghost"
          size="sm"
          disabled={busy}
          onPress={() => void refreshNow()}
        />
      </Row>

      {notice && (
        <Callout tone={notice.tone} title={notice.text} icon="info" />
      )}

      {!data ? (
        <Box padding="md" align="center">
          <Spinner label="正在读取 Orca Codex 账号额度..." />
        </Box>
      ) : (
        <Tabs
          label="Quota Guard 导航"
          value={activeTab}
          onChange={(val) => set(activeTabAtom, val)}
        >
          <Tab value="overview" label="概览" icon="gauge">
            <OverviewTab data={data} busy={busy} />
          </Tab>
          <Tab value="rules" label="策略" icon="settings">
            <RulesTab data={data} busy={busy} />
          </Tab>
          <Tab value="check" label="检查" icon="check">
            <EnvCheckTab data={data} busy={busy} />
          </Tab>
          <Tab value="logs" label="记录" icon="file-text">
            <LogsTab data={data} busy={busy} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
