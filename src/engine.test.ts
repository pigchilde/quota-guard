import { assert, describe, test } from 'orca/testing'
import {
  computeStatusBarV2,
  enforceSnapshotByteBudget,
  evaluateSnapshotV2,
  reevaluateSwitchAtLastMile,
  resolveDiscoveryStatus,
  resolveMetricThreshold,
  type EvaluateInputV2
} from './engine'
import { codexAdapter } from './providers/codex'
import { makeSnapshot } from '../tests/snapshot'
import {
  createEmptyConfigV2,
  DEFAULT_ACCOUNT_POLICY_V2,
  DEFAULT_GUARD_SETTINGS_V2,
  DEFAULT_PROVIDER_POLICY,
  makeAccountKey,
  makeGroupLatchKey,
  MAX_SNAPSHOT_BYTES,
  normalizeThresholdRule,
  type RawAccountSnapshot,
  type RawFullSnapshotV2,
  type RawProviderParseResult
} from './types'

const NOW = 1_800_000_000_000

function makeCodexAccount(
  id: string,
  opts: {
    sessionRem?: number | null
    weeklyRem?: number | null
    weeklyMissing?: boolean
    isActive?: boolean
    workspaceCategory?: 'personal' | 'organization' | 'unknown'
    quotaShareKey?: string | null
    sharedPoolId?: string | null
    readingMatchesAccount?: boolean
    updatedAt?: number
    sessionResetsAt?: number | null
    windowMinutes?: number | null
  } = {}
): RawAccountSnapshot {
  const metrics: RawAccountSnapshot['groups'][number]['metrics'] = [
    {
      metricKey: 'session',
      label: '5h',
      semantic: 'percent_remaining' as const,
      direction: 'higher_is_better' as const,
      value: opts.sessionRem !== undefined ? opts.sessionRem : 80,
      unit: '%' as const,
      currency: null,
      windowMinutes: opts.windowMinutes !== undefined ? opts.windowMinutes : 300,
      windowClass: 'short' as const,
      resetsAt: opts.sessionResetsAt !== undefined ? opts.sessionResetsAt : NOW + 3600_000,
      resetTimeRequirement: 'required' as const,
      updatedAt: opts.updatedAt ?? NOW - 5_000,
      quality: 'ok' as const,
      error: null,
      stableIdentity: true
    }
  ]
  if (!opts.weeklyMissing) {
    metrics.push({
      metricKey: 'weekly',
      label: 'Weekly',
      semantic: 'percent_remaining' as const,
      direction: 'higher_is_better' as const,
      value: opts.weeklyRem !== undefined ? opts.weeklyRem : 80,
      unit: '%' as const,
      currency: null,
      windowMinutes: 10080,
      windowClass: 'long' as const,
      resetsAt: NOW + 86400_000,
      resetTimeRequirement: 'required' as const,
      updatedAt: opts.updatedAt ?? NOW - 5_000,
      quality: 'ok' as const,
      error: null,
      stableIdentity: true
    })
  }
  return {
    accountKey: makeAccountKey('codex', { kind: 'host' }, id),
    providerId: 'codex',
    rawAccountId: id,
    isPlatformLevel: false,
    runtime: { kind: 'host' },
    displayLabel: `${id}***@example.com`,
    workspaceLabel: opts.workspaceCategory === 'organization' ? 'Acme Corp' : 'Personal (Plus)',
    workspaceCategory: opts.workspaceCategory ?? 'personal',
    quotaShareKey: opts.quotaShareKey !== undefined ? opts.quotaShareKey : `codex:${id}`,
    isActive: Boolean(opts.isActive),
    isSelected: Boolean(opts.isActive),
    readingMatchesAccount: opts.readingMatchesAccount !== false,
    groups: [
      {
        groupId: 'default',
        label: 'Codex',
        requiredMetricKeys: ['session', 'weekly'],
        metrics,
        sharedPoolId: opts.sharedPoolId ?? null
      }
    ]
  }
}

function makeRawCodexSnapshot(
  accounts: RawAccountSnapshot[],
  overrides: Partial<RawProviderParseResult> = {}
): RawFullSnapshotV2 {
  const activeKey = accounts.find((a) => a.isActive)?.accountKey ?? null
  return {
    fetchedAt: NOW,
    durationMs: 100,
    providers: [
      {
        providerId: 'codex',
        displayName: 'Codex',
        observation: accounts.length > 0 ? 'ready' : 'unconfigured',
        observationReason: null,
        accountListAuthoritative: true,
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
        activeAccountKey: activeKey,
        selectedAccountKey: activeKey,
        hasWslAccounts: false,
        accounts,
        systemDefaultShareKey: null,
        systemDefaultMaskedLabel: null,
        parseError: null,
        ...overrides
      }
    ]
  }
}

