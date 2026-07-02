import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'dashboard',
  loadComponent: async () => (await import('./frontend/ui')).DashboardComponent,
};
