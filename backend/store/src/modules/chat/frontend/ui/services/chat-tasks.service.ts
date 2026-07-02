import { Injectable } from '@angular/core';
import { Observable, map } from 'rxjs';

import { BrowserTransportService } from '@platform-core/services/browser-transport.service';

export interface ModularChatTask {
  id: string;
  name: string;
  description?: string | null;
  schedule_type: 'cron' | 'interval' | 'once';
  cron_expression?: string | null;
  interval?: string | null;
  at?: string | null;
  timezone: string;
  session_id?: string | null;
  enabled: boolean;
  last_run?: string | null;
  next_run?: string | null;
}

interface SchedulerTasksResponse {
  tasks: ModularChatTask[];
}

export interface SchedulerTriggerResponse {
  success: boolean;
  task_id: string;
  error?: string;
}

export interface TaskRun {
  jobId: string;
  task_id?: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string | null;
  summary?: string | null;
  [key: string]: unknown;
}

interface SchedulerTaskRunsResponse {
  runs: TaskRun[];
}

@Injectable({
  providedIn: 'root',
})
export class ChatTasksService {
  private readonly basePath = '/platform/backend/m/scheduler';

  constructor(private readonly browserTransport: BrowserTransportService) {}

  loadTasks(): Observable<ModularChatTask[]> {
    return this.browserTransport
      .get<SchedulerTasksResponse>(`${this.basePath}/tasks`)
      .pipe(
        map((response) => [...(response.tasks || [])].sort((left, right) => {
          if (left.enabled !== right.enabled) {
            return left.enabled ? -1 : 1;
          }
          const leftNextRun = left.next_run || '';
          const rightNextRun = right.next_run || '';
          if (leftNextRun && rightNextRun && leftNextRun !== rightNextRun) {
            return leftNextRun.localeCompare(rightNextRun);
          }
          return left.name.localeCompare(right.name);
        }))
      );
  }

  triggerTask(taskId: string): Observable<SchedulerTriggerResponse> {
    return this.browserTransport.post<SchedulerTriggerResponse>(
      `${this.basePath}/trigger/${encodeURIComponent(taskId)}`,
      {}
    );
  }

  getTaskRuns(taskId: string, limit: number = 10): Observable<TaskRun[]> {
    return this.browserTransport
      .get<SchedulerTaskRunsResponse>(`${this.basePath}/tasks/${encodeURIComponent(taskId)}/runs`, {
        query: { limit },
      })
      .pipe(map((response) => response.runs || []));
  }

  getScheduleDescription(task: ModularChatTask): string {
    switch (task.schedule_type) {
      case 'cron':
        return task.cron_expression ? `Cron: ${task.cron_expression}` : 'Cron';
      case 'interval':
        return task.interval ? `Every ${task.interval}` : 'Interval';
      case 'once':
        return task.at ? `Once at ${new Date(task.at).toLocaleString()}` : 'Once';
      default:
        return 'Unknown schedule';
    }
  }
}
