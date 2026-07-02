import { Component, OnInit, signal, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule, ReactiveFormsModule, FormBuilder, FormGroup, Validators } from '@angular/forms';
import { RouterModule } from '@angular/router';
import {
  AdminLogSource,
  AdminLogsResponse,
  AdminService,
  AdminUser,
  GatewayControlAction,
  ModuleInfo,
  HealthResponse,
  RuntimeApiMode,
  RuntimeAuthMode,
  RuntimeCodexLogsResponse,
  RuntimeConfigResponse,
  RuntimeConfigUpdate,
  RuntimeProviderOption,
  RuntimeReasoningEffort,
  SystemResponse,
  UserStorageBreakdown,
} from './admin.service';
import { AuthService } from '@platform-services/auth-service/auth.service';
import type {
  StorageMaintenanceAction,
  StorageRecord,
  StorageReport,
  StorageSection,
} from '@platform-services/storage-maintenance.service';
import { catchError, finalize } from 'rxjs/operators';
import { of } from 'rxjs';

type AdminTab = 'health' | 'users' | 'modules' | 'logs' | 'runtime' | 'system';

interface StorageOverviewCard {
  id: string;
  title: string;
  shortLabel: string;
  description: string;
  tone: string;
  bytes: number;
  count: number;
  action?: StorageMaintenanceAction;
  actionLabel?: string;
  emptyLabel: string;
  detailSectionIds: string[];
}

@Component({
  selector: 'app-admin-panel',
  standalone: true,
  imports: [CommonModule, FormsModule, ReactiveFormsModule, RouterModule],
  templateUrl: './admin-panel.component.html',
  styleUrl: './admin-panel.component.scss'
})
export class AdminPanelComponent implements OnInit {
  activeTab = signal<AdminTab>('health');

  // ── Health ──────────────────────────────────────────────────────
  health = signal<HealthResponse | null>(null);
  healthLoading = signal(false);
  healthError = signal<string | null>(null);

  // ── Users ───────────────────────────────────────────────────────
  users = signal<AdminUser[]>([]);
  usersLoading = signal(false);
  usersError = signal<string | null>(null);
  showCreateUser = signal(false);
  createUserForm!: FormGroup;
  createUserLoading = signal(false);
  createUserError = signal<string | null>(null);
  editingUser = signal<AdminUser | null>(null);
  editPassword = '';
  editLoading = signal(false);
  deleteConfirmId = signal<number | null>(null);
  userStorage = signal<UserStorageBreakdown | null>(null);
  userStorageLoading = signal(false);
  userStorageError = signal<string | null>(null);
  storageManagerOpen = signal(false);
  storageReport = signal<StorageReport | null>(null);
  storageReportLoading = signal(false);
  storageReportError = signal<string | null>(null);
  storageMaintenanceBusy = signal(false);
  storageMaintenanceMessage = signal('');
  storageDetailsOpen = signal<Record<string, boolean>>({});

  // ── Modules ─────────────────────────────────────────────────────
  modules = signal<ModuleInfo[]>([]);
  modulesLoading = signal(false);
  modulesError = signal<string | null>(null);
  expandedModule = signal<string | null>(null);
  moduleConfigEdits = signal<Record<string, Record<string, string>>>({});
  moduleConfigSaving = signal<Record<string, boolean>>({});
  moduleConfigSuccess = signal<Record<string, boolean>>({});

  // ── Logs ────────────────────────────────────────────────────────
  logs = signal<AdminLogsResponse | null>(null);
  logsLoading = signal(false);
  logsError = signal<string | null>(null);
  selectedLogSource = signal<'backend' | 'gateway'>('backend');
  selectedGatewayUserId = signal<string | null>(null);
  logLineCount = signal(300);
  gatewayActionBusy = signal<GatewayControlAction | null>(null);
  gatewayActionError = signal<string | null>(null);
  gatewayPortDraft = signal('');

  // ── Runtime LLM ─────────────────────────────────────────────────
  runtimeState = signal<RuntimeConfigResponse | null>(null);
  runtimeLoading = signal(false);
  runtimeSaving = signal(false);
  runtimeError = signal<string | null>(null);
  runtimeMessage = signal<string | null>(null);
  runtimeForm!: FormGroup;
  codexLoginBusy = signal(false);
  codexLogsLoading = signal(false);
  codexLogs = signal<RuntimeCodexLogsResponse | null>(null);