function baseEvalInput(overrides: Partial<EvaluateInputV2> = {}): EvaluateInputV2 {
  return {
    now: NOW,
    locale: 'zh-CN',
    cliOk: true,
    cliError: null,
    cliPath: '/orca',
    rawSnapshot: null,
    config: createEmptyConfigV2('v2-test'),
    settings: { ...DEFAULT_GUARD_SETTINGS_V2 },
    runtimeRecoveryRequired: false,
    previousProviders: [],
    latchedProtectedGroups: new Set(),
    pendingSelectionsByScope: {},
    knownActiveProviders: new Set(),
    missingAccountStreaks: {},
    emptyProviderStreaks: {},
    lastValidMetrics: {},
    scopeStates: {},
    orcaStatus: {
      ok: true,
      running: true,
      reachable: true,
      state: 'ready',
      appVersion: '1.4.326',
      error: null
    },
    pairedEnvironments: [],
    ...overrides
  }
}

describe('Quota Guard 2.0 Policy Engine', () => {
  test('missing required weekly metric blocks auto-recovery and candidate eligibility', () => {
    const config = createEmptyConfigV2('b1')
    config.providers.codex = { ...DEFAULT_PROVIDER_POLICY, mode: 'auto_protect' }
    const accA = makeAccountKey('codex', { kind: 'host' }, 'a')
    const accB = makeAccountKey('codex', { kind: 'host' }, 'b')
    config.accounts[accA] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
    config.accounts[accB] = {
      ...DEFAULT_ACCOUNT_POLICY_V2,
      allowSwitchIn: true,
      confirmedWorkspaceCategory: 'personal'
    }

    // A was latched; now session=100% but weekly is MISSING -> must NOT unlatch!
    // B has session=100% but weekly MISSING -> must NOT be selected as candidate!
    const raw = makeRawCodexSnapshot([
      makeCodexAccount('a', { isActive: true, sessionRem: 100, weeklyMissing: true }),
      makeCodexAccount('b', { isActive: false, sessionRem: 100, weeklyMissing: true })
    ])
    const res = evaluateSnapshotV2(
      baseEvalInput({
        rawSnapshot: raw,
        config,
        latchedProtectedGroups: new Set([makeGroupLatchKey(accA, 'default')])
      })
    )
    assert.equal(res.nextLatchedProtectedGroups.has(makeGroupLatchKey(accA, 'default')), true)
    assert.equal(res.switchIntents.length, 0)
  })

  test('Rev 3 P2-2: null/NaN value never coerces to 0, readingMatchesAccount=false never latches, protected=false clears latch permanently', () => {
    const config = createEmptyConfigV2('b1')
    const accA = makeAccountKey('codex', { kind: 'host' }, 'a')
    const accB = makeAccountKey('codex', { kind: 'host' }, 'b')
    config.accounts[accA] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
    config.accounts[accB] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }

    const raw = makeRawCodexSnapshot([
      makeCodexAccount('a', { isActive: true, sessionRem: null, weeklyRem: Number.NaN }),
      makeCodexAccount('b', {
        isActive: false,
        sessionRem: 5,
        weeklyRem: 5,
        readingMatchesAccount: false
      })
    ])
    const res = evaluateSnapshotV2(baseEvalInput({ rawSnapshot: raw, config }))
    assert.equal(res.nextLatchedProtectedGroups.size, 0)

    // After disabling protected, repeated refreshes must NOT rebuild latch even when low
    config.accounts[accA] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: false }
    const rawLow = makeRawCodexSnapshot([
      makeCodexAccount('a', { isActive: true, sessionRem: 5, weeklyRem: 5 })
    ])
    const res2 = evaluateSnapshotV2(
      baseEvalInput({
        rawSnapshot: rawLow,
        config,
        latchedProtectedGroups: new Set([makeGroupLatchKey(accA, 'default')])
      })
    )
    assert.equal(res2.nextLatchedProtectedGroups.size, 0)
    const res3 = evaluateSnapshotV2(
      baseEvalInput({
        rawSnapshot: rawLow,
        config,
        latchedProtectedGroups: res2.nextLatchedProtectedGroups
      })
    )
    assert.equal(res3.nextLatchedProtectedGroups.size, 0)
  })

  test('Rev 3 P1-03 & shared pool: blocks unconfirmed org/unknown candidates, enforces check on fallbackAccountKey, and excludes sharedPoolId', () => {
    const config = createEmptyConfigV2('b1')
    const accSrc = makeAccountKey('codex', { kind: 'host' }, 'src')
    const accOrg = makeAccountKey('codex', { kind: 'host' }, 'org')
    const accShared = makeAccountKey('codex', { kind: 'host' }, 'shared')
    const accPersonal = makeAccountKey('codex', { kind: 'host' }, 'ok')

    config.providers.codex = {
      ...DEFAULT_PROVIDER_POLICY,
      mode: 'auto_protect',
      fallbackAccountKey: accOrg
    }
    config.accounts[accSrc] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
    // Org fallback has allowSwitchIn=true but crossWorkspaceConfirmed=false -> MUST be rejected
    config.accounts[accOrg] = {
      ...DEFAULT_ACCOUNT_POLICY_V2,
      allowSwitchIn: true,
      crossWorkspaceConfirmed: false,
      confirmedWorkspaceCategory: 'organization'
    }
    // Shared pool candidate -> MUST be excluded
    config.accounts[accShared] = {
      ...DEFAULT_ACCOUNT_POLICY_V2,
      allowSwitchIn: true,
      confirmedWorkspaceCategory: 'personal'
    }
    config.accounts[accPersonal] = {
      ...DEFAULT_ACCOUNT_POLICY_V2,
      allowSwitchIn: true,
      confirmedWorkspaceCategory: 'personal'
    }

    const raw = makeRawCodexSnapshot([
      makeCodexAccount('src', { isActive: true, sessionRem: 20, sharedPoolId: 'pool-1' }),
      makeCodexAccount('org', { workspaceCategory: 'organization', sessionRem: 95 }),
      makeCodexAccount('shared', { sessionRem: 95, sharedPoolId: 'pool-1' })
    ])
    const resNoTarget = evaluateSnapshotV2(baseEvalInput({ rawSnapshot: raw, config }))
    assert.equal(resNoTarget.switchIntents.length, 0)

    // Adding confirmed personal candidate succeeds
    const rawWithPersonal = makeRawCodexSnapshot([
      makeCodexAccount('src', { isActive: true, sessionRem: 20, sharedPoolId: 'pool-1' }),
      makeCodexAccount('org', { workspaceCategory: 'organization', sessionRem: 95 }),
      makeCodexAccount('ok', { sessionRem: 95 })
    ])
    const resOk = evaluateSnapshotV2(baseEvalInput({ rawSnapshot: rawWithPersonal, config }))
    assert.equal(resOk.switchIntents.length, 1)
    assert.equal(resOk.switchIntents[0].toAccountKey, accPersonal)
  })

  test('Rev 3 P2-03: multi-group anti-ping-pong prevents A(gemini breached, 3p ok) <-> B(3p breached, gemini ok) oscillation', () => {
    const config = createEmptyConfigV2('b1')
    const accA = makeAccountKey('antigravity', { kind: 'host' }, 'a')
    const accB = makeAccountKey('antigravity', { kind: 'host' }, 'b')
    config.providers.antigravity = {
      ...DEFAULT_PROVIDER_POLICY,
      mode: 'auto_protect',
      allowCrossGroupSwitch: true
    }
    config.accounts[accA] = {
      ...DEFAULT_ACCOUNT_POLICY_V2,
      protected: true,
      allowSwitchIn: true,
      confirmedWorkspaceCategory: 'personal'
    }
    config.accounts[accB] = {
      ...DEFAULT_ACCOUNT_POLICY_V2,
      protected: true,
      allowSwitchIn: true,
      confirmedWorkspaceCategory: 'personal'
    }

    const mkMulti = (
      id: string,
      gemRem: number,
      tpRem: number,
      isActive: boolean
    ): RawAccountSnapshot => ({
      accountKey: makeAccountKey('antigravity', { kind: 'host' }, id),
      providerId: 'antigravity',
      rawAccountId: id,
      isPlatformLevel: false,
      runtime: { kind: 'host' },
      displayLabel: `${id}***@gmail.com`,
      workspaceLabel: 'Personal',
      workspaceCategory: 'personal',
      quotaShareKey: `agy:${id}`,
      isActive,
      isSelected: isActive,
      readingMatchesAccount: true,
      groups: [
        {
          groupId: 'gemini',
          label: 'Gemini',
          requiredMetricKeys: ['gemini-5h'],
          sharedPoolId: null,
          metrics: [
            {
              metricKey: 'gemini-5h',
              label: '5h',
              semantic: 'percent_remaining',
              direction: 'higher_is_better',
              value: gemRem,
              unit: '%',
              currency: null,
              windowMinutes: 300,
              windowClass: 'short',
              resetsAt: NOW + 3600_000,
              resetTimeRequirement: 'optional_when_unused',
              updatedAt: NOW - 2000,
              quality: 'ok',
              error: null,
              stableIdentity: true
            }
          ]
        },
        {
          groupId: '3p',
          label: '3P',
          requiredMetricKeys: ['3p-5h'],
          sharedPoolId: null,
          metrics: [
            {
              metricKey: '3p-5h',
              label: '5h',
              semantic: 'percent_remaining',
              direction: 'higher_is_better',
              value: tpRem,
              unit: '%',
              currency: null,
              windowMinutes: 300,
              windowClass: 'short',
              resetsAt: NOW + 3600_000,
              resetTimeRequirement: 'optional_when_unused',
              updatedAt: NOW - 2000,
              quality: 'ok',
              error: null,
              stableIdentity: true
            }
          ]
        }
      ]
    })

    const raw: RawFullSnapshotV2 = {
      fetchedAt: NOW,
      durationMs: 50,
      providers: [
        {
          providerId: 'antigravity',
          displayName: 'Antigravity',
          observation: 'ready',
          observationReason: null,
          accountListAuthoritative: true,
          capabilities: {
            display: true,
            alert: true,
            manualSwitch: true,
            autoSwitch: true, // simulated future enabled test
            launchBlock: false,
            multiAccount: true,
            quotaGroups: true,
            fastCheck: true,
            switchImpact: 'provider_next_launch'
          },
          activeAccountKey: accA,
          selectedAccountKey: accA,
          hasWslAccounts: false,
          accounts: [mkMulti('a', 15, 90, true), mkMulti('b', 90, 15, false)],
          systemDefaultShareKey: null,
          systemDefaultMaskedLabel: null,
          parseError: null
        }
      ]
    }

    const res = evaluateSnapshotV2(baseEvalInput({ rawSnapshot: raw, config }))
    // B's 3p group is breached (15%), so provider-wide switch MUST reject B to prevent ping-pong!
    assert.equal(res.switchIntents.length, 0)
  })

  test('authoritative 2-round archiving archives absent accounts and resets allowSwitchIn on reappearance', () => {
    const config = createEmptyConfigV2('b1')
    const accGone = makeAccountKey('codex', { kind: 'host' }, 'gone')
    config.accounts[accGone] = {
      ...DEFAULT_ACCOUNT_POLICY_V2,
      protected: true,
      allowSwitchIn: true,
      confirmedWorkspaceCategory: 'personal'
    }

    // Round 1 authoritative absence -> streak=1, not yet archived
    const r1 = evaluateSnapshotV2(
      baseEvalInput({
        rawSnapshot: makeRawCodexSnapshot([makeCodexAccount('stay', { isActive: true })]),
        config,
        latchedProtectedGroups: new Set([makeGroupLatchKey(accGone, 'default')])
      })
    )
    assert.equal(r1.nextMissingAccountStreaks[accGone], 1)
    assert.equal(r1.nextConfigAccounts[accGone].archivedAt, null)

    // Non-authoritative error round -> must NOT increment streak or clear latch
    const rErr = evaluateSnapshotV2(
      baseEvalInput({
        cliOk: false,
        rawSnapshot: makeRawCodexSnapshot([], {
          observation: 'error',
          parseError: 'timeout',
          accountListAuthoritative: false
        }),
        config: { ...config, accounts: r1.nextConfigAccounts },
        missingAccountStreaks: r1.nextMissingAccountStreaks,
        latchedProtectedGroups: r1.nextLatchedProtectedGroups
      })
    )
    assert.equal(rErr.nextMissingAccountStreaks[accGone], 1)
    assert.equal(rErr.nextLatchedProtectedGroups.has(makeGroupLatchKey(accGone, 'default')), true)

    // Round 2 authoritative absence -> archived & latch cleared
    const r2 = evaluateSnapshotV2(
      baseEvalInput({
        rawSnapshot: makeRawCodexSnapshot([makeCodexAccount('stay', { isActive: true })]),
        config: { ...config, accounts: rErr.nextConfigAccounts },
        missingAccountStreaks: rErr.nextMissingAccountStreaks,
        latchedProtectedGroups: rErr.nextLatchedProtectedGroups
      })
    )
    assert.ok(r2.nextConfigAccounts[accGone].archivedAt !== null)
    assert.equal(r2.nextLatchedProtectedGroups.has(makeGroupLatchKey(accGone, 'default')), false)

    // Reappearance -> unarchived, protected kept, allowSwitchIn RESET to false
    const rBack = evaluateSnapshotV2(
      baseEvalInput({
        rawSnapshot: makeRawCodexSnapshot([
          makeCodexAccount('stay', { isActive: true }),
          makeCodexAccount('gone', { isActive: false })
        ]),
        config: { ...config, accounts: r2.nextConfigAccounts },
        missingAccountStreaks: r2.nextMissingAccountStreaks
      })
    )
    assert.equal(rBack.nextConfigAccounts[accGone].archivedAt, null)
    assert.equal(rBack.nextConfigAccounts[accGone].protected, true)
    assert.equal(rBack.nextConfigAccounts[accGone].allowSwitchIn, false)
  })

  test('offline-with-cache status bar never shows normal, spend ordering works, and <220KiB final fallback holds with 0 logs', () => {
    // 1. Offline with cached active accounts -> warning, never success
    const snap = makeSnapshot({ cliOk: false, cliError: 'runtime_unavailable' })
    const bar = computeStatusBarV2({
      config: snap.config,
      locale: 'zh-CN',
      now: NOW,
      cliOk: false,
      cliError: 'runtime_unavailable',
      runtimeRecoveryRequired: false,
      providers: snap.providers,
      attentionItems: []
    })
    assert.equal(bar.tone, 'warning')
    assert.match(bar.text, /离线/)

    // 2. lower_is_better spend ordering: warning <= protect <= reserve
    const spendRule = normalizeThresholdRule(
      { warning: 50, protect: 20, reserve: 10, unit: 'currency', currency: 'usd' },
      'lower_is_better'
    )
    assert.equal(spendRule.warning, 50)
    assert.equal(spendRule.protect, 50)
    assert.equal(spendRule.reserve, 50)
    assert.equal(spendRule.currency, 'USD')

    // 3. Discovery status helper exits disconnected after 2 consecutive authoritative empty rounds
    assert.equal(
      resolveDiscoveryStatus({
        observation: 'unconfigured',
        hasManagedAccounts: false,
        wasKnownActive: true,
        consecutiveAuthoritativeEmpty: 1
      }),
      'disconnected'
    )
    assert.equal(
      resolveDiscoveryStatus({
        observation: 'unconfigured',
        hasManagedAccounts: false,
        wasKnownActive: true,
        consecutiveAuthoritativeEmpty: 2
      }),
      'unconfigured'
    )

    // 4. Snapshot byte budget final fallback with 0 logs and massive account list -> strictly < 220 KiB
    const huge = makeSnapshot({ logs: [] })
    const baseAcc = huge.providers[0].accounts[0]
    const many = []
    for (let i = 0; i < 400; i++) {
      many.push({
        ...structuredClone(baseAcc),
        accountKey: `codex:host:bulk-${i}`,
        rawAccountId: `bulk-${i}`,
        isActive: i === 0,
        isSelected: i === 0,
        state: 'normal' as const,
        stateReason: 'x'.repeat(120)
      })
    }
    huge.providers[0].accounts = many
    assert.ok(Buffer.byteLength(JSON.stringify(huge), 'utf8') > MAX_SNAPSHOT_BYTES)
    const bounded = enforceSnapshotByteBudget(huge)
    assert.equal(bounded.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify(bounded), 'utf8') < MAX_SNAPSHOT_BYTES)
  })
})

