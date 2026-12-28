import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  RawCodexAccount,
  RawOrcaAccountSnapshot,
  RawQuotaReading,
  WorkingAgentSummary
} from './types'

const execFileAsync = promisify(execFile)
export const DEFAULT_ORCA_CLI_PATH = '/Applications/Orca.app/Contents/Resources/bin/orca'

export interface CliExecResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type CliRunner = (args: string[], timeoutMs: number) => Promise<CliExecResult>

export interface OrcaStatusInfo {
  ok: boolean
  running: boolean
  reachable: boolean
  state: string
  appVersion: string | null
  error: string | null
}

export interface PairedEnvironmentInfo {
  id: string
  name: string
  hostPlatform: string | null
}

export interface FastCodexSelection {
  activeAccountId: string | null
  accounts: RawCodexAccount[]
  systemDefaultEmail: string | null
}

export interface SelectAccountResult {
  ok: boolean
  activeAccountId: string | null
  errorCode: string | null
  errorMessage: string | null
}

export function resolveOrcaCliPath(): string {
  return process.env.ORCA_CLI_COMMAND || DEFAULT_ORCA_CLI_PATH
}

export function createDefaultCliRunner(cliPath = resolveOrcaCliPath()): CliRunner {
  return async (args: string[], timeoutMs: number): Promise<CliExecResult> => {
    try {
      const { stdout, stderr } = await execFileAsync(cliPath, args, {
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024
      })
      return { stdout, stderr, exitCode: 0 }
    } catch (err: any) {
      const stdout = typeof err?.stdout === 'string' ? err.stdout : ''
      const stderr = typeof err?.stderr === 'string' ? err.stderr : String(err?.message ?? err)
      const exitCode = typeof err?.code === 'number' ? err.code : 1
      return { stdout, stderr, exitCode }
    }
  }
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function normalizeReadingStatus(raw: unknown): RawQuotaReading['status'] {
  if (raw === 'ok' || raw === 'error' || raw === 'unavailable') return raw
  return 'unknown'
}

function parseRateLimitEntry(accountId: string, rl: any): RawQuotaReading {
  const sessionUsed = asFiniteNumber(rl?.session?.usedPercent)
  const weeklyUsed = asFiniteNumber(rl?.weekly?.usedPercent)
  const sessionResetsAt = asFiniteNumber(rl?.session?.resetsAt)
  const weeklyResetsAt = asFiniteNumber(rl?.weekly?.resetsAt)
  const updatedAt = asFiniteNumber(rl?.updatedAt) ?? 0
  return {
    accountId,
    status: normalizeReadingStatus(rl?.status),
    sessionUsedPercent: sessionUsed,
    sessionResetsAt,
    weeklyUsedPercent: weeklyUsed,
    weeklyResetsAt,
    updatedAt,
    error: asString(rl?.error)
  }
}

function parseAccountsList(codexNode: any): RawCodexAccount[] {
  const list = Array.isArray(codexNode?.accounts) ? codexNode.accounts : []
  const accounts: RawCodexAccount[] = []
  for (const item of list) {
    const id = asString(item?.id)
    if (!id) continue
    accounts.push({
      id,
      email: asString(item?.email) ?? 'unknown',
      workspaceLabel: asString(item?.workspaceLabel)
    })
  }
  return accounts
}

export function parseFullAccountListOutput(
  stdout: string,
  now: number,
  durationMs: number
): { ok: true; snapshot: RawOrcaAccountSnapshot } | { ok: false; error: string } {
  let parsed: any
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { ok: false, error: 'invalid_json' }
  }

  if (!parsed?.ok) {
    const code = asString(parsed?.error?.code) ?? 'cli_error'
    const message = asString(parsed?.error?.message) ?? 'Orca CLI returned an error'
    return { ok: false, error: `${code}: ${message}` }
  }

  const result = parsed.result ?? {}
  const codex = result.codex ?? {}
  const rateLimits = result.rateLimits ?? {}
  const accounts = parseAccountsList(codex)
  const knownIds = new Set(accounts.map((a) => a.id))
  const activeAccountId = asString(codex.activeAccountId)
  const systemDefaultEmail = asString(codex.systemDefault?.email)
  const readingsByAccountId: Record<string, RawQuotaReading> = {}

  // Strictly match inactive accounts by accountId; ignore non-managed entries like codex-system-default.
  const inactiveList = Array.isArray(rateLimits.inactiveCodexAccounts)
    ? rateLimits.inactiveCodexAccounts
    : []
  for (const item of inactiveList) {
    const accId = asString(item?.accountId)
    if (!accId || !knownIds.has(accId)) continue
    readingsByAccountId[accId] = parseRateLimitEntry(accId, item?.rateLimits ?? {})
  }

  // Match active account reading by explicit usageMetadata.readingAccount/attemptedAccount first.
  const activeRl = rateLimits.codex
  if (activeRl && typeof activeRl === 'object') {
    const readingAccountId =
      asString(activeRl?.usageMetadata?.readingAccount?.accountId) ??
      asString(activeRl?.usageMetadata?.attemptedAccount?.accountId)

    if (readingAccountId && knownIds.has(readingAccountId)) {
      readingsByAccountId[readingAccountId] = parseRateLimitEntry(readingAccountId, activeRl)
    } else if (activeAccountId && knownIds.has(activeAccountId) && !readingsByAccountId[activeAccountId]) {
      // Right after switching accounts, Orca transiently returns updatedAt=0 & null readingAccount.
      readingsByAccountId[activeAccountId] = parseRateLimitEntry(activeAccountId, activeRl)
    }
  }

  return {
    ok: true,
    snapshot: {
      fetchedAt: now,
      durationMs,
      activeAccountId,
      accounts,
      systemDefaultEmail,
      readingsByAccountId
    }
  }
}

