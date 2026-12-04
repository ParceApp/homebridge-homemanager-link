import {
  ServerBridgeDto,
  ServerBridgeEventDto,
  ServerIntegrationDto,
  ServerSystemInfoDto,
  ServerSystemStatusDto,
} from '../../services/api/_gen/homemanagerCloudAPI.js';

/**
 * PlatformMetrics are platform management UI specific (e.g. Homebridge Config UI X)
 * and provide metrics data about the platform, its integrations and bridges, and system status.
 */
export abstract class PlatformMetrics {
  public abstract start(): Promise<void>

  public abstract stop(): Promise<void>

  abstract get systemInfo(): Promise<ServerSystemInfoDto>

  abstract get systemStatus(): Promise<ServerSystemStatusDto>

  abstract get integrations(): Promise<ServerIntegrationDto[]>

  abstract get bridges(): Promise<ServerBridgeDto[]>

  abstract bridgesAtShutdown(): Promise<ServerBridgeDto[]>

  abstract get bridgeEvents(): ServerBridgeEventDto[]

  abstract acknowledgeBridgeEvents(lastId: string): void

  abstract clearBridgeEvents(): void
}
