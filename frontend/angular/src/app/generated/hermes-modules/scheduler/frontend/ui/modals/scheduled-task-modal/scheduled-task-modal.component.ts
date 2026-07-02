import { Component, EventEmitter, Input, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import {
  ScheduledTask,
  CreateScheduledTaskRequest,
  ConversationOption,
  ScheduledTasksService
} from '../../services/scheduled-tasks.service';

@Component({
  selector: 'app-scheduled-task-modal',
  standalone: true,
  imports: [CommonModule, FormsModule, FontAwesomeModule],
  templateUrl: './scheduled-task-modal.component.html',
  styleUrls: ['./scheduled-task-modal.component.scss']
})
export class ScheduledTaskModalComponent implements OnInit {
  @Input() task: ScheduledTask | null = null;
  @Input() preset: Partial<CreateScheduledTaskRequest> | null = null;
  @Input() hideMessageField = false;
  @Output() close = new EventEmitter<void>();
  @Output() saved = new EventEmitter<ScheduledTask>();

  formData: CreateScheduledTaskRequest = {
    name: '',
    description: '',
    schedule_type: 'once',
    cron_expression: '0 9 * * *',
    interval: '1h',
    at: '',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Paris',
    message: '',
    session_id: '',
    enabled: true
  };

  isSaving = false;
  error = '';
  showCronHelper = false;
  conversations: ConversationOption[] = [];
  loadingConversations = false;

  timezones = [
    'UTC',
    'America/New_York',
    'America/Chicago',
    'America/Denver',
    'America/Los_Angeles',
    'Europe/London',
    'Europe/Paris',
    'Asia/Tokyo',
    'Australia/Sydney',
  ];

  constructor(public tasksService: ScheduledTasksService) {}

  get cronPresets() {
    return this.tasksService.cronPresets;
  }

  get intervalPresets() {
    return this.tasksService.intervalPresets;
  }

  ngOnInit(): void {
    this.loadConversations();

    if (this.task) {
      this.formData = {
        name: this.task.name,
        description: this.task.description ?? undefined,
        schedule_type: this.task.schedule_type,
        cron_expression: this.task.cron_expression ?? undefined,
        interval: this.task.interval ?? undefined,
        at: this.task.at ?? undefined,
        timezone: this.task.timezone,
        message: this.task.message,
        session_id: this.task.session_id ?? undefined,
        enabled: this.task.enabled
      };
    } else if (this.preset) {
      this.formData = {
        ...this.formData,
        ...this.preset,
      };
    }

    if (this.formData.schedule_type === 'once' && !this.formData.at) {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(9, 0, 0, 0);
      const pad = (n: number) => String(n).padStart(2, '0');
      this.formData.at = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}T09:00`;
    }
  }

  loadConversations(): void {
    this.loadingConversations = true;
    this.tasksService.getConversations().subscribe({
      next: (conversations) => {
        this.conversations = conversations;
        this.loadingConversations = false;
      },
      error: () => {
        this.conversations = [];
        this.loadingConversations = false;
      }
    });
  }

  onScheduleTypeChange(): void {
    this.error = '';
    if (this.formData.schedule_type === 'cron' && !this.formData.cron_expression) {
      this.formData.cron_expression = '0 9 * * *';
    } else if (this.formData.schedule_type === 'interval' && !this.formData.interval) {
      this.formData.interval = '1h';
    } else if (this.formData.schedule_type === 'once' && !this.formData.at) {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(9, 0, 0, 0);
      this.formData.at = tomorrow.toISOString().slice(0, 16);
    }
  }

  selectCronPreset(preset: { label: string; value: string }): void {
    this.formData.cron_expression = preset.value;
    this.showCronHelper = false;
  }

  selectIntervalPreset(preset: { label: string; value: string }): void {
    this.formData.interval = preset.value;
  }

  validateForm(): boolean {
    if (!this.formData.name?.trim()) {
      this.error = 'Task name is required';
      return false;
    }

    if (!this.formData.message?.trim()) {
      this.error = 'Message is required';
      return false;
    }

    if (this.formData.schedule_type === 'cron') {
      if (!this.formData.cron_expression) {
        this.error = 'Cron expression is required';
        return false;
      }
      if (!this.tasksService.validateCronExpression(this.formData.cron_expression)) {
        this.error = 'Invalid cron expression (must have 5 fields)';
        return false;
      }
    } else if (this.formData.schedule_type === 'interval') {
      if (!this.formData.interval) {
        this.error = 'Interval is required';
        return false;
      }
      if (!this.tasksService.validateInterval(this.formData.interval)) {
        this.error = 'Invalid interval format (e.g., 1h, 30m)';
        return false;
      }
    } else if (this.formData.schedule_type === 'once') {
      if (!this.formData.at) {
        this.error = 'Date and time is required';
        return false;
      }
    }

    return true;
  }

  save(): void {
    if (!this.validateForm()) {
      return;
    }

    this.isSaving = true;
    this.error = '';

    const request = { ...this.formData };
    if (!request.session_id) {
      request.session_id = undefined;
    }

    const saveObs = this.task
      ? this.tasksService.updateTask(this.task.id, request)
      : this.tasksService.createTask(request);

    saveObs.subscribe({
      next: (task) => {
        this.isSaving = false;
        this.saved.emit(task);
        this.close.emit();
      },
      error: (err) => {
        this.isSaving = false;
        this.error = err.error?.detail || 'Failed to save task';
      }
    });
  }

  cancel(): void {
    this.close.emit();
  }
}
