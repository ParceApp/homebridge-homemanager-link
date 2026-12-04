import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import { HomemanagerLinkCore } from './core.js';
import { DEFAULT_API_BASE_URL, PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

export class HomemanagerLinkPlatform implements DynamicPlatformPlugin {
  public readonly core: HomemanagerLinkCore | null = null;
  private readonly cachedAccessories: Map<string, PlatformAccessory> = new Map();

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    const apiBaseUrl = typeof this.config.apiBaseUrl === 'string' && this.config.apiBaseUrl.trim() !== ''
      ? this.config.apiBaseUrl
      : DEFAULT_API_BASE_URL;

    try {
      this.core = new HomemanagerLinkCore({
        storagePath: this.api.user.storagePath(),
        apiBaseUrl,
        log: this.log,
        api: this.api,
      });
    } catch (err) {
      this.log.error(`Homemanager Link disabled: ${err instanceof Error ? err.message : String(err)}`);
    }

    this.api.on('didFinishLaunching', () => {
      // Unregister any obsolete cached accessories from earlier template versions
      if (this.cachedAccessories.size > 0) {
        const toRemove = Array.from(this.cachedAccessories.values());
        this.log.info(`Removing ${toRemove.length} legacy cached accessories...`);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRemove);
        this.cachedAccessories.clear();
      }

      void this.core?.start();
    });

    this.api.on('shutdown', () => {
      this.core?.stop();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    // Store cached accessories to safely unregister them on startup
    this.cachedAccessories.set(accessory.UUID, accessory);
  }
}
