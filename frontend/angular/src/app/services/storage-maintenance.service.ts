import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';

import { BrowserTransportService } from './browser-transport.service';

export interface StorageRecord {
  id: string;
  name?: string;
  title?: string;
  query?: string;
  path?: string;
  bytes?: number;
  file_count?: number;
  status?: string;
  enabled?: boolean;
  has_messages?: boolean;
  updated_at?: string | null;
  created_at?: string | null;
  next_run?: string | null;
  preserves_markdown?: boolean;
}

export interface StorageSection {
  id: string;
  label: string;
  description: string;
  kind: string;
  path?: string;
  bytes: number;
  count: number;
  items?: StorageRecord[];
}

export interface StorageReport {
  user_id: string;
  total_used_bytes: number;
  max_bytes: number | null;
  quota_mb: number;
  generated_at: string;
  roots: {
    gateway: string;
    modules: string;
  };
  sections: StorageSection[];
  workspaces: StorageRecord[];
  agent_sessions: StorageRecord[];
  module_storage: StorageRecord[];
  conversations: StorageRecord[];
  tasks: StorageRecord[];
  research_sessions: StorageRecord[];
}

export interface StorageMaintenanceResponse {
  action: string;
  ids: string[];
  deleted: unknown[];
  errors: Array<{ id: string; detail: string }>;
  storage: StorageReport;
}

export type StorageMaintenanceAction =
  | 'delete_chat_conversations'
  | 'delete_scheduler_tasks'
  | 'delete_research_sessions'
  | 'clean_workspaces'
  | 'delete_workspace';

@Injectable({ providedIn: 'root' })
export class StorageMaintenanceService {
  private readonly baseUrl = '/platform/backend/storage';

  constructor(private readonly transport: BrowserTransportService) {}

  getReport(): Observable<StorageReport> {
    return this.transport.get<StorageReport>(this.baseUrl);
  }

  runMaintenance(
    action: StorageMaintenanceAction,
    ids: string[] = [],
  ): Observable<StorageMaintenanceResponse> {
    return this.transport.post<StorageMaintenanceResponse>(`${this.baseUrl}/maintenance`, {
      action,
      ids,
    });
  }
}
