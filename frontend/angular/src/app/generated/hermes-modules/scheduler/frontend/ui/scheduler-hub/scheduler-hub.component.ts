import { CommonModule } from '@angular/common';
import { Component, HostListener, OnDestroy, OnInit } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { Subject, Subscription, takeUntil } from 'rxjs';
import { marked } from 'marked';

import { HelpSection } from '@platform-components/shared/page-help/page-help.component';
import { ActivityFeedService } from '@platform-services/activity-feed-service/activity-feed.service';
import {
  ChatHistoryResponse,
  ConversationOption,
  CreateScheduledTaskRequest,
  ScheduledTask,
  SchedulerTaskContract,
  ScheduledTasksService,
  TaskRun,
} from '../services/scheduled-tasks.service';
import { ScheduledTaskModalComponent } from '../modals/scheduled-task-modal/scheduled-task-modal.component';
import { TaskHistoryModalComponent } from '../modals/task-history-modal/task-history-modal.component';
import { SchedulerComposerComponent } from '../components/scheduler-composer/scheduler-composer.component';
import { SchedulerDrawersComponent } from '../components/scheduler-drawers/scheduler-drawers.component';
import { SchedulerJournalComponent } from '../components/scheduler-journal/scheduler-journal.component';

interface DashboardRunItem extends TaskRun {
  taskName: string;
}

type TimelineRun = TaskRun | DashboardRunItem;

interface AgentChainNode {
  id: string;
  label: string;
  icon: string;
  tone: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'unknown';
  isCurrent: boolean;
  note: string;
}

interface NormalizedChainEvent {
  id: string;
  agentId: string;
  agentName: string;
  status: string;
  timestamp: number;
  payload?: unknown;
}

interface TaskEntry {
  task: ScheduledTask;
  run: DashboardRunItem | null;
}

@Component({
  selector: 'app-scheduler-hub',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    FontAwesomeModule,
    ScheduledTaskModalComponent,
    TaskHistoryModalComponent,
    SchedulerDrawersComponent,
    SchedulerComposerComponent,
    SchedulerJournalComponent,
  ],
  templateUrl: './scheduler-hub.component.html',
  styleUrls: ['./scheduler-hub.component.scss'],
})
export class SchedulerHubComponent implements OnInit, OnDestroy {
  readonly helpSections: HelpSection[] = [
    {
      title: 'À quoi sert cette page ?',
      items: [
        'Créer une tâche unique ou récurrente sans quitter la page.',
        'Voir les tâches en cours en premier, puis les prochaines exécutions.',
        "Ouvrir un run pour suivre la chaîne d'agents et le message final.",
      ],
    },
  ];

  private static readonly DEFAULT_TIMEZONE = 'Europe/Paris';
  private static readonly TIMELINE_POLL_MS = 7000;
  private static readonly SELECTED_TASK_POLL_MS = 2000;

  tasks: ScheduledTask[] = [];
  conversations: ConversationOption[] = [];

  isLoadingTasks = false;
  isLoadingHistory = false;
  loadingConversations = false;
  tasksError = '';
  createTaskError = '';
  isSavingTask = false;
  showCronHelper = false;

  composerMode: 'now' | 'once' | 'interval' | 'cron' = 'now';
  composerData: CreateScheduledTaskRequest = this.buildDefaultComposerData();

  showTaskModal = false;
  taskToEdit: ScheduledTask | null = null;
  taskPreset: Partial<CreateScheduledTaskRequest> | null = null;

  showDeleteTaskModal = false;
  taskToDelete: ScheduledTask | null = null;

  showTaskHistoryModal = false;
  taskForHistory: ScheduledTask | null = null;

  recentRuns: DashboardRunItem[] = [];
  runningTaskEntries: TaskEntry[] = [];
  upcomingTaskEntries: TaskEntry[] = [];

  selectedTaskId: string | null = null;
  selectedRunJobId: string | null = null;
  journalIndex = 0;
  journalSlideDir: 'left' | 'right' | null = null;
  selectedTaskContextLoading = false;
  selectedTaskContextError = '';
  selectedTaskChain: AgentChainNode[] = [];
  selectedTaskCurrentAgentPrompt = '';
  selectedTaskFinalMessage = '';
  selectedTaskSummary = '';
  selectedTaskContract: SchedulerTaskContract | null = null;
  selectedTaskSessionId: string | null = null;
  selectedTaskStartedAt: string | null = null;
  selectedTaskFinishedAt: string | null = null;
  selectedTaskStatus: string | null = null;
  selectedTaskDurationMs: number | null = null;
  countdownText = '';
  timerParts: Array<{ value: string; unit: string }> = [];
  historyDrawerOpen = false;
  upcomingDrawerOpen = false;

  mouseX = 0;
  mouseY = 0;

  private lastIntentSignature = '';
  private destroy$ = new Subject<void>();
  private timelinePollHandle: number | null = null;
  private countdownIntervalId: number | null = null;
  private dueTaskRefreshHandle: number | null = null;
  private countdownRefreshTriggered = false;
  private selectedTaskStreamSubscription: Subscription | null = null;
  private selectedTaskRefreshHandle: number | null = null;
  private selectedTaskStreamReconnectHandle: number | null = null;
  private runsByTaskMap = new Map<string, DashboardRunItem[]>();
  private runningActivityIds = new Set<string>();
  private timelineLoadToken = 0;
  private pendingActivityTaskId: string | null = null;
  private pendingActivityRunJobId: string | null = null;

  constructor(
    public readonly scheduledTasksService: ScheduledTasksService,
    private readonly route: ActivatedRoute,
    private readonly sanitizer: DomSanitizer,
    private readonly activityFeedService: ActivityFeedService,
  ) {}

  ngOnInit(): void {
    this.loadConversations();
    this.route.queryParamMap.pipe(takeUntil(this.destroy$)).subscribe((params) => {
      const signature = params.toString();
      if (signature === this.lastIntentSignature) {
        return;
      }

      this.lastIntentSignature = signature;
      const taskTarget = params.get('task');
      if (taskTarget) {
        this.pendingActivityTaskId = taskTarget;
        this.pendingActivityRunJobId = params.get('run');
        this.openPendingActivityTarget();
      }

      if (params.get('intent') !== 'open-task-builder') {
        return;
      }

      const presetRaw = params.get('preset');
      let preset: Partial<CreateScheduledTaskRequest> | null = null;
      if (presetRaw) {
        try {
          preset = JSON.parse(presetRaw) as Partial<CreateScheduledTaskRequest>;
        } catch {
          preset = null;
        }
      }

      this.applyPresetToComposer(preset);
      if (params.get('configure') === '1' || params.get('configure') === 'true') {
        this.openPromptTaskModal();
      }
      this.focusComposer();
    });

    this.loadTasks();
  }

  ngOnDestroy(): void {
    this.syncDrawerChromeState(false);
    this.destroy$.next();
    this.destroy$.complete();
    this.stopTimelinePolling();
    this.stopCountdownTimer();
    this.stopSelectedTaskPolling();
    this.stopDueTaskRefresh();
    this.stopSelectedTaskStream();
  }

  @HostListener('window:mousemove', ['$event'])
  onWindowMouseMove(event: MouseEvent): void {
    const width = window.innerWidth || 1;
    const height = window.innerHeight || 1;
    this.mouseX = event.clientX / width - 0.5;
    this.mouseY = event.clientY / height - 0.5;
  }

  @HostListener('window:mouseleave')
  onWindowMouseLeave(): void {
    this.mouseX = 0;
    this.mouseY = 0;
  }

  loadConversations(): void {
    this.loadingConversations = true;
    this.scheduledTasksService.getConversations().subscribe({
      next: (conversations) => {
        this.conversations = conversations;
        this.loadingConversations = false;
      },
      error: () => {
        this.conversations = [];
        this.loadingConversations = false;
      },
    });
  }

  loadTasks(): void {
    this.isLoadingTasks = true;
    this.tasksError = '';

    this.scheduledTasksService.loadTasks().subscribe({
      next: (tasks) => {
        this.tasks = tasks;
        this.isLoadingTasks = false;
        this.refreshTimeline(tasks);
      },
      error: () => {
        this.tasks = [];
        this.tasksError = 'Impossible de charger les tâches.';
        this.isLoadingTasks = false;
        this.recentRuns = [];
        this.runningTaskEntries = [];
        this.upcomingTaskEntries = [];
        this.stopTimelinePolling();
      },
    });
  }

  openCreateTaskModal(preset: Partial<CreateScheduledTaskRequest> | null = null): void {
    this.taskToEdit = null;
    this.taskPreset = preset;
    this.showTaskModal = true;
  }

  openEditTaskModal(task: ScheduledTask): void {
    this.taskPreset = null;
    this.taskToEdit = task;
    this.showTaskModal = true;
  }

  closeTaskModal(): void {
    this.showTaskModal = false;
    this.taskToEdit = null;
    this.taskPreset = null;
  }

  onTaskSaved(task?: ScheduledTask): void {
    this.closeTaskModal();
    this.loadTasks();
    if (task) {
      this.selectTask(task);
      this.focusSelectedTaskDetail();
    }
  }

  setComposerMode(mode: 'now' | 'once' | 'interval' | 'cron'): void {
    this.composerMode = mode;
    this.createTaskError = '';
    this.composerData.schedule_type = mode === 'now' ? 'once' : mode;
    this.showCronHelper = mode === 'cron';

    if (mode === 'now') {
      this.composerData.at = this.toLocalDatetimeInputValue(new Date());
      this.composerData.cron_expression = undefined;
      this.composerData.interval = undefined;
      return;
    }

    if (mode === 'once' && !this.composerData.at) {
      this.composerData.at = this.toLocalDatetimeInputValue(new Date(Date.now() + 60 * 60 * 1000));
    } else if (mode === 'interval' && !this.composerData.interval) {
      this.composerData.interval = '1h';
    } else if (mode === 'cron' && !this.composerData.cron_expression) {
      this.composerData.cron_expression = '0 9 * * *';
    }
  }

