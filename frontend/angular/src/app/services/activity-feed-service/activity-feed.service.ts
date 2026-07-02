import { Injectable, OnDestroy } from '@angular/core';
import { BehaviorSubject, Observable } from 'rxjs';
import { Subscription } from 'rxjs';
import { ScheduledTasksService, SchedulerRunEvent } from '@hermes-modules/scheduler';
import { BrowserService } from '@hermes-modules/browser';
import { ChatService } from '@hermes-modules/chat';
import { ResearchService, ResearchSession } from '@hermes-modules/research';
import { AuthService } from '../auth-service/auth.service';

export type ActivityModule = 'chat' | 'scheduler' | 'browser' | 'research' | 'documents' | 'other';
export type ActivityStatus = 'running' | 'success' | 'error' | 'info';
export type ActivityKind =
  | 'task_run'
  | 'chat_reply'
  | 'browser_run'
  | 'research_run'
  | 'document_run'
  | 'system'
  | 'other';

export interface ActivityItem {
  id: string;
  module: ActivityModule;
  kind?: ActivityKind;
  title: string;
  detail?: string;
  route?: string;
  icon?: string;
  sourceRef?: string;
  status: ActivityStatus;
  startedAt: string;
  updatedAt: string;
}

export interface ActivityUpdate {
  title?: string;
  detail?: string;
  route?: string;
  status?: ActivityStatus;
}

@Injectable({
  providedIn: 'root',
})
export class ActivityFeedService implements OnDestroy {
  private static readonly STORAGE_KEY_PREFIX = 'openclaw_activity_feed_v1';
  private static readonly STORAGE_VERSION = 1;
  private static readonly MAX_ITEMS = 300;
  private static readonly AUTO_PRUNE_MS = 15000;
  private static readonly KEEP_DONE_MS = 30 * 24 * 60 * 60 * 1000;
  private static readonly SCHEDULER_RECONCILE_MS = 8000;

  private readonly itemsSubject = new BehaviorSubject<ActivityItem[]>([]);
  private readonly schedulerStateByTask = new Map<
    string,
    { jobId: string; isFinal: boolean }
  >();
  private pruneHandle: number | null = null;
  private reconcileHandle: number | null = null;
  private readonly subscriptions = new Subscription();
  private persistHandle: number | null = null;
  private taskTitleById = new Map<string, string>();
  private readonly resolvingTaskTitles = new Set<string>();
  private chatLoading = false;
  private chatRuntimeStatus = 'Ready';
  private chatCurrentConversationId: string | null = null;
  private chatConversationTitleById = new Map<string, string>();
  private chatHasCompletedAssistantReply = false;
  private browserRunning = false;
  private browserStatusLabel = 'Ready';
  private browserError: string | null = null;
  private browserReply = '';
  private researchRunning = false;
  private researchStatusLabel = 'Ready';
  private researchCurrentSession: ResearchSession | null = null;
  private currentStorageKey = `${ActivityFeedService.STORAGE_KEY_PREFIX}:anon`;

  readonly items$: Observable<ActivityItem[]> = this.itemsSubject.asObservable();

  constructor(
    private readonly schedulerService: ScheduledTasksService,
    private readonly browserService: BrowserService,
    private readonly chatService: ChatService,
    private readonly researchService: ResearchService,
    private readonly authService: AuthService,
  ) {
    this.bindAuthLifecycle();
    this.hydrateFromStorage();
    this.pruneHandle = window.setInterval(() => this.prune(), ActivityFeedService.AUTO_PRUNE_MS);
    this.reconcileHandle = window.setInterval(
      () => this.reconcileSchedulerRunningActivities(),
      ActivityFeedService.SCHEDULER_RECONCILE_MS,
    );
    this.bindSchedulerLifecycle();
    this.bindChatLifecycle();
    this.bindBrowserLifecycle();
    this.bindResearchLifecycle();
  }

