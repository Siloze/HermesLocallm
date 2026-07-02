import { Component, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router } from '@angular/router';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { ThemeService, ThemeOption } from '@platform-services/theme-service/theme.service';
import { PageHelpComponent, HelpSection } from '../shared/page-help/page-help.component';
import { ActivityFeedService, ActivityItem } from '@platform-services/activity-feed-service/activity-feed.service';
import { AuthService, User } from '@platform-services/auth-service/auth.service';
import { GatewayStatusService } from '@platform-services/gateway-status.service';
import {
  AccountAgentOverview,
  AccountModuleOverview,
  AccountOverview,
  UserManagementService,
} from '@platform-services/user-management.service';
import {
  StorageMaintenanceAction,
  StorageMaintenanceService,
  StorageRecord,
  StorageReport,
  StorageSection,
} from '@platform-services/storage-maintenance.service';
import { Subscription } from 'rxjs';

type SettingsTab = 'overview' | 'storage' | 'monitoring' | 'appearance';

interface StorageOverviewCard {
  id: string;
  title: string;
  shortLabel: string;
  description: string;
  icon: string;
  tone: string;
  bytes: number;
  count: number;
  action?: StorageMaintenanceAction;
  actionLabel?: string;
  emptyLabel: string;
  detailSectionIds: string[];
}

interface OverviewPriority {
  id: string;
  level: 'critical' | 'warning' | 'info';
  icon: string;
  title: string;
  detail: string;
  actionLabel?: string;
  actionKind?: 'gateway-start';
  actionRoute?: string;
  tab?: SettingsTab;
  storageCardId?: string;
}

@Component({
  selector: 'app-settings-page',
  standalone: true,
  imports: [CommonModule, FontAwesomeModule, PageHelpComponent],
  templateUrl: './settings-page.component.html',
  styleUrls: ['./settings-page.component.scss']
})
export class SettingsPageComponent implements OnInit, OnDestroy {
  activeTab: SettingsTab = 'overview';
  overview: AccountOverview | null = null;
  overviewLoading = false;
  overviewError = false;
  currentUser: User | null = null;
  recentActivities: ActivityItem[] = [];
  storageData: StorageReport | null = null;
  storageLoading = false;
  storageError = false;
  storageMaintenanceBusy = false;
  storageMaintenanceMessage = '';
  storageDetailsOpen: Record<string, boolean> = {};
  gatewayStarting = false;
  gatewayStartMessage = '';

  private gatewayStartSub: Subscription | null = null;
  private gatewayStartReleaseTimer: ReturnType<typeof setTimeout> | null = null;

  readonly helpSections: HelpSection[] = [
    {
      title: 'À quoi sert cette page ?',
      items: [
        'Suivez l\'état de votre runtime OpenClaw personnel.',
        'Visualisez les agents, workspaces, sessions et traces qui vous appartiennent.',
        'Nettoyez votre espace utilisateur sans toucher aux modules métier.'
      ]
    },
    {
      title: 'Ce qui est volontairement ailleurs',
      items: [
        'Les fichiers et sources métier restent dans leurs modules dédiés.',
        'Les comptes email/calendrier restent dans leurs modules dédiés.',
        'Les réglages techniques d\'agents ne sont pas exposés aux utilisateurs.'
      ]
    }
  ];

  constructor(
    readonly themeService: ThemeService,
    private storageMaintenanceService: StorageMaintenanceService,
    private userManagementService: UserManagementService,
    private gatewayStatusService: GatewayStatusService,
    private activityFeedService: ActivityFeedService,
    private authService: AuthService,
    private router: Router,
  ) {}

  ngOnInit(): void {
    this.currentUser = this.authService.currentUserValue;
    this.recentActivities = this.activityFeedService.getSnapshot().slice(0, 5);
    this.loadOverview();
  }

  ngOnDestroy(): void {
    this.gatewayStartSub?.unsubscribe();
    this.clearGatewayStartReleaseTimer();
  }

