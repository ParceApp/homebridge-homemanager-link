import { PlatformMetrics } from './platformMetrics.js';
import { platform } from 'node:os';
import { pathExists } from 'fs-extra/esm';
import { UixPlatformUi } from '../../platformUi/uixPlatformUi.js';
import { ServerSystemInfoDto, ServerSystemInfoDtoOsType } from '../../services/api/_gen/homemanagerCloudAPI.js';

export class UixPlatformMetrics extends PlatformMetrics {
  private _systemInfo?: ServerSystemInfoDto;

  constructor(protected readonly _ui: UixPlatformUi) {
    super();
  }

  async init(): Promise<void> {
    this._systemInfo = await this._checkSystemInfo();
    await super.init();
  }

  get systemInfo(): Promise<ServerSystemInfoDto> {
    return this._systemInfo
      ? Promise.resolve(this._systemInfo)
      : this._checkSystemInfo();
  }

  private async _checkSystemInfo(): Promise<ServerSystemInfoDto> {
    return {
      osType: await this._getOperatingSystem(),
      platformKind: 'UIX',
    };
  }

  private async _getOperatingSystem(): Promise<ServerSystemInfoDtoOsType> {
    const runningInDocker = Boolean(process.env.HOMEBRIDGE_CONFIG_UI === '1');
    if (runningInDocker) {
      return 'DOCKER';
    }

    const runningInSynologyPackage = Boolean(process.env.HOMEBRIDGE_SYNOLOGY_PACKAGE === '1');
    if (runningInSynologyPackage) {
      return 'SYNOLOGYPACKAGE';
    }

    if (await this.checkIfRunningOnRaspberryPi()) {
      return 'RASPBERRYPI';
    }

    const runningInPackageMode = Boolean(process.env.HOMEBRIDGE_APT_PACKAGE === '1');
    if (runningInPackageMode) {
      return 'PACKAGEMODE';
    }

    if (!runningInDocker && !runningInSynologyPackage && !runningInPackageMode && platform() === 'linux') {
      return 'LINUX';
    }

    if (platform() === 'freebsd') {
      return 'FREEBSD';
    }

    switch (platform()) {
    case 'darwin':
      return 'MACOS';
    case 'win32':
      return 'WINDOWS';
    case 'android':
      return 'ANDROID';
    default:
      return 'OTHER';
    }
  }

  private async checkIfRunningOnRaspberryPi(): Promise<boolean> {
    try {
      return await pathExists('/usr/bin/vcgencmd') && await pathExists('/usr/bin/raspi-config');
    } catch (e) {
      return false;
    }
  }
}