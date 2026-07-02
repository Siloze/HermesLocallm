import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable, Subject, Subscription } from 'rxjs';
import { finalize, map, tap } from 'rxjs/operators';

import {
  BrowserSseEvent,
  BrowserTransportService,
} from '@platform-core/services/browser-transport.service';

export interface ScheduledTask {
  id: string;
  name: string;
  description?: string | null;
  schedule_type: 'cron' | 'interval' | 'once';
  cron_expression?: string | null;
  interval?: string | null;
  at?: string | null;
  timezone: string;
  message: string;
  session_id?: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
  last_run?: string | null;
  next_run?: string | null;
}

export interface ConversationOption {
  id: string;
  title?: string;
  updated_at?: string;
}

export interface TaskRun {
  jobId: string;
  task_id?: string;
  session_id?: string | null;
  status: string;
  startedAt?: string;
  finishedAt?: string | null;
  durationMs?: number;
  error?: string | null;
  summary?: string | null;
  task_status?: string | null;
  task_success?: boolean | null;
  contract_version?: string | null;
  execution_date?: string | null;
  outputs?: string[];
  files_created?: string[];
  files_modified?: string[];
  agents_used?: string[];
  assumptions?: string[];
  contract_errors?: string[];
  next_steps?: string[];
  raw_format?: string | null;
  contract?: SchedulerTaskContract | null;
  [key: string]: unknown;
}

export interface SchedulerTaskContract {
  version?: string | null;
  task_status?: string | null;
  execution_date?: string | null;
  summary?: string | null;
  agents_used?: string[];
  outputs?: string[];
  files_created?: string[];
  files_modified?: string[];
  assumptions?: string[];
  errors?: string[];
  next_steps?: string[];
  success?: boolean | null;
  raw_format?: string | null;
}

export interface SchedulerRunEvent {
  phase: 'started' | 'progress' | 'finished';
  taskId: string;
  jobId: string;
  sessionId?: string | null;
  status: string;
  summary?: string | null;
  error?: string | null;
}

interface SchedulerTaskRunsResponse {
  runs: TaskRun[];
}

interface ChatHistoryAgentDispatchEvent {
  id?: string;
  source?: string;
  agent_id?: string;
  agent_name?: string;
  phase?: string;
  status?: string;
  display_line?: string;
  child_session_key?: string;
  turn_id?: string;
  timestamp?: string | null;
}

export interface ChatHistorySubagentEvent {
  id?: string;
  source?: string;
  agent_id?: string;
  agent_name?: string;
  child_session_key?: string;
  child_session_id?: string | null;
  announce_type?: string;
  ui_event?: string;
  phase?: string;
  display_line?: string;
  task?: string;
  status?: string;
  result?: string;
  stats?: string | null;
  action?: string | null;
  timestamp?: string | null;
}

interface ChatHistoryMessage {
  id: string;
  role: string;
  content: unknown;
  timestamp?: string | null;
  is_final?: boolean;
  turn_id?: string | null;
}

export interface ChatHistoryResponse {
  session_key: string | null;
  messages: ChatHistoryMessage[];
  subagent_events?: ChatHistorySubagentEvent[];
  agent_dispatch_events?: ChatHistoryAgentDispatchEvent[];
  total: number;
}

export interface CreateScheduledTaskRequest {
  name: string;
  description?: string;
  schedule_type: 'cron' | 'interval' | 'once';
  cron_expression?: string;
  interval?: string;
  at?: string;
  timezone?: string;
  message: string;
  session_id?: string;
  enabled?: boolean;
}

export interface UpdateScheduledTaskRequest {
  name?: string;
  description?: string;
  schedule_type?: 'cron' | 'interval' | 'once';
  cron_expression?: string;
  interval?: string;
  at?: string;
  timezone?: string;
  message?: string;
  session_id?: string;
  enabled?: boolean;
}

@Injectable({
  providedIn: 'root'
})
export class ScheduledTasksService {
  private readonly apiURL = '/platform/backend/m/scheduler';

