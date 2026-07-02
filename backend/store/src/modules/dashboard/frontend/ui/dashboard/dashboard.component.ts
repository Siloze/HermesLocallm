import { Component, OnInit, OnDestroy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterModule } from '@angular/router';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';

import { DashboardPriority, DashboardService, DashboardStats, RecentActivity } from '../services/dashboard.service';
import { AuthService, User } from '@platform-core/services/auth-service/auth.service';
import { ModuleRegistryService } from '@platform-core/module-registry/module-registry.service';
import { DashboardSectionDefinition, DashboardWidgetDefinition, QuickActionDefinition } from '@platform-core/module-registry/types';
import { ActivityFeedService, ActivityItem } from '@platform-core/services/activity-feed-service/activity-feed.service';

@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [CommonModule, RouterModule, FontAwesomeModule],
  templateUrl: './dashboard.component.html',
  styleUrls: ['./dashboard.component.scss']
})
export class DashboardComponent implements OnInit, OnDestroy {
  // User
  currentUser: User | null = null;

  // Stats
  stats: DashboardStats = {
    conversationCount: 0,
    scheduledTasks: 0,
    connectedServices: 0,
    activeActivities: 0,
  };

  // Data
  activities: RecentActivity[] = [];
  priorities: DashboardPriority[] = [];
  quickActions: QuickActionDefinition[] = [];
  moduleWidgets: DashboardWidgetDefinition[] = [];
  moduleSections: DashboardSectionDefinition[] = [];

  // UI State
  isLoading = true;
  currentTime = new Date();
  greeting = '';

  private destroy$ = new Subject<void>();
  private timeInterval?: ReturnType<typeof setInterval>;

  constructor(
    private dashboardService: DashboardService,
    private authService: AuthService,
    private moduleRegistry: ModuleRegistryService,
    private router: Router,
    private activityFeedService: ActivityFeedService,
  ) {
    this.quickActions = this.moduleRegistry.getQuickActions();
    if (this.quickActions.length === 0) {
      this.quickActions = [
        {
          id: 'open-modules',
          label: 'Modules',
          icon: 'layer-group',
          route: '/modules',
          color: '#2563eb',
          order: 10,
          moduleId: 'core'
        },
        {
          id: 'open-settings',
          label: 'Settings',
          icon: 'sliders',
          route: '/settings',
          color: '#0f766e',
          order: 20,
          moduleId: 'core'
        },
        {
          id: 'refresh-dashboard',
          label: 'Refresh',
          icon: 'arrows-rotate',
          action: 'refresh',
          color: '#d97706',
          order: 30,
          moduleId: 'core'
        },
      ];
    }
    this.moduleWidgets = this.moduleRegistry.getDashboardWidgets();
    this.moduleSections = this.moduleRegistry.getDashboardSections();
  }

  ngOnInit(): void {
    this.updateGreeting();
    this.timeInterval = setInterval(() => {
      this.currentTime = new Date();
      this.updateGreeting();
    }, 60000);

    // Subscribe to user
    this.authService.currentUser$.pipe(takeUntil(this.destroy$))
      .subscribe(user => this.currentUser = user);

    // Subscribe to stats
    this.dashboardService.stats$.pipe(takeUntil(this.destroy$))
      .subscribe(stats => this.stats = stats);

    this.dashboardService.priorities$.pipe(takeUntil(this.destroy$))
      .subscribe(priorities => this.priorities = priorities);

    // Subscribe to global recent activity feed
    this.activityFeedService.items$.pipe(takeUntil(this.destroy$))
      .subscribe((items) => {
        this.activities = items.slice(0, 12).map((item) => this.mapActivityItem(item));
        this.dashboardService.setActiveActivities(
          items.filter((item) => item.status === 'running').length,
        );
      });

    // Load all data
    this.loadAllData();
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
    if (this.timeInterval) {
      clearInterval(this.timeInterval);
    }
  }

  // ============================================================================
  // Data Loading
  // ============================================================================

  loadAllData(): void {
    this.isLoading = true;

    // Load dashboard stats and activities
    this.dashboardService.loadDashboardData().subscribe();

    // Set loading false after a short delay
    setTimeout(() => this.isLoading = false, 1000);
  }

  refresh(): void {
    this.loadAllData();
  }

  // ============================================================================
  // Navigation
  // ============================================================================

  navigateTo(route: string): void {
    this.router.navigate([route]);
  }

  navigateToPriority(priority: DashboardPriority): void {
    if (!priority.route) {
      return;
    }
    this.router.navigate([priority.route], {
      queryParams: priority.query_params || {},
      queryParamsHandling: '',
    });
  }

  executeQuickAction(action: QuickActionDefinition): void {
    if (action.route) {
      this.navigateTo(action.route);
    } else if (action.action === 'refresh') {
      this.refresh();
    } else {
      this.navigateTo('/modules');
    }
  }

  // ============================================================================
  // Utilities
  // ============================================================================

  updateGreeting(): void {
    const hour = new Date().getHours();
    if (hour < 12) {
      this.greeting = 'Bonjour';
    } else if (hour < 18) {
      this.greeting = 'Bon après-midi';
    } else {
      this.greeting = 'Bonsoir';
    }
  }

  formatTime(date: Date): string {
    return this.dashboardService.formatRelativeTime(date);
  }

  getStatValue(statKey: string): number {
    const stats = this.stats as unknown as Record<string, number>;
    return stats[statKey] ?? 0;
  }

  logout(): void {
    this.authService.logout().subscribe({
      next: () => this.router.navigate(['/login']),
      error: () => this.router.navigate(['/login'])
    });
  }

  private mapActivityItem(item: ActivityItem): RecentActivity {
    return {
      id: item.id,
      type: this.mapActivityType(item.module),
      title: item.title,
      description: item.detail || this.mapActivityStatusLabel(item.status),
      timestamp: new Date(item.updatedAt),
      icon: this.mapActivityIcon(item),
      route: item.route,
    };
  }

  private mapActivityType(module: ActivityItem['module']): RecentActivity['type'] {
    switch (module) {
      case 'chat':
        return 'conversation';
      case 'scheduler':
        return 'task';
      case 'browser':
        return 'task';
      default:
        return 'task';
    }
  }

  private mapActivityIcon(item: ActivityItem): string {
    if (item.status === 'running') {
      return 'circle-notch';
    }
    if (item.status === 'error') {
      return 'triangle-exclamation';
    }
    switch (item.module) {
      case 'chat':
        return 'comments';
      case 'scheduler':
        return 'clock';
      case 'browser':
        return 'globe';
      default:
        return 'bolt';
    }
  }

  private mapActivityStatusLabel(status: ActivityItem['status']): string {
    switch (status) {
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

}