export function parseFastCodexSelectionOutput(
  stdout: string
): { ok: true; data: FastCodexSelection } | { ok: false; error: string } {
  let parsed: any
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { ok: false, error: 'invalid_json' }
  }
  if (!parsed?.ok) {
    const code = asString(parsed?.error?.code) ?? 'cli_error'
    return { ok: false, error: code }
  }
  const result = parsed.result ?? {}
  return {
    ok: true,
    data: {
      activeAccountId: asString(result.activeAccountId),
      accounts: parseAccountsList(result),
      systemDefaultEmail: asString(result.systemDefault?.email)
    }
  }
}

export function parseSelectAccountOutput(stdout: string, exitCode: number): SelectAccountResult {
  try {
    const parsed = JSON.parse(stdout)
    if (parsed?.ok) {
      return {
        ok: true,
        activeAccountId: asString(parsed.result?.activeAccountId),
        errorCode: null,
        errorMessage: null
      }
    }
    return {
      ok: false,
      activeAccountId: null,
      errorCode: asString(parsed?.error?.code) ?? `exit_${exitCode}`,
      errorMessage: asString(parsed?.error?.message) ?? 'Account switch failed'
    }
  } catch {
    return {
      ok: false,
      activeAccountId: null,
      errorCode: `exit_${exitCode}`,
      errorMessage: 'Invalid response from orca account select'
    }
  }
}

export function parseOrcaStatusOutput(stdout: string): OrcaStatusInfo {
  try {
    const parsed = JSON.parse(stdout)
    if (!parsed?.ok) {
      return {
        ok: false,
        running: false,
        reachable: false,
        state: 'error',
        appVersion: null,
        error: asString(parsed?.error?.code) ?? 'status_error'
      }
    }
    const r = parsed.result ?? {}
    return {
      ok: true,
      running: Boolean(r.app?.running),
      reachable: Boolean(r.runtime?.reachable),
      state: asString(r.runtime?.state) ?? 'unknown',
      appVersion: asString(r.runtime?.appVersion),
      error: null
    }
  } catch {
    return {
      ok: false,
      running: false,
      reachable: false,
      state: 'error',
      appVersion: null,
      error: 'invalid_json'
    }
  }
}

