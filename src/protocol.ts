import type { SwitchVerifyState } from './providers/types'
import type {
  AccountKey,
  AccountPolicyPatchInput,
  AccountViewV2,
  GlobalPolicyConfig,
  GuardSnapshotV2,
  ProviderId,
  ProviderPolicyConfig
} from './types'

export type PausePreset = 'none' | '30m' | '1h' | 'tomorrow'

export interface SetProviderPolicyInput {
  providerId: ProviderId
  patch: Partial<ProviderPolicyConfig>
}

export interface SetProviderPauseInput {
  providerId: ProviderId
  preset: PausePreset
}

export interface SetAccountPolicyInput {
  accountKey: AccountKey
  patch: AccountPolicyPatchInput
}

export interface SwitchAccountNowInput {
  providerId: ProviderId
  targetAccountKey: AccountKey
}

export interface SwitchAccountNowResult {
  ok: boolean
  verifyState: SwitchVerifyState | null
  message: string
  snapshot: GuardSnapshotV2
}

declare module 'orca' {
  interface PluginRequests {
    'guard.getSnapshot': { output: GuardSnapshotV2 }
    'guard.refresh': { output: GuardSnapshotV2 }
    'guard.recheckEnvironment': { output: GuardSnapshotV2 }
    'guard.setGlobalPolicy': { input: Partial<GlobalPolicyConfig>; output: GuardSnapshotV2 }
    'guard.setGlobalPause': { input: { preset: PausePreset }; output: GuardSnapshotV2 }
    'guard.setProviderPolicy': { input: SetProviderPolicyInput; output: GuardSnapshotV2 }
    'guard.setProviderPause': { input: SetProviderPauseInput; output: GuardSnapshotV2 }
    'guard.setAccountPolicy': { input: SetAccountPolicyInput; output: GuardSnapshotV2 }
    'guard.switchAccountNow': { input: SwitchAccountNowInput; output: SwitchAccountNowResult }
    'guard.acknowledgeMigrationReview': { output: GuardSnapshotV2 }
    'guard.acknowledgeRuntimeRecovery': { output: GuardSnapshotV2 }
    'guard.getAccountDetail': { input: { accountKey: AccountKey }; output: AccountViewV2 | null }
    'guard.dismissDisconnectedProvider': {
      input: { providerId: ProviderId }
      output: GuardSnapshotV2
    }
    'guard.clearLogs': { output: GuardSnapshotV2 }
  }
  interface PluginPanelEvents {
    'guard.updated': GuardSnapshotV2
  }
}