  ngOnDestroy(): void {
    if (this.pruneHandle !== null) {
      window.clearInterval(this.pruneHandle);
      this.pruneHandle = null;
    }
    if (this.reconcileHandle !== null) {
      window.clearInterval(this.reconcileHandle);
      this.reconcileHandle = null;
    }
    if (this.persistHandle !== null) {
      window.clearTimeout(this.persistHandle);
      this.persistHandle = null;
    }
    this.subscriptions.unsubscribe();
  }

  getSnapshot(): ActivityItem[] {
    return this.itemsSubject.value;
  }

  upsert(item: Omit<ActivityItem, 'startedAt' | 'updatedAt'>): void {
    const now = new Date().toISOString();
    const current = this.itemsSubject.value;
    const index = current.findIndex((entry) => entry.id === item.id);

    if (index >= 0) {
      const updated: ActivityItem = {
        ...current[index],
        ...item,
        startedAt: current[index].startedAt,
        updatedAt: now,
      };
      const next = [...current];
      next[index] = updated;
      this.emitItems(next);
      return;
    }

    const created: ActivityItem = {
      ...item,
      startedAt: now,
      updatedAt: now,
    };
    this.emitItems([created, ...current]);
  }

  update(id: string, patch: ActivityUpdate): void {
    const now = new Date().toISOString();
    const current = this.itemsSubject.value;
    const index = current.findIndex((entry) => entry.id === id);
    if (index < 0) {
      return;
    }

    const next = [...current];
    next[index] = {
      ...next[index],
      ...patch,
      updatedAt: now,
    };
    this.emitItems(next);
  }

  complete(id: string, detail?: string): void {
    this.update(id, {
      status: 'success',
      detail: detail ?? undefined,
    });
  }

  fail(id: string, detail?: string): void {
    this.update(id, {
      status: 'error',
      detail: detail ?? undefined,
    });
  }

  dismiss(id: string): void {
    const next = this.itemsSubject.value.filter((item) => item.id !== id);
    this.emitItems(next);
  }

  clearCompleted(): void {
    const next = this.itemsSubject.value.filter((item) => item.status === 'running');
    this.emitItems(next);
  }

  activeCount(): number {
    return this.itemsSubject.value.filter((item) => item.status === 'running').length;
  }

  private normalize(items: ActivityItem[]): ActivityItem[] {
    return [...items]
      .map((item) => this.withDefaults(item))
      .sort((left, right) => {
        if (left.status === 'running' && right.status !== 'running') {
          return -1;
        }
        if (left.status !== 'running' && right.status === 'running') {
          return 1;
        }
        return new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime();
      })
      .slice(0, ActivityFeedService.MAX_ITEMS);
  }

  private withDefaults(item: ActivityItem): ActivityItem {
    const kind: ActivityKind =
      item.kind ||
      (item.module === 'scheduler'
        ? 'task_run'
        : item.module === 'chat'
          ? 'chat_reply'
          : item.module === 'browser'
            ? 'browser_run'
            : item.module === 'research'
              ? 'research_run'
              : item.module === 'documents'
                ? 'document_run'
              : 'other');
    return {
      ...item,
      kind,
      icon: item.icon || this.defaultIconFor(item.module, kind, item.status),
    };
  }

  private defaultIconFor(module: ActivityModule, kind: ActivityKind, status: ActivityStatus): string {
    if (status === 'error') return 'triangle-exclamation';
    if (kind === 'task_run') return 'clock-rotate-left';
    if (kind === 'chat_reply') return 'comments';
    if (kind === 'browser_run') return 'globe';
    if (kind === 'research_run') return 'magnifying-glass';
    if (kind === 'document_run') return 'file-lines';
    if (module === 'scheduler') return 'clock-rotate-left';
    if (module === 'chat') return 'comments';
    if (module === 'browser') return 'globe';
    if (module === 'research') return 'magnifying-glass';
    if (module === 'documents') return 'file-lines';
    return 'circle-info';
  }