  // ── System ──────────────────────────────────────────────────────
  systemInfo = signal<SystemResponse | null>(null);
  systemLoading = signal(false);
  systemError = signal<string | null>(null);
  systemFilter = signal('');

  currentUser = computed(() => this.authService.currentUserValue);

  constructor(
    private adminService: AdminService,
    private authService: AuthService,
    private fb: FormBuilder,
  ) {}

  ngOnInit() {
    this.createUserForm = this.fb.group({
      username: ['', [Validators.required, Validators.minLength(3)]],
      password: ['', [Validators.required, Validators.minLength(8)]],
      is_admin: [false],
    });
    this.runtimeForm = this.fb.group({
      provider: ['custom', [Validators.required]],
      model_id: ['local-smoke', [Validators.required]],
      auth_mode: ['api_key', [Validators.required]],
      api_key: [''],
      clear_api_key: [false],
      base_url: [''],
      api_mode: ['chat_completions', [Validators.required]],
      reasoning_effort: [''],
      context_length: [128000, [Validators.required, Validators.min(1024)]],
      extra_env_text: [''],
      apply_to_existing_profiles: [true],
      restart_gateways: [false],
    });
    this.loadHealth();
  }

  setTab(tab: AdminTab) {
    this.activeTab.set(tab);
    switch (tab) {
      case 'health': if (!this.health()) this.loadHealth(); break;
      case 'users': this.loadUsers(); break;
      case 'modules': if (!this.modules().length) this.loadModules(); break;
      case 'logs': if (!this.logs()) this.loadLogs(); break;
      case 'runtime': if (!this.runtimeState()) this.loadRuntime(); break;
      case 'system': if (!this.systemInfo()) this.loadSystem(); break;
    }
  }

  // ── Health ──────────────────────────────────────────────────────

  loadHealth() {
    this.healthLoading.set(true);
    this.healthError.set(null);
    this.adminService.getHealth().pipe(
      catchError(err => { this.healthError.set(err?.error?.detail || 'Failed to load health'); return of(null); }),
      finalize(() => this.healthLoading.set(false))
    ).subscribe(data => { if (data) this.health.set(data); });
  }

  moduleHealthEntries(): Array<{ id: string; status: string; message?: string }> {
    const h = this.health();
    if (!h) return [];
    return Object.entries(h.modules).map(([id, m]) => ({ id, status: m.status, message: m.message }));
  }

  healthStatusClass(status: string): string {
    if (status === 'ok') return 'status-ok';
    if (status === 'degraded') return 'status-warn';
    return 'status-error';
  }

  // ── Users ───────────────────────────────────────────────────────

  loadUsers() {
    this.usersLoading.set(true);
    this.usersError.set(null);
    this.adminService.listUsers().pipe(
      catchError(err => { this.usersError.set(err?.error?.detail || err?.error?.error || 'Failed to load users'); return of(null); }),
      finalize(() => this.usersLoading.set(false))
    ).subscribe(data => { if (data) this.users.set(data.users); });
  }

  submitCreateUser() {
    if (this.createUserForm.invalid) return;
    const { username, password, is_admin } = this.createUserForm.value;
    this.createUserLoading.set(true);
    this.createUserError.set(null);
    this.adminService.createUser(username, password, is_admin).pipe(
      catchError(err => {
        const msg = err?.error?.error || err?.error?.detail || 'Failed to create user';
        this.createUserError.set(msg === 'user_exists' ? 'Username already taken' : msg);
        return of(null);
      }),
      finalize(() => this.createUserLoading.set(false))
    ).subscribe(data => {
      if (data) {
        this.showCreateUser.set(false);
        this.createUserForm.reset({ is_admin: false });
        this.loadUsers();
      }
    });
  }

  toggleEditField(field: 'is_active' | 'is_admin') {
    const user = this.editingUser();
    if (!user) return;
    this.editingUser.set({ ...user, [field]: !user[field] });
  }

