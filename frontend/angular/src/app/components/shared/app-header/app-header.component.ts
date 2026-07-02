import { Component, OnInit, OnDestroy, Input, Output, EventEmitter, ElementRef, HostListener } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterModule, NavigationEnd } from '@angular/router';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { MatMenuModule } from '@angular/material/menu';
import { MatButtonModule } from '@angular/material/button';
import { MatDividerModule } from '@angular/material/divider';
import { Subject } from 'rxjs';
import { takeUntil, filter } from 'rxjs/operators';

import { AuthService, User } from '@platform-services/auth-service/auth.service';
import { ModuleRegistryService } from '../../../core/module-registry/module-registry.service';
import { BackendModulePackage, RuntimeModuleDefinition } from '../../../core/module-registry/runtime-types';
import { ActivityFeedService, ActivityItem } from '@platform-services/activity-feed-service/activity-feed.service';
import { ActivityNavigationService } from '@platform-services/activity-navigation.service';

interface HeaderFamilyModule {
  id: string;
  label: string;
  route: string;
  summary: string;
  category: string;
  icon: string;
}

interface HeaderNavFamily {
  id: string;
  label: string;
  path: string;
  icon: string;
  modules: HeaderFamilyModule[];
}

interface HeaderTopLevelNavItem {
  id: string;
  label: string;
  route: string;
  icon: string;
}

type ActivityToast = {
  id: string;
  title: string;
  detail: string;
  status: 'success' | 'error';
  leaving: boolean;
};

@Component({
  selector: 'app-header',
  standalone: true,
  imports: [
    CommonModule,
    RouterModule,
    FontAwesomeModule,
    MatMenuModule,
    MatButtonModule,
    MatDividerModule,
  ],
  templateUrl: './app-header.component.html',
  styleUrls: ['./app-header.component.scss']
})
export class AppHeaderComponent implements OnInit, OnDestroy {
  @Input() showSidebarToggle = false;
  @Input() unreadEmails = 0;
  @Input() showProjectSelector = false;
  @Input() projects: Array<{ id: string; name: string; icon?: string; color?: string }> = [];
  @Input() currentProject: { id: string; name: string; icon?: string; color?: string } | null = null;
  @Input() showSettingsToggle = false;
  @Input() mobileOpen = false;
  @Output() toggleSidebar = new EventEmitter<void>();
  @Output() toggleSettings = new EventEmitter<void>();
  @Output() selectProject = new EventEmitter<{ id: string; name: string; icon?: string; color?: string }>();
  @Output() mobileClose = new EventEmitter<void>();

  currentUser: User | null = null;
  currentRoute = '';
  showUserMenu = false;
  showActivityPanel = false;
  hoveredFamilyId: string | null = null;
  pinnedFamilyId: string | null = null;
  navFamilies: HeaderNavFamily[] = [];
  topLevelNavItems: HeaderTopLevelNavItem[] = [];
  activities: ActivityItem[] = [];
  activityToasts: ActivityToast[] = [];

  private destroy$ = new Subject<void>();
  private closePanelTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly activityStatusById = new Map<string, ActivityItem['status']>();

  constructor(
    private authService: AuthService,
    private router: Router,
    private host: ElementRef<HTMLElement>,
    private moduleRegistry: ModuleRegistryService,
    private activityFeedService: ActivityFeedService,
    private activityNavigationService: ActivityNavigationService,
  ) {}

