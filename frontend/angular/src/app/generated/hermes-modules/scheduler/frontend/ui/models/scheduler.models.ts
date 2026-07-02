import { ScheduledTask, SchedulerTaskContract, TaskRun } from '../services/scheduled-tasks.service';

export interface DashboardRunItem extends TaskRun {
  taskName: string;
}

export type TimelineRun = TaskRun | DashboardRunItem;

export interface AgentChainNode {
  id: string;
  label: string;
  icon: string;
  tone: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'unknown';
  isCurrent: boolean;
  note: string;
}

export interface NormalizedChainEvent {
  id: string;
  agentId: string;
  agentName: string;
  status: string;
  timestamp: number;
}

export interface TaskEntry {
  task: ScheduledTask;
  run: DashboardRunItem | null;
}

export interface SchedulerContractView {
  contract: SchedulerTaskContract | null;
  statusLabel: string;
  statusTone: string;
}

export interface SchedulerPeekContent {
  run: DashboardRunItem | null;
  isUpcoming: boolean;
}
