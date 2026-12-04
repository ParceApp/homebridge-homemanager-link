import type { API } from 'homebridge';

import { HomemanagerLinkPlatform } from './platform.ts';
import { PLATFORM_NAME } from './settings.ts';

export default (api: API) => {
  api.registerPlatform(PLATFORM_NAME, HomemanagerLinkPlatform);
};
