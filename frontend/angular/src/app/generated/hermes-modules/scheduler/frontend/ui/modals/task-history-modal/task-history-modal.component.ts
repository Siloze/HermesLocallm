import { Component, EventEmitter, Input, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import {
  ScheduledTask,
  ScheduledTasksService,
  TaskRun,
} from '../../services/scheduled-tasks.service';

@Component({
  selector: 'app-task-history-modal',
  standalone: true,
  imports: [CommonModule, FontAwesomeModule],
  templateUrl: './task-history-modal.component.html',
  styleUrls: ['./task-history-modal.component.scss']
})
export class TaskHistoryModalComponent implements OnInit {
  @Input() task!: ScheduledTask;
  @Output() close = new EventEmitter<void>();

  runs: TaskRun[] = [];
  isLoading = true;
  hasNoHistory = false;

  constructor(private tasksService: ScheduledTasksService) {}

  ngOnInit(): void {
    this.loadTaskRuns();
  }

  loadTaskRuns(): void {
    this.isLoading = true;
    this.hasNoHistory = false;

    this.tasksService.getTaskRuns(this.task.id).subscribe({
      next: (runs) => {
        if (runs.length > 0) {
          this.runs = runs;
          this.hasNoHistory = false;
        } else {
          this.runs = [];
          this.hasNoHistory = true;
        }
        this.isLoading = false;
      },
      error: () => {
        this.runs = [];
        this.hasNoHistory = true;
        this.isLoading = false;
      }
    });
  }

  normalizeStatus(status: string): string {
    const value = String(status || '').trim().toLowerCase();
    const primary = value.split(/\s+/)[0] || value;
    if (['success', 'done', 'completed', 'complete', 'succeeded', 'ok'].includes(primary)) {
      return 'success';
    }
    if (['error', 'failed', 'failure', 'blocked', 'incomplete', 'unfinished', 'cancelled', 'canceled'].includes(primary)) {
      return 'error';
    }
    if (['partial', 'warning', 'warn'].includes(primary)) {
      return 'warning';
    }
    if (['running', 'queued'].includes(primary)) {
      return primary;
    }
    return 'unknown';
  }

  getStatusLabel(status: string): string {
    switch (this.normalizeStatus(status)) {
      case 'success':
        return 'Succès';
      case 'error':
        return 'Échec';
      case 'warning':
        return 'Partiel';
      case 'running':
        return 'En cours';
      case 'queued':
        return 'En attente';
      default:
        return String(status || '—');
    }
  }

  formatTimestamp(timestamp: string | number | undefined): string {
    if (!timestamp) return '';
    const date = typeof timestamp === 'number' ? new Date(timestamp) : new Date(timestamp);
    return date.toLocaleString();
  }

  formatDuration(ms: number | undefined): string {
    if (!ms) return '';
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    return `${(ms / 60000).toFixed(1)}min`;
  }

  getStatusClass(status: string): string {
    switch (this.normalizeStatus(status)) {
      case 'success': return 'status-success';
      case 'error': return 'status-error';
      case 'warning': return 'status-warning';
      case 'running': return 'status-running';
      case 'queued': return 'status-queued';
      default: return 'status-unknown';
    }
  }

  closeModal(): void {
    this.close.emit();
  }
}
