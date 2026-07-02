import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import type {
  StorageMaintenanceAction,
  StorageMaintenanceResponse,
  StorageReport,
} from '@platform-services/storage-maintenance.service';

export interface AdminUser {
  id: number;
  username: string;
  is_admin: boolean;
  is_active: boolean;
  created_at: number;
}

export interface ModuleHealth {
  status: 'ok' | 'degraded' | 'error';
  message?: string;
}

export interface ModuleInfo {
  id: string;
  version: string;
  description: string;
  health: ModuleHealth;
  config_schema: Record<string, any>;
  global_config: Record<string, any>;
  need_setup?: {
    required?: boolean;
    missing_count?: number;
    requirements?: Array<Record<string, any>>;
  };
}

export interface HealthResponse {
  status: 'ok' | 'degraded' | 'error';
  modules: Record<string, ModuleHealth & { details?: any }>;
  module_count: number;
}

export interface SystemResponse {
  python_version: string;
  platform: string;
  pid: number;
  settings: Record<string, string | null>;
}

export interface ModulesResponse {
  modules: ModuleInfo[];
  count: number;
}

export interface UsersResponse {
  status: string;
  users: AdminUser[];
}

export interface UserStorageBreakdown {
  user_id: string;
  gateway_root: string;
  exists: boolean;
  totals: {
    gateway_bytes: number;
    workspaces_bytes: number;
    sessions_bytes: number;
  };
  workspaces: Array<{ name: string; path: string; bytes: number }>;
  sessions_by_agent: Array<{ agent: string; path: string; bytes: number }>;
}

export interface AdminLogSource {
  id: string;
  type: 'backend' | 'gateway';
  label: string;
  user_id?: string | null;
  path: string;
  exists: boolean;
  bytes: number;
  updated_at?: number | null;
  pid?: number | null;
  port?: number | null;
  phase?: string | null;
  alive?: boolean;
  ready?: boolean;
  detail?: string;
}

export interface AdminLogsResponse {
  sources: AdminLogSource[];
  selected: AdminLogSource | null;
  lines: string[];
  line_count: number;
  message: string;
}

export type GatewayControlAction = 'start' | 'stop' | 'restart' | 'change_port';

export interface GatewayControlResponse extends AdminLogsResponse {
  ok: boolean;
  action: GatewayControlAction;
}

export type RuntimeAuthMode = 'api_key' | 'oauth' | 'none';
export type RuntimeApiMode = 'chat_completions' | 'responses' | 'anthropic_messages';
export type RuntimeReasoningEffort = '' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export interface RuntimeProviderOption {
  id: string;
  label: string;
  auth_modes: RuntimeAuthMode[];
  env_var?: string | null;
  default_model?: string;
  supports_base_url?: boolean;
  notes?: string;
}

export interface RuntimeLlmConfig {
  provider: string;
  model_id: string;
  auth_mode: RuntimeAuthMode;
  api_key?: string;
  api_key_set?: boolean;
  base_url: string;
  api_mode: RuntimeApiMode;
  reasoning_effort?: RuntimeReasoningEffort;
  context_length: number;
  extra_env: Record<string, string>;
  updated_at?: string | null;
  source?: string;
}

export interface RuntimeAuthState {
  configured: boolean;
  auth_path: string;
  auth_file_exists: boolean;
  codex_cli_auth_file_exists: boolean;
  login?: Record<string, any>;
}

export interface RuntimeConfigResponse {
  config: RuntimeLlmConfig;
  providers: RuntimeProviderOption[];
  storage_path?: string;
  auth?: {
    openai_codex?: RuntimeAuthState;
  };
  applied?: Array<Record<string, any>>;
  restarted?: Array<Record<string, any>>;
}

export interface RuntimeConfigUpdate {
  provider: string;
  model_id: string;
  auth_mode: RuntimeAuthMode;
  api_key?: string | null;
  clear_api_key?: boolean;
  base_url: string;
  api_mode: RuntimeApiMode;
  reasoning_effort: RuntimeReasoningEffort;
  context_length: number;
  extra_env: Record<string, string>;
  apply_to_existing_profiles: boolean;
  restart_gateways: boolean;
}

export interface RuntimeCodexLoginResponse {
  status?: string;
  pid?: number;
  log_path?: string;
  command?: string;
  detail?: string;
  auth?: RuntimeAuthState;
}

export interface RuntimeCodexLogsResponse {
  path: string;
  lines: string[];
  auth?: RuntimeAuthState;
}

@Injectable({ providedIn: 'root' })
export class AdminService {
  private base = '/platform/backend/admin';
  private authBase = '/auth/admin';

