import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';
import type { ModuleCapabilityDefinition } from '@platform-core/module-registry/types';

const capabilities: ModuleCapabilityDefinition[] = [
  {
    id: 'documents.open-activity',
    label: 'Ouvrir un document',
    moduleId: 'documents',
    buildAction: (payload: unknown) => {
      const data = (payload || {}) as { sourceRef?: string; route?: string };
      const doc = String(data.sourceRef || '').trim();
      return {
        type: 'navigate',
        route: data.route || '/documents',
        queryParams: doc ? { doc } : undefined,
      };
    },
  },
];

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'documents',
  loadComponent: async () => (await import('./frontend/ui')).DocumentsHubComponent,
  capabilities,
};
