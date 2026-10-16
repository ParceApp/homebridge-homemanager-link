import { getHomemanagerCloudAPI } from './_gen/homemanagerCloudAPI.js';
import { AxiosInstance } from 'axios';

export type HmCloudApiClient = ReturnType<typeof getHomemanagerCloudAPI>;
export const createHmCloudApiClient = (axiosInstance: AxiosInstance): HmCloudApiClient => getHomemanagerCloudAPI(axiosInstance);

export const buildAuthHeaders = (apiKey: string) => {
  return {
    Authorization: `Bearer ${apiKey}`,
  };
};