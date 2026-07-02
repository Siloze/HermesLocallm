import { KnowledgeSourcesWidgetComponent } from './frontend/ui';
import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'knowledge',
  loadComponent: async () => (await import('./frontend/ui')).FilesPageComponent,
  dashboardWidgets: [
    {
      id: 'knowledge-sources',
      title: 'Knowledge Sources',
      icon: 'brain',
      size: 'medium',
      order: 50,
      component: KnowledgeSourcesWidgetComponent,
      moduleId: 'knowledge',
    },
  ],
};