describe('Switch and snapshot regressions', () => {
  test('rechecks a pending target before redirecting it, and respects the five-minute cooldown', () => {
    const a = makeCodexAccount('a', { isActive: true })
    const b = makeCodexAccount('b', { sessionRem: 2 })
    b.isSelected = true
    const c = makeCodexAccount('c')
    const raw = makeRawCodexSnapshot([a, b, c], { selectedAccountKey: b.accountKey })
    const config = createEmptyConfigV2('test')
    config.providers.codex = { ...DEFAULT_PROVIDER_POLICY, mode: 'auto_protect' }
    config.accounts[b.accountKey] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
    config.accounts[c.accountKey] = {
      ...DEFAULT_ACCOUNT_POLICY_V2,
      allowSwitchIn: true,
      confirmedWorkspaceCategory: 'personal'
    }
    const input = baseEvalInput({ config, rawSnapshot: raw })
    const result = evaluateSnapshotV2(input)
    assert.equal(result.switchIntents.length, 1)
    const intent = result.switchIntents[0]
    const pendingSelection = result.nextPendingSelectionsByScope[intent.scopeKey]
    assert.equal(pendingSelection.targetAccountKey, b.accountKey)
    const check = () =>
      reevaluateSwitchAtLastMile({
        ...input,
        intent,
        pendingSelection,
        fast: {
          activeAccountKey: a.accountKey,
          selectedAccountKey: b.accountKey,
          runtimeCertain: true,
          knownAccountKeys: [a.accountKey, b.accountKey, c.accountKey]
        },
        providerView: result.providers[0],
        rawProvider: raw.providers[0],
        scopeState: input.scopeStates[intent.scopeKey]
      })
    const redirected = check()
    assert.ok(redirected.ok)
    if (redirected.ok) {
      assert.equal(redirected.intent.fromAccountKey, b.accountKey)
      assert.equal(redirected.intent.toAccountKey, c.accountKey)
    }
    const scope = (input.scopeStates[intent.scopeKey] = {
      lastSwitchFromKey: c.accountKey,
      lastSwitchTargetKey: b.accountKey,
      lastSwitchAt: NOW - 299999,
      needsResync: false
    })
    assert.equal(check().ok, false)
    assert.equal(evaluateSnapshotV2(input).switchIntents.length, 0)
    scope.lastSwitchAt--
    assert.equal(check().ok, true)
    b.groups[0].metrics[0].value = 95
    assert.equal(check().ok, false)
    assert.equal(evaluateSnapshotV2(input).switchIntents.length, 0)
  })

  test('Codex attemptedAccount in grace displays cache without trusting it or suppressing real errors afterwards', () => {
    const a = makeCodexAccount('a', { isActive: true })
    const config = createEmptyConfigV2('test')
    config.accounts[a.accountKey] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
    const before = evaluateSnapshotV2(baseEvalInput({ config, rawSnapshot: makeRawCodexSnapshot([a]) }))
    const provider = codexAdapter.parseFullSnapshot(
      {
        codex: {
          activeAccountId: 'a',
          activeAccountIdsByRuntime: { host: 'a', wsl: {} },
          accounts: [{ id: 'a', email: 'a@example.com', managedHomeRuntime: 'host' }]
        },
        rateLimits: {
          codex: {
            status: 'unavailable',
            updatedAt: 0,
            usageMetadata: { attemptedAccount: { accountId: 'a' } }
          }
        }
      },
      NOW
    )
    assert.equal(provider.accounts[0].readingMatchesAccount, false)
    const input = baseEvalInput({
      config,
      rawSnapshot: { providers: [provider], fetchedAt: NOW, durationMs: 10 },
      previousProviders: before.providers,
      lastValidMetrics: before.nextLastValidMetrics,
      scopeStates: {
        'codex:host': {
          lastSwitchAt: NOW,
          lastSwitchTargetKey: a.accountKey,
          lastSwitchFromKey: null,
          needsResync: false
        }
      }
    })
    const during = evaluateSnapshotV2(input)
    const view = during.providers[0].accounts[0]
    assert.equal(view.inSwitchGrace, true)
    assert.equal(view.groups[0].metrics[0].value, 80)
    assert.equal(view.groups[0].metrics[0].quality, 'refreshing')
    assert.equal(view.state, 'normal')
    assert.equal(
      during.newLogs.some((l) => l.title === '额度数据异常'),
      false
    )
    assert.equal(during.nextLatchedProtectedGroups.size, 0)
    const latch = makeGroupLatchKey(a.accountKey, 'default')
    const locked = evaluateSnapshotV2({ ...input, latchedProtectedGroups: new Set([latch]) })
    assert.ok(locked.nextLatchedProtectedGroups.has(latch))
    const after = evaluateSnapshotV2({ ...input, now: NOW + 60_000 })
    assert.equal(after.providers[0].accounts[0].state, 'data_error')
  })

  test('Codex missing inactive readings cannot appear healthy or borrow system-default quota', () => {
    const config = createEmptyConfigV2('missing-read')
    const a = makeCodexAccount('a', { isActive: true })
    const b = makeCodexAccount('b')
    config.accounts[b.accountKey] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
    const before = evaluateSnapshotV2(
      baseEvalInput({ config, rawSnapshot: makeRawCodexSnapshot([a, b]) })
    )
    const quota = {
      status: 'ok',
      updatedAt: NOW,
      session: { usedPercent: 10 },
      weekly: { usedPercent: 10 },
      usageMetadata: { readingAccount: { accountId: 'a', runtime: 'host' } }
    }
    const provider = codexAdapter.parseFullSnapshot(
      {
        codex: {
          activeAccountId: 'a',
          activeAccountIdsByRuntime: { host: 'a', wsl: {} },
          accounts: ['a', 'b'].map((id) => ({
            id,
            email: id + '@example.com',
            managedHomeRuntime: 'host'
          }))
        },
        rateLimits: {
          codex: quota,
          inactiveCodexAccounts: [{ accountId: 'codex-system-default', rateLimits: quota }]
        }
      },
      NOW
    )
    const input = baseEvalInput({
      config,
      previousProviders: before.providers,
      lastValidMetrics: before.nextLastValidMetrics,
      rawSnapshot: { providers: [provider], fetchedAt: NOW, durationMs: 10 }
    })
    const result = evaluateSnapshotV2(input)
    const missing = result.providers[0].accounts[1]
    assert.equal(missing.readingMatchesAccount, false)
    assert.equal(missing.state, 'data_error')
    assert.deepEqual(
      missing.groups[0].metrics.map((m) => m.value),
      [null, null]
    )
    assert.ok(result.attentionItems.some((item) => item.accountKey === b.accountKey))
    assert.equal(result.nextLatchedProtectedGroups.size, 0)
    const grace = evaluateSnapshotV2({
      ...input,
      scopeStates: {
        'codex:host': {
          lastSwitchAt: NOW,
          lastSwitchTargetKey: b.accountKey,
          lastSwitchFromKey: a.accountKey,
          needsResync: false
        }
      }
    })
    const transient = grace.providers[0].accounts[1]
    assert.equal(transient.inSwitchGrace, true)
    assert.deepEqual(
      transient.groups[0].metrics.map((m) => m.quality),
      ['refreshing', 'refreshing']
    )
    assert.equal(grace.nextLatchedProtectedGroups.size, 0)
  })

  test('switching away from a breach keeps protection and labels the other account in the bar', () => {
    const old = makeCodexAccount('old', { sessionRem: 9 })
    const current = makeCodexAccount('current', { isActive: true, sessionRem: 60 })
    const config = createEmptyConfigV2()
    config.accounts[old.accountKey] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
    config.accounts[current.accountKey] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
    const input = baseEvalInput({ config, locale: 'en', rawSnapshot: makeRawCodexSnapshot([old, current]) })
    const result = evaluateSnapshotV2(input)
    assert.equal(result.nextLatchedProtectedGroups.has(makeGroupLatchKey(old.accountKey, 'default')), true)
    assert.equal(result.attentionItems[0].severity, 'danger')
    assert.equal(result.statusBar.tone, 'neutral')
    assert.equal(result.statusBar.text, 'QG · 1 alert (other account)')
    assert.match(result.statusBar.tooltip, /Other account.*old.*5h 9%/)
    assert.equal(evaluateSnapshotV2({ ...input, locale: 'zh-CN' }).statusBar.text, 'QG · 其他账号 1 项预警')

    current.groups[0].metrics[0].value = 33
    const mixed = evaluateSnapshotV2(input)
    assert.equal(mixed.attentionItems.length, 2)
    assert.equal(mixed.statusBar.text, 'QG · 1 alert')
    assert.equal(mixed.statusBar.tone, 'warning')
    assert.match(mixed.statusBar.tooltip, /current.*Other account.*old/)
    current.groups[0].metrics[0].value = 8
    assert.equal(evaluateSnapshotV2(input).statusBar.tone, 'danger')
  })

  test('pinned, selected, shared and unconfirmed accounts retain their alert severity', () => {
    const old = makeCodexAccount('old', { sessionRem: 9 })
    const current = makeCodexAccount('current', { isActive: true })
    const config = createEmptyConfigV2()
    config.accounts[old.accountKey] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
    const input = baseEvalInput({ config, rawSnapshot: makeRawCodexSnapshot([old, current]) })
    const { providers, attentionItems } = evaluateSnapshotV2(input)
    const bar = () => computeStatusBarV2({ ...input, providers, attentionItems })
    const p = providers[0]
    config.global.statusBarMode = 'pinned'
    config.global.pinnedTarget = { providerId: 'codex', accountKey: old.accountKey }
    assert.equal(bar().tone, 'danger')
    config.global.statusBarMode = 'auto'
    assert.equal(bar().tone, 'neutral')
    p.accounts[0].isSelected = true
    assert.equal(bar().tone, 'danger')
    p.accounts[0].isSelected = false
    p.accounts[0].quotaShareKey = current.quotaShareKey
    assert.equal(bar().tone, 'danger')
    p.accounts[0].quotaShareKey = null
    p.activeAccountKey = null
    assert.equal(bar().tone, 'danger')
  })

  test('a disconnected provider alerts once with or without managed accounts and respects hiding', () => {
    for (const accounts of [[], [makeCodexAccount('a')]]) {
      const input = baseEvalInput({
        rawSnapshot: makeRawCodexSnapshot(accounts, { observation: 'error' }),
        knownActiveProviders: new Set(['codex'])
      })
      const result = evaluateSnapshotV2(input)
      assert.deepEqual(
        result.attentionItems.map((i) => i.id),
        ['att:disconnected:codex']
      )
      assert.equal(result.statusBar.tone, 'warning')
      input.config.providers.codex = { ...DEFAULT_PROVIDER_POLICY, hidden: true }
      assert.equal(evaluateSnapshotV2(input).attentionItems.length, 0)
    }
  })

  test('large custom policy maps, nested policies and provider summaries stay below 220 KiB', () => {
    const snapshot = makeSnapshot({ logs: [] })
    const acc = snapshot.providers[0].accounts[0]
    for (let i = 0; i < 1800; i++) snapshot.config.accounts['codex:host:' + i] = acc.policy
    const check = () => {
      const compact = enforceSnapshotByteBudget(snapshot)
      assert.ok(Buffer.byteLength(JSON.stringify(compact), 'utf8') < MAX_SNAPSHOT_BYTES)
      assert.equal(compact.truncated, true)
      return compact
    }
    assert.equal(check().providers[0].accounts[0].accountKey, acc.accountKey)
    assert.ok(Object.keys(snapshot.config.accounts).length >= 1800)
    acc.policy = { ...acc.policy }
    acc.policy.groupThresholds = {
      default: Object.fromEntries(
        Array.from({ length: 3000 }, (_, i) => [
          '额度' + i,
          { unit: 'currency', currency: 'USD', warning: 1, protect: 2, reserve: 3 }
        ])
      )
    }
    assert.ok((check().omittedAccountCount ?? 0) > 0)
    snapshot.providers[0].observationReason = '离线'.repeat(100000)
    check()
  })
})

