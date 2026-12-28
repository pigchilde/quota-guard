import { defineCheck } from 'orca/testing'
import { DEFAULT_ACCOUNT_POLICY, DEFAULT_GUARD_SETTINGS, type GuardSnapshot } from './types'

const BASE_TIME = 1_800_000_000_000

function makeSnapshot(overrides: Partial<GuardSnapshot> = {}): GuardSnapshot {
  return {
    version: '1.0.0',
    updatedAt: BASE_TIME,
    cliOk: true,
    cliError: null,
    cliDurationMs: 128,
    config: {
      monitoringEnabled: true,
      mode: 'monitor_only',
      fallbackAccountId: 'acc-own',
      globalPausedUntil: null,
      policies: {
        'acc-friend-1': { ...DEFAULT_ACCOUNT_POLICY, protected: true },
        'acc-friend-2': { ...DEFAULT_ACCOUNT_POLICY, protected: true },
        'acc-own': { ...DEFAULT_ACCOUNT_POLICY, protected: false }
      }
    },
    settings: { ...DEFAULT_GUARD_SETTINGS },
    activeAccountId: 'acc-friend-1',
    accounts: [
      {
        id: 'acc-friend-1',
        maskedEmail: 'alic***@example.com',
        workspaceLabel: 'Personal (Plus)',
        isActive: true,
        isFallback: false,
        policy: { ...DEFAULT_ACCOUNT_POLICY, protected: true },
        state: 'normal',
        latchedProtected: false,
        sessionRemaining: 72,
        sessionResetsAt: BASE_TIME + 3 * 3600_000,
        weeklyRemaining: 94,
        weeklyResetsAt: BASE_TIME + 5 * 86400_000,
        readingUpdatedAt: BASE_TIME,
        readingStatus: 'ok',
        readingError: null,
        isStale: false,
        inSwitchGrace: false,
        rapidBurnDetected: false,
        stateReason: '额度充足'
      },
      {
        id: 'acc-friend-2',
        maskedEmail: 'bob***@example.com',
        workspaceLabel: 'Personal (Plus)',
        isActive: false,
        isFallback: false,
        policy: { ...DEFAULT_ACCOUNT_POLICY, protected: true },
        state: 'normal',
        latchedProtected: false,
        sessionRemaining: 100,
        sessionResetsAt: BASE_TIME + 5 * 3600_000,
        weeklyRemaining: 100,
        weeklyResetsAt: BASE_TIME + 7 * 86400_000,
        readingUpdatedAt: BASE_TIME,
        readingStatus: 'ok',
        readingError: null,
        isStale: false,
        inSwitchGrace: false,
        rapidBurnDetected: false,
        stateReason: '额度充足'
      },
      {
        id: 'acc-own',
        maskedEmail: 'owne***@example.com',
        workspaceLabel: 'Personal (Plus)',
        isActive: false,
        isFallback: true,
        policy: { ...DEFAULT_ACCOUNT_POLICY, protected: false },
        state: 'unprotected',
        latchedProtected: false,
        sessionRemaining: 100,
        sessionResetsAt: BASE_TIME + 5 * 3600_000,
        weeklyRemaining: 100,
        weeklyResetsAt: BASE_TIME + 7 * 86400_000,
        readingUpdatedAt: BASE_TIME,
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
      checkedAt: BASE_TIME,
      overall: 'partial',
      summary: '部分保护：存在需关注的环境风险或人工确认项',
      items: [
        { id: 'orca-runtime', label: 'Orca 运行状态', status: 'ok', detail: '运行正常（v1.4.324）' },
        { id: 'system-default', label: '系统默认 Codex 账号', status: 'warning', detail: '当前为受保护账号' },
        { id: 'orca-builtin-autoswitch', label: 'Orca 内置自动切号设置', status: 'manual', detail: '需人工确认' }
      ]
    },
    logs: [
      {
        id: 'log-1',
        timestamp: BASE_TIME - 60_000,
        level: 'info',
        accountId: 'acc-own',
        maskedEmail: 'owne***@example.com',
        title: '更新备用账号',
        detail: '我的备用账号已设为 owne***@example.com'
      }
    ],
    ...overrides
  }
}

export default defineCheck({
  monitorOnly: {
    requests: {
      'guard.getSnapshot': () => makeSnapshot()
    }
  },
  breachedWithWorkingAgent: {
    requests: {
      'guard.getSnapshot': () => {
        const base = makeSnapshot({
          config: {
            monitoringEnabled: true,
            mode: 'auto_protect',
            fallbackAccountId: 'acc-own',
            globalPausedUntil: null,
            policies: {
              'acc-friend-1': { ...DEFAULT_ACCOUNT_POLICY, protected: true },
              'acc-own': { ...DEFAULT_ACCOUNT_POLICY, protected: false }
            }
          },
          workingCodexAgents: [
            {
              sessionId: 'sess-1',
              title: 'Refactor API client',
              workspace: 'sample-workspace',
              kind: 'chat'
            }
          ]
        })
        base.accounts[0] = {
          ...base.accounts[0],
          state: 'breached',
          latchedProtected: true,
          sessionRemaining: 8,
          rapidBurnDetected: true,
          stateReason: '已跌破保留线（5h 剩余 8% ≤ 10%）'
        }
        return base
      }
    }
  },
  cliError: {
    requests: {
      'guard.getSnapshot': () =>
        makeSnapshot({
          cliOk: false,
          cliError: 'runtime_unavailable: Orca runtime is restarting',
          accounts: []
        })
    }
  }
})