  // State management
  private _tasks = new BehaviorSubject<ScheduledTask[]>([]);
  public tasks$ = this._tasks.asObservable();

  private _isLoading = new BehaviorSubject<boolean>(false);
  public isLoading$ = this._isLoading.asObservable();
  private readonly _runEvents = new Subject<SchedulerRunEvent>();
  public readonly runEvents$ = this._runEvents.asObservable();
  private readonly activeRunTracking = new Map<string, Subscription>();

  // Cron presets for common schedules
  public readonly cronPresets = [
    { label: 'Every hour', value: '0 * * * *', description: 'Runs at the start of every hour' },
    { label: 'Every day at 9 AM', value: '0 9 * * *', description: 'Runs daily at 9:00 AM' },
    { label: 'Every day at 5 PM', value: '0 17 * * *', description: 'Runs daily at 5:00 PM' },
    { label: 'Every Monday at 9 AM', value: '0 9 * * 1', description: 'Runs every Monday at 9:00 AM' },
    { label: 'Every weekday at 9 AM', value: '0 9 * * 1-5', description: 'Runs Monday-Friday at 9:00 AM' },
    { label: 'Every week on Sunday', value: '0 9 * * 0', description: 'Runs every Sunday at 9:00 AM' },
  ];

  // Interval presets
  public readonly intervalPresets = [
    { label: 'Every 15 minutes', value: '15m' },
    { label: 'Every 30 minutes', value: '30m' },
    { label: 'Every hour', value: '1h' },
    { label: 'Every 2 hours', value: '2h' },
    { label: 'Every 6 hours', value: '6h' },
    { label: 'Every 12 hours', value: '12h' },
    { label: 'Every day', value: '24h' },
  ];

  constructor(private readonly transport: BrowserTransportService) {}

  // ============================================================================
  // API Methods
  // ============================================================================

  loadTasks(): Observable<ScheduledTask[]> {
    this._isLoading.next(true);
    return this.transport.get<{ tasks: ScheduledTask[] }>(`${this.apiURL}/tasks`).pipe(
      map((response) => response.tasks || []),
      tap(tasks => {
        this._tasks.next(tasks);
      }),
      finalize(() => this._isLoading.next(false))
    );
  }

  getTask(taskId: string): Observable<ScheduledTask> {
    return this.transport.get<ScheduledTask>(`${this.apiURL}/tasks/${encodeURIComponent(taskId)}`);
  }

  createTask(request: CreateScheduledTaskRequest): Observable<ScheduledTask> {
    return this.transport.post<ScheduledTask>(`${this.apiURL}/tasks`, request).pipe(
      tap(task => {
        const current = this._tasks.value;
        this._tasks.next([task, ...current]);
      })
    );
  }

  updateTask(
    taskId: string,
    request: UpdateScheduledTaskRequest
  ): Observable<ScheduledTask> {
    return this.transport.patch<ScheduledTask>(
      `${this.apiURL}/tasks/${encodeURIComponent(taskId)}`,
      request,
    ).pipe(
      tap(updated => {
        const current = this._tasks.value;
        const index = current.findIndex(t => t.id === taskId);
        if (index !== -1) {
          current[index] = updated;
          this._tasks.next([...current]);
        }
      })
    );
  }

  deleteTask(taskId: string): Observable<{ok: boolean; message: string}> {
    return this.transport.delete<{ok: boolean; message: string}>(
      `${this.apiURL}/tasks/${encodeURIComponent(taskId)}`
    ).pipe(
      tap(() => {
        const current = this._tasks.value;
        this._tasks.next(current.filter(t => t.id !== taskId));
      })
    );
  }

  toggleTask(taskId: string, enabled: boolean): Observable<ScheduledTask> {
    return this.transport.post<ScheduledTask>(
      `${this.apiURL}/tasks/${encodeURIComponent(taskId)}/toggle`,
      {},
      { query: { enabled } }
    ).pipe(
      tap(updated => {
        const current = this._tasks.value;
        const index = current.findIndex(t => t.id === taskId);
        if (index !== -1) {
          current[index] = updated;
          this._tasks.next([...current]);
        }
      })
    );
  }

