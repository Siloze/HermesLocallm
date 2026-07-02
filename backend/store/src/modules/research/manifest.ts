import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';
import type { ModuleCapabilityDefinition } from '@platform-core/module-registry/types';

const capabilities: ModuleCapabilityDefinition[] = [
  {
    id: 'research.open-activity',
    label: 'Ouvrir une session recherche',
    moduleId: 'research',
    buildAction: (payload: unknown) => {
      const data = (payload || {}) as { sourceRef?: string; route?: string };
      const session = String(data.sourceRef || '').trim();
      return {
        type: 'navigate',
        route: data.route || '/research',
        queryParams: session ? { session } : undefined,
      };
    },
  },
];

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'research',
  loadComponent: async () => (await import('./frontend/ui')).ResearchHubComponent,
  capabilities,
};
