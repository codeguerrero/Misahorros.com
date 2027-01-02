import { bindings, defineConfig } from 'cf/config';
import * as entrypoint from './server/worker.js' with { type: 'cf-worker' };

export default defineConfig(({ mode, isPreview }) => {
  const isProd = mode === 'production' && !isPreview;

  return {
    worker: {
      name: mode === 'staging' ? 'misahorros-staging' : 'misahorros',
      entrypoint,
      compatibilityDate: '2026-12-08',
      assets: {
        notFoundHandling: 'single-page-application',
        runWorkerFirst: ['/api/*'],
      },
      ...(isProd ? { domains: ['misahorros.guarotech.com'] } : {}),
      env: {
        DATABASE_URL: bindings.secret(),
        APP_TZ: bindings.text('America/Caracas'),
      },
    },
  };
});
