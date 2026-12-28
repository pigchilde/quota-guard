import { afterEach, assert, describe, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import { DEFAULT_ACCOUNT_POLICY, DEFAULT_GUARD_SETTINGS, type GuardSnapshot } from './types'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function fixtureSnapshot(mode: 'monitor_only' | 'auto_protect' = 'monitor_only'): GuardSnapshot {
  const now = 1_800_000_000_000
  return {
    version: '1.1.0',
    updatedAt: now,
    cliOk: true,
    cliError: null,
    cliDurationMs: 110,
    config: {
      monitoringEnabled: true,
      mode,
      fallbackAccountId: 'own-1',
      globalPausedUntil: null,
      policies: {
        'friend-1': { ...DEFAULT_ACCOUNT_POLICY, protected: true },
        'own-1': { ...DEFAULT_ACCOUNT_POLICY, protected: false }
      }
    },
    settings: { ...DEFAULT_GUARD_SETTINGS },
    activeAccountId: 'friend-1',
    accounts: [
      {
        id: 'friend-1',
        maskedEmail: 'alic***@example.com',
        workspaceLabel: 'Personal (Plus)',
        isActive: true,
        isFallback: false,
        policy: { ...DEFAULT_ACCOUNT_POLICY, protected: true },
        state: 'warning',
        latchedProtected: false,
        sessionRemaining: 33,
        sessionResetsAt: now + 3600_000,
        weeklyRemaining: 90,
        weeklyResetsAt: now + 86400_000,
        readingUpdatedAt: now,
        readingStatus: 'ok',
        readingError: null,
        isStale: false,
        inSwitchGrace: false,
        rapidBurnDetected: false,
        stateReason: '预警：5h 剩余 33%'
      },
      {
        id: 'own-1',
        maskedEmail: 'owne***@example.com',
        workspaceLabel: 'Personal (Plus)',
        isActive: false,
        isFallback: true,
        policy: { ...DEFAULT_ACCOUNT_POLICY, protected: false },
        state: 'unprotected',
        latchedProtected: false,
        sessionRemaining: 100,
        sessionResetsAt: now + 3600_000,
        weeklyRemaining: 100,
        weeklyResetsAt: now + 86400_000,
        readingUpdatedAt: now,
        readingStatus: 'ok',
        readingError: null,
        isStale: false,
        inSwitchGrace: false,
        rapidBurnDetected: false,
        stateReason: '备用账号（不限制额度）'
      }
    ],
    workingCodexAgents: [],
    envCheck: {
      checkedAt: now,
      overall: 'partial',
      summary: '部分保护：存在需关注的环境风险或人工确认项',
      items: [
        { id: 'orca-runtime', label: 'Orca 运行状态', status: 'ok', detail: '运行正常' },
        { id: 'system-default', label: '系统默认 Codex 账号', status: 'warning', detail: '冲突提示' }
      ]
    },
    logs: []
  }
}

describe('Quota Guard panel', () => {
  test('previews continuous slider edits across refreshes and saves one patch', async () => {
    const saved: unknown[] = []
    const host = mockHost({
      requests: {
        'guard.getSnapshot': () => fixtureSnapshot(),
        'guard.updateAccountPolicy': (input: any) => {
          saved.push(input)
          const next = fixtureSnapshot()
          Object.assign(next.accounts[0].policy, input.patch)
          return next
        }
      }
    })
    panel = await mount(panelModule, { host })
    await panel.select({ label: 'Quota Guard 导航' }, 'rules')
    const slider = { label: '5 小时预警阈值（剩余 %）' }
    await panel.slide(slider, 36)
    await panel.slide(slider, 37)
    await panel.slide({ label: '每周预警阈值（剩余 %）' }, 23)
    await panel.post('guard.updated', fixtureSnapshot())
    assert.equal(panel.valueOf(slider), 37)
    assert.equal(saved.length, 0)
    await new Promise((resolve) => setTimeout(resolve, 350))
    await panel.rerender()
    assert.deepEqual(saved, [{
      accountId: 'friend-1',
      patch: { sessionWarningPercent: 37, weeklyWarningPercent: 23 }
    }])
    assert.equal(panel.valueOf(slider), 37)
    assert.deepEqual(panel.errors, [])
  })

  test('renders overview, switches tabs cleanly, and enables auto-protect without warnings', async () => {
    let currentMode: 'monitor_only' | 'auto_protect' = 'monitor_only'
    const host = mockHost({
      requests: {
        'guard.getSnapshot': () => fixtureSnapshot(currentMode),
        'guard.setMode': (input: any) => {
          currentMode = input.mode
          return fixtureSnapshot(currentMode)
        }
      }
    })

    panel = await mount(panelModule, { host })

    assert.ok(panel.find({ text: /Quota Guard/ }))
    assert.equal(panel.find({ type: 'Image' })?.props.src, 'assets/quota-guard-icon.png')
    assert.ok(panel.find({ text: /alic\*\*\*@example\.com/ }))
    assert.ok(panel.find({ text: /当前为仅监控模式/ }))

    // Click quick button to enable auto_protect
    await panel.press({ role: 'button', text: '开启自动保护' })
    assert.equal(currentMode, 'auto_protect')
    assert.ok(panel.find({ text: '自动保护' }))

    // Switch to Rules tab (verifies fallback Select & threshold Sliders have zero warnings)
    await panel.select({ label: 'Quota Guard 导航' }, 'rules')
    assert.ok(panel.find({ text: /我的备用账号/ }))

    // Switch to Env Check tab
    await panel.select({ label: 'Quota Guard 导航' }, 'check')
    assert.ok(panel.find({ text: /系统默认 Codex 账号/ }))

    // Switch to Logs tab
    await panel.select({ label: 'Quota Guard 导航' }, 'logs')
    assert.ok(panel.find({ text: /暂无保护记录/ }))

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })
})
