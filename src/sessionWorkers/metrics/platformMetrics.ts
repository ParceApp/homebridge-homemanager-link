import {
  ServerBridgeDto,
  ServerBridgeEventDto,
  ServerIntegrationDto,
  ServerSystemInfoDto,
  ServerSystemStatusDto,
} from '../../services/api/_gen/homemanagerCloudAPI.js';

export abstract class PlatformMetrics {
  // @ts-expect-error This is an abstract class, so we don't need to implement this method here
  public start(): Promise<void> {}

  // @ts-expect-error This is an abstract class, so we don't need to implement this method here
  public stop(): Promise<void> {}

  abstract get systemInfo(): Promise<ServerSystemInfoDto>

  abstract get systemStatus(): Promise<ServerSystemStatusDto>

  abstract get integrations(): Promise<ServerIntegrationDto[]>

  abstract get bridges(): Promise<ServerBridgeDto[]>

  abstract bridgesAtShutdown(): Promise<ServerBridgeDto[]>

  abstract get bridgeEvents(): ServerBridgeEventDto[]

  abstract acknowledgeBridgeEvents(lastId: string): void

  abstract clearBridgeEvents(): void
}