test('offline status fits host limits in both languages even with long CLI errors', () => {
  for (const locale of ['zh-CN', 'en'] as const) {
    const bar = computeStatusBarV2({
      locale, config: createEmptyConfigV2(), now: NOW, cliOk: false,
      cliError: '连接超时'.repeat(1000), runtimeRecoveryRequired: false,
      providers: [], attentionItems: []
    })
    assert.equal(bar.tone, 'danger')
    assert.ok(bar.text.length <= 64 && bar.tooltip.length <= 256)
    assert.ok(bar.text.includes(locale === 'en' ? 'Offline' : '离线'))
  }
})

test('unknown windows and mismatched currencies cannot inherit usable thresholds', () => {
  const config = createEmptyConfigV2()
  const metric = makeCodexAccount('a').groups[0].metrics[0]
  const unknown = { ...metric, windowClass: 'none' as const, windowMinutes: null }
  assert.equal(resolveMetricThreshold(unknown, 'main', DEFAULT_ACCOUNT_POLICY_V2, config).threshold, null)
  const policy = {
    ...DEFAULT_ACCOUNT_POLICY_V2,
    groupThresholds: {
      main: { spend: { warning: 10, protect: 20, reserve: 30, unit: 'currency' as const, currency: 'USD' } }
    }
  }
  for (const currency of [null, 'EUR', 'USD']) {
    const result = resolveMetricThreshold({
      ...metric, metricKey: 'spend', semantic: 'spend', direction: 'lower_is_better', unit: 'currency', currency
    }, 'main', policy, config)
    assert.equal(result.currencyMismatch, currency !== 'USD')
  }
})