export function parsePairedEnvironmentsOutput(stdout: string): PairedEnvironmentInfo[] {
  try {
    const parsed = JSON.parse(stdout)
    if (!parsed?.ok) return []
    const envs = Array.isArray(parsed.result?.environments) ? parsed.result.environments : []
    return envs
      .filter((e: any) => typeof e?.id === 'string' && typeof e?.name === 'string')
      .map((e: any) => ({
        id: e.id,
        name: e.name,
        hostPlatform: asString(e.hostPlatform)
      }))
  } catch {
    return []
  }
}

export function parseWorkingCodexAgentsOutput(stdout: string): WorkingAgentSummary[] {
  try {
    const parsed = JSON.parse(stdout)
    if (!parsed?.ok) return []
    const agents = Array.isArray(parsed.result?.agents) ? parsed.result.agents : []
    return agents
      .filter((a: any) => a?.agent === 'codex' && a?.state === 'working')
      .map((a: any) => ({
        sessionId: String(a.orcaSessionId ?? ''),
        title: String(a.title ?? 'Codex 会话').slice(0, 60),
        workspace: asString(a.workspace),
        kind: String(a.kind ?? 'chat')
      }))
  } catch {
    return []
  }
}

export class OrcaCliClient {
  constructor(private readonly runner: CliRunner = createDefaultCliRunner()) {}

  async fetchFullAccountList(now = Date.now()): Promise<
    { ok: true; snapshot: RawOrcaAccountSnapshot } | { ok: false; error: string; durationMs: number }
  > {
    const t0 = Date.now()
    const res = await this.runner(['account', 'list', '--json'], 15000)
    const durationMs = Date.now() - t0
    if (!res.stdout.trim()) {
      return { ok: false, error: res.stderr.trim() || `exit_${res.exitCode}`, durationMs }
    }
    const parsed = parseFullAccountListOutput(res.stdout, now, durationMs)
    if (!parsed.ok) return { ok: false, error: parsed.error, durationMs }
    return parsed
  }

  async fetchFastCodexSelection(): Promise<
    { ok: true; data: FastCodexSelection } | { ok: false; error: string }
  > {
    const res = await this.runner(['account', 'list', '--agent', 'codex', '--json'], 5000)
    if (!res.stdout.trim()) {
      return { ok: false, error: res.stderr.trim() || `exit_${res.exitCode}` }
    }
    return parseFastCodexSelectionOutput(res.stdout)
  }

  async selectCodexAccount(accountId: string): Promise<SelectAccountResult> {
    const res = await this.runner(
      ['account', 'select', '--agent', 'codex', '--account', accountId, '--json'],
      8000
    )
    if (!res.stdout.trim()) {
      return {
        ok: false,
        activeAccountId: null,
        errorCode: `exit_${res.exitCode}`,
        errorMessage: res.stderr.trim() || 'Empty response from CLI'
      }
    }
    return parseSelectAccountOutput(res.stdout, res.exitCode)
  }

  async fetchOrcaStatus(): Promise<OrcaStatusInfo> {
    const res = await this.runner(['status', '--json'], 5000)
    if (!res.stdout.trim()) {
      return {
        ok: false,
        running: false,
        reachable: false,
        state: 'unreachable',
        appVersion: null,
        error: res.stderr.trim() || `exit_${res.exitCode}`
      }
    }
    return parseOrcaStatusOutput(res.stdout)
  }

  async fetchPairedEnvironments(): Promise<PairedEnvironmentInfo[]> {
    const res = await this.runner(['environment', 'list', '--json'], 5000)
    if (!res.stdout.trim()) return []
    return parsePairedEnvironmentsOutput(res.stdout)
  }

  async fetchWorkingCodexAgents(): Promise<WorkingAgentSummary[]> {
    const res = await this.runner(['agent', 'list', '--json'], 5000)
    if (!res.stdout.trim()) return []
    return parseWorkingCodexAgentsOutput(res.stdout)
  }
}
