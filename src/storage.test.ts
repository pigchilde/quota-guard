import { assert, describe, test } from 'orca/testing'
import {
  applyDeferredCodexMigrationGrants,
  CONFIG_V1_KEY,
  CONFIG_V2_KEY,
  loadAndMigrateStorage,
  RUNTIME_V1_KEY,
  RUNTIME_V2_BAK_KEY,
  RUNTIME_V2_KEY,
  saveConfigV2,
  saveRuntimeStateV2,
  type StorageLike
} from './storage'
import { codexAdapter } from './providers/codex'
import { createEmptyRuntimeV2, makeAccountKey, makeGroupLatchKey } from './types'

const NOW = 1_800_000_000_000

function makeMemoryStorage(
  initial: Record<string, unknown> = {},
  failOnSet?: (key: string) => boolean
): { storage: StorageLike; data: Record<string, unknown> } {
  const data: Record<string, unknown> = structuredClone(initial)
  return {
    data,
    storage: {
      async get(key) {
        return key in data ? structuredClone(data[key]) : undefined
      },
      async set(key, value) {
        if (failOnSet?.(key)) throw new Error(`injected write failure on ${key}`)
        data[key] = structuredClone(value)
      }
    }
  }
}

describe('Storage v2 bootstrap, two-phase migration & corruption recovery', () => {
  test('fresh install initializes paired v2 data (stage=none) and restarts cleanly', async () => {
    const { storage, data } = makeMemoryStorage()
    const first = await loadAndMigrateStorage(storage, NOW)
    assert.equal(first.startupBranch, 'fresh_install')
    assert.equal(first.runtimeRecoveryRequired, false)
    assert.equal(first.config.migration.stage, 'none')
    assert.ok(first.config.migration.batchId)
    assert.ok(data[RUNTIME_V2_KEY])
    assert.ok(data[RUNTIME_V2_BAK_KEY])
    assert.ok(data[CONFIG_V2_KEY])

    // Restart loads v2 directly
    const second = await loadAndMigrateStorage(storage, NOW + 5000)
    assert.equal(second.startupBranch, 'loaded_v2')
    assert.equal(second.runtimeRecoveryRequired, false)
    assert.equal(second.config.migration.batchId, first.config.migration.batchId)
  })

  test('v1 -> v2 migration never writes v1, recovers interrupted Step 1, and never overwrites completed v2', async () => {
    const v1Config = {
      monitoringEnabled: true,
      mode: 'auto_protect',
      fallbackAccountId: 'own-1',
      globalPausedUntil: null,
      policies: {
        'friend-1': {
          protected: true,
          sessionReservePercent: 10,
          sessionWarningPercent: 35,
          sessionProtectPercent: 30,
          weeklyReservePercent: 10,
          weeklyWarningPercent: 20,
          weeklyProtectPercent: 15,
          autoRecover: false,
          pausedUntil: NOW + 60_000
        }
      }
    }
    const v1Runtime = {
      latchedProtectedIds: ['friend-1'],
      lastValidReadings: {
        'codex-system-default': { status: 'ok', updatedAt: NOW, sessionUsedPercent: 0 },
        'friend-1': {
          status: 'ok',
          updatedAt: NOW - 1000,
          sessionUsedPercent: 75,
          sessionResetsAt: NOW + 3600_000
        }
      },
      logs: []
    }

    // Fail Step 2 (config.v2 write) after Step 1 (runtime.v2) succeeded
    const failOnce = makeMemoryStorage(
      { [CONFIG_V1_KEY]: v1Config, [RUNTIME_V1_KEY]: v1Runtime },
      (key) => key === CONFIG_V2_KEY
    )
    const failedBoot = await loadAndMigrateStorage(failOnce.storage, NOW)
    assert.equal(failedBoot.runtimeRecoveryRequired, true)
    assert.equal(failOnce.data[CONFIG_V2_KEY], undefined)

    // Retry cleanly on restart -> completes migration
    const retryMem = makeMemoryStorage(failOnce.data)
    const okBoot = await loadAndMigrateStorage(retryMem.storage, NOW + 1000)
    assert.equal(okBoot.startupBranch, 'migrated_v1')
    assert.equal(okBoot.runtimeRecoveryRequired, false)
    assert.equal(okBoot.config.providers.codex!.mode, 'auto_protect')
    // Preserves friend-1 policies & latch
    const friendKey = makeAccountKey('codex', { kind: 'host' }, 'friend-1')
    const ownKey = makeAccountKey('codex', { kind: 'host' }, 'own-1')
    assert.equal(okBoot.config.accounts[friendKey].protected, true)
    assert.equal(okBoot.config.accounts[friendKey].autoRecover, false)
    assert.equal(okBoot.config.accounts[friendKey].pausedUntil, NOW + 60_000)
    assert.equal(
      okBoot.runtime.latchedProtectedGroups.includes(makeGroupLatchKey(friendKey, 'default')),
      true
    )
    // Rev 3 P1-03: initially allowSwitchIn=false until first authoritative live verification
    assert.equal(okBoot.config.accounts[ownKey].allowSwitchIn, false)
    assert.equal(okBoot.config.migration.pendingAutoGrantAccountKeys.includes(ownKey), true)
    // codex-system-default excluded
    assert.equal(okBoot.config.accounts['codex:host:codex-system-default'], undefined)
    // v1 storage untouched
    assert.deepEqual(retryMem.data[CONFIG_V1_KEY], v1Config)
    assert.deepEqual(retryMem.data[RUNTIME_V1_KEY], v1Runtime)

    // Edit v2, restart -> never overwritten by frozen v1
    okBoot.config.providers.codex!.mode = 'monitor_only'
    await saveConfigV2(retryMem.storage, okBoot.config)
    const afterEdit = await loadAndMigrateStorage(retryMem.storage, NOW + 5000)
    assert.equal(afterEdit.startupBranch, 'loaded_v2')
    assert.equal(afterEdit.config.providers.codex!.mode, 'monitor_only')
  })

  test('Rev 3 P1-02: post-deployment runtime.v2 corruption NEVER rebuilds from frozen v1 and locks monitor_only', async () => {
    const v1Config = {
      monitoringEnabled: true,
      mode: 'auto_protect',
      fallbackAccountId: 'own-1',
      globalPausedUntil: null,
      policies: {}
    }
    const v1Runtime = { latchedProtectedIds: [], lastValidReadings: {}, logs: [] }
    const { storage, data } = makeMemoryStorage({
      [CONFIG_V1_KEY]: v1Config,
      [RUNTIME_V1_KEY]: v1Runtime
    })

    const boot = await loadAndMigrateStorage(storage, NOW)
    assert.equal(boot.startupBranch, 'migrated_v1')

    // User adds new account C in v2 with autoRecover=false and latches it
    const accC = makeAccountKey('codex', { kind: 'host' }, 'acc-c')
    boot.runtime.latchedProtectedGroups.push(makeGroupLatchKey(accC, 'default'))
    await saveRuntimeStateV2(storage, boot.runtime)

    // Case A: runtime.v2 corrupted (same batchId, invalid field type) while bak is intact
    data[RUNTIME_V2_KEY] = {
      ...(data[RUNTIME_V2_KEY] as object),
      latchedProtectedGroups: 'corrupted-not-array'
    }
    const recovered = await loadAndMigrateStorage(storage, NOW + 2000)
    assert.equal(recovered.startupBranch, 'runtime_corrupted_locked')
    assert.equal(recovered.runtimeRecoveryRequired, true)
    // Restored C's latch from trusted v2.bak (not from frozen v1 where C didn't exist!)
    assert.equal(
      recovered.runtime.latchedProtectedGroups.includes(makeGroupLatchKey(accC, 'default')),
      true
    )

    // Case B: both runtime.v2 and bak missing -> empty runtime + strictly locked (never auto-resume from v1)
    delete data[RUNTIME_V2_KEY]
    delete data[RUNTIME_V2_BAK_KEY]
    const missingBoth = await loadAndMigrateStorage(storage, NOW + 3000)
    assert.equal(missingBoth.startupBranch, 'runtime_corrupted_locked')
    assert.equal(missingBoth.runtimeRecoveryRequired, true)
    assert.deepEqual(missingBoth.runtime, createEmptyRuntimeV2(boot.config.migration.batchId))
  })

  test('Rev 3 P1-03: deferred Codex migration grants allowSwitchIn ONLY to verified personal host historical accounts', async () => {
    const v1Config = {
      monitoringEnabled: true,
      mode: 'auto_protect',
      fallbackAccountId: 'hist-org',
      globalPausedUntil: null,
      policies: {
        'hist-src': { protected: true },
        'hist-personal': { protected: false },
        'hist-unknown': { protected: false },
        'hist-wsl': { protected: false }
      }
    }
    const { storage } = makeMemoryStorage({ [CONFIG_V1_KEY]: v1Config })
    const boot = await loadAndMigrateStorage(storage, NOW)

    const liveCodex = codexAdapter.parseFullSnapshot(
      {
        codex: {
          accounts: [
            {
              id: 'hist-src',
              email: 'src@ex.com',
              managedHomeRuntime: 'host',
              workspaceLabel: 'Personal (Plus)'
            },
            {
              id: 'hist-personal',
              email: 'p@ex.com',
              managedHomeRuntime: 'host',
              workspaceLabel: 'Personal (Plus)'
            },
            {
              id: 'hist-org',
              email: 'org@ex.com',
              managedHomeRuntime: 'host',
              workspaceLabel: 'Acme Enterprise'
            },
            { id: 'hist-unknown', email: 'u@ex.com', managedHomeRuntime: 'host', workspaceLabel: null },
            {
              id: 'hist-wsl',
              email: 'w@ex.com',
              managedHomeRuntime: 'wsl',
              wslDistro: 'Ubuntu',
              workspaceLabel: 'Personal (Plus)'
            },
            {
              id: 'brand-new-corp',
              email: 'new@corp.com',
              managedHomeRuntime: 'host',
              workspaceLabel: 'Personal (Plus)'
            }
          ],
          activeAccountIdsByRuntime: { host: 'hist-src', wsl: {} }
        },
        rateLimits: {}
      },
      NOW
    )

    const res = applyDeferredCodexMigrationGrants(boot.config, liveCodex, 'en')
    assert.match(res.config.migration.conflictNotice ?? '', /switch-in skipped/)
    assert.match(res.config.migration.conflictMessages?.['zh-CN'] ?? '', /升级核验/)
    assert.equal(res.changed, true)
    assert.equal(res.config.migration.pendingAutoGrantAccountKeys.length, 0)
    // Only verified historical personal host account gets auto-granted
    assert.equal(res.config.accounts['codex:host:hist-personal'].allowSwitchIn, true)
    assert.equal(res.config.accounts['codex:host:hist-personal'].confirmedWorkspaceCategory, 'personal')
    // Org, unknown, WSL, and newly logged-in account MUST stay false
    assert.equal(res.config.accounts['codex:host:hist-org'].allowSwitchIn, false)
    assert.equal(res.config.accounts['codex:host:hist-unknown'].allowSwitchIn, false)
    assert.equal(res.config.accounts['codex:host:hist-wsl'].allowSwitchIn, false)
    assert.equal(res.config.accounts['codex:host:brand-new-corp'], undefined)
    assert.ok(res.config.migration.conflictNotice)
  })
})

test('an invalid, present v2 config never starts a migration or overwrites the paired records', async () => {
  for (const corrupted of [
    null,
    'broken',
    { schemaVersion: 2 },
    { schemaVersion: 2, migration: { stage: 'completed', batchId: 'old' } }
  ]) {
    const original = {
      [CONFIG_V2_KEY]: corrupted,
      [CONFIG_V1_KEY]: { mode: 'auto_protect' },
      [RUNTIME_V2_KEY]: createEmptyRuntimeV2('old'),
      [RUNTIME_V2_BAK_KEY]: createEmptyRuntimeV2('old')
    }
    const { storage, data } = makeMemoryStorage(original)
    storage.keys = async () => Object.keys(data)
    const result = await loadAndMigrateStorage(storage, NOW, 'en')
    assert.equal(result.startupBranch, 'config_corrupted_locked')
    assert.equal(result.runtimeRecoveryRequired, true)
    assert.match(result.runtimeRecoveryNotice ?? '', /damaged/)
    assert.deepEqual(result.config.providers, {})
    assert.deepEqual(data, original)
  }
})
