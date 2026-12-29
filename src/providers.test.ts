import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { resolveLocale } from './i18n'
import { OrcaCliClient, resolveOrcaCliPath } from './cli'
import { antigravityAdapter } from './providers/antigravity'
import { codexAdapter } from './providers/codex'
import { createDefaultRegistry } from './providers/registry'
import { zcodeAdapter } from './providers/zcode'
import { sanitizeErrorText } from './types'

const NOW = 1_800_000_000_000

describe('Cross-platform CLI resolution & sanitization', () => {
  test('resolves CLI safely across darwin, win32, and linux without bare orca on linux', () => {
    assert.equal(
      resolveOrcaCliPath({ env: { ORCA_CLI_COMMAND: '/custom/orca' }, platform: 'linux' }),
      '/custom/orca'
    )
    assert.equal(
      resolveOrcaCliPath({ env: { ORCA_CLI_BIN_DIR: '/opt/custom' }, platform: 'linux' }),
      '/opt/custom/orca'
    )
    assert.equal(
      resolveOrcaCliPath({ env: { ORCA_CLI_BIN_DIR: 'C:\\Orca\\bin' }, platform: 'win32' }),
      join('C:\\Orca\\bin', 'orca.exe')
    )
    assert.equal(
      resolveOrcaCliPath({ env: {}, platform: 'darwin' }),
      '/Applications/Orca.app/Contents/Resources/bin/orca'
    )
    assert.equal(resolveOrcaCliPath({ env: {}, platform: 'win32', exists: () => false }), 'orca.exe')
    assert.equal(resolveOrcaCliPath({ env: {}, platform: 'linux', exists: () => false }), 'orca-ide')
    assert.equal(
      resolveOrcaCliPath({
        env: {},
        platform: 'linux',
        exists: (p) => p === '/opt/Orca/resources/bin/orca'
      }),
      '/opt/Orca/resources/bin/orca'
    )
  })

  test('sanitizeErrorText masks emails, credentials, and home paths', () => {
    const raw =
      'Failed for alice@company.com at /Users/alice/secret with Bearer abcdef1234567890 and sk-1234567890abcdef on C:\\Users\\Bob\\AppData'
    const clean = sanitizeErrorText(raw)
    assert.equal(clean.includes('alice@company.com'), false)
    assert.equal(clean.includes('/Users/alice'), false)
    assert.equal(clean.includes('C:\\Users\\Bob'), false)
    assert.equal(clean.includes('sk-1234567890abcdef'), false)
    assert.equal(clean.includes('abcdef1234567890'), false)
    assert.equal(clean.includes('alic***@company.com'), true)
  })
})

