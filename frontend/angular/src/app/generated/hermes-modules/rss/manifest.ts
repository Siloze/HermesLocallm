import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'rss',
  loadComponent: async () => (await import('./frontend/ui')).RssHubComponent,
};
