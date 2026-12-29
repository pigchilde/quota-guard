import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { OrcaCliClient, type CliRunner } from './cli'
import { createGuardWorker, type GuardWorkerController } from './worker'
import {
  createEmptyConfigV2,
  createEmptyRuntimeV2,
  DEFAULT_ACCOUNT_POLICY_V2,
  DEFAULT_PROVIDER_POLICY,
  makeAccountKey,
  type GuardSnapshotV2
} from './types'
import { CONFIG_V1_KEY, CONFIG_V2_KEY, RUNTIME_V2_KEY, RUNTIME_V2_BAK_KEY } from './storage'

const NOW = 1_800_000_000_000

interface MockCliState {
  activeAccountId: string
  accounts: Array<{
    id: string
    email: string
    runtime?: 'host' | 'wsl'
    wslDistro?: string | null
    workspaceLabel?: string | null
    sessionUsed: number
    weeklyUsed?: number
  }>
  fastKnownIds?: string[]
  fastActiveId?: string
  selectCalls: Array<{ agent: string; account: string }>
  onBeforeFastCheck?: () => Promise<void>
  selectFail?: boolean
  postSelectMismatch?: boolean
  antigravitySelectedId?: string
  antigravityActiveId?: string
}

function createMockCli(state: MockCliState): OrcaCliClient {
  const runner: CliRunner = async (args) => {
    if (args[0] === 'status') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            app: { running: true },
            runtime: { state: 'ready', reachable: true, appVersion: '1.4.326' }
          }
        })
      }
    }
    if (args[0] === 'environment') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ ok: true, result: { environments: [] } })
      }
    }
    if (args[0] === 'agent') {
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { agents: [] } }) }
    }
    if (args[0] === 'account' && args[1] === 'select') {
      const agent = args[args.indexOf('--agent') + 1]
      const target = args[args.indexOf('--account') + 1]
      state.selectCalls.push({ agent, account: target })
      if (state.selectFail) {
        return {
          exitCode: 1,
          stderr: '',
          stdout: JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: 'failed' } })
        }
      }
      if (agent === 'antigravity') {
        // Antigravity updates selectedAccountId while activeAccountId remains old until next launch
        state.antigravitySelectedId = target
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ ok: true, result: { selectedAccountId: target } })
        }
      }
      if (!state.postSelectMismatch) {
        state.activeAccountId = target
        state.fastActiveId = target
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ ok: true, result: { activeAccountId: target } })
      }
    }
    if (args[0] === 'account' && args[1] === 'list' && args.includes('--agent')) {
      const agent = args[args.indexOf('--agent') + 1]
      if (state.onBeforeFastCheck) {
        const hook = state.onBeforeFastCheck
        state.onBeforeFastCheck = undefined
        await hook()
      }
      if (agent === 'antigravity') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              activeAccountId: state.antigravityActiveId ?? 'agy-1',
              selectedAccountId: state.antigravitySelectedId ?? 'agy-1',
              accounts: [
                { id: 'agy-1', email: 'a1@gmail.com', authMethod: 'consumer' },
                { id: 'agy-2', email: 'a2@gmail.com', authMethod: 'consumer' }
              ]
            }
          })
        }
      }
      const fastIds = state.fastKnownIds ?? state.accounts.map((a) => a.id)
      const fastAccounts = state.accounts
        .filter((a) => fastIds.includes(a.id))
        .map((a) => ({
          id: a.id,
          email: a.email,
          managedHomeRuntime: a.runtime ?? 'host',
          wslDistro: a.wslDistro ?? null,
          workspaceLabel: a.workspaceLabel ?? 'Personal (Plus)'
        }))
      const hostActive = state.fastActiveId ?? state.activeAccountId
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            activeAccountId: hostActive,
            activeAccountIdsByRuntime: { host: hostActive, wsl: {} },
            accounts: fastAccounts
          }
        })
      }
    }

    // Full account list
    const activeAcc = state.accounts.find((a) => a.id === state.activeAccountId)
    const inactive = state.accounts
      .filter((a) => a.id !== state.activeAccountId)
      .map((a) => ({
        accountId: a.id,
        rateLimits: {
          status: 'ok',
          updatedAt: NOW - 5_000,
          session: { usedPercent: a.sessionUsed, windowMinutes: 300, resetsAt: NOW + 3600_000 },
          weekly: { usedPercent: a.weeklyUsed ?? 5, windowMinutes: 10080, resetsAt: NOW + 86400_000 },
          usageMetadata: { readingAccount: { accountId: a.id, runtime: a.runtime ?? 'host' } }
        }
      }))

    return {
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        ok: true,
        result: {
          codex: {
            activeAccountId: state.activeAccountId,
            activeAccountIdsByRuntime: { host: state.activeAccountId, wsl: {} },
            accounts: state.accounts.map((a) => ({
              id: a.id,
              email: a.email,
              managedHomeRuntime: a.runtime ?? 'host',
              wslDistro: a.wslDistro ?? null,
              providerAccountId: `p-${a.id}`,
              workspaceAccountId: `w-${a.id}`,
              workspaceLabel: a.workspaceLabel ?? 'Personal (Plus)'
            }))
          },
          antigravity: {
            activeAccountId: state.antigravityActiveId ?? 'agy-1',
            selectedAccountId: state.antigravitySelectedId ?? 'agy-1',
            accounts: [
              { id: 'agy-1', email: 'a1@gmail.com', authMethod: 'consumer' },
              { id: 'agy-2', email: 'a2@gmail.com', authMethod: 'consumer' }
            ]
          },
          rateLimits: {
            codex: activeAcc
              ? {
                  status: 'ok',
                  updatedAt: NOW - 5_000,
                  session: {
                    usedPercent: activeAcc.sessionUsed,
                    windowMinutes: 300,
                    resetsAt: NOW + 3600_000
                  },
                  weekly: {
                    usedPercent: activeAcc.weeklyUsed ?? 5,
                    windowMinutes: 10080,
                    resetsAt: NOW + 86400_000
                  },
                  usageMetadata: {
                    readingAccount: { accountId: activeAcc.id, runtime: activeAcc.runtime ?? 'host' }
                  }
                }
              : null,
            inactiveCodexAccounts: inactive
          }
        }
      })
    }
  }
  return new OrcaCliClient(runner)
}