  openEdit(user: AdminUser) {
    this.editingUser.set({ ...user });
    this.editPassword = '';
    this.userStorage.set(null);
    this.userStorageError.set(null);
    this.storageManagerOpen.set(false);
    this.storageReport.set(null);
    this.storageReportError.set(null);
    this.storageMaintenanceMessage.set('');
    this.storageDetailsOpen.set({});
    this.userStorageLoading.set(true);
    this.adminService.getUserStorage(user.id).pipe(
      catchError(err => {
        this.userStorageError.set(err?.error?.detail || 'Failed to load storage metrics');
        return of(null);
      }),
      finalize(() => this.userStorageLoading.set(false))
    ).subscribe(data => {
      if (data) this.userStorage.set(data);
    });
  }

  closeEdit() {
    this.editingUser.set(null);
    this.storageManagerOpen.set(false);
    this.storageReport.set(null);
    this.storageReportError.set(null);
    this.storageMaintenanceMessage.set('');
    this.storageDetailsOpen.set({});
  }

  openStorageManager() {
    const user = this.editingUser();
    if (!user) return;
    this.storageManagerOpen.set(true);
    if (!this.storageReport() && !this.storageReportLoading()) {
      this.loadUserStorageReport();
    }
  }

  loadUserStorageReport() {
    const user = this.editingUser();
    if (!user) return;
    this.storageReportLoading.set(true);
    this.storageReportError.set(null);
    this.storageMaintenanceMessage.set('');
    this.adminService.getUserStorageReport(user.id).pipe(
      catchError(err => {
        this.storageReportError.set(err?.error?.detail || 'Impossible de charger la gestion du stockage.');
        return of(null);
      }),
      finalize(() => this.storageReportLoading.set(false))
    ).subscribe(data => {
      if (data) this.storageReport.set(data);
    });
  }

  runUserStorageMaintenance(action: StorageMaintenanceAction, ids: string[] = []) {
    const user = this.editingUser();
    if (!user || this.storageMaintenanceBusy()) return;
    this.storageMaintenanceBusy.set(true);
    this.storageMaintenanceMessage.set('');
    this.adminService.runUserStorageMaintenance(user.id, action, ids).pipe(
      catchError(err => {
        this.storageMaintenanceMessage.set(err?.error?.detail || 'Maintenance impossible pour le moment.');
        return of(null);
      }),
      finalize(() => this.storageMaintenanceBusy.set(false))
    ).subscribe(data => {
      if (!data) return;
      this.storageReport.set(data.storage);
      this.storageMaintenanceMessage.set(this.formatMaintenanceResult(data.deleted.length, data.errors.length));
      this.refreshUserStorageFootprint(user.id);
    });
  }

  runStorageCardMaintenance(card: StorageOverviewCard) {
    if (!card.action) return;
    this.runUserStorageMaintenance(card.action, []);
  }

  private refreshUserStorageFootprint(userId: number) {
    this.adminService.getUserStorage(userId).pipe(
      catchError(() => of(null))
    ).subscribe(data => {
      if (data) this.userStorage.set(data);
    });
  }

  saveEdit() {
    const user = this.editingUser();
    if (!user) return;
    this.editLoading.set(true);
    const updates: any = { is_active: user.is_active, is_admin: user.is_admin };
    if (this.editPassword) updates.password = this.editPassword;
    this.adminService.updateUser(user.id, updates).pipe(
      catchError(err => { alert(err?.error?.error || 'Save failed'); return of(null); }),
      finalize(() => this.editLoading.set(false))
    ).subscribe(data => {
      if (data) { this.closeEdit(); this.loadUsers(); }
    });
  }

  confirmDelete(id: number) { this.deleteConfirmId.set(id); }
  cancelDelete() { this.deleteConfirmId.set(null); }

  doDelete(id: number) {
    this.adminService.deleteUser(id).pipe(
      catchError(err => { alert(err?.error?.error || 'Delete failed'); return of(null); })
    ).subscribe(data => {
      if (data) { this.deleteConfirmId.set(null); this.loadUsers(); }
    });
  }

  isSelf(user: AdminUser): boolean {
    return String(user.id) === String(this.currentUser()?.id);
  }

