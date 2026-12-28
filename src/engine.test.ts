import { assert, describe, test } from 'orca/testing'
import { parseFullAccountListOutput } from './cli'
import { evaluateSnapshot } from './engine'
import {
  DEFAULT_ACCOUNT_POLICY,
  DEFAULT_GUARD_CONFIG,
  DEFAULT_GUARD_SETTINGS,
  type GuardConfig,
  type RawOrcaAccountSnapshot
} from './types'

const NOW = 1_800_000_000_000

function sampleRawSnapshot(overrides: Partial<RawOrcaAccountSnapshot> = {}): RawOrcaAccountSnapshot {
  return {
    fetchedAt: NOW,
    durationMs: 120,
    activeAccountId: 'friend-1',
    accounts: [
      { id: 'friend-1', email: 'alice@example.com', workspaceLabel: 'Personal (Plus)' },
      { id: 'friend-2', email: 'bob@example.com', workspaceLabel: 'Personal (Plus)' },
      { id: 'own-1', email: 'owner@example.com', workspaceLabel: 'Personal (Plus)' }
    ],
    systemDefaultEmail: 'bob@example.com',
    readingsByAccountId: {
      'friend-1': {
        accountId: 'friend-1',
        status: 'ok',
        sessionUsedPercent: 20,
        sessionResetsAt: NOW + 3 * 3600_000,
        weeklyUsedPercent: 10,
        weeklyResetsAt: NOW + 5 * 86400_000,
        updatedAt: NOW - 10_000,
        error: null
      },
      'friend-2': {
        accountId: 'friend-2',
        status: 'ok',
        sessionUsedPercent: 0,
        sessionResetsAt: NOW + 5 * 3600_000,
        weeklyUsedPercent: 0,
        weeklyResetsAt: NOW + 7 * 86400_000,
        updatedAt: NOW - 5_000,
        error: null
      },
      'own-1': {
        accountId: 'own-1',
        status: 'ok',
        sessionUsedPercent: 0,
        sessionResetsAt: NOW + 5 * 3600_000,
        weeklyUsedPercent: 0,
        weeklyResetsAt: NOW + 7 * 86400_000,
        updatedAt: NOW - 5_000,
        error: null
      }
    },
    ...overrides
  }
}

function sampleConfig(overrides: Partial<GuardConfig> = {}): GuardConfig {
  return {
    ...DEFAULT_GUARD_CONFIG,
    mode: 'auto_protect',
    fallbackAccountId: 'own-1',
    policies: {
      'friend-1': { ...DEFAULT_ACCOUNT_POLICY, protected: true },
      'friend-2': { ...DEFAULT_ACCOUNT_POLICY, protected: true },
      'own-1': { ...DEFAULT_ACCOUNT_POLICY, protected: false }
    },
    ...overrides
  }
}

describe('CLI full account list parser', () => {
  test('matches strictly by accountId and ignores codex-system-default error entry', () => {
    const cliJson = JSON.stringify({
      ok: true,
      result: {
        codex: {
          activeAccountId: 'friend-1',
          accounts: [
            { id: 'friend-1', email: 'alice@example.com', workspaceLabel: 'Personal (Plus)' },
            { id: 'own-1', email: 'owner@example.com', workspaceLabel: 'Personal (Plus)' }
          ],
          systemDefault: { email: 'bob@example.com' }
        },
        rateLimits: {
          codex: {
            status: 'ok',
            updatedAt: NOW,
            session: { usedPercent: 45, resetsAt: NOW + 1000 },
            weekly: { usedPercent: 12, resetsAt: NOW + 2000 },
            usageMetadata: { readingAccount: { accountId: 'friend-1' } }
          },
          inactiveCodexAccounts: [
            {
              accountId: 'codex-system-default',
              rateLimits: { status: 'error', updatedAt: NOW, error: 'expired' }
            },
            {
              accountId: 'own-1',
              rateLimits: {
                status: 'ok',
                updatedAt: NOW,
                session: { usedPercent: 5, resetsAt: NOW + 1000 },
                weekly: { usedPercent: 2, resetsAt: NOW + 2000 }
              }
            }
          ]
        }
      }
    })

    const parsed = parseFullAccountListOutput(cliJson, NOW, 150)
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return
    assert.equal(parsed.snapshot.readingsByAccountId['friend-1']?.sessionUsedPercent, 45)
    assert.equal(parsed.snapshot.readingsByAccountId['own-1']?.sessionUsedPercent, 5)
    assert.equal(parsed.snapshot.readingsByAccountId['codex-system-default'], undefined)
    assert.equal(parsed.snapshot.systemDefaultEmail, 'bob@example.com')
  })
})

