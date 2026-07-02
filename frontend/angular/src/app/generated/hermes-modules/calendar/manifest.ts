import { CalendarUpcomingWidgetComponent } from './frontend/ui';
import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';
import type { ModuleCapabilityDefinition } from '@platform-core/module-registry/types';

interface EmailToCalendarPayload {
  subject?: string;
  senderName?: string;
  senderEmail?: string;
  bodySnippet?: string;
  receivedAt?: string;
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, maxLength - 1)}…`;
}

function buildDescriptionFromEmail(payload: EmailToCalendarPayload): string {
  const lines: string[] = ['Suivi email.'];
  if (payload.senderName || payload.senderEmail) {
    lines.push(`Expéditeur: ${payload.senderName || payload.senderEmail}`);
  }
  if (payload.receivedAt) {
    lines.push(`Reçu le: ${payload.receivedAt}`);
  }
  if (payload.bodySnippet) {
    lines.push('');
    lines.push('Contexte:');
    lines.push(truncateText(payload.bodySnippet, 400));
  }
  return lines.join('\n');
}

const capabilities: ModuleCapabilityDefinition[] = [
  {
    id: 'calendar.create-event-from-email',
    label: 'Créer un événement depuis un email',
    moduleId: 'calendar',
    description: 'Ouvre le calendrier avec un formulaire d’événement prérempli depuis un email.',
    buildAction: (payload: unknown) => {
      const data = (payload || {}) as EmailToCalendarPayload;
      const subject = (data.subject || '').trim() || 'Suivi email';
      return {
        type: 'navigate',
        route: '/calendar',
        queryParams: {
          intent: 'create-event-from-email',
          title: truncateText(`Suivi: ${subject}`, 120),
          description: buildDescriptionFromEmail(data),
        },
      };
    },
  },
];

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'calendar',
  loadComponent: async () => (await import('./frontend/ui')).CalendarHubComponent,
  dashboardWidgets: [
    {
      id: 'calendar-upcoming',
      title: 'Événements à venir',
      icon: 'calendar-days',
      size: 'full',
      order: 15,
      component: CalendarUpcomingWidgetComponent,
      moduleId: 'calendar',
    },
  ],
  capabilities,
};