  storageOverviewCards(data: StorageReport): StorageOverviewCard[] {
    return [
      {
        id: 'workspaces',
        title: 'Espaces de travail',
        shortLabel: `${data.workspaces.length} espace(s)`,
        description: 'Nettoie les fichiers temporaires des workspaces en gardant seulement les Markdown de template.',
        tone: 'green',
        bytes: this.sectionBytes(data, ['workspaces']),
        count: data.workspaces.length,
        action: 'clean_workspaces',
        actionLabel: 'Nettoyer',
        emptyLabel: 'Aucun workspace à nettoyer.',
        detailSectionIds: ['workspaces'],
      },
      {
        id: 'conversations',
        title: 'Discussions',
        shortLabel: `${data.conversations.length} conversation(s)`,
        description: 'Conversations du module chat. Suppression globale ou ciblée.',
        tone: 'blue',
        bytes: this.sectionBytes(data, ['chat-conversations']),
        count: data.conversations.length,
        action: 'delete_chat_conversations',
        actionLabel: 'Vider',
        emptyLabel: 'Aucune discussion enregistrée.',
        detailSectionIds: ['chat-conversations'],
      },
      {
        id: 'tasks',
        title: 'Tâches',
        shortLabel: `${data.tasks.length} tâche(s)`,
        description: 'Tâches scheduler et traces d’exécution associées.',
        tone: 'orange',
        bytes: this.sectionBytes(data, ['scheduler-tasks']),
        count: data.tasks.length,
        action: 'delete_scheduler_tasks',
        actionLabel: 'Vider',
        emptyLabel: 'Aucune tâche enregistrée.',
        detailSectionIds: ['scheduler-tasks'],
      },
      {
        id: 'research',
        title: 'Recherches',
        shortLabel: `${data.research_sessions.length} recherche(s)`,
        description: 'Sessions research stockées pour cet utilisateur.',
        tone: 'teal',
        bytes: this.sectionBytes(data, ['research-sessions']),
        count: data.research_sessions.length,
        action: 'delete_research_sessions',
        actionLabel: 'Vider',
        emptyLabel: 'Aucune recherche enregistrée.',
        detailSectionIds: ['research-sessions'],
      },
      {
        id: 'technical',
        title: 'Technique',
        shortLabel: 'Runtime',
        description: 'Gateway Hermes, sessions agents et stockage persistant des modules.',
        tone: 'slate',
        bytes: this.sectionBytes(data, ['gateway-runtime', 'agent-sessions', 'module-storage']),
        count: this.sectionCount(data, ['agent-sessions', 'module-storage']),
        emptyLabel: 'Aucun détail technique disponible.',
        detailSectionIds: ['gateway-runtime', 'agent-sessions', 'module-storage'],
      },
    ];
  }

  toggleStorageDetails(cardId: string) {
    const current = this.storageDetailsOpen();
    this.storageDetailsOpen.set({ ...current, [cardId]: !current[cardId] });
  }

  isStorageDetailsOpen(cardId: string): boolean {
    return !!this.storageDetailsOpen()[cardId];
  }

  detailSectionsFor(card: StorageOverviewCard, data: StorageReport): StorageSection[] {
    return card.detailSectionIds
      .map(id => this.storageSection(data, id))
      .filter((section): section is StorageSection => Boolean(section));
  }

  storageSectionItems(section: StorageSection): StorageRecord[] {
    const items = section.items || [];
    if (['workspaces', 'chat-conversations', 'scheduler-tasks', 'research-sessions'].includes(section.id)) {
      return items;
    }
    return items.slice(0, 8);
  }

  storageCardDisabled(card: StorageOverviewCard): boolean {
    return this.storageMaintenanceBusy() || !card.action || card.count <= 0;
  }

  recordLabel(record: StorageRecord): string {
    return record.title || record.name || record.query || record.id;
  }

  recordDetail(record: StorageRecord): string {
    const parts: string[] = [];
    if (record.status) parts.push(record.status);
    if (record.enabled !== undefined) parts.push(record.enabled ? 'actif' : 'inactif');
    if (record.file_count !== undefined) parts.push(`${record.file_count} fichier(s)`);
    if (record.has_messages !== undefined) parts.push(record.has_messages ? 'avec messages' : 'vide');
    return parts.join(' · ');
  }