  get themes(): ThemeOption[] {
    return this.themeService.themes;
  }

  get currentTheme(): string {
    return this.themeService.currentTheme;
  }

  selectTheme(id: string): void {
    this.themeService.setTheme(id as any);
  }

  onTabChange(tab: SettingsTab): void {
    this.activeTab = tab;
    if (tab === 'overview' && !this.overview && !this.overviewLoading) {
      this.loadOverview();
    }
    if (tab === 'storage' && !this.storageData && !this.storageLoading) {
      this.loadStorage();
    }
    if (tab === 'monitoring' && !this.overview && !this.overviewLoading) {
      this.loadOverview();
    }
  }

  loadOverview(): void {
    this.overviewLoading = true;
    this.overviewError = false;
    this.userManagementService.getOverview().subscribe({
      next: (data) => {
        this.overview = data;
        this.overviewLoading = false;
      },
      error: () => {
        this.overviewError = true;
        this.overviewLoading = false;
      },
    });
  }

  refreshOverview(): void {
    this.loadOverview();
    this.recentActivities = this.activityFeedService.getSnapshot().slice(0, 5);
  }

  runtimeLabel(overview: AccountOverview): string {
    if (overview.runtime.ready) return 'Prêt';
    if (overview.runtime.pending) return 'Démarrage';
    if (overview.runtime.alive) return 'En cours';
    return 'Au repos';
  }

  runtimeTone(overview: AccountOverview): string {
    if (overview.runtime.ready) return 'ok';
    if (overview.runtime.pending || overview.runtime.alive) return 'warn';
    return 'idle';
  }

  healthLabel(status: string): string {
    const labels: Record<string, string> = {
      ok: 'OK',
      healthy: 'OK',
      degraded: 'Dégradé',
      error: 'Erreur',
      unavailable: 'Indisponible',
      unknown: 'Inconnu',
    };
    return labels[status] || status;
  }

  topAgents(overview: AccountOverview): AccountAgentOverview[] {
    return overview.agents.slice(0, 6);
  }

  agentFootprint(agent: AccountAgentOverview): number {
    return (agent.workspace_bytes || 0) + (agent.session_bytes || 0);
  }

  totalActivityCount(overview: AccountOverview): number {
    const counts = overview.storage.counts;
    return counts.conversations + counts.tasks + counts.research_sessions;
  }

  overviewPriorities(overview: AccountOverview): OverviewPriority[] {
    const priorities: OverviewPriority[] = [];

    if (!overview.runtime.ready) {
      priorities.push({
        id: 'runtime',
        level: overview.runtime.alive || overview.runtime.pending ? 'warning' : 'info',
        icon: overview.runtime.alive || overview.runtime.pending ? 'triangle-exclamation' : 'power-off',
        title: overview.runtime.alive || overview.runtime.pending
          ? 'Runtime OpenClaw pas encore stable'
          : 'Runtime OpenClaw au repos',
        detail: overview.runtime.detail || 'Le gateway personnel n’est pas encore prêt pour toutes les actions.',
        actionLabel: this.gatewayStarting ? 'Relance en cours…' : 'Relancer le gateway',
        actionKind: 'gateway-start',
      });
    }

    for (const module of overview.modules) {
      if (module.status === 'ready') {
        continue;
      }
      priorities.push({
        id: `module-${module.id}`,
        level: module.status === 'unavailable' ? 'critical' : 'warning',
        icon: this.moduleStatusIcon(module),
        title: `${module.label} : ${module.headline}`,
        detail: module.detail,
        actionLabel: module.action_label || 'Ouvrir',
        actionRoute: module.action_route || undefined,
      });
    }

    if (overview.storage.total_used_bytes > 500 * 1024 * 1024) {
      priorities.push({
        id: 'storage',
        level: 'info',
        icon: 'hard-drive',
        title: 'Stockage utilisateur élevé',
        detail: `${this.formatBytes(overview.storage.total_used_bytes)} sont utilisés. Le nettoyage peut libérer de l’espace sans toucher aux fichiers métier.`,
        actionLabel: 'Voir le stockage',
        tab: 'storage',
        storageCardId: 'technical',
      });
    }

    return priorities.sort((a, b) => this.priorityWeight(a) - this.priorityWeight(b));
  }

