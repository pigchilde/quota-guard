import type { AccountPolicy, GuardMode, GuardSnapshot } from './types'

export type PausePreset = 'none' | '30m' | '1h' | 'tomorrow'

export interface UpdateAccountPolicyInput {
  accountId: string
  patch: Partial<AccountPolicy>
}

export interface SwitchFallbackResult {
  ok: boolean
  message: string
  snapshot: GuardSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    'guard.getSnapshot': { output: GuardSnapshot }
    'guard.refresh': { output: GuardSnapshot }
    'guard.setMonitoringEnabled': { input: { enabled: boolean }; output: GuardSnapshot }
    'guard.setMode': { input: { mode: GuardMode }; output: GuardSnapshot }
    'guard.setPause': { input: { preset: PausePreset }; output: GuardSnapshot }
    'guard.setFallbackAccount': { input: { accountId: string | null }; output: GuardSnapshot }
    'guard.updateAccountPolicy': { input: UpdateAccountPolicyInput; output: GuardSnapshot }
    'guard.clearLogs': { output: GuardSnapshot }
    'guard.switchToFallbackNow': { output: SwitchFallbackResult }
    'guard.recheckEnvironment': { output: GuardSnapshot }
  }
  interface PluginPanelEvents {
    'guard.updated': GuardSnapshot
  }
}
