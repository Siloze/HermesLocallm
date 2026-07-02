import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';
import { EmailSummaryWidgetComponent } from './frontend/ui';

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'email',
  loadComponent: async () => (await import('./frontend/ui')).EmailHubComponent,
  dashboardWidgets: [
    {
      id: 'email-summary',
      title: 'Email Summary',
      icon: 'envelope',
      size: 'full',
      order: 10,
      component: EmailSummaryWidgetComponent,
      moduleId: 'email',
    },
  ],
};