describe('Quota Guard 2.0 Worker', () => {
  test('auto-switches on threshold, blocks terminal launch, enforces RPC security, and prevents switch-back', async () => {
    const state: MockCliState = {
      activeAccountId: 'a',
      accounts: [
        { id: 'a', email: 'alice@example.com', sessionUsed: 10 },
        { id: 'b', email: 'bob@example.com', sessionUsed: 10 },
        { id: 'wsl-1', email: 'wsl@example.com', runtime: 'wsl', wslDistro: 'Ubuntu', sessionUsed: 0 },
        { id: 'org-1', email: 'corp@acme.com', workspaceLabel: 'Acme Enterprise', sessionUsed: 0 }
      ],
      selectCalls: []
    }

    const host = mockHost()
    let ctrl!: GuardWorkerController
    const worker = await mountWorker(
      {
        default(orca) {
          ctrl = createGuardWorker(orca, {
            cli: createMockCli(state),
            now: () => NOW,
            startTimers: false,
            autoInitialRefresh: false
          })
        }
      },
      { host }
    )

    try {
      await ctrl.refreshFull(true)
      const keyA = makeAccountKey('codex', { kind: 'host' }, 'a')
      const keyB = makeAccountKey('codex', { kind: 'host' }, 'b')
      const keyOrg = makeAccountKey('codex', { kind: 'host' }, 'org-1')
      const keyWsl = makeAccountKey('codex', { kind: 'wsl', distro: 'Ubuntu' }, 'wsl-1')

      // RPC security: archivedAt & unconfirmed org allowSwitchIn must be rejected/stripped
      const orgSnap = await worker.request('guard.setAccountPolicy', {
        accountKey: keyOrg,
        patch: { allowSwitchIn: true, archivedAt: 12345 } as any
      })
      assert.equal(orgSnap.config.accounts[keyOrg].allowSwitchIn, false)
      assert.equal(orgSnap.config.accounts[keyOrg].archivedAt, null)

      // RPC security: manual switch rejects WSL account
      const wslSwitch = await worker.request('guard.switchAccountNow', {
        providerId: 'codex',
        targetAccountKey: keyWsl
      })
      assert.equal(wslSwitch.ok, false)

      // Enable protection on A, allowSwitchIn on B, auto_protect on Codex
      await worker.request('guard.setAccountPolicy', { accountKey: keyA, patch: { protected: true } })
      await worker.request('guard.setAccountPolicy', {
        accountKey: keyB,
        patch: { allowSwitchIn: true }
      })
      await worker.request('guard.setProviderPolicy', {
        providerId: 'codex',
        patch: { mode: 'auto_protect' }
      })

      // A hits 72% used (28% left <= 30%) -> auto switches to B
      state.accounts[0].sessionUsed = 72
      await ctrl.refreshFull(false)
      assert.equal(state.selectCalls.length, 1)
      assert.equal(state.selectCalls[0].account, 'b')

      // Manually switch back to A with no switch-in candidate so A stays active & latched in auto_protect
      state.activeAccountId = 'a'
      state.fastActiveId = 'a'
      await worker.request('guard.setAccountPolicy', {
        accountKey: keyB,
        patch: { allowSwitchIn: false }
      })
      await ctrl.refreshFull(false)

      const hookHost = await worker.hooks.fire('agent.launch.before', {
        agent: 'codex',
        workspaceId: 'w1',
        workspaceKind: 'worktree',
        command: 'codex',
        env: {}
      })
      assert.equal(hookHost.kind, 'deny')

      const hookWsl = await worker.hooks.fire('agent.launch.before', {
        agent: 'codex',
        workspaceId: 'w1',
        workspaceKind: 'worktree',
        command: 'wsl codex',
        env: { WSL_DISTRO_NAME: 'Ubuntu' }
      })
      assert.equal(hookWsl.kind, 'continue')

      // Re-allow B and verify fastCheck anti-switch-back switches away from latched A
      await worker.request('guard.setAccountPolicy', {
        accountKey: keyB,
        patch: { allowSwitchIn: true }
      })
      assert.equal(state.selectCalls.length, 2)
      assert.equal(state.selectCalls[1].account, 'b')

      // Manual switch on Antigravity produces selected_pending_launch and persists it
      const agySwitch = await worker.request('guard.switchAccountNow', {
        providerId: 'antigravity',
        targetAccountKey: makeAccountKey('antigravity', { kind: 'host' }, 'agy-2')
      })
      assert.equal(agySwitch.ok, true)
      assert.equal(agySwitch.verifyState, 'selected_pending_launch')
      assert.equal(
        agySwitch.snapshot.providers.find((p) => p.providerId === 'antigravity')?.pendingSelection
          ?.targetAccountKey,
        'antigravity:host:agy-2'
      )
    } finally {
      ctrl?.dispose()
      await worker.deactivate()
    }
  })

  test('Rev 3 P1-01: suspended fastCheck catches disappeared target, raised threshold on B, and recovered/paused source A', async () => {
    const keyA = makeAccountKey('codex', { kind: 'host' }, 'a')
    const keyB = makeAccountKey('codex', { kind: 'host' }, 'b')

    async function runRaceCase(
      mutateDuringFastCheck: (
        worker: Awaited<ReturnType<typeof mountWorker>>,
        state: MockCliState
      ) => Promise<void>
    ) {
      const state: MockCliState = {
        activeAccountId: 'a',
        accounts: [
          { id: 'a', email: 'alice@example.com', sessionUsed: 10 },
          { id: 'b', email: 'bob@example.com', sessionUsed: 60 } // 40% remaining (above 35% warn)
        ],
        selectCalls: []
      }
      const host = mockHost()
      let ctrl!: GuardWorkerController
      const worker = await mountWorker(
        {
          default(orca) {
            ctrl = createGuardWorker(orca, {
              cli: createMockCli(state),
              now: () => NOW,
              startTimers: false,
              autoInitialRefresh: false
            })
          }
        },
        { host }
      )
      try {
        await ctrl.refreshFull(true)
        await worker.request('guard.setAccountPolicy', { accountKey: keyA, patch: { protected: true } })
        await worker.request('guard.setAccountPolicy', {
          accountKey: keyB,
          patch: { allowSwitchIn: true }
        })
        await worker.request('guard.setProviderPolicy', {
          providerId: 'codex',
          patch: { mode: 'auto_protect' }
        })

        // Trigger breach on A, and inject mutation while pre-switch fastCheck is suspended
        state.accounts[0].sessionUsed = 75
        state.onBeforeFastCheck = async () => {
          await mutateDuringFastCheck(worker, state)
        }
        await ctrl.refreshFull(false)
        return state.selectCalls
      } finally {
        ctrl?.dispose()
        await worker.deactivate()
      }
    }

    // Case 1: B disappears from fastCheck knownAccountKeys while old snapshot still has B -> MUST NOT select B
    const calls1 = await runRaceCase(async (_worker, state) => {
      state.fastKnownIds = ['a']
    })
    assert.equal(calls1.length, 0)

    // Case 2: B's warning threshold raised from 35% to 50% (while B is at 40%) -> MUST reject B
    const calls2 = await runRaceCase(async (worker) => {
      await worker.request('guard.setAccountPolicy', {
        accountKey: keyB,
        patch: {
          groupThresholds: {
            default: {
              session: { warning: 50, protect: 30, reserve: 10, unit: '%' }
            }
          }
        }
      })
    })
    assert.equal(calls2.length, 0)

    // Case 3: A paused/unprotected during fastCheck -> MUST cancel switch
    const calls3 = await runRaceCase(async (worker) => {
      await worker.request('guard.setAccountPolicy', {
        accountKey: keyA,
        patch: { protected: false }
      })
    })
    assert.equal(calls3.length, 0)

    // Case 4: Provider switched to monitor_only during fastCheck -> MUST cancel switch
    const calls4 = await runRaceCase(async (worker) => {
      await worker.request('guard.setProviderPolicy', {
        providerId: 'codex',
        patch: { mode: 'monitor_only' }
      })
    })
    assert.equal(calls4.length, 0)
  })

  test('Rev 3 P1-01 & P2-03: source changing from A to latched B re-evaluates on B, and Antigravity pending selection survives restart', async () => {
    const keyA = makeAccountKey('codex', { kind: 'host' }, 'a')
    const keyB = makeAccountKey('codex', { kind: 'host' }, 'b')
    const keyC = makeAccountKey('codex', { kind: 'host' }, 'c')

    const state: MockCliState = {
      activeAccountId: 'a',
      accounts: [
        { id: 'a', email: 'alice@example.com', sessionUsed: 80 },
        { id: 'b', email: 'bob@example.com', sessionUsed: 80 }, // also breached & protected!
        { id: 'c', email: 'carol@example.com', sessionUsed: 10 }
      ],
      selectCalls: [],
      antigravityActiveId: 'agy-1',
      antigravitySelectedId: 'agy-2' // already pending launch across restart
    }

    const host = mockHost()
    let ctrl!: GuardWorkerController
    const worker = await mountWorker(
      {
        default(orca) {
          ctrl = createGuardWorker(orca, {
            cli: createMockCli(state),
            now: () => NOW,
            startTimers: false,
            autoInitialRefresh: false
          })
        }
      },
      { host }
    )

    try {
      const firstSnap = await ctrl.refreshFull(true)
      // Restart rebuilds pendingSelection from live activeAccountId !== selectedAccountId
      assert.equal(
        firstSnap.providers.find((p) => p.providerId === 'antigravity')?.pendingSelection
          ?.targetAccountKey,
        'antigravity:host:agy-2'
      )

      await worker.request('guard.setAccountPolicy', { accountKey: keyA, patch: { protected: true } })
      await worker.request('guard.setAccountPolicy', { accountKey: keyB, patch: { protected: true } })
      await worker.request('guard.setAccountPolicy', {
        accountKey: keyC,
        patch: { allowSwitchIn: true }
      })
      // Refresh once so both A and B are latched
      await ctrl.refreshFull(false)

      // Now enable auto_protect; during fastCheck user manually switches source from A -> B (also latched!)
      state.onBeforeFastCheck = async () => {
        state.fastActiveId = 'b'
      }
      await worker.request('guard.setProviderPolicy', {
        providerId: 'codex',
        patch: { mode: 'auto_protect' }
      })
      // Re-evaluates on B and switches away to C (preserving anti-switch-back!)
      assert.equal(state.selectCalls.length, 1)
      assert.equal(state.selectCalls[0].account, 'c')
    } finally {
      ctrl?.dispose()
      await worker.deactivate()
    }
  })
})

