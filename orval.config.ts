import { defineConfig } from 'orval';

export default defineConfig({
  integrationStoreApi: {
    input: {
      target: 'http://localhost:3003/v1/api-json',
      filters: {
        mode: 'include',
        tags: ['Servers (Homebridge plugin)', 'ServerAuth'],
      },
    },
    output: {
      client: 'axios',
      target: 'src/services/api/_gen',
    },
  },
});
