import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sanitizeErrorText, type WorkingAgentSummaryV2 } from './types'

const execFileAsync = promisify(execFile)

export const DARWIN_DEFAULT_ORCA_CLI_PATH = '/Applications/Orca.app/Contents/Resources/bin/orca'
export const LINUX_DEFAULT_ORCA_CLI_PATH = '/opt/Orca/resources/bin/orca'

export interface CliExecResult {
  stdout: string
  stderr: string
  exitCode: number
  errorCode?: string | null
  timedOut?: boolean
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

export interface SelectAccountResult {
  ok: boolean
  activeAccountId: string | null
  selectedAccountId: string | null
  errorCode: string | null
  errorMessage: string | null
  timedOut: boolean
}

export interface ResolveCliOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  exists?: (filePath: string) => boolean
}

/**
 * Cross-platform Orca CLI resolver.
 * Never falls back to bare `orca` on Linux (avoids triggering GNOME Orca screen reader).
 * Never uses `orca.cmd` on Windows (avoids shell escaping bugs with execFile).
 */
export function resolveOrcaCliPath(options: ResolveCliOptions = {}): string {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const checkExists = options.exists ?? existsSync

  const explicit = env.ORCA_CLI_COMMAND?.trim()
  if (explicit) return explicit

  const binDir = env.ORCA_CLI_BIN_DIR?.trim()
  if (binDir) {
    return join(binDir, platform === 'win32' ? 'orca.exe' : 'orca')
  }

  if (platform === 'darwin') {
    return DARWIN_DEFAULT_ORCA_CLI_PATH
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    if (localAppData) {
      const candidate = join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe')
      if (checkExists(candidate)) return candidate
    }
    return 'orca.exe'
  }

  if (platform === 'linux') {
    if (checkExists(LINUX_DEFAULT_ORCA_CLI_PATH)) {
      return LINUX_DEFAULT_ORCA_CLI_PATH
    }
    return 'orca-ide'
  }

  return 'orca-ide'
}

function mapExecErrorCode(err: any): { errorCode: string | null; timedOut: boolean } {
  const sysCode = typeof err?.code === 'string' ? err.code : null
  if (sysCode === 'ENOENT') return { errorCode: 'cli_not_found', timedOut: false }
  if (sysCode === 'EACCES' || sysCode === 'EPERM') {
    return { errorCode: 'cli_permission_denied', timedOut: false }
  }
  if (err?.killed && err?.signal === 'SIGTERM') {
    return { errorCode: 'cli_timeout', timedOut: true }
  }
  if (sysCode === 'ETIMEDOUT') {
    return { errorCode: 'cli_timeout', timedOut: true }
  }
  return { errorCode: null, timedOut: false }
}

export function createDefaultCliRunner(cliPath = resolveOrcaCliPath()): CliRunner {
  return async (args: string[], timeoutMs: number): Promise<CliExecResult> => {
    try {
      const { stdout, stderr } = await execFileAsync(cliPath, args, {
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024
      })
      return { stdout, stderr, exitCode: 0, errorCode: null, timedOut: false }
    } catch (err: any) {
      const stdout = typeof err?.stdout === 'string' ? err.stdout : ''
      const stderr = typeof err?.stderr === 'string' ? err.stderr : String(err?.message ?? err)
      const exitCode = typeof err?.code === 'number' ? err.code : 1
      const { errorCode, timedOut } = mapExecErrorCode(err)
      return { stdout, stderr, exitCode, errorCode, timedOut }
    }
  }
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function parseEnvelopeJson(
  stdout: string
): { ok: true; result: Record<string, unknown> } | { ok: false; errorCode: string; error: string } {
  let parsed: any
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { ok: false, errorCode: 'invalid_json', error: 'invalid_json' }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, errorCode: 'invalid_json', error: 'invalid_json' }
  }
  if (!parsed.ok) {
    const code = asString(parsed?.error?.code) ?? 'cli_error'
    const message = sanitizeErrorText(asString(parsed?.error?.message) ?? 'Orca CLI returned an error')
    return { ok: false, errorCode: code, error: `${code}: ${message}` }
  }
  const result = parsed.result && typeof parsed.result === 'object' ? parsed.result : {}
  return { ok: true, result: result as Record<string, unknown> }
}

export function parseSelectAccountOutput(
  stdout: string,
  exitCode: number,
  timedOut = false,
  fallbackErrorCode: string | null = null
): SelectAccountResult {
  if (timedOut) {
    return {
      ok: false,
      activeAccountId: null,
      selectedAccountId: null,
      errorCode: 'cli_timeout',
      errorMessage: 'Account switch command timed out',
      timedOut: true
    }
  }
  try {
    const parsed = JSON.parse(stdout)
    if (parsed?.ok) {
      return {
        ok: true,
        activeAccountId: asString(parsed.result?.activeAccountId),
        selectedAccountId: asString(parsed.result?.selectedAccountId),
        errorCode: null,
        errorMessage: null,
        timedOut: false
      }
    }
    return {
      ok: false,
      activeAccountId: null,
      selectedAccountId: null,
      errorCode: asString(parsed?.error?.code) ?? fallbackErrorCode ?? `exit_${exitCode}`,
      errorMessage: sanitizeErrorText(asString(parsed?.error?.message) ?? 'Account switch failed'),
      timedOut: false
    }
  } catch {
    return {
      ok: false,
      activeAccountId: null,
      selectedAccountId: null,
      errorCode: fallbackErrorCode ?? `exit_${exitCode}`,
      errorMessage: 'Invalid response from orca account select',
      timedOut: false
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
        error: sanitizeErrorText(asString(parsed?.error?.code) ?? 'status_error')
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
        name: sanitizeErrorText(e.name, 80),
        hostPlatform: asString(e.hostPlatform)
      }))
  } catch {
    return []
  }
}