describe('Multi-provider adapters (golden real-shape fixtures)', () => {
  test('parses Codex host/WSL hybrid runtime, ignores codex-system-default, and extracts host activeAccount', () => {
    const resultNode = {
      codex: {
        accounts: [
          {
            id: 'host-1',
            email: 'alice@example.com',
            managedHomeRuntime: 'host',
            wslDistro: null,
            providerAccountId: 'p1',
            workspaceLabel: 'Personal (Plus)',
            workspaceAccountId: 'p1'
          },
          {
            id: 'wsl-1',
            email: 'bob@example.com',
            managedHomeRuntime: 'wsl',
            wslDistro: 'Ubuntu',
            providerAccountId: 'p2',
            workspaceLabel: 'Acme Team',
            workspaceAccountId: 'org-99'
          }
        ],
        activeAccountId: 'wsl-1',
        activeAccountIdsByRuntime: {
          host: 'host-1',
          wsl: { Ubuntu: 'wsl-1' }
        },
        systemDefault: {
          hasAuth: true,
          email: 'alice@example.com',
          providerAccountId: 'p1'
        }
      },
      rateLimits: {
        codex: {
          status: 'ok',
          updatedAt: NOW - 5_000,
          session: { usedPercent: 41, windowMinutes: 300, resetsAt: NOW + 3600_000 },
          weekly: { usedPercent: 6, windowMinutes: 10080, resetsAt: NOW + 86400_000 },
          usageMetadata: {
            readingAccount: { accountId: 'host-1', runtime: 'host', wslDistro: null }
          }
        },
        inactiveCodexAccounts: [
          {
            accountId: 'codex-system-default',
            rateLimits: { status: 'error', updatedAt: NOW, error: 'should be ignored' }
          }
        ]
      }
    }

    const parsed = codexAdapter.parseFullSnapshot(resultNode, NOW)
    assert.equal(parsed.observation, 'ready')
    assert.equal(parsed.accountListAuthoritative, true)
    assert.equal(parsed.hasWslAccounts, true)
    assert.equal(parsed.activeAccountKey, 'codex:host:host-1')
    assert.equal(parsed.accounts.length, 2)

    const hostAcc = parsed.accounts.find((a) => a.rawAccountId === 'host-1')!
    assert.equal(hostAcc.workspaceCategory, 'personal')
    assert.equal(hostAcc.isActive, true)
    assert.equal(hostAcc.readingMatchesAccount, true)
    assert.equal(hostAcc.groups[0].metrics.find((m) => m.metricKey === 'session')?.value, 59)

    const wslAcc = parsed.accounts.find((a) => a.rawAccountId === 'wsl-1')!
    assert.equal(wslAcc.runtime.kind, 'wsl')
    assert.equal(wslAcc.workspaceCategory, 'organization')
    assert.equal(parsed.systemDefaultShareKey, 'codex:p1:p1')
  })

  test('parses Antigravity buckets without duplicating top-level session/weekly and handles null resetsAt on 3p-5h', () => {
    const resultNode = {
      antigravity: {
        accounts: [{ id: 'agy-1', email: 'dev@gmail.com', authMethod: 'consumer' }],
        activeAccountId: 'agy-1',
        selectedAccountId: 'agy-1'
      },
      rateLimits: {
        antigravity: {
          status: 'ok',
          updatedAt: NOW - 3_000,
          session: { usedPercent: 1, windowMinutes: 300, resetsAt: NOW + 3600_000 },
          weekly: { usedPercent: 1, windowMinutes: 10080, resetsAt: NOW + 86400_000 },
          buckets: [
            {
              id: 'gemini-5h',
              group: 'Gemini Models',
              windowName: 'Five Hour',
              usedPercent: 1,
              windowMinutes: 300,
              resetsAt: NOW + 3600_000
            },
            {
              id: 'gemini-weekly',
              group: 'Gemini Models',
              windowName: 'Weekly',
              usedPercent: 2,
              windowMinutes: 10080,
              resetsAt: NOW + 86400_000
            },
            {
              id: '3p-5h',
              group: 'Claude and GPT models',
              windowName: 'Five Hour',
              usedPercent: 0,
              windowMinutes: 300,
              resetsAt: null
            },
            {
              id: '3p-weekly',
              group: 'Claude and GPT models',
              windowName: 'Weekly',
              usedPercent: 50,
              windowMinutes: 10080,
              resetsAt: NOW + 86400_000
            }
          ],
          usageMetadata: { readingAccount: { accountId: 'agy-1' } }
        }
      }
    }

    const parsed = antigravityAdapter.parseFullSnapshot(resultNode, NOW)
    assert.equal(parsed.observation, 'ready')
    assert.equal(parsed.capabilities.autoSwitch, false)
    assert.equal(parsed.capabilities.manualSwitch, true)
    assert.equal(parsed.accounts.length, 1)
    assert.equal(parsed.accounts[0].groups.length, 2)

    const g3p = parsed.accounts[0].groups.find((g) => g.groupId === '3p')!
    const m3p5h = g3p.metrics.find((m) => m.metricKey === '3p-5h')!
    assert.equal(m3p5h.value, 100)
    assert.equal(m3p5h.resetsAt, null)
    assert.equal(m3p5h.resetTimeRequirement, 'optional_when_unused')

    // verifySwitchResult distinguishes confirmed_active vs selected_pending_launch
    const pendingVerify = antigravityAdapter.verifySwitchResult!('antigravity:host:agy-2', {
      activeAccountKey: 'antigravity:host:agy-1',
      selectedAccountKey: 'antigravity:host:agy-2',
      runtimeCertain: true,
      knownAccountKeys: ['antigravity:host:agy-1', 'antigravity:host:agy-2']
    })
    assert.equal(pendingVerify.state, 'selected_pending_launch')
  })

  test('parses ZCode accountless platform quota with optional_when_unused 5h and monthly window', () => {
    const parsed = zcodeAdapter.parseFullSnapshot(
      {
        rateLimits: {
          zcodePlanApiKeyConfigured: true,
          zcode: {
            provider: 'zcode',
            status: 'ok',
            planType: 'lite',
            updatedAt: NOW - 2_000,
            session: { usedPercent: 0, windowMinutes: 300, resetsAt: null },
            weekly: null,
            monthly: { usedPercent: 12, windowMinutes: 43200, resetsAt: NOW + 20 * 86400_000 }
          }
        }
      },
      NOW
    )
    assert.equal(parsed.observation, 'ready')
    assert.equal(parsed.accounts.length, 1)
    assert.equal(parsed.accounts[0].isPlatformLevel, true)
    assert.equal(parsed.accounts[0].accountKey, 'zcode:host:__platform__')
    const session = parsed.accounts[0].groups[0].metrics.find((m) => m.metricKey === 'session')!
    assert.equal(session.value, 100)
    assert.equal(session.resetsAt, null)
    assert.equal(session.resetTimeRequirement, 'optional_when_unused')
    const monthly = parsed.accounts[0].groups[0].metrics.find((m) => m.metricKey === 'monthly')!
    assert.equal(monthly.value, 88)
    assert.equal(monthly.windowMinutes, 43200)
  })

  test('enforces strict mutually exclusive observation precedence (single account no-sub, all-failed, partial-success)', () => {
    const reg = createDefaultRegistry()

    // 1. Single managed account + explicit API key no-subscription -> uniquely configured_no_quota
    const snapNoSub = reg.parseFullSnapshot(
      {
        claude: {
          accounts: [{ id: 'c1', email: 'a@b.com', managedHomeRuntime: 'host' }],
          activeAccountId: 'c1'
        },
        rateLimits: {
          claude: {
            status: 'error',
            updatedAt: NOW,
            error: 'No subscription plan — API key billing',
            usageMetadata: { apiKeyBilling: true, readingAccount: { accountId: 'c1' } }
          },
          copilotAuthConfigured: true,
          copilot: {
            status: 'unavailable',
            updatedAt: NOW,
            error: 'Copilot returned no quota allowance for this account.'
          },
          opencodeGo: {
            status: 'unavailable',
            updatedAt: NOW,
            error: 'No OpenCode Go API key configured',
            usageMetadata: { failureKind: 'missing-credentials', apiKeyBilling: true }
          }
        }
      },
      NOW,
      50
    )
    assert.equal(
      snapNoSub.providers.find((p) => p.providerId === 'claude')?.observation,
      'configured_no_quota'
    )
    assert.equal(
      snapNoSub.providers.find((p) => p.providerId === 'copilot')?.observation,
      'configured_no_quota'
    )
    assert.equal(
      snapNoSub.providers.find((p) => p.providerId === 'opencode')?.observation,
      'unconfigured'
    )

    // 2. All-failed -> uniquely error
    const snapAllFail = reg.parseFullSnapshot(
      {
        claude: {
          accounts: [{ id: 'c1', email: 'a@b.com', managedHomeRuntime: 'host' }],
          activeAccountId: 'c1'
        },
        rateLimits: {
          claude: {
            status: 'error',
            updatedAt: NOW,
            error: 'HTTP 502 upstream timeout',
            usageMetadata: { readingAccount: { accountId: 'c1' } }
          }
        }
      },
      NOW,
      50
    )
    assert.equal(snapAllFail.providers.find((p) => p.providerId === 'claude')?.observation, 'error')

    // 3. Partial-success (1 ok + 1 error) -> uniquely ready
    const snapPartial = reg.parseFullSnapshot(
      {
        claude: {
          accounts: [
            { id: 'c1', email: 'a@b.com', managedHomeRuntime: 'host' },
            { id: 'c2', email: 'b@b.com', managedHomeRuntime: 'host' }
          ],
          activeAccountId: 'c1'
        },
        rateLimits: {
          claude: {
            status: 'ok',
            updatedAt: NOW,
            session: { usedPercent: 20, windowMinutes: 300, resetsAt: NOW + 3600_000 },
            usageMetadata: { readingAccount: { accountId: 'c1' } }
          },
          inactiveClaudeAccounts: [
            {
              accountId: 'c2',
              rateLimits: { status: 'error', updatedAt: NOW, error: 'token expired' }
            }
          ]
        }
      },
      NOW,
      50
    )
    assert.equal(snapPartial.providers.find((p) => p.providerId === 'claude')?.observation, 'ready')
  })
})

