import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';

import { CreateScheduledTaskRequest } from '../../services/scheduled-tasks.service';

@Component({
  selector: 'app-scheduler-composer',
  standalone: true,
  imports: [CommonModule, FormsModule, FontAwesomeModule],
  templateUrl: './scheduler-composer.component.html',
  styleUrls: ['../../scheduler-hub/scheduler-hub.component.scss'],
})
export class SchedulerComposerComponent {
  @Input({ required: true }) composerData!: CreateScheduledTaskRequest;
  @Input() composerMode: 'now' | 'once' | 'interval' | 'cron' = 'now';
  @Input() isSavingTask = false;
  @Input() createTaskError = '';
  @Input() showCronHelper = false;
  @Input() cronPresets: Array<{ label: string; value: string; description?: string }> = [];
  @Input() intervalPresets: Array<{ label: string; value: string }> = [];

  @Output() configure = new EventEmitter<void>();
  @Output() runNow = new EventEmitter<void>();
}