  hasOverviewPriorities(overview: AccountOverview): boolean {
    return this.overviewPriorities(overview).length > 0;
  }

  runOverviewPriority(priority: OverviewPriority): void {
    if (priority.actionKind === 'gateway-start') {
      this.startGatewayFromPriority();
      return;
    }
    if (priority.actionRoute) {
      this.router.navigateByUrl(priority.actionRoute);
      return;
    }
    if (priority.tab) {
      this.onTabChange(priority.tab);
    }
    if (priority.storageCardId) {
      this.storageDetailsOpen = { ...this.storageDetailsOpen, [priority.storageCardId]: true };
    }
  }

  priorityBusy(priority: OverviewPriority): boolean {
    return priority.actionKind === 'gateway-start' && this.gatewayStarting;
  }

  startGatewayFromPriority(): void {
    if (this.gatewayStarting) {
      return;
    }

    this.gatewayStarting = true;
    this.gatewayStartMessage = 'Relance demandée. Vérification du runtime en cours…';
    this.clearGatewayStartReleaseTimer();
    this.gatewayStartSub?.unsubscribe();

    this.gatewayStartSub = this.gatewayStatusService.startGatewayForCurrentUser().subscribe({
      next: (status) => {
        this.gatewayStartMessage = status.ready
          ? 'Gateway prêt. Mise à jour de la vue…'
          : status.detail || 'Le gateway démarre. Nouvelle vérification dans quelques secondes…';
        this.loadOverview();
        this.scheduleGatewayStartRelease(status.ready ? 1500 : 6500);
      },
      error: () => {
        this.gatewayStarting = false;
        this.gatewayStartMessage = 'Relance impossible pour le moment.';
        this.loadOverview();
      },
    });
  }

  openStorageDetails(cardId = 'workspaces'): void {
    this.onTabChange('storage');
    this.storageDetailsOpen = { ...this.storageDetailsOpen, [cardId]: true };
  }

  refreshMonitor(): void {
    this.loadOverview();
  }

  moduleStatusLabel(module: AccountModuleOverview): string {
    const map: Record<string, string> = {
      ready: 'Prêt',
      auth_required: 'À connecter',
      setup_required: 'À configurer',
      attention: 'À vérifier',
      unavailable: 'Indisponible',
    };
    return map[module.status] ?? module.status;
  }

  moduleStatusIcon(module: AccountModuleOverview): string {
    const map: Record<string, string> = {
      ready: 'check',
      auth_required: 'link',
      setup_required: 'sliders',
      attention: 'triangle-exclamation',
      unavailable: 'xmark',
    };
    return map[module.status] ?? 'circle';
  }

  moduleStatusCount(overview: AccountOverview, status: string): number {
    return overview.modules.filter(module => module.status === status).length;
  }

  moduleStatusGroup(overview: AccountOverview, statuses: string[]): number {
    return overview.modules.filter(module => statuses.includes(module.status)).length;
  }

  openModule(module: AccountModuleOverview): void {
    if (!module.action_route) {
      return;
    }
    this.router.navigateByUrl(module.action_route);
  }

  loadStorage(): void {
    this.storageLoading = true;
    this.storageError = false;
    this.storageMaintenanceMessage = '';
    this.storageMaintenanceService.getReport().subscribe({
      next: (data) => {
        this.storageData = data;
        this.storageLoading = false;
      },
      error: () => {
        this.storageError = true;
        this.storageLoading = false;
      }
    });
  }