test('discovery transitions distinguish first errors, lost subscriptions and confirmed removal', () => {
  for (const [observation, hasManagedAccounts, wasKnownActive, consecutiveAuthoritativeEmpty, expected] of [
    ['unconfigured', false, false, 0, 'unconfigured'],
    ['configured_no_quota', true, false, 0, 'configured_no_quota'],
    ['error', false, false, 0, 'configured_no_quota'],
    ['error', true, false, 0, 'disconnected'],
    ['ready', false, true, 0, 'active'],
    ['error', true, true, 0, 'disconnected'],
    ['configured_no_quota', false, true, 0, 'disconnected'],
    ['unconfigured', false, true, 1, 'disconnected'],
    ['unconfigured', true, true, 2, 'disconnected'],
    ['unconfigured', false, true, 2, 'unconfigured']
  ] as const) {
    assert.equal(resolveDiscoveryStatus({
      observation, hasManagedAccounts, wasKnownActive, consecutiveAuthoritativeEmpty
    }), expected)
  }
})

test('reclassifying a personal candidate revokes the persisted grant before selection', () => {
  const candidate = makeCodexAccount('target', { workspaceCategory: 'organization' })
  const config = createEmptyConfigV2()
  config.providers.codex = { ...DEFAULT_PROVIDER_POLICY, mode: 'auto_protect' }
  const source = makeCodexAccount('source', { isActive: true, sessionRem: 10 })
  config.accounts[source.accountKey] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
  config.accounts[candidate.accountKey] = {
    ...DEFAULT_ACCOUNT_POLICY_V2, allowSwitchIn: true,
    crossWorkspaceConfirmed: true, confirmedWorkspaceCategory: 'personal'
  }
  const result = evaluateSnapshotV2(baseEvalInput({
    config, rawSnapshot: makeRawCodexSnapshot([source, candidate])
  }))
  assert.equal(result.switchIntents.length, 0)
  assert.equal(result.configChanged, true)
  const policy = result.nextConfigAccounts[candidate.accountKey]
  assert.equal(policy.allowSwitchIn, false)
  assert.equal(policy.crossWorkspaceConfirmed, false)
  assert.equal(policy.confirmedWorkspaceCategory, null)
})
