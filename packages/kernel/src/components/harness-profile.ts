import { Context, Service } from 'cordis'
import type { HarnessProfile } from '@workbench/shared'
import '../services/storage.js'

declare module 'cordis' {
  interface Context {
    harnessProfile: HarnessProfileService
  }
}

const STORAGE_NS = 'comp-harness-profile'
const KEY_PROFILES = 'profiles'

const BUILTIN_DEFAULT_PROFILES: HarnessProfile[] = [
  {
    harnessId: 'dsh',
    displayName: 'DeepSeek Harness',
    enabled: true,
    avatarIcon: 'dsh-native',
    avatarColor: '#2B5B84',
  },
]

/**
 * `comp-harness-profile` — Pure declarative metadata registry for Harness display names,
 * enablement state, and avatar SVG/color identity (strictly decoupled from permission rules).
 */
export class HarnessProfileService extends Service {
  static inject = ['storage']

  private profiles = new Map<string, HarnessProfile>()

  constructor(ctx: Context) {
    super(ctx, 'harnessProfile')
    for (const profile of BUILTIN_DEFAULT_PROFILES) {
      this.profiles.set(profile.harnessId, { ...profile })
    }
  }

  async [Service.init](): Promise<void> {
    const saved = await this.ctx.storage.namespace(STORAGE_NS).get<HarnessProfile[]>(KEY_PROFILES)
    if (Array.isArray(saved)) {
      for (const item of saved) {
        if (item && typeof item.harnessId === 'string' && item.harnessId) {
          this.profiles.set(item.harnessId, {
            harnessId: item.harnessId,
            displayName: String(item.displayName || item.harnessId),
            enabled: item.enabled !== false,
            ...(item.avatarIcon ? { avatarIcon: String(item.avatarIcon) } : {}),
            ...(item.avatarColor ? { avatarColor: String(item.avatarColor) } : {}),
          })
        }
      }
    }
  }

  private async persist(): Promise<void> {
    await this.ctx.storage.namespace(STORAGE_NS).set(KEY_PROFILES, this.list())
  }

  list(): HarnessProfile[] {
    return [...this.profiles.values()].map((p) => ({ ...p }))
  }

  get(harnessId: string): HarnessProfile | undefined {
    const found = this.profiles.get(harnessId)
    return found ? { ...found } : undefined
  }

  async upsert(profile: HarnessProfile): Promise<HarnessProfile> {
    if (!profile.harnessId || !profile.displayName) {
      throw new Error('HarnessProfile requires non-empty harnessId and displayName')
    }
    const clean: HarnessProfile = {
      harnessId: profile.harnessId.trim(),
      displayName: profile.displayName.trim(),
      enabled: Boolean(profile.enabled),
      ...(profile.avatarIcon ? { avatarIcon: profile.avatarIcon } : {}),
      ...(profile.avatarColor ? { avatarColor: profile.avatarColor } : {}),
    }
    this.profiles.set(clean.harnessId, clean)
    await this.persist()
    return { ...clean }
  }

  async setEnabled(harnessId: string, enabled: boolean): Promise<HarnessProfile> {
    const existing = this.profiles.get(harnessId)
    if (!existing) {
      throw new Error(`Unknown harness profile "${harnessId}"`)
    }
    const updated: HarnessProfile = { ...existing, enabled }
    this.profiles.set(harnessId, updated)
    await this.persist()
    return { ...updated }
  }

  async remove(harnessId: string): Promise<boolean> {
    const deleted = this.profiles.delete(harnessId)
    if (deleted) await this.persist()
    return deleted
  }
}