  getTaskRuns(taskId: string, limit: number = 50): Observable<TaskRun[]> {
    return this.transport.get<SchedulerTaskRunsResponse>(
      `${this.apiURL}/tasks/${encodeURIComponent(taskId)}/runs`,
      { query: { limit } }
    ).pipe(
      map((response) => {
        const runs = response.runs || [];
        return [...runs].sort((left, right) => {
          const leftTs = Date.parse(String(left.startedAt || left.finishedAt || '')) || 0;
          const rightTs = Date.parse(String(right.startedAt || right.finishedAt || '')) || 0;
          return rightTs - leftTs;
        });
      }),
    );
  }

  downloadRunFile(taskId: string, jobId: string, value: string): Observable<Blob> {
    return this.transport.getBlob(
      `${this.apiURL}/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(jobId)}/files/download`,
      { query: { value } },
    );
  }

  triggerTask(taskId: string): Observable<{ success: boolean; task_id: string; run: TaskRun }> {
    return this.transport.post<{ success: boolean; task_id: string; run: TaskRun }>(
      `${this.apiURL}/trigger/${encodeURIComponent(taskId)}`,
      {},
    ).pipe(
      tap((response) => {
        const run = response?.run;
        if (!run || !run.jobId) {
          return;
        }
        const initialStatus = this.normalizeRunStatus(String(run.status || run.task_status || 'running'));
        this._runEvents.next({
          phase: 'started',
          taskId,
          jobId: run.jobId,
          sessionId: typeof run.session_id === 'string' ? run.session_id : null,
          status: initialStatus,
          summary: typeof run.summary === 'string' ? run.summary : null,
          error: typeof run.error === 'string' ? run.error : null,
        });
        this.trackRunLifecycle(taskId, run);
      }),
    );
  }

  getTaskChatHistory(sessionId: string, limit: number = 200): Observable<ChatHistoryResponse> {
    return this.transport.get<ChatHistoryResponse>('/platform/backend/m/chat/history', {
      query: { session_key: sessionId, limit },
    });
  }

  streamTaskSession(sessionId: string, taskId?: string | null): Observable<BrowserSseEvent<string>> {
    return this.transport.streamSse<BrowserSseEvent<string>>('/platform/backend/m/scheduler/stream', {
      query: { session_key: sessionId, task_id: taskId || undefined },
    });
  }

  getConversations(): Observable<ConversationOption[]> {
    return this.transport.get<{conversations: ConversationOption[]}>(`${this.apiURL}/conversations`).pipe(
      map(response => response.conversations)
    );
  }

  private trackRunLifecycle(taskId: string, run: TaskRun): void {
    const jobId = String(run.jobId || '').trim();
    if (!jobId) {
      return;
    }
    const sessionId = typeof run.session_id === 'string' ? run.session_id.trim() : '';
    if (!sessionId) {
      this.scheduleRunSnapshot(taskId, jobId, 2500);
      return;
    }

    const trackingKey = `${taskId}:${jobId}`;
    if (this.activeRunTracking.has(trackingKey)) {
      return;
    }

    const subscription = this.streamTaskSession(sessionId, taskId).subscribe({
      next: (event) => {
        const eventName = String(event?.event || '').trim().toLowerCase();
        if (!eventName || eventName === 'session') {
          return;
        }
        this._runEvents.next({
          phase: 'progress',
          taskId,
          jobId,
          sessionId,
          status: 'running',
        });

        if (eventName === 'done' || eventName === 'error') {
          this.stopRunTracking(trackingKey);
          this.resolveRunFromSnapshot(taskId, jobId, sessionId);
        }
      },
      error: () => {
        this.stopRunTracking(trackingKey);
        this.scheduleRunSnapshot(taskId, jobId, 2000, sessionId);
      },
      complete: () => {
        this.stopRunTracking(trackingKey);
        this.scheduleRunSnapshot(taskId, jobId, 1500, sessionId);
      },
    });

    this.activeRunTracking.set(trackingKey, subscription);
  }

