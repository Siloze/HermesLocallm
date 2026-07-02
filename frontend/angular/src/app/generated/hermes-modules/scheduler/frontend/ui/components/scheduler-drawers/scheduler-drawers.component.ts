import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output } from '@angular/core';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';

import { DashboardRunItem, TaskEntry } from '../../models/scheduler.models';

@Component({
  selector: 'app-scheduler-drawers',
  standalone: true,
  imports: [CommonModule, FontAwesomeModule],
  templateUrl: './scheduler-drawers.component.html',
  styleUrls: ['../../scheduler-hub/scheduler-hub.component.scss'],
})
export class SchedulerDrawersComponent {
  @Input() historyDrawerOpen = false;
  @Input() upcomingDrawerOpen = false;
  @Input() isLoadingHistory = false;
  @Input() recentRuns: DashboardRunItem[] = [];
  @Input() runningTaskEntries: TaskEntry[] = [];
  @Input() upcomingTaskEntries: TaskEntry[] = [];
  @Input() selectedTaskId: string | null = null;

  @Input() getRunStatusLabel!: (status: string) => string;
  @Input() getRunStatusClass!: (status: string) => string;
  @Input() formatRunLabel!: (run: DashboardRunItem | null) => string;
  @Input() getScheduleDescription!: (task: TaskEntry['task']) => string;
  @Input() formatNextRun!: (value: string | null | undefined) => string;

  @Output() close = new EventEmitter<void>();
  @Output() historyRunSelected = new EventEmitter<DashboardRunItem>();
  @Output() runningTaskSelected = new EventEmitter<TaskEntry>();
  @Output() upcomingTaskSelected = new EventEmitter<TaskEntry>();

  safeRunStatusLabel(status: string): string {
    try {
      return this.getRunStatusLabel ? this.getRunStatusLabel(status) : 'Inconnu';
    } catch {
      return 'Inconnu';
    }
  }

  safeRunStatusClass(status: string): string {
    try {
      return this.getRunStatusClass ? this.getRunStatusClass(status) : 'history-item--neutral';
    } catch {
      return 'history-item--neutral';
    }
  }

  safeRunLabel(run: DashboardRunItem | null): string {
    try {
      return this.formatRunLabel ? this.formatRunLabel(run) : '—';
    } catch {
      return '—';
    }
  }

  safeTaskName(run: DashboardRunItem): string {
    const value = String(run?.taskName || '').trim();
    return value || 'Tâche';
  }
}