  selectCronPreset(preset: { label: string; value: string }): void {
    this.composerData.cron_expression = preset.value;
    this.setComposerMode('cron');
  }

  selectIntervalPreset(preset: { label: string; value: string }): void {
    this.composerData.interval = preset.value;
    this.setComposerMode('interval');
  }

  resetComposer(): void {
    const timezone = this.composerData.timezone || SchedulerHubComponent.DEFAULT_TIMEZONE;
    const sessionId = this.composerData.session_id || '';
    this.composerData = {
      ...this.buildDefaultComposerData(),
      timezone,
      session_id: sessionId,
    };
    this.composerMode = 'now';
    this.showCronHelper = false;
    this.createTaskError = '';
  }

  focusComposer(): void {
    const target = document.querySelector('.task-composer');
    if (target && 'scrollIntoView' in target) {
      (target as HTMLElement).scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  focusSelectedTaskDetail(): void {
    window.requestAnimationFrame(() => {
      const target = document.querySelector('.selected-task-panel');
      if (target && 'scrollIntoView' in target) {
        (target as HTMLElement).scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }

  createTaskFromComposer(): void {
    if (this.isSavingTask) {
      return;
    }

    const request = this.buildComposerRequest();
    if (!request) {
      return;
    }

    this.isSavingTask = true;
    this.createTaskError = '';

    this.scheduledTasksService.createTask(request).subscribe({
      next: (task) => {
        if (this.composerMode === 'now') {
          const activityId = this.activityIdForTask(task.id);
          this.activityFeedService.upsert({
            id: activityId,
            module: 'scheduler',
            title: task.name,
            detail: 'Exécution en cours',
            status: 'running',
            route: '/scheduler',
            sourceRef: task.id,
          });
          this.scheduledTasksService.triggerTask(task.id).subscribe({
            next: (response) => {
              this.isSavingTask = false;
              this.resetComposer();
              this.selectTask(task, this.resolveTriggeredRun(task, response?.run));
              this.focusSelectedTaskDetail();
              this.loadTasks();
            },
            error: (err) => {
              this.isSavingTask = false;
              this.createTaskError = err?.error?.detail || 'Impossible de lancer la tâche.';
              this.activityFeedService.fail(
                activityId,
                err?.error?.detail || 'Lancement de tâche impossible',
              );
              this.loadTasks();
            },
          });
          return;
        }

        this.isSavingTask = false;
        this.resetComposer();
        this.selectTask(task);
        this.focusSelectedTaskDetail();
        this.loadTasks();
      },
      error: (err) => {
        this.isSavingTask = false;
        this.createTaskError = err?.error?.detail || 'Impossible de créer la tâche.';
      },
    });
  }

  runTaskFromComposer(): void {
    if (this.isSavingTask) {
      return;
    }
    this.setComposerMode('now');
    this.createTaskFromComposer();
  }

  triggerTaskNow(task: ScheduledTask): void {
    if (this.isSavingTask) {
      return;
    }

    this.isSavingTask = true;
    const activityId = this.activityIdForTask(task.id);
    this.activityFeedService.upsert({
      id: activityId,
      module: 'scheduler',
      title: task.name,
      detail: 'Exécution en cours',
      status: 'running',
      route: '/scheduler',
      sourceRef: task.id,
    });
    this.scheduledTasksService.triggerTask(task.id).subscribe({
      next: (response) => {
        this.isSavingTask = false;
        this.selectTask(task, this.resolveTriggeredRun(task, response?.run));
        this.focusSelectedTaskDetail();
        // Source of truth is loadTasks()/runs map to avoid duplicate optimistic cards.
        this.loadTasks();
      },
      error: (err) => {
        this.isSavingTask = false;
        this.createTaskError = err?.error?.detail || `Impossible de lancer ${task.name}.`;
        this.activityFeedService.fail(
          activityId,
          err?.error?.detail || `Impossible de lancer ${task.name}.`,
        );
      },
    });
  }

  toggleTask(task: ScheduledTask): void {
    this.scheduledTasksService.toggleTask(task.id, !task.enabled).subscribe({
      next: () => this.loadTasks(),
      error: () => {},
    });
  }

  confirmDeleteTask(task: ScheduledTask): void {
    this.taskToDelete = task;
    this.showDeleteTaskModal = true;
  }

  cancelDeleteTask(): void {
    this.showDeleteTaskModal = false;
    this.taskToDelete = null;
  }

  deleteTask(): void {
    if (!this.taskToDelete) {
      return;
    }

    this.scheduledTasksService.deleteTask(this.taskToDelete.id).subscribe({
      next: () => {
        const deletedId = this.taskToDelete?.id;
        this.cancelDeleteTask();
        if (deletedId && this.selectedTaskId === deletedId) {
          this.clearSelectedTask();
        }
        this.loadTasks();
      },
      error: () => this.cancelDeleteTask(),
    });
  }

  viewTaskHistory(task: ScheduledTask): void {
    this.taskForHistory = task;
    this.showTaskHistoryModal = true;
  }

  closeTaskHistoryModal(): void {
    this.showTaskHistoryModal = false;
    this.taskForHistory = null;
  }

  openHistoryForRun(run: DashboardRunItem): void {
    this.selectTaskFromHistory(run);
  }

  selectTaskFromHistory(run: DashboardRunItem): void {
    const task = this.tasks.find((item) => item.id === run.task_id);
    if (!task) {
      return;
    }
    this.selectTask(task, run);
    this.closeDrawers();
  }

  openTaskFromEntry(entry: TaskEntry): void {
    this.selectTask(entry.task, entry.run);
    this.focusSelectedTaskDetail();
    this.closeDrawers();
  }

  openUpcomingTaskFromEntry(entry: TaskEntry): void {
    this.selectTask(entry.task, null);
    this.focusSelectedTaskDetail();
    this.closeDrawers();
  }

  selectTask(task: ScheduledTask, run?: TaskRun | DashboardRunItem | null): void {
    const taskRun = run === undefined ? this.getLatestTaskRun(task.id) : run;
    this.selectedTaskId = task.id;
    this.selectedRunJobId = taskRun?.jobId || null;
    this.setJournalIndexFromRun(task, taskRun || null);
    this.selectTaskContext(task, taskRun || null);
    this.closeDrawers();
  }

  downloadCreatedContractFile(filePath: string): void {
    const originalPath = String(filePath || '').trim();
    if (!originalPath) {
      return;
    }
    const task = this.getSelectedTask();
    const run = this.getSelectedTaskRun();
    if (!task?.id || !run?.jobId) {
      this.selectedTaskContextError = 'Impossible de télécharger ce fichier.';
      return;
    }
    const filename = this.extractFileName(originalPath);
    this.scheduledTasksService.downloadRunFile(task.id, run.jobId, originalPath).subscribe({
      next: (blob: Blob) => {
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = filename;
        anchor.click();
        URL.revokeObjectURL(objectUrl);
      },
      error: (err: any) => {
        if (Number(err?.status || 0) === 403) {
          this.selectedTaskContextError = 'Accès refusé à ce fichier.';
          return;
        }
        if (Number(err?.status || 0) === 404) {
          this.selectedTaskContextError = 'Fichier introuvable pour cette exécution.';
          return;
        }
        this.selectedTaskContextError = 'Impossible de télécharger ce fichier.';
      },
    });
  }

  clearSelectedTask(): void {
    this.selectedTaskId = null;
    this.selectedRunJobId = null;
    this.selectedTaskContextLoading = false;
    this.selectedTaskContextError = '';
    this.selectedTaskChain = [];
    this.selectedTaskFinalMessage = '';
    this.selectedTaskSummary = '';
    this.selectedTaskContract = null;
    this.selectedTaskSessionId = null;
    this.selectedTaskStartedAt = null;
    this.selectedTaskFinishedAt = null;
    this.selectedTaskStatus = null;
    this.selectedTaskDurationMs = null;
    this.stopCountdownTimer();
    this.stopSelectedTaskPolling();
    this.stopDueTaskRefresh();
    this.stopSelectedTaskStream();
  }

  isUpcomingState(): boolean {
    return !this.selectedTaskStatus && !this.selectedTaskStartedAt;
  }

  renderMarkdown(text: string | null | undefined): SafeHtml {
    const source = typeof text === 'string' ? text : String(text || '');
    if (!source.trim()) {
      return this.sanitizer.bypassSecurityTrustHtml('');
    }
    try {
      const html = marked.parse(source, { breaks: true }) as string;
      return this.sanitizer.bypassSecurityTrustHtml(html || '');
    } catch {
      return this.sanitizer.bypassSecurityTrustHtml(source);
    }
  }

  getSelectedTask(): ScheduledTask | null {
    return this.tasks.find((task) => task.id === this.selectedTaskId) || null;
  }

  getSelectedTaskRun(): DashboardRunItem | null {
    const task = this.getSelectedTask();
    if (!task) {
      return null;
    }
    const runs = this.runsByTask(task.id);
    if (!runs.length) {
      return null;
    }
    if (this.selectedRunJobId) {
      const matched = runs.find((run) => run.jobId === this.selectedRunJobId);
      if (matched) {
        return matched;
      }
    }
    return runs[0];
  }

  getActiveCount(): number {
    return this.tasks.filter((task) => task.enabled).length;
  }

  getNextRunLabel(): string | null {
    const next = this.upcomingTaskEntries[0]?.task || this.runningTaskEntries[0]?.task || null;
    return next?.next_run ? this.formatNextRun(next.next_run) : null;
  }

  getScheduleDescription(task: ScheduledTask): string {
    return this.scheduledTasksService.getScheduleDescription(task);
  }

  formatNextRun(nextRun: string | null | undefined): string {
    if (!nextRun) {
      return '—';
    }
    return new Date(nextRun).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  }

  formatRunLabel(run: DashboardRunItem | null): string {
    if (!run?.startedAt) {
      return '—';
    }
    return new Date(run.startedAt).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  }

  formatDuration(ms: number | null | undefined): string {
    if (ms === null || ms === undefined) {
      return '';
    }
    if (ms < 1000) {
      return `${ms}ms`;
    }
    if (ms < 60000) {
      return `${(ms / 1000).toFixed(1)}s`;
    }
    return `${(ms / 60000).toFixed(1)}min`;
  }

  getRunStatusLabel(status: string): string {
    switch (status) {
      case 'done':
      case 'success':
        return 'Succès';
      case 'partial':
        return 'Partiel';
      case 'blocked':
        return 'Bloqué';
      case 'error':
      case 'failed':
        return 'Échec';
      case 'running':
        return 'En cours';
      case 'queued':
        return 'En attente';
      default:
        return 'Inconnu';
    }
  }

  getRunStatusClass(status: string): string {
    switch (this.normalizeRunStatus(status)) {
      case 'done':
      case 'success':
        return 'history-item--success';
      case 'partial':
        return 'history-item--warning';
      case 'blocked':
      case 'error':
      case 'failed':
        return 'history-item--error';
      case 'running':
        return 'history-item--running';
      case 'queued':
        return 'history-item--queued';
      default:
        return 'history-item--neutral';
    }
  }

  getAgentStatusLabel(status: string): string {
    switch (status) {
      case 'running':
        return 'En cours';
      case 'completed':
        return 'Terminé';
      case 'failed':
        return 'Échec';
      case 'queued':
        return 'En attente';
      default:
        return '—';
    }
  }

  trackByTaskId(_index: number, task: ScheduledTask): string {
    return task.id;
  }

  trackByRunId(_index: number, run: DashboardRunItem): string {
    return run.jobId;
  }

  trackByEntryTaskId(_index: number, entry: TaskEntry): string {
    return entry.task.id;
  }

  isTaskRunning(taskId: string): boolean {
    const status = this.normalizeRunStatus(this.getLatestTaskRun(taskId)?.status || '');
    return status === 'running' || status === 'queued';
  }

  getLatestTaskRun(taskId: string): DashboardRunItem | null {
    return this.runsByTask(taskId)[0] || null;
  }

  getSelectedTaskVisualTone(): string {
    const task = this.getSelectedTask();
    if (!task) {
      return 'tone-neutral';
    }
    return this.agentVisualFor(task.id, task.name).tone;
  }

  getSelectedTaskNodeLabel(): string {
    const task = this.getSelectedTask();
    if (!task) {
      return 'Aucune tâche sélectionnée';
    }
    return task.name;
  }

  getSelectedTaskFocusLabel(): string {
    if (!this.getSelectedTask()) {
      return 'Aucun focus actif';
    }
    if (this.selectedTaskContextLoading) {
      return 'Chargement du focus';
    }
    if (this.isSelectedTaskLive()) {
      return 'Exécution en direct';
    }
    return 'Exécution archivée';
  }

  getSelectedTaskFocusTone(): string {
    switch (this.normalizeRunStatus(this.selectedTaskStatus || '')) {
      case 'running':
      case 'queued':
        return 'pill--warning';
      case 'partial':
        return 'pill--warning';
      case 'blocked':
      case 'failed':
      case 'error':
        return 'pill--danger';
      case 'done':
      case 'success':
      case 'completed':
        return 'pill--success';
      default:
        return 'pill--soft';
    }
  }

  getSelectedTaskChainCount(): number {
    return this.selectedTaskChain.length;
  }

  formatSelectedTaskTimestamp(value: string | null): string {
    if (!value) {
      return '—';
    }
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime())) {
      return '—';
    }
    return parsed.toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
  }

  getSelectedTaskTimelineSummary(): string {
    const parts: string[] = [];
    if (this.selectedTaskStartedAt) {
      parts.push(`Début ${this.formatSelectedTaskTimestamp(this.selectedTaskStartedAt)}`);
    }
    if (this.selectedTaskFinishedAt) {
      parts.push(`Fin ${this.formatSelectedTaskTimestamp(this.selectedTaskFinishedAt)}`);
    }
    if (this.selectedTaskDurationMs !== null && this.selectedTaskDurationMs !== undefined) {
      parts.push(`Durée ${this.formatDuration(this.selectedTaskDurationMs)}`);
    }
    return parts.length ? parts.join(' · ') : 'Aucune métadonnée temporelle';
  }

  getSelectedTaskContractStatus(): string {
    const contractStatus = this.normalizeRunStatus(this.selectedTaskContract?.task_status || '');
    if (contractStatus !== 'unknown') {
      return contractStatus;
    }
    return this.selectedTaskStatus || '';
  }

  getSelectedTaskContractStatusLabel(): string {
    return this.getRunStatusLabel(this.getSelectedTaskContractStatus());
  }

  getSelectedTaskContractSuccessTone(): string {
    switch (this.getSelectedTaskContractStatus()) {
      case 'done':
      case 'success':
        return 'pill--success';
      case 'partial':
        return 'pill--warning';
      case 'blocked':
      case 'failed':
      case 'error':
        return 'pill--danger';
      default:
        return 'pill--soft';
    }
  }

  getSelectedTaskContractOutputs(): string[] {
    return this.selectedTaskContract?.outputs || [];
  }

  getSelectedTaskContractFilesCreated(): string[] {
    return this.selectedTaskContract?.files_created || [];
  }

  getSelectedTaskContractFilesModified(): string[] {
    return this.selectedTaskContract?.files_modified || [];
  }

  getSelectedTaskContractErrors(): string[] {
    return this.selectedTaskContract?.errors || [];
  }

  getSelectedTaskContractNextSteps(): string[] {
    return this.selectedTaskContract?.next_steps || [];
  }

  getSelectedTaskContractAssumptions(): string[] {
    return this.selectedTaskContract?.assumptions || [];
  }

  getUpcomingTasks(): ScheduledTask[] {
    return this.upcomingTaskEntries.map((entry) => entry.task);
  }

  openPromptTaskModal(): void {
    if (!this.composerData.message.trim()) {
      this.createTaskError = 'Le prompt est requis.';
      return;
    }
    this.taskToEdit = null;
    this.taskPreset = {
      name: this.composerData.name?.trim() || '',
      message: this.composerData.message.trim(),
      session_id: this.composerData.session_id?.trim() || '',
      timezone: this.composerData.timezone || SchedulerHubComponent.DEFAULT_TIMEZONE,
      enabled: true,
      schedule_type: 'once',
      description: this.composerData.description || undefined,
    };
    this.showTaskModal = true;
    this.createTaskError = '';
  }

  openHistoryDrawer(): void {
    this.historyDrawerOpen = true;
    this.upcomingDrawerOpen = false;
    this.syncDrawerChromeState();
  }

  openUpcomingDrawer(): void {
    this.upcomingDrawerOpen = true;
    this.historyDrawerOpen = false;
    this.syncDrawerChromeState();
  }

  closeDrawers(): void {
    this.historyDrawerOpen = false;
    this.upcomingDrawerOpen = false;
    this.syncDrawerChromeState(false);
  }

  toggleHistoryDrawer(): void {
    this.historyDrawerOpen = !this.historyDrawerOpen;
    if (this.historyDrawerOpen) {
      this.upcomingDrawerOpen = false;
    }
    this.syncDrawerChromeState();
  }

  toggleUpcomingDrawer(): void {
    this.upcomingDrawerOpen = !this.upcomingDrawerOpen;
    if (this.upcomingDrawerOpen) {
      this.historyDrawerOpen = false;
    }
    this.syncDrawerChromeState();
  }

  private syncDrawerChromeState(forceClosed = false): void {
    if (typeof document === 'undefined') {
      return;
    }

    const shouldHideTopbar = forceClosed ? false : this.historyDrawerOpen || this.upcomingDrawerOpen;
    document.body.classList.toggle('scheduler-drawer-open', shouldHideTopbar);
  }

  private refreshTimeline(tasks: ScheduledTask[]): void {
    this.loadTimeline(tasks);
  }

  private loadTimeline(tasks: ScheduledTask[]): void {
    const loadToken = ++this.timelineLoadToken;
    this.isLoadingHistory = true;

    if (!tasks.length) {
      this.recentRuns = [];
      this.runningTaskEntries = [];
      this.upcomingTaskEntries = [];
      this.isLoadingHistory = false;
      this.stopTimelinePolling();
      return;
    }

    const byTask = new Map<string, DashboardRunItem[]>();
    for (const task of tasks) {
      byTask.set(task.id, this.runsByTaskMap.get(task.id) || []);
    }
    const selectedTaskIds = new Set(tasks.map((task) => task.id));
    let pending = tasks.length;
    let publishedInitialState = false;

    const publish = (allowSelectedTaskRefresh: boolean): void => {
      if (this.timelineLoadToken !== loadToken) {
        return;
      }
      this.applyTimelineState(tasks, byTask, allowSelectedTaskRefresh, false);
      if (!publishedInitialState) {
        this.isLoadingHistory = false;
        publishedInitialState = true;
      }
    };

    const finishOne = (): void => {
      pending -= 1;
      if (pending > 0) {
        return;
      }
      if (this.timelineLoadToken !== loadToken) {
        return;
      }
      this.isLoadingHistory = false;
      this.applyTimelineState(tasks, byTask, true, true);
    };

    for (const task of tasks) {
      this.scheduledTasksService.getTaskRuns(task.id, 20).subscribe({
        next: (runs) => {
          if (this.timelineLoadToken !== loadToken || !selectedTaskIds.has(task.id)) {
            return;
          }
          const decorated = (Array.isArray(runs) ? runs : []).map((run) => this.decorateRun(task, run));
          byTask.set(task.id, this.groupRunsByJob(decorated));
          publish(false);
          finishOne();
        },
        error: () => {
          if (this.timelineLoadToken !== loadToken || !selectedTaskIds.has(task.id)) {
            return;
          }
          byTask.set(task.id, []);
          publish(false);
          finishOne();
        },
      });
    }
  }

  private applyTimelineState(
    tasks: ScheduledTask[],
    byTask: Map<string, DashboardRunItem[]>,
    allowSelectedTaskRefresh: boolean,
    syncActivities: boolean,
  ): void {
    this.runsByTaskMap = new Map(byTask);
    const flattened: DashboardRunItem[] = [];
    for (const groupedRuns of byTask.values()) {
      flattened.push(...groupedRuns);
    }

    this.recentRuns = this.groupRunsByJob(flattened)
      .sort((left, right) => this.runStartMs(right) - this.runStartMs(left))
      .slice(0, 24);

    const runningTasks = [...tasks]
      .filter((task) => this.isTaskRunning(task.id))
      .map((task) => ({ task, run: this.getLatestTaskRun(task.id) }))
      .sort((left, right) => this.runStartMs(right.run) - this.runStartMs(left.run));

    const now = Date.now();
    const upcomingTasks = [...tasks]
      .filter((task) => {
        if (!task.enabled || !task.next_run || this.isTaskRunning(task.id)) {
          return false;
        }
        const nextRunMs = new Date(task.next_run).getTime();
        if (!Number.isFinite(nextRunMs) || nextRunMs <= now) {
          return false;
        }
        if (this.selectedTaskId === task.id && this.isSelectedTaskLive()) {
          return false;
        }
        return true;
      })
      .map((task) => ({ task, run: this.getLatestTaskRun(task.id) }))
      .sort((left, right) => {
        if (left.task.next_run && right.task.next_run && left.task.next_run !== right.task.next_run) {
          return left.task.next_run.localeCompare(right.task.next_run);
        }
        return this.runStartMs(right.run) - this.runStartMs(left.run);
      });

    this.runningTaskEntries = runningTasks.slice(0, 8);
    this.upcomingTaskEntries = upcomingTasks.slice(0, 8);
    if (syncActivities) {
      this.syncSchedulerActivities();
    }
    if (allowSelectedTaskRefresh && this.selectedTaskId && this.isSelectedTaskLive()) {
      this.refreshSelectedTaskContext();
    }
    this.updatePollingState();
    this.openPendingActivityTarget();
  }

  private activityIdForTask(taskId: string): string {
    return `scheduler:${taskId}`;
  }

  private taskIdFromActivity(activityId: string): string | null {
    const prefix = 'scheduler:';
    if (!activityId.startsWith(prefix)) {
      return null;
    }
    return activityId.slice(prefix.length) || null;
  }

  private openPendingActivityTarget(): void {
    const taskId = this.pendingActivityTaskId;
    if (!taskId || this.isLoadingTasks) {
      return;
    }

    const task = this.tasks.find((item) => item.id === taskId);
    if (!task) {
      return;
    }

    const requestedRunId = this.pendingActivityRunJobId;
    const runs = this.runsByTask(task.id);
    const requestedRun = requestedRunId
      ? runs.find((run) => run.jobId === requestedRunId) || null
      : null;
    if (requestedRunId && !requestedRun && this.isLoadingHistory) {
      return;
    }
    const fallbackRun = requestedRunId ? null : this.getLatestTaskRun(task.id);

    this.pendingActivityTaskId = null;
    this.pendingActivityRunJobId = null;
    this.selectTask(task, requestedRun || fallbackRun);
    this.focusSelectedTaskDetail();
  }

  private syncSchedulerActivities(clearAll = false): void {
    const nextRunning = clearAll
      ? new Set<string>()
      : new Set(this.runningTaskEntries.map((entry) => this.activityIdForTask(entry.task.id)));

    if (!clearAll) {
      for (const entry of this.runningTaskEntries) {
        const latestRun = this.getLatestTaskRun(entry.task.id);
        this.activityFeedService.upsert({
          id: this.activityIdForTask(entry.task.id),
          module: 'scheduler',
          title: entry.task.name,
          detail: latestRun?.summary || 'Exécution en cours',
          status: 'running',
          route: '/scheduler',
          sourceRef: latestRun?.jobId ? `${entry.task.id}:${latestRun.jobId}` : entry.task.id,
        });
      }
    }

    for (const previousId of this.runningActivityIds) {
      if (nextRunning.has(previousId)) {
        continue;
      }

      const taskId = this.taskIdFromActivity(previousId);
      if (!taskId) {
        continue;
      }
      const latestRun = this.getLatestTaskRun(taskId);
      const status = this.normalizeRunStatus(latestRun?.status || '');
      const detail = latestRun?.summary || this.getRunStatusLabel(status);
      if (status === 'failed' || status === 'error' || status === 'blocked') {
        this.activityFeedService.fail(previousId, detail);
      } else {
        this.activityFeedService.complete(previousId, detail);
      }
    }

    this.runningActivityIds = nextRunning;
  }

  private refreshSelectedTaskContext(
    resumeLiveStream: boolean = false,
    backgroundRefresh: boolean = true,
  ): void {
    const task = this.getSelectedTask();
    if (!task) {
      this.clearSelectedTask();
      return;
    }
    const run = this.getSelectedTaskRun() || this.buildLiveRunFallback(task);
    this.selectTaskContext(task, run, resumeLiveStream, backgroundRefresh);
  }

  private buildLiveRunFallback(task: ScheduledTask): DashboardRunItem | null {
    if (!this.isSelectedTaskLive()) {
      return null;
    }
    const fallbackJobId = this.selectedRunJobId || `pending-${task.id}`;
    return {
      jobId: fallbackJobId,
      taskName: task.name,
      task_id: task.id,
      session_id: this.selectedTaskSessionId || task.session_id || null,
      status: this.selectedTaskStatus || 'running',
      task_status: this.selectedTaskStatus || 'running',
      startedAt: this.selectedTaskStartedAt || new Date().toISOString(),
      finishedAt: this.selectedTaskFinishedAt || null,
      durationMs: this.selectedTaskDurationMs ?? undefined,
      summary: this.selectedTaskSummary || 'Exécution en cours',
      error: null,
    };
  }

  private extractTaskContract(run: TaskRun | DashboardRunItem | null): SchedulerTaskContract | null {
    if (!run) {
      return null;
    }

    const contract = run.contract;
    if (contract && typeof contract === 'object') {
      const rawContract = contract as Record<string, unknown>;
      const getValue = (key: string): unknown => rawContract[key];
      const getString = (key: string): string | null =>
        typeof getValue(key) === 'string' ? (getValue(key) as string) : null;
      const getStringArray = (key: string): string[] =>
        Array.isArray(getValue(key)) ? (getValue(key) as string[]) : [];
      const normalizedStatus = this.normalizeRunStatus(
        typeof getValue('task_status') === 'string'
          ? (getValue('task_status') as string)
          : typeof getValue('status') === 'string'
            ? (getValue('status') as string)
            : typeof getValue('TASK_STATUS') === 'string'
              ? (getValue('TASK_STATUS') as string)
              : '',
      );

      return {
        version: getString('version') ?? getString('SCHEDULER_TASK_VERSION'),
        task_status: normalizedStatus !== 'unknown' ? normalizedStatus : null,
        execution_date: getString('execution_date') ?? getString('EXECUTION_DATE'),
        summary: getString('summary') ?? getString('SUMMARY'),
        agents_used: getStringArray('agents_used').length
          ? getStringArray('agents_used')
          : getStringArray('AGENTS_USED'),
        outputs: getStringArray('outputs').length
          ? getStringArray('outputs')
          : getStringArray('OUTPUTS'),
        files_created: getStringArray('files_created').length
          ? getStringArray('files_created')
          : getStringArray('FILES_CREATED'),
        files_modified: getStringArray('files_modified').length
          ? getStringArray('files_modified')
          : getStringArray('FILES_MODIFIED'),
        assumptions: getStringArray('assumptions').length
          ? getStringArray('assumptions')
          : getStringArray('ASSUMPTIONS'),
        errors: getStringArray('errors').length
          ? getStringArray('errors')
          : getStringArray('ERRORS'),
        next_steps: getStringArray('next_steps').length
          ? getStringArray('next_steps')
          : getStringArray('NEXT_STEPS'),
        success:
          typeof getValue('success') === 'boolean'
            ? (getValue('success') as boolean)
            : normalizedStatus !== 'unknown'
              ? normalizedStatus === 'done'
              : null,
        raw_format: getString('raw_format') ?? getString('RAW_FORMAT'),
      };
    }
    if (typeof contract === 'string') {
      const parsedFromString = this.parseLooseTaskContract(contract);
      if (parsedFromString) {
        return parsedFromString;
      }
    }

    if (typeof run.summary === 'string') {
      const parsedFromSummary = this.parseLooseTaskContract(run.summary);
      if (parsedFromSummary) {
        return parsedFromSummary;
      }
    }

    const taskStatus = typeof run.task_status === 'string' ? run.task_status : '';
    if (!taskStatus && !run.outputs && !run.files_created && !run.files_modified) {
      return null;
    }

    return {
      version: typeof run.contract_version === 'string' ? run.contract_version : null,
      task_status: taskStatus || null,
      execution_date: typeof run.execution_date === 'string' ? run.execution_date : null,
      summary: typeof run.summary === 'string' ? run.summary : null,
      agents_used: Array.isArray(run.agents_used) ? (run.agents_used as string[]) : [],
      outputs: Array.isArray(run.outputs) ? (run.outputs as string[]) : [],
      files_created: Array.isArray(run.files_created) ? (run.files_created as string[]) : [],
      files_modified: Array.isArray(run.files_modified) ? (run.files_modified as string[]) : [],
      assumptions: Array.isArray(run.assumptions) ? (run.assumptions as string[]) : [],
      errors: Array.isArray(run.contract_errors) ? (run.contract_errors as string[]) : [],
      next_steps: Array.isArray(run.next_steps) ? (run.next_steps as string[]) : [],
      success: typeof run.task_success === 'boolean' ? run.task_success : null,
      raw_format: typeof run.raw_format === 'string' ? run.raw_format : null,
    };
  }

  private parseLooseTaskContract(input: string): SchedulerTaskContract | null {
    const raw = String(input || '').trim();
    if (!raw || !/SCHEDULER_TASK_CONTRACT/i.test(raw)) {
      return null;
    }

    const source = raw
      .replace(/^```[a-zA-Z0-9_-]*\s*/g, '')
      .replace(/\s*```$/g, '')
      .trim();
    const lines = source.split(/\r?\n/).map((line) => line.trimRight());
    const contractStart = lines.findIndex((line) => /SCHEDULER_TASK_CONTRACT/i.test(line));
    if (contractStart < 0) {
      return null;
    }

    const values = new Map<string, string[]>();
    let currentKey = '';

    const keyPattern = /^(?:-\s*)?([A-Z][A-Z0-9_ ]{1,40}):\s*(.*)$/;
    const bulletPattern = /^[-*]\s+(.*)$/;

    const pushForKey = (key: string, value: string): void => {
      const normalized = key.trim().replace(/\s+/g, '_').toUpperCase();
      const next = values.get(normalized) || [];
      if (value.trim()) {
        next.push(value.trim());
      }
      values.set(normalized, next);
    };

    for (let index = contractStart + 1; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (!line) {
        continue;
      }
      const keyMatch = line.match(keyPattern);
      if (keyMatch) {
        currentKey = keyMatch[1].trim().replace(/\s+/g, '_').toUpperCase();
        const inlineValue = keyMatch[2]?.trim() || '';
        if (inlineValue) {
          pushForKey(currentKey, inlineValue);
        } else if (!values.has(currentKey)) {
          values.set(currentKey, []);
        }
        continue;
      }
      const bulletMatch = line.match(bulletPattern);
      if (currentKey && bulletMatch) {
        pushForKey(currentKey, bulletMatch[1] || '');
        continue;
      }
      if (currentKey) {
        pushForKey(currentKey, line);
      }
    }

    const pick = (...keys: string[]): string[] => {
      for (const key of keys) {
        const value = values.get(key);
        if (value?.length) {
          return value;
        }
      }
      return [];
    };
    const first = (...keys: string[]): string | null => pick(...keys)[0] || null;
    const statusRaw = first('TASK_STATUS', 'STATUS');
    const normalizedStatus = this.normalizeRunStatus(statusRaw || '');

    const contract: SchedulerTaskContract = {
      version: first('SCHEDULER_TASK_VERSION', 'VERSION'),
      task_status: normalizedStatus !== 'unknown' ? normalizedStatus : statusRaw,
      summary: first('SUMMARY', 'RESULT'),
      assumptions: pick('ASSUMPTIONS'),
      errors: pick('ERRORS'),
      next_steps: pick('NEXT_STEPS', 'STEPS', 'ACTIONS_ATTEMPTED'),
      files_created: pick('FILES_CREATED'),
      files_modified: pick('FILES_MODIFIED'),
      outputs: pick('OUTPUTS'),
      agents_used: pick('AGENTS_USED'),
      success:
        normalizedStatus !== 'unknown'
          ? normalizedStatus === 'done'
          : null,
    };

    const hasUsefulData = Boolean(
      contract.summary ||
        contract.task_status ||
        contract.errors?.length ||
        contract.assumptions?.length ||
        contract.next_steps?.length ||
        contract.files_created?.length ||
        contract.outputs?.length,
    );
    return hasUsefulData ? contract : null;
  }

  private stripSchedulerContract(text: string): string {
    const source = (text || '').trim();
    if (!source) {
      return '';
    }

    const begin = '<<<BEGIN_SCHEDULER_TASK_CONTRACT>>>';
    const end = '<<<END_SCHEDULER_TASK_CONTRACT>>>';
    const startIndex = source.indexOf(begin);
    const endIndex = source.indexOf(end);
    if (startIndex >= 0 && endIndex > startIndex) {
      const before = source.slice(0, startIndex).trim();
      const after = source.slice(endIndex + end.length).trim();
      return [before, after].filter(Boolean).join('\n\n').trim();
    }

    return source;
  }

  private selectTaskContext(
    task: ScheduledTask,
    run: TaskRun | DashboardRunItem | null,
    resumeLiveStream: boolean = true,
    backgroundRefresh: boolean = false,
  ): void {
    const nextRunJobId = run?.jobId || null;
    const contextChanged = this.selectedTaskId !== task.id || this.selectedRunJobId !== nextRunJobId;
    const hasExistingContext =
      this.selectedTaskChain.length > 0 ||
      !!this.selectedTaskFinalMessage ||
      !!this.selectedTaskContract ||
      !!this.selectedTaskSummary;
    const showBlockingLoading = !backgroundRefresh || contextChanged || !hasExistingContext;
    if (showBlockingLoading) {
      this.selectedTaskContextLoading = true;
      this.selectedTaskChain = [];
      this.selectedTaskCurrentAgentPrompt = '';
      this.selectedTaskFinalMessage = '';
    }
    this.selectedTaskContextError = '';
    this.selectedTaskSummary = run?.summary || task.description || task.message || '';
    this.selectedTaskSessionId = (run?.session_id || task.session_id || null) ?? null;
    this.selectedTaskStartedAt = run?.startedAt || null;
    this.selectedTaskFinishedAt = run?.finishedAt || null;
    this.selectedTaskDurationMs = run?.durationMs ?? null;
    this.selectedTaskContract = this.extractTaskContract(run);
    const contractStatus = this.normalizeRunStatus(this.selectedTaskContract?.task_status || '');
    const fallbackStatus = this.normalizeRunStatus(run?.task_status || run?.status || '');
    const selectedStatus = contractStatus !== 'unknown' ? contractStatus : fallbackStatus;
    this.selectedTaskStatus = selectedStatus !== 'unknown' ? selectedStatus : null;
    this.selectedTaskId = task.id;
    this.selectedRunJobId = nextRunJobId;
    this.stopDueTaskRefresh();
    this.countdownRefreshTriggered = false;
    if (resumeLiveStream) {
      this.updateSelectedTaskPollingState();
    }

    if (this.isUpcomingState()) {
      this.startCountdownTimer();
      this.stopSelectedTaskPolling();
    } else {
      this.stopCountdownTimer();
    }

    const sessionId = this.selectedTaskSessionId;
    if (!sessionId) {
      this.selectedTaskChain = this.buildFallbackChain(task, run);
      this.selectedTaskCurrentAgentPrompt = '';
      this.selectedTaskFinalMessage = run?.summary || task.description || task.message || '';
      this.selectedTaskContextLoading = false;
      this.stopSelectedTaskPolling();
      this.stopDueTaskRefresh();
      this.stopSelectedTaskStream();
      this.updatePollingState();
      return;
    }

    this.scheduledTasksService.getTaskChatHistory(sessionId, 200).subscribe({
      next: (history) => {
        const startMs = this.runStartMs(run);
        const isLiveRun =
          this.normalizeRunStatus(String(run?.status || run?.task_status || '')) === 'running' &&
          !run?.finishedAt;
        const finishMs = isLiveRun ? Date.now() : this.runFinishMs(run) || Date.now();
        const dispatches = (history.agent_dispatch_events || [])
          .filter((event) => this.eventWithinWindow(event.timestamp, startMs, finishMs))
          .map((event, index) => this.normalizeAgentDispatch(event, index));
        const subagentEvents = (history.subagent_events || [])
          .filter((event) => this.eventWithinWindow(event.timestamp, startMs, finishMs))
          .map((event, index) => this.normalizeSubagentEvent(event, index));
        const chainEvents = [...dispatches, ...subagentEvents].sort(
          (left, right) => left.timestamp - right.timestamp,
        );

        this.selectedTaskChain = this.buildAgentChain(chainEvents, run);
        this.selectedTaskCurrentAgentPrompt = this.extractCurrentAgentPrompt(
          run,
          this.selectedTaskChain,
          dispatches,
          subagentEvents,
        );
        this.selectedTaskFinalMessage = this.stripSchedulerContract(
          this.extractFinalMessage(history.messages, startMs, finishMs),
        ) ||
          run?.summary ||
          task.description ||
          task.message ||
          '';
        this.selectedTaskSummary = run?.summary || this.selectedTaskFinalMessage;
        this.selectedTaskContextLoading = false;
        if (resumeLiveStream) {
          this.updateSelectedTaskPollingState();
        }
        this.updatePollingState();
      },
      error: () => {
        this.selectedTaskChain = this.buildFallbackChain(task, run);
        this.selectedTaskCurrentAgentPrompt = '';
        this.selectedTaskFinalMessage = this.stripSchedulerContract(
          run?.summary || task.description || task.message || '',
        );
        this.selectedTaskSummary = run?.summary || this.selectedTaskFinalMessage;
        if (!backgroundRefresh || !hasExistingContext) {
          this.selectedTaskContextError = "Impossible de charger le détail de l'exécution.";
        }
        this.selectedTaskContextLoading = false;
        // Keep live monitoring active even if one history fetch fails.
        if (resumeLiveStream && this.isSelectedTaskLive() && this.selectedTaskSessionId) {
          this.updateSelectedTaskPollingState();
        } else {
          this.stopSelectedTaskPolling();
          this.stopSelectedTaskStream();
        }
        this.updatePollingState();
      },
    });
  }

  private buildAgentChain(
    events: NormalizedChainEvent[],
    run: TimelineRun | null,
  ): AgentChainNode[] {
    const byAgent = new Map<
      string,
      { id: string; label: string; status: AgentChainNode['status']; firstSeen: number; lastSeen: number; note: string }
    >();

    for (const event of events) {
      const identity = event.agentId || event.id;
      // Skip orchestrator entries — we always prepend it manually
      const src = `${identity} ${event.agentName}`.toLowerCase();
      if (src.includes('orchestrator') || src.includes('chat-orchestrator')) {
        continue;
      }
      const current = byAgent.get(identity);
      const status = this.normalizeAgentStatus(event.status);
      const eventNote =
        this.extractPrimaryPromptFromEventPayload(event.payload) ||
        this.extractFallbackPromptFromEventPayload(event.payload);
      if (!current) {
        byAgent.set(identity, {
          id: identity,
          label: event.agentName,
          status,
          firstSeen: event.timestamp,
          lastSeen: event.timestamp,
          note: eventNote,
        });
        continue;
      }
      byAgent.set(identity, {
        ...current,
        label: event.agentName || current.label,
        status,
        lastSeen: event.timestamp,
        note: eventNote || current.note,
      });
    }

    const runStatus = this.normalizeRunStatus(run?.status || '');
    const isRunning = runStatus === 'running' || runStatus === 'queued';
    const agentNodes = Array.from(byAgent.values()).sort((a, b) => a.firstSeen - b.firstSeen);
    const orchVisual = this.agentVisualFor('chat-orchestrator', 'Chat Orchestrator');

    // Always start with orchestrator
    const allNodes: Array<{ id: string; label: string; status: AgentChainNode['status']; icon: string; tone: string }> = [
      { id: 'chat-orchestrator', label: 'Chat Orchestrator', status: 'completed', icon: orchVisual.icon, tone: orchVisual.tone },
      ...agentNodes.map((n) => { const v = this.agentVisualFor(n.id, n.label); return { id: n.id, label: n.label, status: n.status, icon: v.icon, tone: v.tone }; }),
    ];

    return allNodes.map((node, index, array) => {
      const isLast = index === array.length - 1;
      // All agents before the last are completed; last is running if task running, else completed
      let status: AgentChainNode['status'];
      if (isLast) {
        if (node.status === 'failed') {
          status = 'failed';
        } else {
          status = isRunning ? 'running' : 'completed';
        }
      } else {
        status = 'completed';
      }
      return {
        id: node.id,
        label: node.label,
        status,
        icon: node.icon,
        tone: node.tone,
        isCurrent: isLast && isRunning,
        note: (agentNodes.find((item) => item.id === node.id)?.note || '').trim(),
      };
    });
  }

  private buildFallbackChain(task: ScheduledTask, run: TimelineRun | null): AgentChainNode[] {
    const visual = this.agentVisualFor('chat-orchestrator', 'Chat Orchestrator');
    const runStatus = this.normalizeRunStatus(run?.status || '');
    const isRunning = runStatus === 'running' || runStatus === 'queued';
    return [{
      id: `${task.id}:chat-orchestrator`,
      label: 'Chat Orchestrator',
      status: isRunning ? 'running' : 'completed',
      icon: visual.icon,
      tone: visual.tone,
      isCurrent: isRunning,
      note: '',
    }];
  }

  private normalizeAgentStatus(status: string): AgentChainNode['status'] {
    switch (status) {
      case 'queued':
      case 'running':
      case 'completed':
      case 'failed':
        return status;
      case 'success':
        return 'completed';
      case 'error':
        return 'failed';
      default:
        return 'unknown';
    }
  }

  private normalizeAgentDispatch(
    event: NonNullable<ChatHistoryResponse['agent_dispatch_events']>[number],
    index: number,
  ): NormalizedChainEvent {
    const agentId =
      this.readString(event.agent_id) ||
      this.readString(event.child_session_key) ||
      this.readString(event.source) ||
      this.readString(event.id) ||
      `agent-${index}`;
    const label =
      this.readString(event.agent_name) ||
      this.readString(event.display_line) ||
      this.humanizeAgentId(agentId);

    return {
      id: this.readString(event.id) || `${agentId}:${index}`,
      agentId,
      agentName: label,
      status: this.readString(event.status) || this.readString(event.phase) || 'unknown',
      timestamp: event.timestamp ? new Date(event.timestamp).getTime() : Date.now() + index,
      payload: event,
    };
  }

  private normalizeSubagentEvent(
    event: NonNullable<ChatHistoryResponse['subagent_events']>[number],
    index: number,
  ): NormalizedChainEvent {
    const agentId =
      this.readString(event.agent_id) ||
      this.readString(event.child_session_key) ||
      this.readString(event.source) ||
      this.readString(event.id) ||
      `subagent-${index}`;
    const label =
      this.readString(event.agent_name) ||
      this.readString(event.display_line) ||
      this.humanizeAgentId(agentId);

    return {
      id: this.readString(event.id) || `${agentId}:${index}`,
      agentId,
      agentName: label,
      status: this.readString(event.status) || this.readString(event.phase) || 'unknown',
      timestamp: event.timestamp ? new Date(event.timestamp).getTime() : Date.now() + index,
      payload: event,
    };
  }

  private extractCurrentAgentPrompt(
    run: TimelineRun | null,
    chain: AgentChainNode[],
    dispatches: NormalizedChainEvent[],
    subagentEvents: NormalizedChainEvent[],
  ): string {
    if (!run || run.status !== 'running' || !chain.length) {
      return '';
    }

    const currentNode = chain.find((node) => node.isCurrent);
    if (!currentNode || !currentNode.id || currentNode.id === 'chat-orchestrator') {
      return '';
    }

    const sourceEvents = [...dispatches, ...subagentEvents]
      .filter((event) => event.agentId === currentNode.id)
      .sort((a, b) => b.timestamp - a.timestamp);

    for (const event of sourceEvents) {
      const raw = (event as unknown as { payload?: unknown }).payload;
      const extracted =
        this.extractPrimaryPromptFromEventPayload(raw) ||
        this.extractFallbackPromptFromEventPayload(raw);
      const normalized = this.normalizeAgentPrompt(extracted);
      if (normalized) {
        return normalized;
      }
    }

    return '';
  }

  private readStringFromUnknown(value: unknown, keys: string[]): string {
    if (!value || typeof value !== 'object') {
      return '';
    }
    const record = value as Record<string, unknown>;
    for (const key of keys) {
      const candidate = record[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }
    return '';
  }

  private normalizeAgentPrompt(value: string): string {
    let text = String(value || '').trim();
    if (!text) {
      return '';
    }

    const userPromptMarker = '[[OPENCLAW_USER_PROMPT]]';
    const markerIndex = text.indexOf(userPromptMarker);
    if (markerIndex >= 0) {
      text = text.slice(markerIndex + userPromptMarker.length).trim();
    }

    text = text
      .replace(/Sender \(untrusted metadata\):[\s\S]*?```[\s\S]*?```/gi, '')
      .replace(/\[OPENCLAW_MODULE_PREPROMPTS\][\s\S]*?\[\/OPENCLAW_MODULE_PREPROMPTS\]/gi, '')
      .replace(/<OPENCLAW_MODULE_PREPROMPTS>[\s\S]*?<\/OPENCLAW_MODULE_PREPROMPTS>/gi, '')
      .replace(/<OPENCLAW_MODULE_PREPROMPT[\s\S]*?<\/OPENCLAW_MODULE_PREPROMPT>/gi, '')
      .replace(/^```[a-zA-Z0-9_-]*\n?|\n?```$/g, '')
      .trim();

    return text.replace(/\s+/g, ' ').trim();
  }

  private extractPrimaryPromptFromEventPayload(payload: unknown): string {
    const extracted = this.readStringFromUnknown(payload, [
      'task',
      'prompt',
      'input',
      'instruction',
      'query',
    ]);
    return this.normalizeAgentPrompt(extracted);
  }

  private extractFallbackPromptFromEventPayload(payload: unknown): string {
    const extracted = this.readStringFromUnknown(payload, ['display_line', 'message', 'result']);
    return this.normalizeAgentPrompt(extracted);
  }

  private extractFinalMessage(
    messages: ChatHistoryResponse['messages'],
    startMs: number,
    finishMs: number,
  ): string {
    const assistantMessages = [...messages]
      .filter((message) => message.role === 'assistant')
      .map((message) => ({
        text: this.extractMessageText(message.content),
        timestamp: this.parseTimestamp(message.timestamp),
      }))
      .filter((entry) => entry.text.length > 0)
      .filter((entry) => this.isWithinBounds(entry.timestamp, startMs, finishMs));

    if (!assistantMessages.length) {
      const lastMessage = [...messages].reverse().find((message) => message.role === 'assistant');
      return lastMessage ? this.extractMessageText(lastMessage.content) : '';
    }

    return assistantMessages[assistantMessages.length - 1].text;
  }

  private extractMessageText(content: unknown): string {
    if (typeof content === 'string') {
      return content.trim();
    }
    if (Array.isArray(content)) {
      return content
        .map((item) => this.extractMessageText(item))
        .filter(Boolean)
        .join('\n')
        .trim();
    }
    if (content && typeof content === 'object') {
      const maybeText = (content as Record<string, unknown>)['text'];
      if (typeof maybeText === 'string') {
        return maybeText.trim();
      }
      try {
        return JSON.stringify(content, null, 2);
      } catch {
        return String(content);
      }
    }
    return String(content || '').trim();
  }

  private parseTimestamp(timestamp: string | null | undefined): number {
    if (!timestamp) {
      return Date.now();
    }
    const value = new Date(timestamp).getTime();
    return Number.isFinite(value) ? value : Date.now();
  }

  private isWithinBounds(timestamp: number, startMs: number, finishMs: number): boolean {
    if (!Number.isFinite(timestamp)) {
      return true;
    }
    return timestamp >= startMs && timestamp <= finishMs + 1000;
  }

  private eventWithinWindow(timestamp: string | null | undefined, startMs: number, finishMs: number): boolean {
    if (!timestamp) {
      return true;
    }
    const ms = new Date(timestamp).getTime();
    if (!Number.isFinite(ms)) {
      return true;
    }
    return ms >= startMs && ms <= finishMs + 1000;
  }

  private agentVisualFor(agentId: string, agentName?: string | null): { icon: string; tone: string } {
    const source = `${agentId} ${agentName || ''}`.toLowerCase();
    if (source.includes('orchestrator') || source.includes('chat')) {
      return { icon: 'wand-magic-sparkles', tone: 'tone-orchestrator' };
    }
    if (source.includes('email') || source.includes('mail')) {
      return { icon: 'envelope', tone: 'tone-email' };
    }
    if (source.includes('calendar') || source.includes('meeting')) {
      return { icon: 'calendar-days', tone: 'tone-calendar' };
    }
    if (source.includes('document') || source.includes('file') || source.includes('docs')) {
      return { icon: 'file-lines', tone: 'tone-docs' };
    }
    if (source.includes('browser') || source.includes('research') || source.includes('web')) {
      return { icon: 'globe', tone: 'tone-browser' };
    }
    if (source.includes('scheduler') || source.includes('task')) {
      return { icon: 'clock', tone: 'tone-scheduler' };
    }
    if (source.includes('rag') || source.includes('search')) {
      return { icon: 'diagram-project', tone: 'tone-search' };
    }
    return { icon: 'diagram-project', tone: 'tone-neutral' };
  }

  private humanizeAgentId(value: string): string {
    const source = (value || '').trim();
    if (!source) {
      return 'Agent';
    }
    return source
      .replace(/^agent:/, '')
      .replace(/[_-]+/g, ' ')
      .replace(/:.*$/, '')
      .split(' ')
      .filter((part) => part.length > 0)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
  }

  private readString(value: unknown): string {
    return typeof value === 'string' ? value : '';
  }

  private buildComposerRequest(): CreateScheduledTaskRequest | null {
    const fallbackName = this.buildFallbackTaskName(this.composerData.message || this.composerData.description || '');
    const requestName = (this.composerData.name || '').trim() || fallbackName;
    const request: CreateScheduledTaskRequest = {
      ...this.composerData,
      name: requestName,
      description: (this.composerData.description || '').trim(),
      message: (this.composerData.message || '').trim(),
      session_id: (this.composerData.session_id || '').trim(),
      timezone: this.composerData.timezone || SchedulerHubComponent.DEFAULT_TIMEZONE,
      enabled: this.composerData.enabled !== false,
    };

    if (!this.composerData.name?.trim()) {
      this.composerData.name = requestName;
    }

    if (this.composerMode === 'now') {
      request.schedule_type = 'once';
      request.at = this.toLocalDatetimeInputValue(new Date());
      request.enabled = false;
      request.interval = undefined;
      request.cron_expression = undefined;
    } else if (this.composerMode === 'once') {
      request.schedule_type = 'once';
      request.interval = undefined;
      request.cron_expression = undefined;
    } else if (this.composerMode === 'interval') {
      request.schedule_type = 'interval';
      request.at = undefined;
      request.cron_expression = undefined;
    } else {
      request.schedule_type = 'cron';
      request.at = undefined;
      request.interval = undefined;
    }

    if (!request.name) {
      this.createTaskError = 'Le nom de la tâche est requis.';
      return null;
    }
    if (!request.message) {
      this.createTaskError = 'Le prompt est requis.';
      return null;
    }
    if (
      request.schedule_type === 'cron' &&
      !this.scheduledTasksService.validateCronExpression(request.cron_expression || '')
    ) {
      this.createTaskError = "L'expression cron est invalide.";
      return null;
    }
    if (
      request.schedule_type === 'interval' &&
      !this.scheduledTasksService.validateInterval(request.interval || '')
    ) {
      this.createTaskError = "L'intervalle est invalide.";
      return null;
    }
    if (request.schedule_type === 'once' && !request.at) {
      request.at = this.toLocalDatetimeInputValue(new Date());
    }
    return request;
  }

  private buildFallbackTaskName(input: string): string {
    const normalized = (input || '').replace(/\s+/g, ' ').trim();
    const candidate = normalized.slice(0, 10).trim();
    return candidate || 'Tâche';
  }

  private extractFileName(path: string): string {
    const value = String(path || '').trim();
    if (!value) {
      return 'fichier';
    }
    const segments = value.split(/[\\/]/).filter(Boolean);
    return segments[segments.length - 1] || value;
  }

  private buildDefaultComposerData(): CreateScheduledTaskRequest {
    return {
      name: '',
      description: '',
      schedule_type: 'once',
      cron_expression: '0 9 * * *',
      interval: '1h',
      at: this.toLocalDatetimeInputValue(new Date()),
      timezone: SchedulerHubComponent.DEFAULT_TIMEZONE,
      message: '',
      session_id: '',
      enabled: true,
    };
  }

  private applyPresetToComposer(preset: Partial<CreateScheduledTaskRequest> | null): void {
    if (!preset) {
      this.resetComposer();
      return;
    }

    const current = this.buildDefaultComposerData();
    this.composerData = {
      ...current,
      ...preset,
      timezone: preset.timezone || current.timezone,
      session_id: preset.session_id || '',
    };
    this.composerMode = this.composerData.schedule_type || 'once';
    this.showCronHelper = this.composerMode === 'cron';
  }

  private toLocalDatetimeInputValue(date: Date): string {
    const pad = (value: number): string => String(value).padStart(2, '0');
    return [
      date.getFullYear(),
      '-',
      pad(date.getMonth() + 1),
      '-',
      pad(date.getDate()),
      'T',
      pad(date.getHours()),
      ':',
      pad(date.getMinutes()),
    ].join('');
  }

  private refreshSelectedTaskContextIfNecessary(): void {
    if (!this.selectedTaskId) {
      return;
    }
    this.refreshSelectedTaskContext();
  }

  private groupRunsByJob(runs: DashboardRunItem[]): DashboardRunItem[] {
    const byJob = new Map<string, DashboardRunItem>();
    for (const run of runs) {
      const existing = byJob.get(run.jobId);
      if (!existing || this.isRunPreferred(run, existing)) {
        byJob.set(run.jobId, run);
      }
    }
    return Array.from(byJob.values()).sort((left, right) => this.runStartMs(right) - this.runStartMs(left));
  }

  private isRunPreferred(candidate: DashboardRunItem, existing: DashboardRunItem): boolean {
    const candidateRank = this.runStatusRank(candidate.status);
    const existingRank = this.runStatusRank(existing.status);
    if (candidateRank !== existingRank) {
      return candidateRank > existingRank;
    }
    return this.runFinishMs(candidate) >= this.runFinishMs(existing);
  }

  private runStatusRank(status: string): number {
    switch (this.normalizeRunStatus(status)) {
      case 'done':
      case 'success':
      case 'completed':
        return 4;
      case 'failed':
      case 'error':
        return 3;
      case 'partial':
      case 'blocked':
      case 'clarification_needed':
        return 2;
      case 'running':
        return 1;
      case 'queued':
        return 0;
      default:
        return 0;
    }
  }

  private normalizeRunStatus(status: string): string {
    const value = String(status || '').trim().toLowerCase();
    if (!value) {
      return 'unknown';
    }

    const primary = ((value.split(/\s+/)[0] || value).replace(/[^a-z_]/g, '')) || 'unknown';
    if (['done', 'partial', 'failed', 'blocked'].includes(primary)) {
      return primary;
    }
    if (['success', 'succeeded', 'ok', 'complete', 'completed'].includes(primary)) {
      return 'done';
    }
    if (['error', 'errored'].includes(primary)) {
      return 'failed';
    }
    if (['incomplete', 'unfinished'].includes(primary)) {
      return 'blocked';
    }
    if (['cancelled', 'canceled'].includes(primary)) {
      return 'blocked';
    }

    return primary;
  }

  private runStartMs(run?: TimelineRun | null): number {
    if (!run?.startedAt) {
      return 0;
    }
    const value = new Date(run.startedAt).getTime();
    return Number.isFinite(value) ? value : 0;
  }

  private runFinishMs(run?: TimelineRun | null): number {
    if (!run?.finishedAt) {
      return this.runStartMs(run);
    }
    const value = new Date(run.finishedAt).getTime();
    return Number.isFinite(value) ? value : this.runStartMs(run);
  }

  private decorateRun(task: ScheduledTask, run: TaskRun): DashboardRunItem {
    const normalizedStatus = this.normalizeRunStatus(
      String(run.status || run.task_status || 'unknown'),
    );
    const inferredStatus = this.inferTerminalRunStatus(normalizedStatus, run.finishedAt);
    return {
      ...run,
      taskName: task.name,
      task_id: run.task_id || task.id,
      session_id: run.session_id ?? task.session_id ?? null,
      status: inferredStatus,
      startedAt: run.startedAt || undefined,
      finishedAt: run.finishedAt ?? null,
      durationMs: typeof run.durationMs === 'number' ? run.durationMs : undefined,
      error: run.error ?? null,
      summary: run.summary ?? null,
    };
  }

  private inferTerminalRunStatus(status: string, finishedAt?: string | null): string {
    const normalized = this.normalizeRunStatus(status);
    if (finishedAt && (normalized === 'running' || normalized === 'queued')) {
      return 'done';
    }
    return normalized;
  }

  private coerceTriggeredRun(run: TaskRun | null | undefined): TaskRun | null {
    if (!run) {
      return null;
    }

    const rawStatus = String(run.status || run.task_status || '').trim();
    const normalized = this.normalizeRunStatus(rawStatus);
    const status =
      normalized === 'unknown'
        ? 'running'
        : (run.status || run.task_status || 'running');
    const taskStatus =
      normalized === 'unknown'
        ? 'running'
        : (run.task_status || run.status || 'running');

    return {
      ...run,
      status,
      task_status: taskStatus,
      startedAt: run.startedAt || new Date().toISOString(),
    };
  }

  private resolveTriggeredRun(task: ScheduledTask, run: TaskRun | null | undefined): TaskRun {
    const coerced = this.coerceTriggeredRun(run);
    if (coerced?.jobId) {
      return coerced;
    }
    const now = new Date().toISOString();
    return {
      jobId: `pending-${task.id}-${Date.now()}`,
      task_id: task.id,
      session_id: task.session_id || null,
      status: 'running',
      task_status: 'running',
      startedAt: now,
      summary: 'Exécution en cours',
    };
  }

  private isSelectedTaskLive(): boolean {
    return !this.selectedTaskFinishedAt && (this.selectedTaskStatus === 'running' || this.selectedTaskStatus === 'queued');
  }

  runsByTask(taskId: string): DashboardRunItem[] {
    return this.runsByTaskMap.get(taskId) || [];
  }

  // ── Journal navigation ──────────────────────────────────────────────

  getJournalRuns(): DashboardRunItem[] {
    const task = this.getSelectedTask();
    return task ? this.runsByTask(task.id) : [];
  }

  getJournalCurrentRun(): DashboardRunItem | null {
    return this.getJournalRuns()[this.journalIndex] || null;
  }

  getJournalOlderRun(): DashboardRunItem | null {
    return this.getJournalRuns()[this.journalIndex + 1] || null;
  }

  getJournalNewerRun(): DashboardRunItem | null {
    const idx = this.journalIndex - 1;
    return idx >= 0 ? this.getJournalRuns()[idx] : null;
  }

  journalHasUpcomingNext(): boolean {
    return !this.isSelectedTaskLive() && !!this.getSelectedTask()?.next_run && !this.getJournalNewerRun();
  }

  navigateJournal(delta: number): void {
    const task = this.getSelectedTask();
    if (!task) return;
    const runs = this.getJournalRuns();
    const newIdx = this.journalIndex + delta;
    if (newIdx < 0 || newIdx >= runs.length) return;
    this.journalSlideDir = null;
    this.journalIndex = newIdx;
    this.selectTaskContext(task, runs[newIdx]);
  }

  navigateJournalToUpcoming(): void {
    const task = this.getSelectedTask();
    if (!task) return;
    this.journalSlideDir = null;
    this.journalIndex = 0;
    this.selectTaskContext(task, null);
  }

  canJournalGoBack(): boolean {
    if (this.isUpcomingState()) return this.getJournalRuns().length > 0;
    return this.getJournalOlderRun() !== null;
  }

  canJournalGoForward(): boolean {
    if (this.isUpcomingState()) return false;
    return this.getJournalNewerRun() !== null || this.journalHasUpcomingNext();
  }

  journalGoBack(): void {
    if (this.isUpcomingState()) {
      const task = this.getSelectedTask();
      if (!task) return;
      const runs = this.getJournalRuns();
      if (!runs.length) return;
      this.journalSlideDir = null;
      this.journalIndex = 0;
      this.selectTaskContext(task, runs[0]);
      return;
    }
    this.navigateJournal(1);
  }

  journalGoForward(): void {
    if (this.getJournalNewerRun()) {
      this.navigateJournal(-1);
    } else if (this.journalHasUpcomingNext()) {
      this.navigateJournalToUpcoming();
    }
  }

  getLeftPeekRun(): DashboardRunItem | null {
    if (this.isUpcomingState()) return this.getJournalRuns()[0] || null;
    return this.getJournalOlderRun();
  }

  getRightPeekContent(): { run: DashboardRunItem | null; isUpcoming: boolean } | null {
    if (this.isSelectedTaskLive()) return null;
    if (this.isUpcomingState()) return null;
    const newer = this.getJournalNewerRun();
    if (newer) return { run: newer, isUpcoming: false };
    if (this.getSelectedTask()?.next_run) return { run: null, isUpcoming: true };
    return null;
  }

  private setJournalIndexFromRun(task: ScheduledTask, run: TaskRun | DashboardRunItem | null): void {
    if (!run) { this.journalIndex = 0; return; }
    const runs = this.runsByTask(task.id);
    const idx = runs.findIndex((r) => r.jobId === (run as DashboardRunItem).jobId);
    this.journalIndex = idx >= 0 ? idx : 0;
  }

  private updatePollingState(): void {
    const hasActiveTasks = this.runningTaskEntries.length > 0 || this.isSelectedTaskLive();
    if (hasActiveTasks) {
      this.startTimelinePolling();
      return;
    }
    this.stopTimelinePolling();
  }

  private startCountdownTimer(): void {
    this.stopCountdownTimer();
    this.updateCountdown();
    this.countdownIntervalId = window.setInterval(() => this.updateCountdown(), 1000);
  }

  private stopCountdownTimer(): void {
    if (this.countdownIntervalId !== null) {
      window.clearInterval(this.countdownIntervalId);
      this.countdownIntervalId = null;
    }
    this.countdownText = '';
  }

  private updateCountdown(): void {
    const task = this.getSelectedTask();
    const nextRun = task?.next_run;
    if (!nextRun) {
      this.countdownText = '—';
      this.timerParts = [{ value: '—', unit: '' }];
      this.stopDueTaskRefresh();
      return;
    }
    const diff = new Date(nextRun).getTime() - Date.now();
    if (diff <= 0) {
      this.countdownText = 'Maintenant';
      this.timerParts = [{ value: 'Maintenant', unit: '' }];
      if (!this.countdownRefreshTriggered) {
        this.countdownRefreshTriggered = true;
        this.startDueTaskRefresh();
        this.loadTasks();
      }
      return;
    }
    this.stopDueTaskRefresh();
    const d = Math.floor(diff / 86400000);
    const h = Math.floor((diff % 86400000) / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    const s = Math.floor((diff % 60000) / 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    const parts: string[] = [];
    const segs: Array<{ value: string; unit: string }> = [];
    if (d > 0) { parts.push(`${d}j`); segs.push({ value: String(d), unit: 'jour' + (d > 1 ? 's' : '') }); }
    parts.push(`${h}h`); segs.push({ value: pad(h), unit: 'h' });
    parts.push(`${m}m`); segs.push({ value: pad(m), unit: 'min' });
    parts.push(`${s}s`); segs.push({ value: pad(s), unit: 'sec' });
    this.countdownText = parts.join(' ');
    this.timerParts = segs;
  }

  private startTimelinePolling(): void {
    if (this.timelinePollHandle !== null) {
      return;
    }
    this.timelinePollHandle = window.setInterval(() => this.loadTasks(), SchedulerHubComponent.TIMELINE_POLL_MS);
  }

  private stopTimelinePolling(): void {
    if (this.timelinePollHandle === null) {
      return;
    }
    window.clearInterval(this.timelinePollHandle);
    this.timelinePollHandle = null;
  }

  private startSelectedTaskPolling(): void {
    if (this.selectedTaskStreamSubscription !== null) {
      return;
    }
    if (!this.isSelectedTaskLive() || !this.selectedTaskSessionId) {
      return;
    }

    const sessionId = this.selectedTaskSessionId;
    this.selectedTaskStreamSubscription = this.scheduledTasksService
      .streamTaskSession(sessionId, this.selectedTaskId)
      .subscribe({
        next: (event) => {
          const eventName = String(event?.event || '').toLowerCase();
          if (eventName === 'session') {
            return;
          }
          if (eventName === 'done' || eventName === 'error') {
            this.refreshSelectedTaskContext(false);
            this.loadTasks();
            this.stopSelectedTaskStream();
            this.scheduleSelectedTaskStreamReconnect();
            return;
          }
          this.scheduleSelectedTaskContextRefresh();
        },
        error: () => {
          this.stopSelectedTaskStream();
        },
        complete: () => {
          this.stopSelectedTaskStream();
        },
      });
  }

  private stopSelectedTaskPolling(): void {
    if (this.selectedTaskStreamSubscription !== null) {
      this.selectedTaskStreamSubscription.unsubscribe();
      this.selectedTaskStreamSubscription = null;
    }
    if (this.selectedTaskRefreshHandle !== null) {
      window.clearTimeout(this.selectedTaskRefreshHandle);
      this.selectedTaskRefreshHandle = null;
    }
    if (this.selectedTaskStreamReconnectHandle !== null) {
      window.clearTimeout(this.selectedTaskStreamReconnectHandle);
      this.selectedTaskStreamReconnectHandle = null;
    }
  }

  private updateSelectedTaskPollingState(): void {
    if (this.isSelectedTaskLive() && this.selectedTaskSessionId) {
      this.startSelectedTaskPolling();
      return;
    }
    this.stopSelectedTaskPolling();
  }

  private scheduleSelectedTaskContextRefresh(): void {
    if (this.selectedTaskRefreshHandle !== null) {
      window.clearTimeout(this.selectedTaskRefreshHandle);
    }
    this.selectedTaskRefreshHandle = window.setTimeout(() => {
      this.selectedTaskRefreshHandle = null;
      if (!this.isSelectedTaskLive() || !this.selectedTaskSessionId) {
        return;
      }
      this.refreshSelectedTaskContext(false);
    }, 250);
  }

  private scheduleSelectedTaskStreamReconnect(): void {
    if (this.selectedTaskStreamReconnectHandle !== null) {
      window.clearTimeout(this.selectedTaskStreamReconnectHandle);
    }
    this.selectedTaskStreamReconnectHandle = window.setTimeout(() => {
      this.selectedTaskStreamReconnectHandle = null;
      if (!this.isSelectedTaskLive() || !this.selectedTaskSessionId) {
        return;
      }
      this.startSelectedTaskPolling();
    }, 1000);
  }

  private stopSelectedTaskStream(): void {
    this.stopSelectedTaskPolling();
  }

  private startDueTaskRefresh(): void {
    if (this.dueTaskRefreshHandle !== null) {
      return;
    }
    this.dueTaskRefreshHandle = window.setInterval(() => {
      const task = this.getSelectedTask();
      if (!task) {
        this.stopDueTaskRefresh();
        return;
      }
      if (this.isSelectedTaskLive()) {
        this.stopDueTaskRefresh();
        return;
      }
      if (!task.next_run || new Date(task.next_run).getTime() > Date.now()) {
        this.stopDueTaskRefresh();
        return;
      }
      this.loadTasks();
    }, SchedulerHubComponent.SELECTED_TASK_POLL_MS);
  }

  private stopDueTaskRefresh(): void {
    if (this.dueTaskRefreshHandle === null) {
      return;
    }
    window.clearInterval(this.dueTaskRefreshHandle);
    this.dueTaskRefreshHandle = null;
  }
}