  runStorageMaintenance(action: StorageMaintenanceAction, ids: string[] = []): void {
    if (this.storageMaintenanceBusy) {
      return;
    }
    const label = this.storageActionLabel(action, ids);
    if (!window.confirm(`${label}\n\nCette action modifie le stockage utilisateur. Continuer ?`)) {
      return;
    }

    this.storageMaintenanceBusy = true;
    this.storageMaintenanceMessage = '';
    this.storageMaintenanceService.runMaintenance(action, ids).subscribe({
      next: (response) => {
        this.storageData = response.storage;
        this.storageMaintenanceBusy = false;
        this.storageMaintenanceMessage = this.formatMaintenanceResult(response.deleted.length, response.errors.length);
      },
      error: () => {
        this.storageMaintenanceBusy = false;
        this.storageMaintenanceMessage = 'Maintenance impossible pour le moment.';
      },
    });
  }

  storageOverviewCards(data: StorageReport): StorageOverviewCard[] {
    return [
      {
        id: 'workspaces',
        title: 'Espaces de travail',
        shortLabel: `${data.workspaces.length} espace(s)`,
        description: 'Fichiers de travail générés pendant les conversations et les modules. Le nettoyage garde seulement les Markdown de template.',
        icon: 'folder-open',
        tone: 'green',
        bytes: this.sectionBytes(data, ['workspaces']),
        count: data.workspaces.length,
        action: 'clean_workspaces',
        actionLabel: 'Nettoyer les espaces',
        emptyLabel: 'Aucun espace de travail à nettoyer.',
        detailSectionIds: ['workspaces'],
      },
      {
        id: 'conversations',
        title: 'Discussions',
        shortLabel: `${data.conversations.length} conversation(s)`,
        description: 'Historique des conversations chat. Tu peux tout vider ou supprimer une discussion précise.',
        icon: 'comments',
        tone: 'blue',
        bytes: this.sectionBytes(data, ['chat-conversations']),
        count: data.conversations.length,
        action: 'delete_chat_conversations',
        actionLabel: 'Vider les discussions',
        emptyLabel: 'Aucune discussion enregistrée.',
        detailSectionIds: ['chat-conversations'],
      },
      {
        id: 'tasks',
        title: 'Tâches automatiques',
        shortLabel: `${data.tasks.length} tâche(s)`,
        description: 'Tâches planifiées et leurs traces d’exécution. Utile si tu veux repartir sur une liste propre.',
        icon: 'list-check',
        tone: 'orange',
        bytes: this.sectionBytes(data, ['scheduler-tasks']),
        count: data.tasks.length,
        action: 'delete_scheduler_tasks',
        actionLabel: 'Vider les tâches',
        emptyLabel: 'Aucune tâche enregistrée.',
        detailSectionIds: ['scheduler-tasks'],
      },
      {
        id: 'research',
        title: 'Recherches',
        shortLabel: `${data.research_sessions.length} recherche(s)`,
        description: 'Recherches sauvegardées avec leur synthèse, sources et statut.',
        icon: 'magnifying-glass',
        tone: 'teal',
        bytes: this.sectionBytes(data, ['research-sessions']),
        count: data.research_sessions.length,
        action: 'delete_research_sessions',
        actionLabel: 'Vider les recherches',
        emptyLabel: 'Aucune recherche enregistrée.',
        detailSectionIds: ['research-sessions'],
      },
      {
        id: 'technical',
        title: 'Détails techniques',
        shortLabel: 'Avancé',
        description: 'Informations utiles pour comprendre ce que stockent le runtime, les agents et les modules.',
        icon: 'server',
        tone: 'slate',
        bytes: this.sectionBytes(data, ['gateway-runtime', 'agent-sessions', 'module-storage']),
        count: this.sectionCount(data, ['agent-sessions', 'module-storage']),
        emptyLabel: 'Aucun détail technique disponible.',
        detailSectionIds: ['gateway-runtime', 'agent-sessions', 'module-storage'],
      },
    ];
  }