  private stopRunTracking(trackingKey: string): void {
    const subscription = this.activeRunTracking.get(trackingKey);
    if (!subscription) {
      return;
    }
    subscription.unsubscribe();
    this.activeRunTracking.delete(trackingKey);
  }

  private scheduleRunSnapshot(
    taskId: string,
    jobId: string,
    delayMs: number,
    sessionId: string | null = null,
  ): void {
    window.setTimeout(() => {
      this.resolveRunFromSnapshot(taskId, jobId, sessionId);
    }, Math.max(200, delayMs));
  }

  private resolveRunFromSnapshot(taskId: string, jobId: string, sessionId: string | null): void {
    this.getTaskRuns(taskId, 25).subscribe({
      next: (runs) => {
        const target = runs.find((entry) => String(entry.jobId || '') === jobId) || runs[0] || null;
        if (!target) {
          this._runEvents.next({
            phase: 'finished',
            taskId,
            jobId,
            sessionId,
            status: 'unknown',
          });
          return;
        }
        const normalizedStatus = this.normalizeRunStatus(String(target.status || target.task_status || 'unknown'));
        const terminal = this.isTerminalStatus(normalizedStatus);
        this._runEvents.next({
          phase: terminal ? 'finished' : 'progress',
          taskId,
          jobId,
          sessionId: typeof target.session_id === 'string' ? target.session_id : sessionId,
          status: normalizedStatus,
          summary: typeof target.summary === 'string' ? target.summary : null,
          error: typeof target.error === 'string' ? target.error : null,
        });
        if (!terminal) {
          this.scheduleRunSnapshot(taskId, jobId, 4000, sessionId);
        }
      },
      error: () => {
        this._runEvents.next({
          phase: 'finished',
          taskId,
          jobId,
          sessionId,
          status: 'error',
          error: 'Synchronisation du run impossible',
        });
      },
    });
  }

  private normalizeRunStatus(status: string): string {
    const value = String(status || '').trim().toLowerCase();
    if (!value) {
      return 'unknown';
    }
    const normalized = ((value.split(/\s+/)[0] || value).replace(/[^a-z_]/g, '')) || 'unknown';
    if (['queued', 'running', 'done', 'success', 'completed', 'failed', 'error', 'blocked', 'partial'].includes(normalized)) {
      return normalized;
    }
    if (normalized === 'succeeded' || normalized === 'ok' || normalized === 'complete') {
      return 'success';
    }
    if (normalized === 'errored') {
      return 'error';
    }
    return normalized;
  }

  private isTerminalStatus(status: string): boolean {
    return ['done', 'success', 'completed', 'failed', 'error', 'blocked', 'partial'].includes(status);
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  /**
   * Validate cron expression format (5 fields)
   */
  validateCronExpression(expression: string): boolean {
    if (!expression) return false;
    const parts = expression.trim().split(/\s+/);
    return parts.length === 5;
  }

  /**
   * Validate interval format (e.g., "1h", "30m")
   */
  validateInterval(interval: string): boolean {
    if (!interval) return false;
    return /^\d+[smhd]$/.test(interval);
  }

  /**
   * Get human-readable description of schedule
   */
  getScheduleDescription(task: ScheduledTask): string {
    switch (task.schedule_type) {
      case 'cron':
        const preset = this.cronPresets.find(p => p.value === task.cron_expression);
        return preset ? preset.label : `Cron: ${task.cron_expression}`;
      case 'interval':
        const intervalPreset = this.intervalPresets.find(p => p.value === task.interval);
        return intervalPreset ? intervalPreset.label : `Every ${task.interval}`;
      case 'once':
        return task.at ? `Once at ${new Date(task.at).toLocaleString()}` : 'Once';
      default:
        return 'Unknown schedule';
    }
  }
}
