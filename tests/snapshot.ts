import {
  createEmptyConfigV2,
  DEFAULT_ACCOUNT_POLICY_V2,
  DEFAULT_GUARD_SETTINGS_V2,
  DEFAULT_LONG_WINDOW_PERCENT,
  DEFAULT_PROVIDER_POLICY,
  DEFAULT_SHORT_WINDOW_PERCENT,
  type GuardSnapshotV2
} from '../src/types'

const BASE_TIME = Date.now()

export function makeSnapshot(overrides: Partial<GuardSnapshotV2> = {}): GuardSnapshotV2 {
  const config = createEmptyConfigV2('v2-fixture')
  config.providers.codex = {
    ...DEFAULT_PROVIDER_POLICY,
    mode: 'auto_protect',
    fallbackAccountKey: 'codex:host:acc-own'
  }
  config.providers.antigravity = { ...DEFAULT_PROVIDER_POLICY, mode: 'monitor_only' }
  config.providers.zcode = { ...DEFAULT_PROVIDER_POLICY, mode: 'monitor_only' }
  config.accounts['codex:host:acc-friend-1'] = {
    ...DEFAULT_ACCOUNT_POLICY_V2,
    protected: true,
    allowSwitchIn: false
  }
  config.accounts['codex:host:acc-own'] = {
    ...DEFAULT_ACCOUNT_POLICY_V2,
    protected: false,
    allowSwitchIn: true,
    confirmedWorkspaceCategory: 'personal'
  }

  return {
    schemaVersion: 2,
    version: '2.0.0',
    updatedAt: BASE_TIME,
    locale: 'zh-CN',
    cliOk: true,
    cliError: null,
    cliPath: '/Applications/Orca.app/Contents/Resources/bin/orca',
    cliDurationMs: 128,
    runtimeRecoveryRequired: false,
    runtimeRecoveryNotice: null,
    config,
    settings: { ...DEFAULT_GUARD_SETTINGS_V2 },
    providers: [
      {
        providerId: 'codex',
        displayName: 'Codex',
        discoveryStatus: 'active',
        observation: 'ready',
        observationReason: null,
        capabilities: {
          display: true,
          alert: true,
          manualSwitch: true,
          autoSwitch: true,
          launchBlock: true,
          multiAccount: true,
          quotaGroups: false,
          fastCheck: true,
          switchImpact: 'provider_next_launch'
        },
        policy: config.providers.codex,
        activeAccountKey: 'codex:host:acc-friend-1',
        selectedAccountKey: 'codex:host:acc-friend-1',
        pendingSelection: null,
        needsResync: false,
        hasWslAccounts: false,
        accounts: [
          {
            accountKey: 'codex:host:acc-friend-1',
            providerId: 'codex',
            rawAccountId: 'acc-friend-1',
            isPlatformLevel: false,
            runtime: { kind: 'host' },
            displayLabel: 'alic***@example.com',
            workspaceLabel: 'Personal (Plus)',
            workspaceCategory: 'personal',
            quotaShareKey: 'codex:p1:p1',
            isActive: true,
            isSelected: true,
            isFallback: false,
            readingMatchesAccount: true,
            policy: config.accounts['codex:host:acc-friend-1'],
            state: 'normal',
            latchedProtected: false,
            isStale: false,
            inSwitchGrace: false,
            rapidBurnDetected: false,
            stateReason: '额度充足',
            readingUpdatedAt: BASE_TIME,
            groups: [
              {
                groupId: 'default',
                label: 'Codex',
                requiredMetricKeys: ['session', 'weekly'],
                sharedPoolId: null,
                state: 'normal',
                latchedProtected: false,
                rapidBurnDetected: false,
                stateReason: '额度充足',
                metrics: [
                  {
                    metricKey: 'session',
                    label: '5h',
                    semantic: 'percent_remaining',
                    direction: 'higher_is_better',
                    value: 72,
                    unit: '%',
                    currency: null,
                    windowMinutes: 300,
                    windowClass: 'short',
                    resetsAt: BASE_TIME + 3 * 3600_000,
                    resetTimeRequirement: 'required',
                    updatedAt: BASE_TIME,
                    quality: 'ok',
                    error: null,
                    isStale: false,
                    inSwitchGrace: false,
                    currencyMismatch: false,
                    threshold: { ...DEFAULT_SHORT_WINDOW_PERCENT },
                    state: 'normal'
                  },
                  {
                    metricKey: 'weekly',
                    label: 'Weekly',
                    semantic: 'percent_remaining',
                    direction: 'higher_is_better',
                    value: 94,
                    unit: '%',
                    currency: null,
                    windowMinutes: 10080,
                    windowClass: 'long',
                    resetsAt: BASE_TIME + 5 * 86400_000,
                    resetTimeRequirement: 'required',
                    updatedAt: BASE_TIME,
                    quality: 'ok',
                    error: null,
                    isStale: false,
                    inSwitchGrace: false,
                    currencyMismatch: false,
                    threshold: { ...DEFAULT_LONG_WINDOW_PERCENT },
                    state: 'normal'
                  }
                ]
              }
            ]
          },
          {
            accountKey: 'codex:host:acc-own',
            providerId: 'codex',
            rawAccountId: 'acc-own',
            isPlatformLevel: false,
            runtime: { kind: 'host' },
            displayLabel: 'owne***@example.com',
            workspaceLabel: 'Personal (Plus)',
            workspaceCategory: 'personal',
            quotaShareKey: 'codex:p2:p2',
            isActive: false,
            isSelected: false,
            isFallback: true,
            readingMatchesAccount: true,
            policy: config.accounts['codex:host:acc-own'],
            state: 'unprotected',
            latchedProtected: false,
            isStale: false,
            inSwitchGrace: false,
            rapidBurnDetected: false,
            stateReason: '备用账号（允许切入）',
            readingUpdatedAt: BASE_TIME,
            groups: [
              {
                groupId: 'default',
                label: 'Codex',
                requiredMetricKeys: ['session', 'weekly'],
                sharedPoolId: null,
                state: 'unprotected',
                latchedProtected: false,
                rapidBurnDetected: false,
                stateReason: '备用账号（允许切入）',
                metrics: [
                  {
                    metricKey: 'session',
                    label: '5h',
                    semantic: 'percent_remaining',
                    direction: 'higher_is_better',
                    value: 100,
                    unit: '%',
                    currency: null,
                    windowMinutes: 300,
                    windowClass: 'short',
                    resetsAt: BASE_TIME + 5 * 3600_000,
                    resetTimeRequirement: 'required',
                    updatedAt: BASE_TIME,
                    quality: 'ok',
                    error: null,
                    isStale: false,
                    inSwitchGrace: false,
                    currencyMismatch: false,
                    threshold: { ...DEFAULT_SHORT_WINDOW_PERCENT },
                    state: 'unprotected'
                  },
                  {
                    metricKey: 'weekly',
                    label: 'Weekly',
                    semantic: 'percent_remaining',
                    direction: 'higher_is_better',
                    value: 100,
                    unit: '%',
                    currency: null,
                    windowMinutes: 10080,
                    windowClass: 'long',
                    resetsAt: BASE_TIME + 7 * 86400_000,
                    resetTimeRequirement: 'required',
                    updatedAt: BASE_TIME,
                    quality: 'ok',
                    error: null,
                    isStale: false,
                    inSwitchGrace: false,
                    currencyMismatch: false,
                    threshold: { ...DEFAULT_LONG_WINDOW_PERCENT },
                    state: 'unprotected'
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        providerId: 'antigravity',
        displayName: 'Antigravity',
        discoveryStatus: 'active',
        observation: 'ready',
        observationReason: null,
        capabilities: {
          display: true,
          alert: true,
          manualSwitch: true,
          autoSwitch: false,
          launchBlock: false,
          multiAccount: true,
          quotaGroups: true,
          fastCheck: true,
          switchImpact: 'provider_next_launch'
        },
        policy: config.providers.antigravity,
        activeAccountKey: 'antigravity:host:agy-1',
        selectedAccountKey: 'antigravity:host:agy-1',
        pendingSelection: null,
        needsResync: false,
        hasWslAccounts: false,
        accounts: [
          {
            accountKey: 'antigravity:host:agy-1',
            providerId: 'antigravity',
            rawAccountId: 'agy-1',
            isPlatformLevel: false,
            runtime: { kind: 'host' },
            displayLabel: 'user***@gmail.com',
            workspaceLabel: 'Personal',
            workspaceCategory: 'personal',
            quotaShareKey: 'antigravity:agy-1',
            isActive: true,
            isSelected: true,
            isFallback: false,
            readingMatchesAccount: true,
            policy: { ...DEFAULT_ACCOUNT_POLICY_V2 },
            state: 'unprotected',
            latchedProtected: false,
            isStale: false,
            inSwitchGrace: false,
            rapidBurnDetected: false,
            stateReason: '未开启保护',
            readingUpdatedAt: BASE_TIME,
            groups: [
              {
                groupId: 'gemini',
                label: 'Gemini Models',
                requiredMetricKeys: ['gemini-5h', 'gemini-weekly'],
                sharedPoolId: null,
                state: 'unprotected',
                latchedProtected: false,
                rapidBurnDetected: false,
                stateReason: '未开启保护',
                metrics: [
                  {
                    metricKey: 'gemini-5h',
                    label: '5h',
                    semantic: 'percent_remaining',
                    direction: 'higher_is_better',
                    value: 99,
                    unit: '%',
                    currency: null,
                    windowMinutes: 300,
                    windowClass: 'short',
                    resetsAt: BASE_TIME + 4 * 3600_000,
                    resetTimeRequirement: 'optional_when_unused',
                    updatedAt: BASE_TIME,
                    quality: 'ok',
                    error: null,
                    isStale: false,
                    inSwitchGrace: false,
                    currencyMismatch: false,
                    threshold: { ...DEFAULT_SHORT_WINDOW_PERCENT },
                    state: 'unprotected'
                  }
                ]
              },
              {
                groupId: '3p',
                label: 'Claude and GPT models',
                requiredMetricKeys: ['3p-5h', '3p-weekly'],
                sharedPoolId: null,
                state: 'unprotected',
                latchedProtected: false,
                rapidBurnDetected: false,
                stateReason: '未开启保护',
                metrics: [
                  {
                    metricKey: '3p-5h',
                    label: '5h',
                    semantic: 'percent_remaining',
                    direction: 'higher_is_better',
                    value: 100,
                    unit: '%',
                    currency: null,
                    windowMinutes: 300,
                    windowClass: 'short',
                    resetsAt: null,
                    resetTimeRequirement: 'optional_when_unused',
                    updatedAt: BASE_TIME,
                    quality: 'ok',
                    error: null,
                    isStale: false,
                    inSwitchGrace: false,
                    currencyMismatch: false,
                    threshold: { ...DEFAULT_SHORT_WINDOW_PERCENT },
                    state: 'unprotected'
                  },
                  {
                    metricKey: '3p-weekly',
                    label: 'Weekly',
                    semantic: 'percent_remaining',
                    direction: 'higher_is_better',
                    value: 50,
                    unit: '%',
                    currency: null,
                    windowMinutes: 10080,
                    windowClass: 'long',
                    resetsAt: BASE_TIME + 3 * 86400_000,
                    resetTimeRequirement: 'required',
                    updatedAt: BASE_TIME,
                    quality: 'ok',
                    error: null,
                    isStale: false,
                    inSwitchGrace: false,
                    currencyMismatch: false,
                    threshold: { ...DEFAULT_LONG_WINDOW_PERCENT },
                    state: 'unprotected'
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        providerId: 'zcode',
        displayName: 'ZCode',
        discoveryStatus: 'active',
        observation: 'ready',
        observationReason: null,
        capabilities: {
          display: true,
          alert: true,
          manualSwitch: false,
          autoSwitch: false,
          launchBlock: false,
          multiAccount: false,
          quotaGroups: false,
          fastCheck: false,
          switchImpact: 'none'
        },
        policy: config.providers.zcode,
        activeAccountKey: 'zcode:host:__platform__',
        selectedAccountKey: 'zcode:host:__platform__',
        pendingSelection: null,
        needsResync: false,
        hasWslAccounts: false,
        accounts: [
          {
            accountKey: 'zcode:host:__platform__',
            providerId: 'zcode',
            rawAccountId: '__platform__',
            isPlatformLevel: true,
            runtime: { kind: 'host' },
            displayLabel: 'ZCode (lite)',
            workspaceLabel: 'Plan: lite',
            workspaceCategory: 'personal',
            quotaShareKey: 'zcode:__platform__',
            isActive: true,
            isSelected: true,
            isFallback: false,
            readingMatchesAccount: true,
            policy: { ...DEFAULT_ACCOUNT_POLICY_V2 },
            state: 'unprotected',
            latchedProtected: false,
            isStale: false,
            inSwitchGrace: false,
            rapidBurnDetected: false,
            stateReason: '未开启保护',
            readingUpdatedAt: BASE_TIME,
            groups: [
              {
                groupId: 'default',
                label: 'ZCode',
                requiredMetricKeys: ['session', 'monthly'],
                sharedPoolId: null,
                state: 'unprotected',
                latchedProtected: false,
                rapidBurnDetected: false,
                stateReason: '未开启保护',
                metrics: [
                  {
                    metricKey: 'session',
                    label: '5h',
                    semantic: 'percent_remaining',
                    direction: 'higher_is_better',
                    value: 100,
                    unit: '%',
                    currency: null,
                    windowMinutes: 300,
                    windowClass: 'short',
                    resetsAt: null,
                    resetTimeRequirement: 'optional_when_unused',
                    updatedAt: BASE_TIME,
                    quality: 'ok',
                    error: null,
                    isStale: false,
                    inSwitchGrace: false,
                    currencyMismatch: false,
                    threshold: { ...DEFAULT_SHORT_WINDOW_PERCENT },
                    state: 'unprotected'
                  },
                  {
                    metricKey: 'monthly',
                    label: 'Monthly',
                    semantic: 'percent_remaining',
                    direction: 'higher_is_better',
                    value: 100,
                    unit: '%',
                    currency: null,
                    windowMinutes: 43200,
                    windowClass: 'long',
                    resetsAt: BASE_TIME + 20 * 86400_000,
                    resetTimeRequirement: 'required',
                    updatedAt: BASE_TIME,
                    quality: 'ok',
                    error: null,
                    isStale: false,
                    inSwitchGrace: false,
                    currencyMismatch: false,
                    threshold: { ...DEFAULT_LONG_WINDOW_PERCENT },
                    state: 'unprotected'
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        providerId: 'claude',
        displayName: 'Claude',
        discoveryStatus: 'configured_no_quota',
        observation: 'configured_no_quota',
        observationReason: 'No subscription plan — API key billing',
        capabilities: {
          display: true,
          alert: true,
          manualSwitch: false,
          autoSwitch: false,
          launchBlock: false,
          multiAccount: true,
          quotaGroups: false,
          fastCheck: false,
          switchImpact: 'none'
        },
        policy: { ...DEFAULT_PROVIDER_POLICY },
        activeAccountKey: null,
        selectedAccountKey: null,
        pendingSelection: null,
        needsResync: false,
        hasWslAccounts: false,
        accounts: []
      }
    ],
    attentionItems: [],
    workingAgents: [],
    envCheck: {
      checkedAt: BASE_TIME,
      overall: 'partial',
      summary: '部分保护：存在需关注的环境风险或人工确认项',
      items: [
        {
          id: 'orca-runtime',
          scope: 'global',
          label: 'Orca 运行状态',
          status: 'ok',
          detail: '运行正常（v1.4.326）'
        },
        {
          id: 'chat-launch-boundary',
          scope: 'global',
          label: 'Chat 与终端拦截边界',
          status: 'manual',
          detail: 'agent.launch.before 仅在终端启动 Agent CLI 时触发，不拦截结构化 Chat 会话'
        }
      ]
    },
    logs: [
      {
        id: 'log-1',
        timestamp: BASE_TIME - 60_000,
        level: 'info',
        category: 'config',
        providerId: 'codex',
        accountKey: 'codex:host:acc-own',
        displayLabel: 'owne***@example.com',
        title: '更新备用账号',
        detail: 'Codex 备用账号已设为 owne***@example.com'
      }
    ],
    ...overrides
  }
}
