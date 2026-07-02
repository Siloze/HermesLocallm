import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';
import type { ModuleCapabilityDefinition } from '@platform-core/module-registry/types';

const capabilities: ModuleCapabilityDefinition[] = [
  {
    id: 'browser.open-activity',
    label: 'Ouvrir le module browser',
    moduleId: 'browser',
    buildAction: (payload: unknown) => {
      const data = (payload || {}) as { route?: string };
      return {
        type: 'navigate',
        route: data.route || '/browser',
      };
    },
  },
];

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'browser',
  loadComponent: async () => (await import('./frontend/ui')).BrowserStudioComponent,
  capabilities,
};