  toggleStorageDetails(cardId: string): void {
    this.storageDetailsOpen = {
      ...this.storageDetailsOpen,
      [cardId]: !this.storageDetailsOpen[cardId],
    };
  }

  isStorageDetailsOpen(cardId: string): boolean {
    return !!this.storageDetailsOpen[cardId];
  }

  detailSectionsFor(card: StorageOverviewCard, data: StorageReport): StorageSection[] {
    return card.detailSectionIds
      .map(id => this.storageSection(data, id))
      .filter((section): section is StorageSection => !!section);
  }

  formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const val = bytes / Math.pow(1024, i);
    return `${val.toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
  }

  getUsedPct(data: StorageReport): number {
    if (!data.max_bytes) return 0;
    return Math.min(100, (data.total_used_bytes / data.max_bytes) * 100);
  }

  recordLabel(record: StorageRecord): string {
    return record.title || record.name || record.query || record.id;
  }

  recordDetail(record: StorageRecord): string {
    const parts: string[] = [];
    if (record.status) parts.push(record.status);
    if (record.enabled !== undefined) parts.push(record.enabled ? 'active' : 'inactive');
    if (record.file_count !== undefined) parts.push(`${record.file_count} fichier(s)`);
    if (record.has_messages !== undefined) parts.push(record.has_messages ? 'avec messages' : 'vide');
    return parts.join(' · ');
  }

  storageSectionItems(section: StorageSection): StorageRecord[] {
    const items = section.items || [];
    if (['workspaces', 'chat-conversations', 'scheduler-tasks', 'research-sessions'].includes(section.id)) {
      return items;
    }
    return items.slice(0, 8);
  }

  storageCardDisabled(card: StorageOverviewCard): boolean {
    return this.storageMaintenanceBusy || !card.action || card.count <= 0;
  }

  runStorageCardMaintenance(card: StorageOverviewCard): void {
    if (!card.action) {
      return;
    }
    this.runStorageMaintenance(card.action, []);
  }

  private storageActionLabel(action: StorageMaintenanceAction, ids: string[]): string {
    const scope = ids.length ? `${ids.length} élément(s)` : 'tout';
    const labels: Record<StorageMaintenanceAction, string> = {
      delete_chat_conversations: `Supprimer ${scope} dans les discussions`,
      delete_scheduler_tasks: `Supprimer ${scope} dans les tâches automatiques`,
      delete_research_sessions: `Supprimer ${scope} dans les recherches`,
      clean_workspaces: `Nettoyer ${scope} dans les espaces de travail en gardant les fichiers .md`,
      delete_workspace: `Nettoyer ${scope} dans les espaces de travail en gardant les fichiers .md`,
    };
    return labels[action];
  }

  private formatMaintenanceResult(deletedCount: number, errorCount: number): string {
    if (errorCount > 0) {
      return `Nettoyage partiel : ${deletedCount} élément(s) traités, ${errorCount} erreur(s).`;
    }
    return `Nettoyage terminé : ${deletedCount} élément(s) traités.`;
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

  private priorityWeight(priority: OverviewPriority): number {
    const levels: Record<OverviewPriority['level'], number> = {
      critical: 0,
      warning: 1,
      info: 2,
    };
    return levels[priority.level] ?? 3;
  }

  private scheduleGatewayStartRelease(delayMs: number): void {
    this.clearGatewayStartReleaseTimer();
    this.gatewayStartReleaseTimer = setTimeout(() => {
      this.gatewayStarting = false;
      this.gatewayStartMessage = '';
      this.loadOverview();
    }, delayMs);
  }

  private clearGatewayStartReleaseTimer(): void {
    if (!this.gatewayStartReleaseTimer) {
      return;
    }
    clearTimeout(this.gatewayStartReleaseTimer);
    this.gatewayStartReleaseTimer = null;
  }
}