  private emitItems(items: ActivityItem[]): void {
    this.itemsSubject.next(this.normalize(items));
    this.schedulePersist();
  }

  private schedulePersist(): void {
    if (this.persistHandle !== null) {
      window.clearTimeout(this.persistHandle);
    }
    this.persistHandle = window.setTimeout(() => {
      this.persistHandle = null;
      this.persistToStorage();
    }, 180);
  }

  private persistToStorage(): void {
    try {
      const payload = {
        version: ActivityFeedService.STORAGE_VERSION,
        items: this.itemsSubject.value,
      };
      localStorage.setItem(this.currentStorageKey, JSON.stringify(payload));
    } catch {
      // ignore storage failures
    }
  }

  private hydrateFromStorage(): void {
    try {
      const raw = localStorage.getItem(this.currentStorageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { version?: number; items?: ActivityItem[] };
      const items = Array.isArray(parsed?.items) ? parsed.items : [];
      if (!items.length) return;
      this.itemsSubject.next(this.normalize(items));
    } catch {
      // ignore storage parse failures
    }
  }

  private bindAuthLifecycle(): void {
    this.switchStorageNamespace(this.authService.currentUserValue?.id ?? null);
    this.subscriptions.add(
      this.authService.currentUser$.subscribe((user) => {
        this.switchStorageNamespace(user?.id ?? null);
      }),
    );
  }

  private switchStorageNamespace(userId: string | number | null): void {
    const nextKey = userId === null || userId === undefined
      ? `${ActivityFeedService.STORAGE_KEY_PREFIX}:anon`
      : `${ActivityFeedService.STORAGE_KEY_PREFIX}:user:${String(userId)}`;
    if (nextKey === this.currentStorageKey) {
      return;
    }
    this.currentStorageKey = nextKey;
    this.itemsSubject.next([]);
    this.hydrateFromStorage();
  }

  private prune(): void {
    const now = Date.now();
    const next = this.itemsSubject.value.filter((item) => {
      if (item.status === 'running') {
        return true;
      }
      const ageMs = now - new Date(item.updatedAt).getTime();
      return Number.isFinite(ageMs) && ageMs <= ActivityFeedService.KEEP_DONE_MS;
    });

    if (next.length !== this.itemsSubject.value.length) {
      this.emitItems(next);
    }
  }

  private bindSchedulerLifecycle(): void {
    this.subscriptions.add(
      this.schedulerService.runEvents$.subscribe((event) => this.applySchedulerRunEvent(event)),
    );
  }

  private bindChatLifecycle(): void {
    this.subscriptions.add(
      this.chatService.runtimeStatus$.subscribe((status: string | null) => {
        this.chatRuntimeStatus = String(status || 'Ready').trim() || 'Ready';
        if (this.chatLoading) {
          this.updateRunningActivitiesForModule('chat', this.chatRuntimeStatus);
        }
      }),
    );
    this.subscriptions.add(
      this.chatService.currentConversationId$.subscribe((conversationId) => {
        this.chatCurrentConversationId = conversationId;
      }),
    );
    this.subscriptions.add(
      this.chatService.conversations$.subscribe((conversations) => {
        const map = new Map<string, string>();
        for (const conversation of conversations || []) {
          if (!conversation?.id) continue;
          map.set(conversation.id, conversation.title || conversation.id);
        }
        this.chatConversationTitleById = map;
      }),
    );
    this.subscriptions.add(
      this.chatService.messages$.subscribe((messages) => {
        this.chatHasCompletedAssistantReply = (messages || []).some((message) =>
          message.sender === 'bot' &&
          !message.isThinking &&
          !message.isError &&
          String(message.text || '').trim().length > 0
        );
        if (this.chatHasCompletedAssistantReply && !this.chatLoading) {
          this.finishRunningActivitiesForModule('chat', 'success', this.chatRuntimeStatus || 'Réponse reçue');
        }
      }),
    );
    this.subscriptions.add(
      this.chatService.isLoading$.subscribe((isLoading: boolean) => {
        this.chatLoading = !!isLoading;
        if (this.chatLoading) {
          this.ensureChatActivity();
          this.updateRunningActivitiesForModule('chat', this.chatRuntimeStatus || 'Génération en cours...');
          return;
        }
        const label = (this.chatRuntimeStatus || '').toLowerCase();
        if (label.includes('error') || label.includes('failed') || label.includes('offline')) {
          this.finishRunningActivitiesForModule('chat', 'error', this.chatRuntimeStatus || 'Erreur');
          return;
        }
        if (!this.chatHasCompletedAssistantReply) {
          this.updateRunningActivitiesForModule(
            'chat',
            this.chatRuntimeStatus || 'Synchronisation de la réponse...',
          );
          return;
        }
        this.finishRunningActivitiesForModule('chat', 'success', this.chatRuntimeStatus || 'Réponse reçue');
      }),
    );
  }

  private bindBrowserLifecycle(): void {
    this.subscriptions.add(
      this.browserService.statusLabel$.subscribe((label) => {
        this.browserStatusLabel = String(label || 'Ready').trim() || 'Ready';
        if (this.browserRunning) {
          this.updateRunningActivitiesForModule('browser', this.browserStatusLabel);
        }
      }),
    );
    this.subscriptions.add(
      this.browserService.error$.subscribe((error) => {
        this.browserError = error ? String(error).trim() : null;
      }),
    );
    this.subscriptions.add(
      this.browserService.currentReply$.subscribe((reply) => {
        this.browserReply = String(reply || '').trim();
      }),
    );
    this.subscriptions.add(
      this.browserService.isRunning$.subscribe((isRunning) => {
        this.browserRunning = !!isRunning;
        if (this.browserRunning) {
          this.updateRunningActivitiesForModule('browser', this.browserStatusLabel || 'Run navigateur en cours');
          return;
        }
        if (this.browserError) {
          this.finishRunningActivitiesForModule('browser', 'error', this.browserError);
          return;
        }
        const detail = this.browserReply || this.browserStatusLabel || 'Run navigateur terminé';
        this.finishRunningActivitiesForModule('browser', 'success', detail);
      }),
    );
  }

  private bindResearchLifecycle(): void {
    this.subscriptions.add(
      this.researchService.currentSession$.subscribe((session) => {
        this.researchCurrentSession = session;
        this.reconcileResearchActivity(session);
      }),
    );
    this.subscriptions.add(
      this.researchService.isRunning$.subscribe((isRunning) => {
        this.researchRunning = !!isRunning;
        this.reconcileResearchActivity(this.researchCurrentSession);
      }),
    );
    this.subscriptions.add(
      this.researchService.statusLabel$.subscribe((label) => {
        this.researchStatusLabel = String(label || 'Ready').trim() || 'Ready';
        this.reconcileResearchActivity(this.researchCurrentSession);
      }),
    );
  }

  private applySchedulerRunEvent(event: SchedulerRunEvent): void {
    const taskId = String(event?.taskId || '').trim();
    if (!taskId) {
      return;
    }
    const jobId = String(event?.jobId || '').trim();
    if (!jobId) {
      return;
    }
    const activityId = `scheduler:${taskId}`;
    const status = this.normalizeSchedulerStatus(String(event?.status || 'unknown'));
    const detail = String(event?.summary || event?.error || '').trim();
    const isFinalStatus =
      status === 'failed' ||
      status === 'error' ||
      status === 'blocked' ||
      status === 'done' ||
      status === 'success' ||
      status === 'completed' ||
      status === 'partial';
    const previous = this.schedulerStateByTask.get(taskId);

    // Prevent regressions: once a run is final, ignore late running/progress events for same run.
    if (
      previous &&
      previous.jobId === jobId &&
      previous.isFinal &&
      (status === 'running' || status === 'queued' || status === 'unknown')
    ) {
      return;
    }

    // Ignore non-start late events from an unknown/older run.
    if (
      previous &&
      previous.jobId !== jobId &&
      event.phase !== 'started'
    ) {
      return;
    }

    if (event.phase === 'started') {
      this.schedulerStateByTask.set(taskId, { jobId, isFinal: false });
      this.upsert({
        id: activityId,
        module: 'scheduler',
        kind: 'task_run',
        sourceRef: `${taskId}:${jobId}`,
        title: this.getExistingTitle(activityId) || this.taskTitleById.get(taskId) || 'Tâche planifiée',
        detail: detail || 'Exécution en cours',
        status: 'running',
        route: '/scheduler',
      });
      this.resolveSchedulerTaskTitle(taskId, activityId);
      return;
    }

    if (status === 'running' || status === 'queued' || status === 'unknown') {
      this.schedulerStateByTask.set(taskId, { jobId, isFinal: false });
      this.resolveSchedulerTaskTitle(taskId, activityId);
      this.update(activityId, {
        status: 'running',
        detail: detail || 'Exécution en cours',
      });
      return;
    }

    if (status === 'failed' || status === 'error' || status === 'blocked') {
      this.schedulerStateByTask.set(taskId, { jobId, isFinal: true });
      this.fail(activityId, detail || 'Exécution terminée en erreur');
      return;
    }

    this.schedulerStateByTask.set(taskId, { jobId, isFinal: isFinalStatus });
    this.resolveSchedulerTaskTitle(taskId, activityId);
    this.complete(activityId, detail || 'Exécution terminée');
  }

  private getExistingTitle(activityId: string): string | null {
    const item = this.itemsSubject.value.find((entry) => entry.id === activityId);
    return item?.title || null;
  }

  private normalizeSchedulerStatus(status: string): string {
    const value = String(status || '').trim().toLowerCase();
    if (!value) {
      return 'unknown';
    }
    const primary = ((value.split(/\s+/)[0] || value).replace(/[^a-z_]/g, '')) || 'unknown';
    if (['running', 'queued', 'failed', 'blocked', 'partial', 'done', 'success', 'completed', 'error'].includes(primary)) {
      return primary;
    }
    if (['succeeded', 'ok', 'complete'].includes(primary)) {
      return 'success';
    }
    if (['errored'].includes(primary)) {
      return 'error';
    }
    return primary;
  }

  private updateRunningActivitiesForModule(module: ActivityModule, detail: string): void {
    const message = String(detail || '').trim();
    if (!message) return;
    const now = new Date().toISOString();
    const next = this.itemsSubject.value.map((item) =>
      item.module === module && item.status === 'running'
        ? { ...item, detail: message, updatedAt: now }
        : item,
    );
    this.emitItems(next);
  }

  private finishRunningActivitiesForModule(
    module: ActivityModule,
    targetStatus: 'success' | 'error',
    detail: string,
  ): void {
    const now = new Date().toISOString();
    const message = String(detail || '').trim();
    const next = this.itemsSubject.value.map((item) => {
      if (item.module !== module || item.status !== 'running') {
        return item;
      }
      return {
        ...item,
        status: targetStatus,
        detail: message || item.detail || (targetStatus === 'error' ? 'Terminé en erreur' : 'Terminé'),
        updatedAt: now,
      };
    });
    this.emitItems(next);
  }

  private reconcileResearchActivity(session: ResearchSession | null): void {
    if (!session) {
      return;
    }

    const activityId = `research:${session.id}`;
    const detail = this.researchStatusLabel || session.last_reply || session.query || 'Recherche en cours';
    const title = session.title || session.query || 'Recherche';

    if (session.status === 'running' || this.researchRunning) {
      this.upsert({
        id: activityId,
        module: 'research',
        kind: 'research_run',
        sourceRef: session.id,
        title,
        detail,
        status: 'running',
        route: '/research',
      });
      return;
    }

    if (session.status === 'failed' || session.status === 'blocked') {
      this.upsert({
        id: activityId,
        module: 'research',
        kind: 'research_run',
        sourceRef: session.id,
        title,
        detail: detail || 'Recherche terminée en erreur',
        status: 'error',
        route: '/research',
      });
      return;
    }

    if (
      session.status === 'done' ||
      session.status === 'partial' ||
      session.status === 'completed' ||
      session.status === 'clarification_needed'
    ) {
      this.upsert({
        id: activityId,
        module: 'research',
        kind: 'research_run',
        sourceRef: session.id,
        title,
        detail: detail || 'Recherche terminée',
        status: 'success',
        route: '/research',
      });
      return;
    }

    this.upsert({
      id: activityId,
      module: 'research',
      kind: 'research_run',
      sourceRef: session.id,
      title,
      detail,
      status: 'info',
      route: '/research',
    });
  }

  private ensureChatActivity(): void {
    const conversationId = this.chatCurrentConversationId || 'active';
    const title = this.chatConversationTitleById.get(conversationId) || 'Chat';
    const activityId = `chat:${conversationId}`;
    this.upsert({
      id: activityId,
      module: 'chat',
      kind: 'chat_reply',
      sourceRef: conversationId,
      title,
      detail: this.chatRuntimeStatus || 'Réponse en cours',
      status: 'running',
      route: '/chat',
    });
  }

  private resolveSchedulerTaskTitle(taskId: string, activityId: string): void {
    if (this.taskTitleById.has(taskId)) {
      const title = this.taskTitleById.get(taskId);
      if (title) {
        this.update(activityId, { title });
      }
      return;
    }
    if (this.resolvingTaskTitles.has(taskId)) {
      return;
    }
    this.resolvingTaskTitles.add(taskId);
    this.subscriptions.add(
      this.schedulerService.getTask(taskId).subscribe({
        next: (task) => {
          const title = String(task?.name || task?.description || '').trim() || 'Tâche planifiée';
          this.taskTitleById.set(taskId, title);
          this.update(activityId, { title });
          this.resolvingTaskTitles.delete(taskId);
        },
        error: () => {
          this.resolvingTaskTitles.delete(taskId);
        },
      }),
    );
  }

  private reconcileSchedulerRunningActivities(): void {
    const runningSchedulerItems = this.itemsSubject.value.filter(
      (item) => item.module === 'scheduler' && item.status === 'running' && item.id.startsWith('scheduler:'),
    );
    for (const item of runningSchedulerItems) {
      const taskId = item.id.slice('scheduler:'.length).trim();
      if (!taskId) {
        continue;
      }
      this.subscriptions.add(
        this.schedulerService.getTaskRuns(taskId, 1).subscribe({
          next: (runs) => {
            const latest = runs?.[0];
            if (!latest) {
              return;
            }
            const status = this.normalizeSchedulerStatus(
              String(latest.status || latest.task_status || 'unknown'),
            );
            const detail = String(latest.summary || latest.error || '').trim();
            const jobId = String(latest.jobId || '').trim();
            if (status === 'running' || status === 'queued' || status === 'unknown') {
              if (jobId) {
                this.schedulerStateByTask.set(taskId, { jobId, isFinal: false });
              }
              return;
            }
            if (jobId) {
              this.schedulerStateByTask.set(taskId, { jobId, isFinal: true });
            }
            if (status === 'failed' || status === 'error' || status === 'blocked') {
              this.fail(item.id, detail || 'Exécution terminée en erreur');
              return;
            }
            this.complete(item.id, detail || 'Exécution terminée');
          },
        }),
      );
    }
  }
}