describe('Quota Guard state machine', () => {
  test('triggers auto-switch at 5h remaining <= 30% in auto_protect mode', () => {
    const raw = sampleRawSnapshot()
    raw.readingsByAccountId['friend-1'].sessionUsedPercent = 70 // 30% remaining

    const res = evaluateSnapshot({
      now: NOW,
      rawSnapshot: raw,
      cliError: null,
      config: sampleConfig({ mode: 'auto_protect' }),
      settings: DEFAULT_GUARD_SETTINGS,
      previousAccounts: [],
      latchedProtectedIds: new Set(),
      lastValidReadings: {},
      lastSwitchAt: null,
      lastSwitchTargetId: null,
      orcaStatus: { ok: true, running: true, reachable: true, state: 'ready', appVersion: '1.4.324', error: null },
      pairedEnvironments: []
    })

    const f1 = res.accounts.find((a) => a.id === 'friend-1')!
    assert.equal(f1.state, 'protected')
    assert.equal(f1.latchedProtected, true)
    assert.ok(res.switchIntent)
    assert.equal(res.switchIntent?.toAccountId, 'friend-2')
    assert.equal(res.switchIntent?.reason, 'threshold_protection')
  })

  function triggeredInput() {
    const rawSnapshot = sampleRawSnapshot()
    rawSnapshot.readingsByAccountId['friend-1'].sessionUsedPercent = 70
    return {
      now: NOW, rawSnapshot, cliError: null, config: sampleConfig(),
      settings: DEFAULT_GUARD_SETTINGS, previousAccounts: [],
      latchedProtectedIds: new Set<string>(), lastValidReadings: {},
      lastSwitchAt: null, lastSwitchTargetId: null, orcaStatus: null, pairedEnvironments: []
    }
  }

  test('samples both eligible accounts without a configured fallback', () => {
    const input = triggeredInput()
    input.config.fallbackAccountId = null
    for (const [draw, expected] of [[0, 'friend-2'], [0.499, 'friend-2'], [0.5, 'own-1'], [0.999, 'own-1']] as const) {
      assert.equal(evaluateSnapshot({ ...input, random: () => draw }).switchIntent?.toAccountId, expected)
    }
  })

  test('uses fallback only when the ordinary candidate fails a safety check', () => {
    for (const patch of [
      { sessionUsedPercent: 65 }, { weeklyUsedPercent: 80 },
      { weeklyUsedPercent: null }, { updatedAt: NOW - 86400_000 }, { status: 'error' }
    ]) {
      const input = triggeredInput()
      Object.assign(input.rawSnapshot.readingsByAccountId['friend-2'], patch)
      assert.equal(evaluateSnapshot(input).switchIntent?.toAccountId, 'own-1')
    }
    const input = triggeredInput()
    input.config.policies['friend-2'].pausedUntil = NOW + 1000
    assert.equal(evaluateSnapshot(input).switchIntent?.toAccountId, 'own-1')
    input.rawSnapshot.readingsByAccountId['own-1'].weeklyUsedPercent = 80
    const result = evaluateSnapshot(input)
    assert.equal(result.switchIntent, null)
    assert.ok(result.notifications.some((n) => n.key === 'no-target:friend-1'))
  })

  test('respects individual warning thresholds and failed refreshes', () => {
    const input = triggeredInput()
    input.config.policies['friend-2'].weeklyWarningPercent = 50
    input.rawSnapshot.readingsByAccountId['friend-2'].weeklyUsedPercent = 50
    assert.equal(evaluateSnapshot(input).switchIntent?.toAccountId, 'own-1')
    assert.equal(evaluateSnapshot({ ...input, cliError: 'timeout' }).switchIntent, null)
  })

  test('keeps rapid burn exclusion when fast check reuses the same reading', () => {
    const input = triggeredInput()
    const reading = input.rawSnapshot.readingsByAccountId['friend-2']
    const prev = { ...reading, updatedAt: NOW - 30000 }
    reading.sessionUsedPercent = 15
    const first = evaluateSnapshot({ ...input, lastValidReadings: { 'friend-2': prev } })
    assert.equal(first.switchIntent?.toAccountId, 'own-1')
    const next = evaluateSnapshot({
      ...input, previousAccounts: first.accounts, lastValidReadings: first.nextLastValidReadings,
      latchedProtectedIds: first.nextLatchedProtectedIds
    })
    assert.equal(next.switchIntent?.toAccountId, 'own-1')
    assert.equal(next.switchIntent?.reason, 'anti_switch_back')
  })

  test('never switches in monitor_only mode even when breached', () => {
    const raw = sampleRawSnapshot()
    raw.readingsByAccountId['friend-1'].sessionUsedPercent = 92 // 8% remaining

    const res = evaluateSnapshot({
      now: NOW,
      rawSnapshot: raw,
      cliError: null,
      config: sampleConfig({ mode: 'monitor_only' }),
      settings: DEFAULT_GUARD_SETTINGS,
      previousAccounts: [],
      latchedProtectedIds: new Set(),
      lastValidReadings: {},
      lastSwitchAt: null,
      lastSwitchTargetId: null,
      orcaStatus: null,
      pairedEnvironments: []
    })

    const f1 = res.accounts.find((a) => a.id === 'friend-1')!
    assert.equal(f1.state, 'breached')
    assert.equal(res.switchIntent, null)
    assert.equal(res.needsWorkingAgentCheck, true)
  })

  test('does NOT auto-recover if 5h reset to 100% while weekly is still <= 15%', () => {
    const raw = sampleRawSnapshot({ activeAccountId: 'own-1' })
    raw.readingsByAccountId['friend-1'].sessionUsedPercent = 0 // 100% remaining
    raw.readingsByAccountId['friend-1'].weeklyUsedPercent = 92 // 8% remaining

    const res = evaluateSnapshot({
      now: NOW,
      rawSnapshot: raw,
      cliError: null,
      config: sampleConfig(),
      settings: DEFAULT_GUARD_SETTINGS,
      previousAccounts: [],
      latchedProtectedIds: new Set(['friend-1']),
      lastValidReadings: {},
      lastSwitchAt: null,
      lastSwitchTargetId: null,
      orcaStatus: null,
      pairedEnvironments: []
    })

    const f1 = res.accounts.find((a) => a.id === 'friend-1')!
    assert.equal(f1.state, 'breached')
    assert.equal(res.nextLatchedProtectedIds.has('friend-1'), true)
  })

  test('recovers only when BOTH 5h and weekly are healthy and never switches back to friend account', () => {
    const raw = sampleRawSnapshot({ activeAccountId: 'own-1' })
    raw.readingsByAccountId['friend-1'].sessionUsedPercent = 10 // 90% remaining
    raw.readingsByAccountId['friend-1'].weeklyUsedPercent = 20 // 80% remaining

    const res = evaluateSnapshot({
      now: NOW,
      rawSnapshot: raw,
      cliError: null,
      config: sampleConfig(),
      settings: DEFAULT_GUARD_SETTINGS,
      previousAccounts: [],
      latchedProtectedIds: new Set(['friend-1']),
      lastValidReadings: {},
      lastSwitchAt: null,
      lastSwitchTargetId: null,
      orcaStatus: null,
      pairedEnvironments: []
    })

    const f1 = res.accounts.find((a) => a.id === 'friend-1')!
    assert.equal(f1.state, 'normal')
    assert.equal(res.nextLatchedProtectedIds.has('friend-1'), false)
    assert.equal(res.switchIntent, null)
  })

  test('preserves latched protection on error or stale readings (never treats as 100%)', () => {
    const raw = sampleRawSnapshot({ activeAccountId: 'friend-1' })
    raw.readingsByAccountId['friend-1'] = {
      accountId: 'friend-1',
      status: 'error',
      sessionUsedPercent: null,
      sessionResetsAt: null,
      weeklyUsedPercent: null,
      weeklyResetsAt: null,
      updatedAt: 0,
      error: 'token expired'
    }

    const res = evaluateSnapshot({
      now: NOW,
      rawSnapshot: raw,
      cliError: null,
      config: sampleConfig(),
      settings: DEFAULT_GUARD_SETTINGS,
      previousAccounts: [],
      latchedProtectedIds: new Set(['friend-1']),
      lastValidReadings: {},
      lastSwitchAt: null,
      lastSwitchTargetId: null,
      orcaStatus: null,
      pairedEnvironments: []
    })

    const f1 = res.accounts.find((a) => a.id === 'friend-1')!
    assert.equal(f1.state, 'data_error')
    assert.equal(f1.sessionRemaining, null)
    assert.equal(res.nextLatchedProtectedIds.has('friend-1'), true)
    assert.equal(res.switchIntent?.reason, 'anti_switch_back')
  })

  test('uses post-switch transient grace window so empty reading right after switch is not data_error', () => {
    const raw = sampleRawSnapshot({ activeAccountId: 'own-1' })
    raw.readingsByAccountId['own-1'] = {
      accountId: 'own-1',
      status: 'unknown',
      sessionUsedPercent: null,
      sessionResetsAt: null,
      weeklyUsedPercent: null,
      weeklyResetsAt: null,
      updatedAt: 0,
      error: null
    }
    const cachedOwn = {
      accountId: 'own-1',
      status: 'ok' as const,
      sessionUsedPercent: 12,
      sessionResetsAt: NOW + 3600_000,
      weeklyUsedPercent: 5,
      weeklyResetsAt: NOW + 86400_000,
      updatedAt: NOW - 10_000,
      error: null
    }

    const res = evaluateSnapshot({
      now: NOW,
      rawSnapshot: raw,
      cliError: null,
      config: sampleConfig({
        policies: {
          'own-1': { ...DEFAULT_ACCOUNT_POLICY, protected: true }
        }
      }),
      settings: DEFAULT_GUARD_SETTINGS,
      previousAccounts: [],
      latchedProtectedIds: new Set(),
      lastValidReadings: { 'own-1': cachedOwn },
      lastSwitchAt: NOW - 3000,
      lastSwitchTargetId: 'own-1',
      orcaStatus: null,
      pairedEnvironments: []
    })

    const own = res.accounts.find((a) => a.id === 'own-1')!
    assert.equal(own.inSwitchGrace, true)
    assert.equal(own.state, 'normal')
    assert.equal(own.sessionRemaining, 88)
  })

  test('detects rapid burn spike (>=10% in <=10 min) and flags systemDefault conflict in envCheck', () => {
    const raw = sampleRawSnapshot()
    raw.readingsByAccountId['friend-1'].sessionUsedPercent = 32 // 68% remaining (above 35% warn)
    raw.readingsByAccountId['friend-1'].updatedAt = NOW

    const prevReading = {
      ...raw.readingsByAccountId['friend-1'],
      sessionUsedPercent: 20,
      updatedAt: NOW - 120_000 // +12% in 2 min
    }

    const res = evaluateSnapshot({
      now: NOW,
      rawSnapshot: raw,
      cliError: null,
      config: sampleConfig(),
      settings: DEFAULT_GUARD_SETTINGS,
      previousAccounts: [],
      latchedProtectedIds: new Set(),
      lastValidReadings: { 'friend-1': prevReading },
      lastSwitchAt: null,
      lastSwitchTargetId: null,
      orcaStatus: { ok: true, running: true, reachable: true, state: 'ready', appVersion: '1.4.324', error: null },
      pairedEnvironments: [{ id: 'env-1', name: 'remote-dev-box', hostPlatform: 'darwin' }]
    })

    const f1 = res.accounts.find((a) => a.id === 'friend-1')!
    assert.equal(f1.rapidBurnDetected, true)
    assert.equal(f1.state, 'warning')

    const sysCheck = res.envCheck.items.find((i) => i.id === 'system-default')
    assert.equal(sysCheck?.status, 'warning')
    const remoteCheck = res.envCheck.items.find((i) => i.id === 'paired-environments')
    assert.equal(remoteCheck?.status, 'warning')
    assert.equal(res.envCheck.overall, 'partial')
  })
})