export function parseWorkingAgentsOutput(stdout: string): WorkingAgentSummaryV2[] {
  try {
    const parsed = JSON.parse(stdout)
    if (!parsed?.ok) return []
    const agents = Array.isArray(parsed.result?.agents) ? parsed.result.agents : []
    return agents
      .filter((a: any) => a?.state === 'working')
      .map((a: any) => ({
        sessionId: String(a.orcaSessionId ?? ''),
        agent: String(a.agent ?? 'unknown'),
        providerId: null,
        title: sanitizeErrorText(String(a.title ?? 'Agent Session'), 60),
        workspace: a.workspace ? sanitizeErrorText(String(a.workspace), 80) : null,
        kind: String(a.kind ?? 'chat')
      }))
  } catch {
    return []
  }
}

export class OrcaCliClient {
  public readonly cliPath: string

  constructor(
    private readonly runner?: CliRunner,
    cliPath = resolveOrcaCliPath()
  ) {
    this.cliPath = cliPath
    if (!this.runner) {
      this.runner = createDefaultCliRunner(cliPath)
    }
  }

  private exec(args: string[], timeoutMs: number): Promise<CliExecResult> {
    return this.runner!(args, timeoutMs)
  }

  async fetchFullAccountListRaw(now = Date.now()): Promise<
    | { ok: true; result: Record<string, unknown>; fetchedAt: number; durationMs: number }
    | { ok: false; errorCode: string; error: string; durationMs: number }
  > {
    const t0 = Date.now()
    const res = await this.exec(['account', 'list', '--json'], 15000)
    const durationMs = Date.now() - t0
    if (res.timedOut) return { ok: false, errorCode: 'cli_timeout', error: 'cli_timeout', durationMs }
    if (!res.stdout.trim()) {
      const code = res.errorCode ?? `exit_${res.exitCode}`
      const detail = sanitizeErrorText(res.stderr.trim() || code)
      return { ok: false, errorCode: code, error: detail, durationMs }
    }
    const parsed = parseEnvelopeJson(res.stdout)
    if (!parsed.ok) {
      return { ok: false, errorCode: parsed.errorCode, error: parsed.error, durationMs }
    }
    return { ok: true, result: parsed.result, fetchedAt: now, durationMs }
  }

  async fetchFastAgentSelectionRaw(cliAgentName: string): Promise<
    | { ok: true; result: Record<string, unknown> }
    | { ok: false; errorCode: string; error: string }
  > {
    const res = await this.exec(['account', 'list', '--agent', cliAgentName, '--json'], 5000)
    if (res.timedOut) return { ok: false, errorCode: 'cli_timeout', error: 'cli_timeout' }
    if (!res.stdout.trim()) {
      const code = res.errorCode ?? `exit_${res.exitCode}`
      return { ok: false, errorCode: code, error: sanitizeErrorText(res.stderr.trim() || code) }
    }
    return parseEnvelopeJson(res.stdout)
  }

  async selectAccount(cliAgentName: string, rawAccountId: string): Promise<SelectAccountResult> {
    const res = await this.exec(
      ['account', 'select', '--agent', cliAgentName, '--account', rawAccountId, '--json'],
      8000
    )
    if (res.timedOut) {
      return parseSelectAccountOutput('', res.exitCode, true, 'cli_timeout')
    }
    if (!res.stdout.trim()) {
      const code = res.errorCode ?? `exit_${res.exitCode}`
      return {
        ok: false,
        activeAccountId: null,
        selectedAccountId: null,
        errorCode: code,
        errorMessage: sanitizeErrorText(res.stderr.trim() || 'Empty response from CLI'),
        timedOut: false
      }
    }
    return parseSelectAccountOutput(res.stdout, res.exitCode, false, res.errorCode ?? null)
  }

  async fetchOrcaStatus(): Promise<OrcaStatusInfo> {
    const res = await this.exec(['status', '--json'], 5000)
    if (res.timedOut || !res.stdout.trim()) {
      const code = res.errorCode ?? `exit_${res.exitCode}`
      return {
        ok: false,
        running: false,
        reachable: false,
        state: 'unreachable',
        appVersion: null,
        error: res.timedOut ? 'cli_timeout' : sanitizeErrorText(res.stderr.trim() || code)
      }
    }
    return parseOrcaStatusOutput(res.stdout)
  }

  async fetchPairedEnvironments(): Promise<PairedEnvironmentInfo[]> {
    const res = await this.exec(['environment', 'list', '--json'], 5000)
    if (res.timedOut || !res.stdout.trim()) return []
    return parsePairedEnvironmentsOutput(res.stdout)
  }

  async fetchWorkingAgents(): Promise<WorkingAgentSummaryV2[]> {
    const res = await this.exec(['agent', 'list', '--json'], 5000)
    if (res.timedOut || !res.stdout.trim()) return []
    return parseWorkingAgentsOutput(res.stdout)
  }
}