async function startFixture(
  storage: Record<string, unknown> = {},
  options: {
    timers?: boolean
    configure?: (cli: OrcaCliClient) => void
    failRuntimeWrite?: () => boolean
  } = {}
) {
  const host = mockHost({ storage: storage as any, settings: { language: 'en' } })
  const state: MockCliState = {
    activeAccountId: 'a',
    accounts: [
      { id: 'a', email: 'a@example.com', sessionUsed: 92 },
      { id: 'b', email: 'b@example.com', sessionUsed: 10 }
    ],
    selectCalls: []
  }
  const cli = createMockCli(state)
  options.configure?.(cli)
  let controller!: GuardWorkerController
  const worker = await mountWorker(
    {
      default(orca) {
        const api = options.failRuntimeWrite
          ? {
              ...orca,
              storage: {
                ...orca.storage,
                set: async (...args: Parameters<typeof orca.storage.set>) => {
                  if (args[0] === RUNTIME_V2_KEY && options.failRuntimeWrite?.())
                    throw new Error('write failed')
                  await orca.storage.set(...args)
                }
              }
            }
          : orca
        controller = createGuardWorker(api, {
          cli,
          now: () => NOW,
          startTimers: options.timers ?? false,
          autoInitialRefresh: false
        })
      }
    },
    { host }
  )
  return {
    worker,
    controller,
    state,
    host,
    async close() {
      controller.dispose()
      await worker.deactivate()
    }
  }
}

