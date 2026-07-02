import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';
import type { ModuleCapabilityDefinition } from '@platform-core/module-registry/types';

const capabilities: ModuleCapabilityDefinition[] = [
  {
    id: 'chat.open-activity',
    label: 'Ouvrir une conversation du chat',
    moduleId: 'chat',
    buildAction: (payload: unknown) => {
      const data = (payload || {}) as { sourceRef?: string; route?: string };
      const conversation = String(data.sourceRef || '').trim();
      return {
        type: 'navigate',
        route: data.route || '/chat',
        queryParams: conversation ? { conversation } : undefined,
      };
    },
  },
];

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'chat',
  loadComponent: async () => (await import('./frontend/ui')).ChatComponent,
  capabilities,
};
