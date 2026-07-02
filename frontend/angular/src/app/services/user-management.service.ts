import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

import { BrowserTransportService } from './browser-transport.service';

export interface AccountRuntimeOverview {
  phase: string;
  ready: boolean;
  alive: boolean;
  pending: boolean;
  port?: number | null;
  pid?: number | null;
  detail: string;
  last_log_line: string;
  signals: Record<string, string | null | undefined>;
}

export interface AccountStorageOverview {
  total_used_bytes: number;
  generated_at?: string | null;
  roots: Record<string, string>;
  counts: {
    workspaces: number;
    agent_sessions: number;
    module_storage: number;
    conversations: number;
    tasks: number;
    research_sessions: number;
  };
  sections: Array<{
    id: string;
    label: string;
    bytes: number;
    count: number;
  }>;
  workspace_bytes: number;
  session_bytes: number;
}

export interface AccountHealthOverview {
  status: string;
  module_count: number;
  counts: Record<string, number>;
  modules: Array<{
    id: string;
    status: string;
    message: string;
  }>;
}

export interface AccountAgentOverview {
  agent_id: string;
  module_id: string;
  name: string;
  model?: string | null;
  thinking?: string | null;
  allowed_skills_count: number;
  allowed_tools_count: number;
  subagents_count: number;
  has_workspace: boolean;
  workspace_bytes: number;
  session_count: number;
  session_bytes: number;
  last_activity_at?: string | null;
  restricted_exec: boolean;
}

export interface AccountModuleOverview {
  id: string;
  label: string;
  description: string;
  status: 'ready' | 'auth_required' | 'setup_required' | 'attention' | 'unavailable' | string;
  headline: string;
  detail: string;
  action_label?: string | null;
  action_route?: string | null;
  health_status: string;
  health_message: string;
  facts: string[];
}

export interface AccountRecommendation {
  level: 'info' | 'warning' | 'error' | string;
  title: string;
  detail: string;
}

export interface AccountOverview {
  user_id: string;
  generated_at: string;
  runtime: AccountRuntimeOverview;
  storage: AccountStorageOverview;
  health: AccountHealthOverview;
  agents: AccountAgentOverview[];
  modules: AccountModuleOverview[];
  recommendations: AccountRecommendation[];
}

@Injectable({ providedIn: 'root' })
export class UserManagementService {
  private readonly baseUrl = '/platform/backend/account';

  constructor(private readonly transport: BrowserTransportService) {}

  getOverview(): Observable<AccountOverview> {
    return this.transport.get<Partial<AccountOverview> & Record<string, any>>(`${this.baseUrl}/overview`).pipe(
      map((overview) => this.normalizeOverview(overview)),
    );
  }

  private normalizeOverview(raw: Partial<AccountOverview> & Record<string, any>): AccountOverview {
    const runtime = (raw.runtime ?? {}) as Record<string, any>;
    const rawStorage = (raw.storage ?? {}) as Record<string, any>;
    const rawCounts = (rawStorage['counts'] ?? {}) as Record<string, any>;
    const rawHealth = (raw.health ?? {}) as Record<string, any>;
    const rawHealthModules = rawHealth['modules'];
    const healthModules = Array.isArray(rawHealthModules)
      ? rawHealthModules
      : Object.entries(rawHealthModules ?? {}).map(([id, value]) => ({
          id,
          ...(typeof value === 'object' && value !== null ? value : {}),
        }));
    const moduleIds = Array.isArray(raw.modules)
      ? raw.modules
          .map((module: any) => typeof module === 'string' ? module : module?.id)
          .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const modules = Array.isArray(raw.modules)
      ? raw.modules.map((module: any) => {
          if (typeof module === 'string') {
            return this.defaultModuleOverview(module);
          }
          return {
            ...this.defaultModuleOverview(module?.id ?? 'module'),
            ...module,
            facts: Array.isArray(module?.facts) ? module.facts : [],
          } as AccountModuleOverview;
        })
      : [];

    return {
      user_id: String(raw.user_id ?? '1'),
      generated_at: String(raw.generated_at ?? new Date().toISOString()),
      runtime: {
        phase: String(runtime['phase'] ?? 'unknown'),
        ready: Boolean(runtime['ready']),
        alive: Boolean(runtime['alive']),
        pending: Boolean(runtime['pending']),
        port: runtime['port'] ?? null,
        pid: runtime['pid'] ?? null,
        detail: String(runtime['detail'] ?? ''),
        last_log_line: String(runtime['last_log_line'] ?? ''),
        signals: runtime['signals'] && typeof runtime['signals'] === 'object' ? runtime['signals'] : {},
      },
      storage: {
        total_used_bytes: Number(rawStorage['total_used_bytes'] ?? rawStorage['used_bytes'] ?? rawStorage['bytes'] ?? 0),
        generated_at: rawStorage['generated_at'] ?? null,
        roots: rawStorage['roots'] && typeof rawStorage['roots'] === 'object' ? rawStorage['roots'] : {},
        counts: {
          workspaces: Number(rawCounts['workspaces'] ?? 0),
          agent_sessions: Number(rawCounts['agent_sessions'] ?? 0),
          module_storage: Number(rawCounts['module_storage'] ?? rawStorage['files'] ?? 0),
          conversations: Number(rawCounts['conversations'] ?? 0),
          tasks: Number(rawCounts['tasks'] ?? 0),
          research_sessions: Number(rawCounts['research_sessions'] ?? 0),
        },
        sections: Array.isArray(rawStorage['sections']) ? rawStorage['sections'] : [],
        workspace_bytes: Number(rawStorage['workspace_bytes'] ?? 0),
        session_bytes: Number(rawStorage['session_bytes'] ?? 0),
      },
      health: {
        status: String(rawHealth['status'] ?? 'unknown'),
        module_count: Number(rawHealth['module_count'] ?? healthModules.length ?? moduleIds.length),
        counts: rawHealth['counts'] && typeof rawHealth['counts'] === 'object' ? rawHealth['counts'] : {},
        modules: healthModules.map((module: any) => ({
          id: String(module.id ?? 'module'),
          status: String(module.status ?? 'unknown'),
          message: String(module.message ?? ''),
        })),
      },
      agents: Array.isArray(raw.agents) ? raw.agents : [],
      modules,
      recommendations: Array.isArray(raw.recommendations) ? raw.recommendations : [],
    };
  }

  private defaultModuleOverview(id: string): AccountModuleOverview {
    const label = id.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
    return {
      id,
      label,
      description: '',
      status: 'ready',
      headline: 'Prêt à utiliser',
      detail: 'Aucune action nécessaire pour ce module.',
      action_label: 'Ouvrir',
      action_route: `/${id}`,
      health_status: 'ok',
      health_message: '',
      facts: [],
    };
  }
}