describe('Worker recovery and policy regressions', () => {
  const a = 'codex:host:a'
  const b = 'codex:host:b'
  function configured() {
    const config = createEmptyConfigV2('test')
    config.global.locale = 'en'
    config.providers.codex = { ...DEFAULT_PROVIDER_POLICY, mode: 'auto_protect' }
    config.accounts[a] = { ...DEFAULT_ACCOUNT_POLICY_V2, protected: true }
    config.accounts[b] = {
      ...DEFAULT_ACCOUNT_POLICY_V2,
      allowSwitchIn: true,
      confirmedWorkspaceCategory: 'personal'
    }
    return config
  }

  test('repeated refresh and restart preserve recovery lock and backup until confirmed', async () => {
    const backup = createEmptyRuntimeV2('test')
    backup.latchedProtectedGroups = [a + '#default']
    let stored: Record<string, unknown> = {
      [CONFIG_V2_KEY]: configured(),
      [RUNTIME_V2_KEY]: 'corrupted',
      [RUNTIME_V2_BAK_KEY]: backup
    }
    for (let boot = 0; boot < 2; boot++) {
      const f = await startFixture(stored)
      try {
        const snap = await f.controller.refreshFull()
        assert.equal(snap.runtimeRecoveryRequired, true)
        assert.match(snap.runtimeRecoveryNotice ?? '', /backup/)
        const chinese = await f.worker.request('guard.setGlobalPolicy', { locale: 'zh-CN' })
        assert.match(chinese.runtimeRecoveryNotice ?? '', /备份/)
        await f.worker.request('guard.setGlobalPolicy', { locale: 'en' })
        await f.worker.request('guard.clearLogs')
        await f.controller.refreshFull()
        assert.equal(f.state.selectCalls.length, 0)
        assert.equal(f.host.data().storage[RUNTIME_V2_KEY], 'corrupted')
        assert.deepEqual(f.host.data().storage[RUNTIME_V2_BAK_KEY], backup)
        if (boot === 1) {
          const restored = await f.worker.request('guard.acknowledgeRuntimeRecovery')
          assert.equal(restored.runtimeRecoveryRequired, false)
          assert.equal(f.state.selectCalls[0].account, 'b')
          assert.ok(restored.logs.some((l) => l.title === 'Recovery confirmed'))
        }
        stored = f.host.data().storage
      } finally {
        await f.close()
      }
    }
    const f = await startFixture(stored)
    try {
      assert.equal((await f.controller.refreshFull()).runtimeRecoveryRequired, false)
    } finally {
      await f.close()
    }
  })

  test('failed recovery writes keep protection locked and permit retry', async () => {
    let fail = true
    const f = await startFixture({ [CONFIG_V2_KEY]: configured() }, { failRuntimeWrite: () => fail })
    try {
      await f.controller.refreshFull()
      await assert.rejects(f.worker.request('guard.acknowledgeRuntimeRecovery'), /write failed/)
      assert.equal((await f.controller.refreshFull()).runtimeRecoveryRequired, true)
      assert.equal(f.state.selectCalls.length, 0)
      fail = false
      const recovered = await f.worker.request('guard.acknowledgeRuntimeRecovery')
      assert.equal(recovered.runtimeRecoveryRequired, false)
      assert.equal(f.state.selectCalls.length, 1)
    } finally {
      await f.close()
    }
  })

  test('bad config keeps both v2 records untouched until explicit rebuild, never replays v1', async () => {
    const stored = {
      [CONFIG_V2_KEY]: 'invalid',
      [CONFIG_V1_KEY]: { mode: 'auto_protect' },
      [RUNTIME_V2_KEY]: createEmptyRuntimeV2('old')
    }
    const f = await startFixture(stored)
    try {
      const snap = await f.controller.refreshFull()
      assert.equal(snap.configRecoveryRequired, true)
      assert.equal(snap.runtimeRecoveryRequired, true)
      await f.worker.request('guard.setGlobalPolicy', { locale: 'en' })
      assert.deepEqual(f.host.data().storage, stored)
      const rebuilt = await f.worker.request('guard.acknowledgeRuntimeRecovery')
      assert.equal(rebuilt.runtimeRecoveryRequired, false)
      assert.deepEqual(rebuilt.config.providers, {})
      assert.equal(f.state.selectCalls.length, 0)
      const next = await startFixture(f.host.data().storage)
      try {
        assert.equal((await next.controller.refreshFull()).runtimeRecoveryRequired, false)
      } finally {
        await next.close()
      }
    } finally {
      await f.close()
    }
  })

  test('offline edits preserve grants and spend order, reject new grants and sanitize pinned targets', async () => {
    const f = await startFixture({
      [CONFIG_V2_KEY]: configured(),
      [RUNTIME_V2_KEY]: createEmptyRuntimeV2('test')
    })
    try {
      const spend = {
        warning: 20,
        protect: 40,
        reserve: 60,
        unit: 'currency' as const,
        currency: 'USD'
      }
      const edited = await f.worker.request('guard.setAccountPolicy', {
        accountKey: b,
        patch: { protected: true, groupThresholds: { default: { api_spend: spend } } }
      })
      assert.equal(edited.config.accounts[b].allowSwitchIn, true)
      assert.equal(edited.config.accounts[b].confirmedWorkspaceCategory, 'personal')
      assert.deepEqual(edited.config.accounts[b].groupThresholds.default.api_spend, spend)
      const denied = await f.worker.request('guard.setAccountPolicy', {
        accountKey: a,
        patch: { allowSwitchIn: true, crossWorkspaceConfirmed: true }
      })
      assert.equal(denied.config.accounts[a].allowSwitchIn, false)
      const bad = await f.worker.request('guard.setGlobalPolicy', {
        pinnedTarget: { providerId: 42 } as any
      })
      assert.equal(bad.config.global.pinnedTarget, null)
      const valid = await f.worker.request('guard.setGlobalPolicy', {
        pinnedTarget: { providerId: 'codex', accountKey: b, metricKey: [], extra: 1 } as any
      })
      assert.deepEqual(valid.config.global.pinnedTarget, {
        providerId: 'codex',
        accountKey: b,
        metricKey: null,
        groupId: null
      })
    } finally {
      await f.close()
    }
  })

  test('offline cross-workspace revocation clears non-personal grants only', async () => {
    for (const category of ['personal', 'organization', 'unknown'] as const) {
      const config = configured()
      config.accounts[b].crossWorkspaceConfirmed = true
      config.accounts[b].confirmedWorkspaceCategory = category
      const f = await startFixture({
        [CONFIG_V2_KEY]: config,
        [RUNTIME_V2_KEY]: createEmptyRuntimeV2('test')
      })
      try {
        const edited = await f.worker.request('guard.setAccountPolicy', {
          accountKey: b,
          patch: { crossWorkspaceConfirmed: false }
        })
        const policy = edited.config.accounts[b]
        assert.equal(policy.crossWorkspaceConfirmed, false)
        assert.equal(policy.allowSwitchIn, category === 'personal')
        assert.equal(policy.confirmedWorkspaceCategory, category === 'personal' ? 'personal' : null)
        assert.deepEqual((f.host.data().storage[CONFIG_V2_KEY] as typeof config).accounts[b], policy)
      } finally {
        await f.close()
      }
    }
  })

  test('dismissal waits for an overlapping evaluation and preserves unrelated protection', async () => {
    const config = configured()
    config.providers.codex!.mode = 'monitor_only'
    const runtime = createEmptyRuntimeV2('test')
    runtime.knownActiveProviders = ['zcode']
    let enter!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      enter = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const f = await startFixture(
      { [CONFIG_V2_KEY]: config, [RUNTIME_V2_KEY]: runtime },
      {
        configure(cli) {
          cli.fetchWorkingAgents = async () => {
            enter()
            await gate
            return []
          }
        }
      }
    )
    try {
      const refreshing = f.controller.refreshFull()
      await Promise.race([started, refreshing.then(() => assert.fail('evaluation did not pause'))])
      const dismissal = f.worker.request('guard.dismissDisconnectedProvider', { providerId: 'zcode' })
      const evaluating = await f.worker.request('guard.getSnapshot')
      assert.ok(evaluating.attentionItems.some((i) => i.providerId === 'zcode'))
      release()
      const [, dismissed] = await Promise.all([refreshing, dismissal])
      assert.equal(
        dismissed.attentionItems.some((i) => i.providerId === 'zcode'),
        false
      )
      assert.ok(dismissed.attentionItems.some((i) => i.accountKey === a))
      const stored = f.host.data().storage
      assert.deepEqual(stored[RUNTIME_V2_KEY], stored[RUNTIME_V2_BAK_KEY])
      const persisted = stored[RUNTIME_V2_KEY] as typeof runtime
      assert.equal(persisted.knownActiveProviders.includes('zcode'), false)
      assert.deepEqual(persisted.latchedProtectedGroups, [a + '#default'])
    } finally {
      release()
      await f.close()
    }
  })

  test('dismissing a disconnected provider removes its alert and refreshes status immediately', async () => {
    const f = await startFixture()
    try {
      await f.controller.refreshFull()
      f.state.accounts = []
      const disconnected = await f.controller.refreshFull()
      assert.ok(disconnected.attentionItems.some((i) => i.id === 'att:disconnected:codex'))
      const dismissed = await f.worker.request('guard.dismissDisconnectedProvider', {
        providerId: 'codex'
      })
      assert.equal(
        dismissed.attentionItems.some((i) => i.providerId === 'codex'),
        false
      )
      assert.equal(
        dismissed.providers.some((p) => p.providerId === 'codex'),
        false
      )
      const bar = f.host.callsOf('statusBar.update').at(-1) as { tooltip: string }
      assert.equal(bar.tooltip.includes('Codex'), false)
    } finally {
      await f.close()
    }
  })

  test('parallel policy changes serialize evaluations and retain the latest persisted latch', async () => {
    let concurrent = 0
    let peak = 0
    const f = await startFixture(
      {},
      {
        configure(cli) {
          cli.fetchWorkingAgents = async () => {
            peak = Math.max(peak, ++concurrent)
            await new Promise((resolve) => setTimeout(resolve, 10))
            concurrent--
            return []
          }
        }
      }
    )
    try {
      await f.controller.refreshFull()
      await Promise.all(
        [true, false, true].map((protectedFlag) =>
          f.worker.request('guard.setAccountPolicy', {
            accountKey: a,
            patch: { protected: protectedFlag }
          })
        )
      )
      assert.equal(peak, 1)
      const data = f.host.data().storage
      assert.deepEqual(data[RUNTIME_V2_KEY], data[RUNTIME_V2_BAK_KEY])
      assert.deepEqual((data[RUNTIME_V2_KEY] as any).latchedProtectedGroups, [a + '#default'])
      assert.equal((data[CONFIG_V2_KEY] as any).accounts[a].protected, true)
    } finally {
      await f.close()
    }
  })

  test('policy reevaluation cannot count one missing list twice or hide a disconnected provider', async () => {
    const config = configured()
    const f = await startFixture({
      [CONFIG_V2_KEY]: config,
      [RUNTIME_V2_KEY]: createEmptyRuntimeV2('test')
    })
    try {
      f.state.accounts[0].sessionUsed = 10
      await f.controller.refreshFull()
      f.state.accounts = []
      await f.controller.refreshFull()
      await f.worker.request('guard.setProviderPolicy', {
        providerId: 'codex',
        patch: { hidden: true }
      })
      const shown = await f.worker.request('guard.setProviderPolicy', {
        providerId: 'codex',
        patch: { hidden: false }
      })
      assert.equal(shown.config.accounts[b].archivedAt, null)
      assert.ok(shown.attentionItems.some((i) => i.id === 'att:disconnected:codex'))
      const second = await f.controller.refreshFull()
      assert.equal(second.config.accounts[b].archivedAt, NOW)
    } finally {
      await f.close()
    }
  })

  test('English mode covers policy logs, command feedback, hook denial and notifications', async () => {
    const config = configured()
    config.accounts[b].allowSwitchIn = false
    const f = await startFixture({
      [CONFIG_V2_KEY]: config,
      [RUNTIME_V2_KEY]: createEmptyRuntimeV2('test')
    })
    try {
      await f.controller.refreshFull()
      const hook = await f.worker.hooks.fire('agent.launch.before', {
        agent: 'codex',
        workspaceId: 'w1',
        workspaceKind: 'worktree',
        command: 'codex',
        env: {}
      })
      assert.equal(hook.kind, 'deny')
      if (hook.kind === 'deny') assert.match(hook.reason, /Switch accounts/)
      const result = await f.worker.command('quota-guard.refresh')
      assert.match(String(result), /refreshed/)
      const snap = await f.worker.request('guard.setProviderPause', {
        providerId: 'codex',
        preset: '30m'
      })
      assert.equal(snap.logs[0].title, 'Provider monitoring paused')
      const messages = f.host.callsOf('notifications.show')
      assert.ok(messages.length > 0)
      assert.equal(/[一-鿿]/.test(JSON.stringify(messages)), false)
    } finally {
      await f.close()
    }
  })

  test('manual switch reports English feedback and schedules a fresh reading before the next poll', async () => {
    const f = await startFixture({}, { timers: true })
    try {
      await f.controller.refreshFull()
      await f.worker.request('guard.setGlobalPolicy', { locale: 'en' })
      const switched = await f.worker.request('guard.switchAccountNow', {
        providerId: 'codex',
        targetAccountKey: b
      })
      assert.equal(switched.ok, true)
      assert.match(switched.message, /Switched to/)
      f.state.accounts[1].sessionUsed = 21
      const postCount = f.worker.posts.length
      const deadline = Date.now() + 7000
      while (f.worker.posts.length === postCount && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const snap = f.worker.posts.at(-1)?.payload as GuardSnapshotV2
      const account = snap.providers
        .find((p) => p.providerId === 'codex')
        ?.accounts.find((x) => x.accountKey === b)
      assert.equal(account?.groups[0].metrics[0].value, 79)
    } finally {
      await f.close()
    }
  })
})
