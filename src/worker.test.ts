import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { OrcaCliClient, type CliRunner } from './cli'
import { createGuardWorker, type GuardWorkerController } from './worker'

const NOW = 1_800_000_000_000

function createMockCli(state: {
  activeAccountId: string
  friend1SessionUsed: number
  selectCalls: string[]
  selectShouldFail?: boolean
}): OrcaCliClient {
  const runner: CliRunner = async (args) => {
    if (args[0] === 'status') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            app: { running: true },
            runtime: { state: 'ready', reachable: true, appVersion: '1.4.324' }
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
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ ok: true, result: { agents: [] } })
      }
    }
    if (args[0] === 'account' && args[1] === 'select') {
      const target = args[args.indexOf('--account') + 1]
      state.selectCalls.push(target)
      if (state.selectShouldFail) {
        return {
          exitCode: 1,
          stderr: '',
          stdout: JSON.stringify({
            ok: false,
            error: { code: 'invalid_argument', message: 'not found' }
          })
        }
      }
      state.activeAccountId = target
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ ok: true, result: { activeAccountId: target } })
      }
    }
    if (args[0] === 'account' && args[1] === 'list' && args.includes('--agent')) {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            activeAccountId: state.activeAccountId,
            accounts: [
              { id: 'friend-1', email: 'alice@example.com' },
              { id: 'own-1', email: 'owner@example.com' }
            ],
            systemDefault: { email: 'owner@example.com' }
          }
        })
      }
    }
    // Full account list
    const isFriendActive = state.activeAccountId === 'friend-1'
    return {
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        ok: true,
        result: {
          codex: {
            activeAccountId: state.activeAccountId,
            accounts: [
              { id: 'friend-1', email: 'alice@example.com', workspaceLabel: 'Personal (Plus)' },
              { id: 'own-1', email: 'owner@example.com', workspaceLabel: 'Personal (Plus)' }
            ],
            systemDefault: { email: 'owner@example.com' }
          },
          rateLimits: {
            codex: {
              status: 'ok',
              updatedAt: NOW - 5_000,
              session: { usedPercent: isFriendActive ? state.friend1SessionUsed : 0, resetsAt: NOW + 3600_000 },
              weekly: { usedPercent: 5, resetsAt: NOW + 86400_000 },
              usageMetadata: { readingAccount: { accountId: state.activeAccountId } }
            },
            inactiveCodexAccounts: [
              {
                accountId: isFriendActive ? 'own-1' : 'friend-1',
                rateLimits: {
                  status: 'ok',
                  updatedAt: NOW - 5_000,
                  session: { usedPercent: isFriendActive ? 0 : state.friend1SessionUsed, resetsAt: NOW + 3600_000 },
                  weekly: { usedPercent: 5, resetsAt: NOW + 86400_000 }
                }
              }
            ]
          }
        }
      })
    }
  }
  return new OrcaCliClient(runner)
}

describe('Quota Guard worker', () => {
  test('auto-switches on threshold, blocks terminal codex launch, and corrects switch-back', async () => {
    const cliState = {
      activeAccountId: 'friend-1',
      friend1SessionUsed: 20,
      selectShouldFail: false,
      selectCalls: [] as string[]
    }
    let controller: GuardWorkerController | null = null
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'notifications:show', 'agent:read']
    })

    const worker = await mountWorker(
      {
        default: (orca) => {
          controller = createGuardWorker(orca, {
            cli: createMockCli(cliState),
            now: () => NOW,
            startTimers: false,
            autoInitialRefresh: false
          })
        },
        deactivate: async () => {
          controller?.dispose()
        }
      },
      { host }
    )

    // 1. Initial snapshot starts in monitor_only mode
    const initial = await worker.request('guard.getSnapshot')
    assert.equal(initial.config.mode, 'monitor_only')
    assert.equal(initial.accounts.length, 2)

    // 2. Configure fallback = own-1, protect friend-1, enable auto_protect
    await worker.request('guard.setFallbackAccount', { accountId: 'own-1' })
    await worker.request('guard.updateAccountPolicy', {
      accountId: 'friend-1',
      patch: { protected: true }
    })
    await worker.request('guard.setMode', { mode: 'auto_protect' })

    // 3. Drop friend-1 to 28% remaining (used=72% >= 70% threshold) -> auto-switch!
    cliState.friend1SessionUsed = 72
    const afterTrigger = await worker.request('guard.refresh')
    assert.deepEqual(cliState.selectCalls, ['own-1'])
    assert.equal(afterTrigger.activeAccountId, 'own-1')
    assert.ok(host.callsOf('notifications.show').length >= 1)
    assert.ok(host.callsOf('statusBar.update').length >= 1)

    // Fast check must still correct an external switch-back without a fallback.
    await worker.request('guard.setFallbackAccount', { accountId: null })
    cliState.activeAccountId = 'friend-1'
    await controller!.runFastCheck()
    assert.deepEqual(cliState.selectCalls, ['own-1', 'own-1'])

    // 5. Simulate hook when active account is still protected friend-1 (e.g. if switch failed)
    cliState.selectShouldFail = true
    cliState.activeAccountId = 'friend-1'
    await worker.request('guard.refresh')
    const hookResult = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: 'ws-1',
      workspaceKind: 'worktree',
      command: 'codex',
      env: {}
    })
    assert.equal(hookResult.kind, 'deny')

    // Non-codex agent is never blocked
    const claudeHook = await worker.hooks.fire('agent.launch.before', {
      agent: 'claude',
      workspaceId: 'ws-1',
      workspaceKind: 'worktree',
      command: 'claude',
      env: {}
    })
    assert.equal(claudeHook.kind, 'continue')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })
})
