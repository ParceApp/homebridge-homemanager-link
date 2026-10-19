import { ServerSystemInfoDto } from '../../services/api/_gen/homemanagerCloudAPI.js';

export abstract class PlatformMetrics {
  // @ts-expect-error This is an abstract class, so we don't need to implement this method here
  public init(): Promise<void> {}

  abstract get systemInfo(): Promise<ServerSystemInfoDto>
}