  ngOnInit(): void {
    this.authService.currentUser$.pipe(takeUntil(this.destroy$))
      .subscribe((user: User | null) => this.currentUser = user);
    this.activityFeedService.items$.pipe(takeUntil(this.destroy$))
      .subscribe((items) => {
        this.handleActivityTransitions(items);
        this.activities = items;
      });

    this.moduleRegistry.packages$()
      .pipe(takeUntil(this.destroy$))
      .subscribe(() => {
        this.navFamilies = this.buildNavFamilies();
        this.topLevelNavItems = this.buildTopLevelNavItems();
      });

    this.moduleRegistry.modules$()
      .pipe(takeUntil(this.destroy$))
      .subscribe(() => {
        this.navFamilies = this.buildNavFamilies();
        this.topLevelNavItems = this.buildTopLevelNavItems();
      });

    this.navFamilies = this.buildNavFamilies();
    this.topLevelNavItems = this.buildTopLevelNavItems();

    // Track current route
    this.currentRoute = this.normalizeRoute(this.router.url);
    this.router.events.pipe(
      filter(event => event instanceof NavigationEnd),
      takeUntil(this.destroy$)
    ).subscribe((event) => {
      this.currentRoute = this.normalizeRoute((event as NavigationEnd).urlAfterRedirects || (event as NavigationEnd).url);
      this.hoveredFamilyId = null;
      this.pinnedFamilyId = null;
      this.closeUserMenu();
      this.closeActivityPanel();
    });
  }