  private storageSection(data: StorageReport, sectionId: string): StorageSection | null {
    return data.sections.find(section => section.id === sectionId) || null;
  }

  private sectionBytes(data: StorageReport, sectionIds: string[]): number {
    return sectionIds.reduce((total, id) => total + (this.storageSection(data, id)?.bytes || 0), 0);
  }

  private sectionCount(data: StorageReport, sectionIds: string[]): number {
    return sectionIds.reduce((total, id) => total + (this.storageSection(data, id)?.count || 0), 0);
  }

  private formatMaintenanceResult(deletedCount: number, errorCount: number): string {
    if (errorCount > 0) {
      return `Nettoyage partiel : ${deletedCount} élément(s) traités, ${errorCount} erreur(s).`;
    }
    return `Nettoyage terminé : ${deletedCount} élément(s) traités.`;
  }

  // ── Modules ─────────────────────────────────────────────────────

  loadModules() {
    this.modulesLoading.set(true);
    this.modulesError.set(null);
    this.adminService.getModules().pipe(
      catchError(err => { this.modulesError.set(err?.error?.detail || 'Failed to load modules'); return of(null); }),
      finalize(() => this.modulesLoading.set(false))
    ).subscribe(data => {
      if (data) {
        const modules = data.modules ?? [];
        this.modules.set(modules);
        // Pre-populate edits from existing global config.
        const edits: Record<string, Record<string, string>> = {};
        for (const m of modules) {
          edits[m.id] = Object.fromEntries(
            Object.entries(m.global_config ?? {}).map(([k, v]) => [k, this.formatConfigEditValue(v)])
          );
        }
        this.moduleConfigEdits.set(edits);
      }
    });
  }

  toggleModule(id: string) {
    this.expandedModule.set(this.expandedModule() === id ? null : id);
  }

  moduleConfigKeys(module: ModuleInfo): string[] {
    const schemaKeys = Object.keys(module.config_schema ?? {});
    const configKeys = Object.keys(module.global_config ?? {});
    return [...new Set([...schemaKeys, ...configKeys])];
  }

  getFieldLabel(module: ModuleInfo, key: string): string {
    return module.config_schema?.[key]?.title || key.replace(/_/g, ' ');
  }

  getFieldDescription(module: ModuleInfo, key: string): string {
    return module.config_schema?.[key]?.description || '';
  }

  moduleNeedsSetup(module: ModuleInfo): boolean {
    return Boolean(module.need_setup?.required);
  }

  moduleMissingSetupCount(module: ModuleInfo): number {
    return Number(module.need_setup?.missing_count || 0);
  }

  isSecret(key: string): boolean {
    const lower = key.toLowerCase();
    return lower.includes('secret') || lower.includes('password') || lower.includes('token') || lower.includes('key');
  }

  getConfigEdit(moduleId: string, key: string): string {
    return this.moduleConfigEdits()[moduleId]?.[key] ?? '';
  }

  setConfigEdit(moduleId: string, key: string, value: string) {
    const current = { ...this.moduleConfigEdits() };
    current[moduleId] = { ...(current[moduleId] ?? {}), [key]: value };
    this.moduleConfigEdits.set(current);
  }

  isJsonConfigField(moduleId: string, key: string): boolean {
    const value = this.getConfigEdit(moduleId, key).trim();
    return key === 'providers' || value.startsWith('{') || value.startsWith('[');
  }

  saveModuleConfig(module: ModuleInfo) {
    let edits: Record<string, any>;
    try {
      edits = this.parseModuleConfigEdits(this.moduleConfigEdits()[module.id] ?? {});
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Invalid module configuration');
      return;
    }
    this.moduleConfigSaving.update(s => ({ ...s, [module.id]: true }));
    this.moduleConfigSuccess.update(s => ({ ...s, [module.id]: false }));
    this.adminService.setModuleConfig(module.id, edits).pipe(
      catchError(err => { alert(err?.error?.detail || 'Save failed'); return of(null); }),
      finalize(() => this.moduleConfigSaving.update(s => ({ ...s, [module.id]: false })))
    ).subscribe(data => {
      if (data) {
        this.moduleConfigSuccess.update(s => ({ ...s, [module.id]: true }));
        setTimeout(() => this.moduleConfigSuccess.update(s => ({ ...s, [module.id]: false })), 2500);
      }
    });
  }

