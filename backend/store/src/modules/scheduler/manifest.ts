import type { FrontendModuleManifest } from '@platform-core/module-registry/runtime-types';
import type { ModuleCapabilityDefinition } from '@platform-core/module-registry/types';
import type { CreateScheduledTaskRequest } from './frontend/ui';

interface SchedulerOpenBuilderPayload {
  preset?: Partial<CreateScheduledTaskRequest>;
}

interface SchedulerCreateTaskPayload {
  request?: CreateScheduledTaskRequest;
}

function stringifyPreset(preset: Partial<CreateScheduledTaskRequest> | undefined): string | null {
  if (!preset || Object.keys(preset).length === 0) {
    return null;
  }
  try {
    return JSON.stringify(preset);
  } catch {
    return null;
  }
}

const capabilities: ModuleCapabilityDefinition[] = [
  {
    id: 'scheduler.open-activity',
    label: 'Ouvrir une activité scheduler',
    moduleId: 'scheduler',
    description: 'Ouvre la tâche et éventuellement le run liés à une activité.',
    buildAction: (payload: unknown) => {
      const data = (payload || {}) as { sourceRef?: string; route?: string };
      const ref = String(data.sourceRef || '').trim();
      const [task, run] = ref.includes(':') ? ref.split(':', 2) : [ref, ''];
      const queryParams: Record<string, string> = {};
      if (task) {
        queryParams['task'] = task;
      }
      if (run) {
        queryParams['run'] = run;
      }
      return {
        type: 'navigate',
        route: data.route || '/scheduler',
        queryParams,
      };
    },
  },
  {
    id: 'scheduler.open-task-builder',
    label: 'Ouvrir le builder Tâches',
    moduleId: 'scheduler',
    description: 'Ouvre la page tâches avec formulaire pré-rempli.',
    buildAction: (payload: unknown) => {
      const data = (payload || {}) as SchedulerOpenBuilderPayload;
      const queryParams: Record<string, string> = {
        intent: 'open-task-builder',
      };
      const preset = stringifyPreset(data.preset);
      if (preset) {
        queryParams['preset'] = preset;
      }
      return {
        type: 'navigate',
        route: '/scheduler',
        queryParams,
      };
    },
  },
  {
    id: 'scheduler.create-task',
    label: 'Créer une tâche planifiée',
    moduleId: 'scheduler',
    description: 'Crée une tâche via l’API scheduler.',
    buildAction: (payload: unknown) => {
      const data = (payload || {}) as SchedulerCreateTaskPayload;
      if (!data.request) {
        return null;
      }
      return {
        type: 'request',
        method: 'POST',
        url: '/platform/backend/m/scheduler/tasks',
        body: data.request,
      };
    },
  },
];

export const frontendManifest: FrontendModuleManifest = {
  moduleId: 'scheduler',
  loadComponent: async () => (await import('./frontend/ui')).SchedulerHubComponent,
  capabilities,
};
