import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, OnChanges, Output, SimpleChanges } from '@angular/core';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { SafeHtml } from '@angular/platform-browser';

import {
  AgentChainNode,
  DashboardRunItem,
  SchedulerPeekContent,
  SchedulerContractView,
  TaskEntry,
} from '../../models/scheduler.models';
import { ScheduledTask, SchedulerTaskContract } from '../../services/scheduled-tasks.service';

@Component({
  selector: 'app-scheduler-journal',
  standalone: true,
  imports: [CommonModule, FontAwesomeModule],
  templateUrl: './scheduler-journal.component.html',
  styleUrls: ['../../scheduler-hub/scheduler-hub.component.scss'],
})
export class SchedulerJournalComponent implements OnChanges {
  @Input() task: ScheduledTask | null = null;
  @Input() isUpcomingState = false;
  @Input() journalSlideDir: 'left' | 'right' | null = null;
  @Input() journalIndex = 0;
  @Input() journalRuns: DashboardRunItem[] = [];
  @Input() leftPeekRun: DashboardRunItem | null = null;
  @Input() rightPeekContent: SchedulerPeekContent | null = null;
  @Input() canJournalGoBack = false;
  @Input() canJournalGoForward = false;

  @Input() selectedTaskStatus: string | null = null;
  @Input() selectedTaskContextLoading = false;
  @Input() selectedTaskContextError = '';
  @Input() selectedTaskChain: AgentChainNode[] = [];
  @Input() selectedTaskCurrentAgentPrompt = '';
  @Input() selectedTaskFinalMessage = '';
  @Input() selectedTaskFinalMessageHtml: SafeHtml | string = '';
  @Input() selectedTaskSummary = '';
  @Input() selectedTaskContract: SchedulerTaskContract | null = null;
  @Input() selectedTaskStartedAt: string | null = null;
  @Input() selectedTaskFinishedAt: string | null = null;
  @Input() selectedTaskDurationMs: number | null = null;
  @Input() selectedTaskContractView: SchedulerContractView = {
    contract: null,
    statusLabel: '',
    statusTone: '',
  };
  @Input() showHistoryButton = true;

  @Input() countdownText = '';
  @Input() timerParts: Array<{ value: string; unit: string }> = [];

  @Input() getRunStatusLabel!: (status: string) => string;
  @Input() formatRunLabel!: (run: DashboardRunItem | null) => string;
  @Input() formatSelectedTaskTimestamp!: (value: string | null) => string;
  @Input() formatDuration!: (value: number | null | undefined) => string;
  @Input() getScheduleDescription!: (task: ScheduledTask) => string;
  @Input() renderMarkdown: (value: string | null | undefined) => SafeHtml | string = (value) => String(value || '');

  @Output() goBack = new EventEmitter<void>();
  @Output() goForward = new EventEmitter<void>();
  @Output() editTask = new EventEmitter<ScheduledTask>();
  @Output() viewHistory = new EventEmitter<ScheduledTask>();
  @Output() deleteTask = new EventEmitter<ScheduledTask>();
  @Output() downloadCreatedFile = new EventEmitter<string>();