  private formatConfigEditValue(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') return JSON.stringify(value, null, 2);
    return String(value);
  }

  private parseModuleConfigEdits(edits: Record<string, string>): Record<string, any> {
    const parsed: Record<string, any> = {};
    for (const [key, value] of Object.entries(edits)) {
      const trimmed = String(value ?? '').trim();
      if (!trimmed) {
        parsed[key] = '';
        continue;
      }
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          parsed[key] = JSON.parse(trimmed);
        } catch (err) {
          throw new Error(`Invalid JSON for "${key}".`);
        }
      } else {
        parsed[key] = value;
      }
    }
    return parsed;
  }

  // ── Logs ────────────────────────────────────────────────────────

  loadLogs() {
    this.logsLoading.set(true);
    this.logsError.set(null);
    this.adminService.getLogs(
      this.selectedLogSource(),
      this.selectedGatewayUserId(),
      this.logLineCount(),
    ).pipe(
      catchError(err => { this.logsError.set(err?.error?.detail || 'Failed to load logs'); return of(null); }),
      finalize(() => this.logsLoading.set(false))
    ).subscribe(data => {
      if (!data) return;
      this.logs.set(data);
      if (this.selectedLogSource() === 'gateway' && !this.selectedGatewayUserId()) {
        const firstGateway = data.sources.find(source => source.type === 'gateway');
        if (firstGateway?.user_id) {
          this.selectedGatewayUserId.set(String(firstGateway.user_id));
        }
      }
      this.syncGatewayPortDraft();
    });
  }

  selectLogSource(source: AdminLogSource) {
    this.selectedLogSource.set(source.type);
    this.selectedGatewayUserId.set(source.type === 'gateway' ? String(source.user_id || '') : null);
    this.gatewayActionError.set(null);
    if (source.type === 'gateway') {
      this.gatewayPortDraft.set(source.port ? String(source.port) : '');
    }
    this.loadLogs();
  }

  selectedLogId(): string {
    if (this.selectedLogSource() === 'backend') return 'backend';
    return `gateway:${this.selectedGatewayUserId() || ''}`;
  }

  logSources(): AdminLogSource[] {
    return this.logs()?.sources ?? [];
  }

  gatewayLogSources(): AdminLogSource[] {
    return this.logSources().filter(source => source.type === 'gateway');
  }

  logLineClass(line: string): string {
    const upper = line.toUpperCase();
    if (upper.includes('ERROR') || upper.includes('EXCEPTION') || upper.includes('TRACEBACK')) return 'log-line--error';
    if (upper.includes('WARNING') || upper.includes('WARN')) return 'log-line--warn';
    if (upper.includes('READY') || upper.includes('INFO')) return 'log-line--info';
    return '';
  }

  logSourceStatus(source: AdminLogSource): string {
    if (source.type === 'backend') return 'Backend actif';
    if (source.alive) return source.ready ? 'Gateway Hermes prêt' : `Gateway Hermes ${source.phase || 'en cours'}`;
    return source.phase || 'inactif';
  }

  updateLogLineCount(value: string) {
    const parsed = Number(value);
    this.logLineCount.set(Number.isFinite(parsed) ? parsed : 300);
  }

  selectedGatewaySource(): AdminLogSource | null {
    const selected = this.logs()?.selected;
    return selected?.type === 'gateway' ? selected : null;
  }

  gatewayControlDisabled(action: GatewayControlAction): boolean {
    const source = this.selectedGatewaySource();
    if (!source?.user_id || this.gatewayActionBusy()) return true;
    if (action === 'start') return Boolean(source.alive);
    if (action === 'stop') return !source.alive;
    if (action === 'change_port') return !this.gatewayPortDraft().trim();
    return false;
  }

  runGatewayControl(action: GatewayControlAction) {
    const source = this.selectedGatewaySource();
    const userId = source?.user_id;
    if (!userId || this.gatewayActionBusy()) {
      return;
    }

    let port: number | null = null;
    if (action === 'change_port') {
      port = Number(this.gatewayPortDraft());
      if (!Number.isInteger(port) || port <= 0) {
        this.gatewayActionError.set('Port invalide.');
        return;
      }
    }

    this.gatewayActionBusy.set(action);
    this.gatewayActionError.set(null);
    this.adminService.controlGateway(userId, action, {
      port,
      restart: true,
      lines: this.logLineCount(),
    }).pipe(
      catchError(err => {
        this.gatewayActionError.set(err?.error?.detail || 'Action gateway Hermes impossible.');
        return of(null);
      }),
      finalize(() => this.gatewayActionBusy.set(null))
    ).subscribe(data => {
      if (!data) return;
      this.logs.set(data);
      this.selectedLogSource.set('gateway');
      this.selectedGatewayUserId.set(String(userId));
      this.syncGatewayPortDraft();
    });
  }

  private syncGatewayPortDraft() {
    const selected = this.logs()?.selected;
    if (selected?.type === 'gateway') {
      this.gatewayPortDraft.set(selected.port ? String(selected.port) : this.gatewayPortDraft());
    }
  }

  // ── Runtime LLM ─────────────────────────────────────────────────

  loadRuntime() {
    this.runtimeLoading.set(true);
    this.runtimeError.set(null);
    this.adminService.getRuntimeConfig().pipe(
      catchError(err => {
        this.runtimeError.set(err?.error?.detail || 'Impossible de charger la configuration runtime.');
        return of(null);
      }),
      finalize(() => this.runtimeLoading.set(false))
    ).subscribe(data => {
      if (!data) return;
      this.applyRuntimeState(data);
    });
  }

  private applyRuntimeState(data: RuntimeConfigResponse) {
    const config = data.config;
    this.runtimeState.set(data);
    this.runtimeForm.patchValue({
      provider: config.provider || 'custom',
      model_id: config.model_id || 'local-smoke',
      auth_mode: config.auth_mode || 'api_key',
      api_key: '',
      clear_api_key: false,
      base_url: config.base_url || '',
      api_mode: config.api_mode || 'chat_completions',
      reasoning_effort: config.reasoning_effort || '',
      context_length: config.context_length || 128000,
      extra_env_text: this.stringifyExtraEnv(config.extra_env || {}),
      apply_to_existing_profiles: true,
      restart_gateways: false,
    }, { emitEvent: false });
  }

  runtimeProviders(): RuntimeProviderOption[] {
    return this.runtimeState()?.providers ?? [];
  }

  selectedRuntimeProvider(): RuntimeProviderOption | null {
    const provider = String(this.runtimeForm?.get('provider')?.value || '');
    return this.runtimeProviders().find(item => item.id === provider) || null;
  }

  runtimeAuthModes(): RuntimeAuthMode[] {
    return this.selectedRuntimeProvider()?.auth_modes ?? ['api_key'];
  }

  runtimeNeedsApiKey(): boolean {
    return this.runtimeForm?.get('auth_mode')?.value === 'api_key';
  }

  runtimeSupportsBaseUrl(): boolean {
    const provider = this.selectedRuntimeProvider();
    return Boolean(provider?.supports_base_url || this.runtimeForm?.get('provider')?.value === 'custom');
  }

  onRuntimeProviderChange(providerId: string) {
    const provider = this.runtimeProviders().find(item => item.id === providerId);
    const nextAuth = provider?.auth_modes?.[0] || 'api_key';
    this.runtimeForm.patchValue({
      provider: providerId,
      auth_mode: nextAuth,
      model_id: provider?.default_model || this.runtimeForm.get('model_id')?.value || 'local-smoke',
      api_key: '',
      clear_api_key: false,
      base_url: providerId === 'custom' ? this.runtimeForm.get('base_url')?.value : '',
    });
  }

  saveRuntime() {
    if (this.runtimeForm.invalid || this.runtimeSaving()) return;
    this.runtimeSaving.set(true);
    this.runtimeError.set(null);
    this.runtimeMessage.set(null);
    const value = this.runtimeForm.value;
    const payload: RuntimeConfigUpdate = {
      provider: String(value.provider || 'custom'),
      model_id: String(value.model_id || 'local-smoke'),
      auth_mode: value.auth_mode as RuntimeAuthMode,
      api_key: value.api_key ? String(value.api_key) : null,
      clear_api_key: Boolean(value.clear_api_key),
      base_url: String(value.base_url || ''),
      api_mode: value.api_mode as RuntimeApiMode,
      reasoning_effort: (value.reasoning_effort || '') as RuntimeReasoningEffort,
      context_length: Number(value.context_length || 128000),
      extra_env: this.parseExtraEnv(String(value.extra_env_text || '')),
      apply_to_existing_profiles: Boolean(value.apply_to_existing_profiles),
      restart_gateways: Boolean(value.restart_gateways),
    };
    this.adminService.updateRuntimeConfig(payload).pipe(
      catchError(err => {
        this.runtimeError.set(err?.error?.detail || 'Impossible d’enregistrer la configuration runtime.');
        return of(null);
      }),
      finalize(() => this.runtimeSaving.set(false))
    ).subscribe(data => {
      if (!data) return;
      this.applyRuntimeState(data);
      const applied = data.applied?.filter(item => item['ok']).length ?? 0;
      const restarted = data.restarted?.length ?? 0;
      this.runtimeMessage.set(`Configuration enregistrée. ${applied} profil(s) mis à jour${restarted ? `, ${restarted} gateway(s) redémarré(s)` : ''}.`);
    });
  }

  startCodexLogin() {
    if (this.codexLoginBusy()) return;
    this.codexLoginBusy.set(true);
    this.runtimeError.set(null);
    this.adminService.startOpenAiCodexLogin().pipe(
      catchError(err => {
        this.runtimeError.set(err?.error?.detail || 'Impossible de lancer la connexion ChatGPT.');
        return of(null);
      }),
      finalize(() => this.codexLoginBusy.set(false))
    ).subscribe(data => {
      if (!data) return;
      this.runtimeMessage.set(data.status === 'unavailable'
        ? (data.detail || 'Hermes CLI indisponible dans le runtime.')
        : 'Connexion ChatGPT lancée. Ouvrez le journal pour récupérer le code de validation.');
      this.refreshCodexLogs();
      this.loadRuntime();
    });
  }

  refreshCodexLogs() {
    this.codexLogsLoading.set(true);
    this.adminService.getOpenAiCodexLoginLogs().pipe(
      catchError(err => {
        this.runtimeError.set(err?.error?.detail || 'Impossible de lire le journal de connexion ChatGPT.');
        return of(null);
      }),
      finalize(() => this.codexLogsLoading.set(false))
    ).subscribe(data => {
      if (data) this.codexLogs.set(data);
    });
  }

  codexAuthConfigured(): boolean {
    return Boolean(this.runtimeState()?.auth?.openai_codex?.configured || this.codexLogs()?.auth?.configured);
  }

  private stringifyExtraEnv(extraEnv: Record<string, string>): string {
    return Object.entries(extraEnv || {}).map(([key, value]) => `${key}=${value}`).join('\n');
  }

  private parseExtraEnv(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const index = line.indexOf('=');
      if (index <= 0) continue;
      out[line.slice(0, index).trim()] = line.slice(index + 1).trim();
    }
    return out;
  }

  // ── System ──────────────────────────────────────────────────────

  loadSystem() {
    this.systemLoading.set(true);
    this.systemError.set(null);
    this.adminService.getSystem().pipe(
      catchError(err => { this.systemError.set(err?.error?.detail || 'Failed to load system info'); return of(null); }),
      finalize(() => this.systemLoading.set(false))
    ).subscribe(data => { if (data) this.systemInfo.set(data); });
  }

  filteredSettings(): Array<{ key: string; value: string | null }> {
    const info = this.systemInfo();
    if (!info) return [];
    const f = this.systemFilter().toLowerCase();
    return Object.entries(info.settings)
      .filter(([k]) => !f || k.toLowerCase().includes(f))
      .map(([key, value]) => ({ key, value }));
  }

  formatBytes(value: number | null | undefined): string {
    const n = Number(value || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i += 1;
    }
    return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
  }
}