  ngOnDestroy(): void {
    this.cancelPendingPanelClose();
    this.destroy$.next();
    this.destroy$.complete();
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (!this.host.nativeElement.contains(event.target as Node)) {
      this.cancelPendingPanelClose();
      this.hoveredFamilyId = null;
      this.pinnedFamilyId = null;
      this.closeUserMenu();
      this.closeActivityPanel();
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.cancelPendingPanelClose();
    this.hoveredFamilyId = null;
    this.pinnedFamilyId = null;
    this.closeUserMenu();
    this.closeActivityPanel();
  }

  get activeFamily(): HeaderNavFamily | null {
    const targetId = this.hoveredFamilyId || this.pinnedFamilyId;
    return targetId ? this.navFamilies.find(family => family.id === targetId) || null : null;
  }

  setHoveredFamily(familyId: string | null): void {
    this.cancelPendingPanelClose();
    this.hoveredFamilyId = familyId;
  }

  toggleFamilyPanel(familyId: string): void {
    this.cancelPendingPanelClose();
    this.pinnedFamilyId = this.pinnedFamilyId === familyId ? null : familyId;
    this.hoveredFamilyId = familyId;
  }

  clearTransientHover(): void {
    if (this.pinnedFamilyId) {
      return;
    }
    this.schedulePanelClose();
  }

  closeFamilyPanel(): void {
    this.cancelPendingPanelClose();
    this.hoveredFamilyId = null;
    this.pinnedFamilyId = null;
  }

  isFamilyActive(family: HeaderNavFamily): boolean {
    if (this.activeFamily?.id === family.id) {
      return true;
    }
    if (this.currentRoute.startsWith(`/modules/${family.path}`)) {
      return true;
    }
    return family.modules.some(module => this.isModuleActive(module.route));
  }

  isModuleActive(route: string): boolean {
    return this.currentRoute === route || this.currentRoute.startsWith(`${route}/`);
  }

  familyBadge(family: HeaderNavFamily): string | null {
    if (family.id === 'platform_automation' && this.unreadEmails > 0) {
      return this.unreadEmails > 99 ? '99+' : `${this.unreadEmails}`;
    }
    return null;
  }

  familyModulesRoute(family: HeaderNavFamily): string[] {
    return ['/modules', family.path];
  }

  isTopLevelRouteActive(route: string): boolean {
    if (route === '/modules') {
      return this.currentRoute === '/modules';
    }
    return this.isModuleActive(route);
  }

  formatCategory(category: string): string {
    return category
      .replace(/_/g, ' ')
      .replace(/\b\w/g, letter => letter.toUpperCase());
  }

  onSidebarToggle(): void {
    this.toggleSidebar.emit();
  }

  toggleUserMenu(): void {
    this.showUserMenu = !this.showUserMenu;
  }

  closeUserMenu(): void {
    this.showUserMenu = false;
  }

  toggleActivityPanel(): void {
    this.showActivityPanel = !this.showActivityPanel;
  }

  openRunningActivityOverlay(): void {
    const isNarrowViewport = typeof window !== 'undefined' && window.matchMedia('(max-width: 1024px)').matches;
    if (!isNarrowViewport) {
      this.showActivityPanel = true;
      return;
    }

    if (!this.mobileOpen) {
      // Mobile: make sure the sidebar is opened first, then reveal the activity panel.
      this.toggleSidebar.emit();
      setTimeout(() => {
        this.showActivityPanel = true;
      }, 60);
      return;
    }

    this.showActivityPanel = true;
  }

  closeActivityPanel(): void {
    this.showActivityPanel = false;
  }

  dismissActivity(event: MouseEvent, activity: ActivityItem): void {
    event.stopPropagation();
    this.activityFeedService.dismiss(activity.id);
  }

  clearCompletedActivities(): void {
    this.activityFeedService.clearCompleted();
  }

  activityRunningCount(): number {
    return this.activities.filter((item) => item.status === 'running').length;
  }

  runningActivities(): ActivityItem[] {
    return this.activities.filter((item) => item.status === 'running');
  }

  completedActivities(): ActivityItem[] {
    return this.activities.filter((item) => item.status !== 'running');
  }

  quickActivities(): ActivityItem[] {
    return this.activities.slice(0, 2);
  }

  activityStatusLabel(activity: ActivityItem): string {
    switch (activity.status) {
      case 'running':
        return 'En cours';
      case 'success':
        return 'Terminé';
      case 'error':
        return 'Erreur';
      default:
        return 'Info';
    }
  }

  activityStatusClass(activity: ActivityItem): string {
    switch (activity.status) {
      case 'running':
        return 'activity-item__status--running';
      case 'success':
        return 'activity-item__status--success';
      case 'error':
        return 'activity-item__status--error';
      default:
        return 'activity-item__status--info';
    }
  }

  activityModuleLabel(activity: ActivityItem): string {
    switch (activity.module) {
      case 'chat':
        return 'Chat';
      case 'scheduler':
        return 'Tâches';
      case 'browser':
        return 'Navigateur';
      case 'research':
        return 'Recherche';
      case 'documents':
        return 'Documents';
      default:
        return 'Module';
    }
  }

  activityIcon(activity: ActivityItem): string {
    if (activity.icon) {
      return activity.icon;
    }
    switch (activity.module) {
      case 'chat':
        return 'comments';
      case 'scheduler':
        return 'clock-rotate-left';
      case 'browser':
        return 'globe';
      case 'research':
        return 'magnifying-glass';
      case 'documents':
        return 'file-lines';
      default:
        return 'circle-info';
    }
  }

  formatActivityRelative(value: string): string {
    const timestamp = new Date(value).getTime();
    if (!Number.isFinite(timestamp)) {
      return 'maintenant';
    }

    const diffMs = Date.now() - timestamp;
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin <= 0) {
      return 'à l’instant';
    }
    if (diffMin < 60) {
      return `il y a ${diffMin} min`;
    }
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) {
      return `il y a ${diffHours} h`;
    }
    return `il y a ${Math.floor(diffHours / 24)} j`;
  }

  openActivity(activity: ActivityItem): void {
    this.closeActivityPanel();
    this.activityNavigationService.open(activity);
  }

  dismissToast(id: string): void {
    const target = this.activityToasts.find((toast) => toast.id === id);
    if (!target) {
      return;
    }
    if (!target.leaving) {
      this.activityToasts = this.activityToasts.map((toast) =>
        toast.id === id ? { ...toast, leaving: true } : toast
      );
    }
    window.setTimeout(() => {
      this.activityToasts = this.activityToasts.filter((toast) => toast.id !== id);
    }, 220);
  }

  onPanelNavigate(): void {
    this.closeFamilyPanel();
    this.closeUserMenu();
    this.closeActivityPanel();
  }

  onSettingsClick(): void {
    this.closeUserMenu();
    this.router.navigate(['/settings']);
  }

  logout(): void {
    this.authService.logout().subscribe({
      next: () => this.router.navigate(['/login']),
      error: () => this.router.navigate(['/login'])
    });
  }

  getInitials(): string {
    if (this.currentUser?.username) {
      return this.currentUser.username.charAt(0).toUpperCase();
    }
    return 'U';
  }

  private buildNavFamilies(): HeaderNavFamily[] {
    return this.moduleRegistry
      .getHubPackages()
      .map((pkg: BackendModulePackage) => ({
        id: pkg.id,
        label: pkg.label,
        path: pkg.path,
        icon: this.iconForFamily(pkg.id),
        modules: this.buildFamilyModules(pkg),
      }))
      .filter((family) => family.modules.length > 0);
  }

  private buildFamilyModules(pkg: BackendModulePackage): HeaderFamilyModule[] {
    return this.moduleRegistry
      .getModulesForHubPackage(pkg.id)
      .filter((module: RuntimeModuleDefinition) => !this.shouldHideModuleFromFamilyRail(module.id))
      .map((module: RuntimeModuleDefinition) => ({
        id: module.id,
        label: module.frontend.sidebar.label,
        route: module.frontend.route,
        summary: module.frontend.summary,
        category: module.frontend.category,
        icon: module.frontend.sidebar.icon,
      }));
  }

  private shouldHideModuleFromFamilyRail(moduleId: string): boolean {
    const module = this.moduleRegistry.getModuleById(moduleId);
    return module ? !module.frontend.sidebar.family : false;
  }

  private iconForFamily(familyId: string): string {
    const iconMap: Record<string, string> = {
      platform_workspace: 'folder-open',
      platform_automation: 'plug',
      workflow_tasks: 'list-check',
      content_processing: 'wand-magic-sparkles',
      document_workflows: 'file-lines',
      response_output: 'pen-to-square',
      analysis_decisions: 'clipboard-list',
      web_data_ops: 'globe',
    };
    return iconMap[familyId] || 'layer-group';
  }

  private iconForModule(moduleId: string): string {
    return this.moduleRegistry.getModuleById(moduleId)?.frontend.sidebar.icon || 'layer-group';
  }

  private buildTopLevelNavItems(): HeaderTopLevelNavItem[] {
    return this.moduleRegistry
      .getModules()
      .filter((module) => module.frontend.sidebar.primary)
      .sort((left, right) => left.frontend.sidebar.order - right.frontend.sidebar.order)
      .map((module) => ({
        id: module.id,
        label: module.frontend.sidebar.label,
        route: module.frontend.route,
        icon: module.frontend.sidebar.icon,
      }));
  }

  private normalizeRoute(route: string): string {
    return route.split('?')[0].split('#')[0];
  }

  private schedulePanelClose(): void {
    this.cancelPendingPanelClose();
    this.closePanelTimer = setTimeout(() => {
      this.hoveredFamilyId = null;
      this.closePanelTimer = null;
    }, 180);
  }

  private cancelPendingPanelClose(): void {
    if (this.closePanelTimer !== null) {
      clearTimeout(this.closePanelTimer);
      this.closePanelTimer = null;
    }
  }

  private handleActivityTransitions(items: ActivityItem[]): void {
    const nextStatusMap = new Map<string, ActivityItem['status']>();
    for (const item of items) {
      const previousStatus = this.activityStatusById.get(item.id);
      const isCompletion =
        previousStatus === 'running' &&
        (item.status === 'success' || item.status === 'error');
      if (isCompletion && item.status === 'error') {
        this.pushActivityToast(item, 'error');
      }
      nextStatusMap.set(item.id, item.status);
    }
    this.activityStatusById.clear();
    for (const [id, status] of nextStatusMap.entries()) {
      this.activityStatusById.set(id, status);
    }
  }

  private pushActivityToast(item: ActivityItem, status: 'success' | 'error'): void {
    const toastId = `toast:${item.id}:${Date.now()}`;
    this.activityToasts = [
      ...this.activityToasts,
      {
        id: toastId,
        title: item.title || (status === 'success' ? 'Tâche terminée' : 'Tâche en erreur'),
        detail:
          item.detail ||
          (status === 'success'
            ? 'Exécution terminée avec succès'
            : 'Exécution terminée avec erreur'),
        status,
        leaving: false,
      },
    ].slice(-4);

    window.setTimeout(() => {
      this.dismissToast(toastId);
    }, 4500);
  }
}