test('CLI timeouts take precedence over partial and even complete JSON', async () => {
  for (const stdout of ['{"ok":', '{"ok":true,"result":{}}']) {
    const cli = new OrcaCliClient(async () => ({ stdout, stderr: '', exitCode: 1, timedOut: true }))
    for (const res of [
      await cli.fetchFullAccountListRaw(),
      await cli.fetchFastAgentSelectionRaw('codex')
    ]) {
      assert.equal(res.ok, false)
      if (!res.ok) assert.equal(res.errorCode, 'cli_timeout')
    }
  }
})

test('locale auto follows system language, explicit overrides win', () => {
  const previous = process.env.LC_ALL
  try {
    process.env.LC_ALL = 'en_US.UTF-8'
    assert.equal(resolveLocale('auto'), 'en')
    assert.equal(resolveLocale('zh-CN'), 'zh-CN')
    process.env.LC_ALL = 'zh_CN.UTF-8'
    assert.equal(resolveLocale('auto'), 'zh-CN')
    assert.equal(resolveLocale('en'), 'en')
  } finally {
    if (previous === undefined) delete process.env.LC_ALL
    else process.env.LC_ALL = previous
  }
})

test('auxiliary CLI methods discard timed-out status, environment and agent results', async () => {
  const complete = JSON.stringify({
    ok: true,
    result: {
      app: { running: true },
      runtime: { reachable: true, state: 'ready' },
      environments: [{ id: 'env', name: 'Server' }],
      agents: [{ state: 'working', agent: 'codex' }]
    }
  })
  for (const stdout of ['', '{"ok":', complete]) {
    const cli = new OrcaCliClient(async () => ({ stdout, stderr: 'late', exitCode: 0, timedOut: true }))
    const status = await cli.fetchOrcaStatus()
    assert.equal(status.ok, false)
    assert.equal(status.reachable, false)
    assert.equal(status.error, 'cli_timeout')
    assert.deepEqual(await cli.fetchPairedEnvironments(), [])
    assert.deepEqual(await cli.fetchWorkingAgents(), [])
  }
  const healthy = new OrcaCliClient(async () => ({ stdout: complete, stderr: '', exitCode: 0 }))
  assert.equal((await healthy.fetchOrcaStatus()).reachable, true)
  assert.equal((await healthy.fetchPairedEnvironments()).length, 1)
  assert.equal((await healthy.fetchWorkingAgents()).length, 1)
})

test('only verified providers may switch or block launches, including newly discovered providers', () => {
  const registry = createDefaultRegistry()
  const { providers } = registry.parseFullSnapshot({
    rateLimits: { future: { provider: 'future', status: 'ok' } }
  }, NOW, 0)
  for (const id of ['codex', 'antigravity', 'zcode', 'future']) {
    assert.ok(providers.some(p => p.providerId === id))
  }
  for (const { providerId, capabilities } of providers) {
    const adapter = registry.get(providerId)
    for (const caps of adapter ? [adapter.baseCapabilities, capabilities] : [capabilities]) {
      assert.equal(caps.manualSwitch, providerId === 'codex' || providerId === 'antigravity')
      assert.equal(caps.autoSwitch, providerId === 'codex')
      assert.equal(caps.launchBlock, providerId === 'codex')
      if (caps.manualSwitch) {
        assert.equal(caps.fastCheck, true)
        assert.equal(typeof adapter?.parseFastCheck, 'function')
        assert.equal(typeof adapter?.verifySwitchResult, 'function')
      }
    }
  }
})