  showExecutionPlan = false;
  showAssumptions = false;
  selectedAgentNodeId: string | null = null;

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['task'] || changes['journalIndex']) {
      this.showExecutionPlan = false;
      this.showAssumptions = false;
      this.selectedAgentNodeId = null;
    }
    if (changes['selectedTaskChain'] && !changes['selectedTaskChain'].firstChange) {
      const hasSelected = this.selectedTaskChain.some((node) => node.id === this.selectedAgentNodeId);
      if (!hasSelected) {
        this.selectedAgentNodeId = null;
      }
    }
  }

  selectAgentNode(nodeId: string): void {
    this.selectedAgentNodeId = this.selectedAgentNodeId === nodeId ? null : nodeId;
  }

  getSelectedAgentPrompt(): string {
    if (!this.selectedTaskChain.length) {
      return '';
    }
    if (this.selectedAgentNodeId) {
      const selected = this.selectedTaskChain.find((node) => node.id === this.selectedAgentNodeId);
      return selected?.note || '';
    }
    const current = this.selectedTaskChain.find((node) => node.isCurrent && node.note);
    if (current?.note) {
      return current.note;
    }
    return '';
  }

  getSelectedAgentLabel(): string {
    if (!this.selectedTaskChain.length) {
      return '';
    }
    if (this.selectedAgentNodeId) {
      const selected = this.selectedTaskChain.find((node) => node.id === this.selectedAgentNodeId);
      if (selected?.label) {
        return selected.label;
      }
    }
    const current = this.selectedTaskChain.find((node) => node.isCurrent);
    return current?.label || '';
  }

  getDisplayedAgentPrompt(): string {
    if (this.selectedAgentNodeId) {
      return this.getSelectedAgentPrompt();
    }
    return this.getSelectedAgentPrompt() || this.selectedTaskCurrentAgentPrompt || '';
  }

  getContractSummary(contract: SchedulerTaskContract | null): string {
    return String(contract?.summary || '').trim();
  }

  getContractOutputs(contract: SchedulerTaskContract | null): string[] {
    return (contract?.outputs || []).map((item) => String(item || '').trim()).filter(Boolean);
  }

  getContractErrors(contract: SchedulerTaskContract | null): string[] {
    return (contract?.errors || []).map((item) => String(item || '').trim()).filter(Boolean);
  }

  getContractAssumptions(contract: SchedulerTaskContract | null): string[] {
    return (contract?.assumptions || []).map((item) => String(item || '').trim()).filter(Boolean);
  }

  getContractPlan(contract: SchedulerTaskContract | null): string[] {
    return (contract?.next_steps || []).map((item) => String(item || '').trim()).filter(Boolean);
  }

  getContractFiles(contract: SchedulerTaskContract | null): string[] {
    if (!contract) {
      return [];
    }

    const candidates = new Set<string>();

    for (const item of contract.files_created || []) {
      const normalized = this.normalizePathCandidate(String(item || ''));
      if (normalized) {
        candidates.add(normalized);
      }
    }

    for (const output of contract.outputs || []) {
      for (const extracted of this.extractPathsFromText(String(output || ''))) {
        const normalized = this.normalizePathCandidate(extracted);
        if (normalized) {
          candidates.add(normalized);
        }
      }
    }

    for (const extracted of this.extractPathsFromUnknown(contract as unknown)) {
      const normalized = this.normalizePathCandidate(extracted);
      if (normalized) {
        candidates.add(normalized);
      }
    }

    return Array.from(candidates);
  }

  fileNameFromPath(path: string): string {
    const value = String(path || '').trim();
    if (!value) {
      return 'fichier';
    }
    const parts = value.split(/[\\/]/);
    return parts[parts.length - 1] || value;
  }

  fileIconForPath(path: string): string {
    const name = this.fileNameFromPath(path).toLowerCase();
    const extension = name.includes('.') ? name.split('.').pop() || '' : '';
    if (['json', 'yaml', 'yml', 'xml', 'txt', 'md', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'ppt', 'pptx'].includes(extension)) return 'file-lines';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(extension)) return 'image';
    return 'file';
  }

  toggleExecutionPlan(): void {
    this.showExecutionPlan = !this.showExecutionPlan;
    if (this.showExecutionPlan) {
      this.showAssumptions = false;
    }
  }

  toggleAssumptions(): void {
    this.showAssumptions = !this.showAssumptions;
    if (this.showAssumptions) {
      this.showExecutionPlan = false;
    }
  }

  requestFileDownload(path: string): void {
    const value = String(path || '').trim();
    if (!value) {
      return;
    }
    this.downloadCreatedFile.emit(value);
  }

  private normalizePathCandidate(value: string): string {
    const trimmed = String(value || '').trim().replace(/^['"`]+|['"`]+$/g, '');
    if (!trimmed) {
      return '';
    }
    if (!/[\\/]/.test(trimmed) && !/\.[a-z0-9]{2,5}$/i.test(trimmed)) {
      return '';
    }
    return trimmed;
  }

  private extractPathsFromText(text: string): string[] {
    const source = String(text || '');
    if (!source) {
      return [];
    }

    const matches = new Set<string>();
    const quotedPathRe = /['"`]((?:\/|[A-Za-z]:\\)[^'"`\n\r]+?\.[A-Za-z0-9]{2,5})['"`]/g;
    const loosePathRe = /((?:\/|[A-Za-z]:\\)[^\s,;:)\]}]+?\.[A-Za-z0-9]{2,5})/g;

    let hit: RegExpExecArray | null = null;
    while ((hit = quotedPathRe.exec(source)) !== null) {
      if (hit[1]) {
        matches.add(hit[1]);
      }
    }
    while ((hit = loosePathRe.exec(source)) !== null) {
      if (hit[1]) {
        matches.add(hit[1]);
      }
    }

    return Array.from(matches);
  }

  private extractPathsFromUnknown(value: unknown, depth: number = 0): string[] {
    if (depth > 6 || value === null || value === undefined) {
      return [];
    }

    if (typeof value === 'string') {
      return this.extractPathsFromText(value);
    }

    if (Array.isArray(value)) {
      return value.flatMap((item) => this.extractPathsFromUnknown(item, depth + 1));
    }

    if (typeof value === 'object') {
      return Object.values(value as Record<string, unknown>).flatMap((item) =>
        this.extractPathsFromUnknown(item, depth + 1),
      );
    }

    return [];
  }
}