  constructor(private http: HttpClient) {}

  // ── Health & System ──────────────────────────────────────────────

  getHealth(): Observable<HealthResponse> {
    return this.http.get<HealthResponse>(`${this.base}/health`);
  }

  getSystem(): Observable<SystemResponse> {
    return this.http.get<SystemResponse>(`${this.base}/system`);
  }

  getModules(): Observable<ModulesResponse> {
    return this.http.get<ModulesResponse>(`${this.base}/modules`);
  }

  // ── Module Config ────────────────────────────────────────────────

  getModuleConfig(moduleId: string): Observable<{ module: string; config: Record<string, any> }> {
    return this.http.get<any>(`${this.base}/config/${moduleId}`);
  }

  setModuleConfig(moduleId: string, overrides: Record<string, any>): Observable<any> {
    return this.http.put(`${this.base}/config/${moduleId}`, { overrides });
  }

  // ── User Management (via auth service) ─────────────────────────

  listUsers(): Observable<UsersResponse> {
    return this.http.get<UsersResponse>(`${this.authBase}/users`);
  }

  createUser(username: string, password: string, is_admin: boolean): Observable<{ status: string; user: AdminUser }> {
    return this.http.post<any>(`${this.authBase}/users`, { username, password, is_admin });
  }

  updateUser(id: number, data: Partial<{ password: string; is_active: boolean; is_admin: boolean }>): Observable<{ status: string; user: AdminUser }> {
    return this.http.put<any>(`${this.authBase}/users/${id}`, data);
  }

  deleteUser(id: number): Observable<{ status: string; deleted: number }> {
    return this.http.delete<any>(`${this.authBase}/users/${id}`);
  }

  getUserStorage(userId: number | string): Observable<UserStorageBreakdown> {
    return this.http.get<UserStorageBreakdown>(`${this.base}/users/${userId}/storage`);
  }

  getUserStorageReport(userId: number | string): Observable<StorageReport> {
    return this.http.get<StorageReport>(`${this.base}/users/${userId}/storage/report`);
  }

  runUserStorageMaintenance(
    userId: number | string,
    action: StorageMaintenanceAction,
    ids: string[] = [],
  ): Observable<StorageMaintenanceResponse> {
    return this.http.post<StorageMaintenanceResponse>(`${this.base}/users/${userId}/storage/maintenance`, {
      action,
      ids,
    });
  }

  getLogs(source: 'backend' | 'gateway' = 'backend', userId?: string | number | null, lines = 300): Observable<AdminLogsResponse> {
    const params: Record<string, string> = {
      source,
      lines: String(lines),
    };
    if (source === 'gateway' && userId !== undefined && userId !== null && String(userId).trim()) {
      params['user_id'] = String(userId);
    }
    return this.http.get<AdminLogsResponse>(`${this.base}/logs`, { params });
  }

  controlGateway(
    userId: string | number,
    action: GatewayControlAction,
    options: { port?: number | null; restart?: boolean; lines?: number } = {},
  ): Observable<GatewayControlResponse> {
    const params = { lines: String(options.lines ?? 300) };
    const body: Record<string, unknown> = {
      action,
      restart: options.restart ?? true,
    };
    if (options.port !== undefined && options.port !== null) {
      body['port'] = options.port;
    }
    return this.http.post<GatewayControlResponse>(`${this.base}/gateways/${userId}/control`, body, { params });
  }

  getRuntimeConfig(): Observable<RuntimeConfigResponse> {
    return this.http.get<RuntimeConfigResponse>(`${this.base}/runtime/config`);
  }

  updateRuntimeConfig(payload: RuntimeConfigUpdate): Observable<RuntimeConfigResponse> {
    return this.http.put<RuntimeConfigResponse>(`${this.base}/runtime/config`, payload);
  }

  applyRuntimeConfig(restartGateways = false): Observable<{ ok: boolean; applied: Array<Record<string, any>>; restarted: Array<Record<string, any>> }> {
    return this.http.post<any>(`${this.base}/runtime/apply`, { restart_gateways: restartGateways });
  }

  startOpenAiCodexLogin(): Observable<RuntimeCodexLoginResponse> {
    return this.http.post<RuntimeCodexLoginResponse>(`${this.base}/runtime/auth/openai-codex/start`, {});
  }

  getOpenAiCodexLoginLogs(lines = 120): Observable<RuntimeCodexLogsResponse> {
    return this.http.get<RuntimeCodexLogsResponse>(`${this.base}/runtime/auth/openai-codex/logs`, {
      params: { lines: String(lines) },
    });
  }
}
