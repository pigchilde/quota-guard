import {
  sanitizeErrorText,
  type ProviderId,
  type RawFullSnapshotV2,
  type RawProviderParseResult
} from '../types'
import { antigravityAdapter } from './antigravity'
import { codexAdapter } from './codex'
import { BUILTIN_PASSIVE_SPECS, createPassiveAdapter } from './passive'
import { asRecord, asString, type ProviderAdapter } from './types'
import { zcodeAdapter } from './zcode'

const KNOWN_RATE_LIMIT_KEYS = new Set<string>([
  'codex',
  'antigravity',
  'zcode',
  ...BUILTIN_PASSIVE_SPECS.map((s) => s.rateLimitKey)
])

function isRateLimitEntryObject(key: string, val: unknown): val is Record<string, unknown> {
  if (KNOWN_RATE_LIMIT_KEYS.has(key)) return false
  if (key.endsWith('Configured') || key.endsWith('Target') || key.endsWith('Revision')) return false
  if (key.startsWith('inactive') || key.endsWith('Accounts') || key.endsWith('Reads')) return false
  const rec = asRecord(val)
  if (!rec) return false
  return typeof rec.provider === 'string' && typeof rec.status === 'string'
}

export class ProviderRegistry {
  private readonly adapters = new Map<ProviderId, ProviderAdapter>()

  constructor(initialAdapters?: ProviderAdapter[]) {
    const list = initialAdapters ?? [
      codexAdapter,
      antigravityAdapter,
      zcodeAdapter,
      ...BUILTIN_PASSIVE_SPECS.map((spec) => createPassiveAdapter(spec))
    ]
    for (const adapter of list) {
      this.adapters.set(adapter.id, adapter)
    }
  }

  register(adapter: ProviderAdapter): void {
    this.adapters.set(adapter.id, adapter)
  }

  get(providerId: ProviderId): ProviderAdapter | undefined {
    return this.adapters.get(providerId)
  }

  all(): ProviderAdapter[] {
    return Array.from(this.adapters.values())
  }

  findByLaunchAgent(agentName: string): ProviderAdapter | undefined {
    for (const adapter of this.adapters.values()) {
      if (adapter.matchesLaunchAgent?.(agentName)) return adapter
    }
    return undefined
  }

  findByWorkingAgent(agentName: string): ProviderAdapter | undefined {
    for (const adapter of this.adapters.values()) {
      if (adapter.matchesWorkingAgent?.(agentName)) return adapter
    }
    return undefined
  }

  parseFullSnapshot(
    resultNode: Record<string, unknown>,
    now: number,
    durationMs: number
  ): RawFullSnapshotV2 {
    const providers: RawProviderParseResult[] = []

    for (const adapter of this.adapters.values()) {
      providers.push(this.safeParse(adapter, resultNode, now))
    }

    // Dynamically discover any unknown future providers inside rateLimits
    const rateLimits = asRecord(resultNode.rateLimits)
    if (rateLimits) {
      for (const [key, val] of Object.entries(rateLimits)) {
        if (!isRateLimitEntryObject(key, val)) continue
        const providerId = (asString(val.provider) ?? key) as ProviderId
        if (this.adapters.has(providerId)) continue
        const dynamicAdapter = createPassiveAdapter({
          id: providerId,
          displayName: providerId.charAt(0).toUpperCase() + providerId.slice(1),
          rateLimitKey: key
        })
        providers.push(this.safeParse(dynamicAdapter, resultNode, now))
      }
    }

    return {
      fetchedAt: now,
      durationMs,
      providers
    }
  }

  private safeParse(
    adapter: ProviderAdapter,
    resultNode: Record<string, unknown>,
    now: number
  ): RawProviderParseResult {
    try {
      return adapter.parseFullSnapshot(resultNode, now)
    } catch (err) {
      const msg = sanitizeErrorText(err instanceof Error ? err.message : String(err))
      return {
        providerId: adapter.id,
        displayName: adapter.displayName,
        observation: 'error',
        observationReason: msg || 'Adapter parse error',
        accountListAuthoritative: false,
        capabilities: adapter.baseCapabilities,
        activeAccountKey: null,
        selectedAccountKey: null,
        hasWslAccounts: false,
        accounts: [],
        systemDefaultShareKey: null,
        systemDefaultMaskedLabel: null,
        parseError: msg || 'Adapter parse error'
      }
    }
  }
}

export function createDefaultRegistry(): ProviderRegistry {
  return new ProviderRegistry()
}
