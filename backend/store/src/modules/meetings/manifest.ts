import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'meetings',
  loadComponent: async () => (await import('./frontend/ui')).MeetingsStudioComponent,
};
