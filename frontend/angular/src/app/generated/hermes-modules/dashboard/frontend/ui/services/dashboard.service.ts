import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, Observable, forkJoin, of } from 'rxjs';
import { catchError, map, tap } from 'rxjs/operators';

export interface DashboardOverviewResponse {
  module_count: number;
  agent_status: string;
  connected_services: number;
  modules?: {
    rss?: {
      active_alert_count?: number;
    };
  };
  priorities?: Array<{
    module?: string;
    level?: string;
    title?: string;
    message?: string;
    count?: number;
    route?: string;
    query_params?: Record<string, string>;
  }>;
}

export interface DashboardPriority {
  module: string;
  level: string;
  title: string;
  message: string;
  count?: number;
  route?: string;
  query_params?: Record<string, string>;
}

export interface DashboardStats {
  conversationCount: number;
  scheduledTasks: number;
  connectedServices: number;
  activeActivities: number;
}

export interface QuickAction {
  id: string;
  label: string;
  icon: string;
  route?: string;
  action?: string;
  color?: string;
}

export interface RecentActivity {
  id: string;
  type: 'conversation' | 'email' | 'file' | 'task';
  title: string;
  description: string;
  timestamp: Date;
  icon: string;
  route?: string;
}

export interface DashboardWidget {
  id: string;
  type: 'email-summary' | 'recent-conversations' | 'workspace-files' | 'quick-actions' | 'activity-feed' | 'stats' | 'ai-assistant';
  title: string;
  icon: string;
  size: 'small' | 'medium' | 'large' | 'full';
  order: number;
  enabled: boolean;
  data?: unknown;
}

export interface DashboardConfig {
  widgets: DashboardWidget[];
  theme: 'light' | 'dark';
  layout: 'grid' | 'list';
}

@Injectable({
  providedIn: 'root'
})
export class DashboardService {
  private readonly _stats = new BehaviorSubject<DashboardStats>({
    conversationCount: 0,
    scheduledTasks: 0,
    connectedServices: 0,
    activeActivities: 0,
  });

  private readonly _activities = new BehaviorSubject<RecentActivity[]>([]);
  private readonly _priorities = new BehaviorSubject<DashboardPriority[]>([]);
  private readonly _isLoading = new BehaviorSubject<boolean>(false);

  public readonly stats$ = this._stats.asObservable();
  public readonly activities$ = this._activities.asObservable();
  public readonly priorities$ = this._priorities.asObservable();
  public readonly isLoading$ = this._isLoading.asObservable();

  public readonly defaultWidgets: DashboardWidget[] = [
    {
      id: 'stats',
      type: 'stats',
      title: 'Overview',
      icon: 'chart-line',
      size: 'full',
      order: 0,
      enabled: true
    },
    {
      id: 'email-summary',
      type: 'email-summary',
      title: 'Email Summary',
      icon: 'envelope',
      size: 'medium',
      order: 1,
      enabled: true
    },
    {
      id: 'ai-assistant',
      type: 'ai-assistant',
      title: 'AI Assistant',
      icon: 'robot',
      size: 'medium',
      order: 2,
      enabled: true
    },
    {
      id: 'workspace-files',
      type: 'workspace-files',
      title: 'Recent Files',
      icon: 'folder-open',
      size: 'medium',
      order: 3,
      enabled: true
    },
    {
      id: 'recent-conversations',
      type: 'recent-conversations',
      title: 'Recent Conversations',
      icon: 'comments',
      size: 'medium',
      order: 4,
      enabled: true
    },
    {
      id: 'quick-actions',
      type: 'quick-actions',
      title: 'Quick Actions',
      icon: 'bolt',
      size: 'small',
      order: 5,
      enabled: true
    },
    {
      id: 'activity-feed',
      type: 'activity-feed',
      title: 'Activity Feed',
      icon: 'clock',
      size: 'medium',
      order: 6,
      enabled: true
    }
  ];

  public readonly quickActions: QuickAction[] = [
    { id: 'open-modules', label: 'Modules', icon: 'layer-group', route: '/modules', color: '#2563eb' },
    { id: 'open-settings', label: 'Settings', icon: 'sliders', route: '/settings', color: '#0f766e' },
    { id: 'refresh-dashboard', label: 'Refresh', icon: 'arrows-rotate', action: 'refresh', color: '#d97706' }
  ];

  constructor(private http: HttpClient) {}

  loadDashboardData(): Observable<void> {
    this._isLoading.next(true);

    return forkJoin({
      stats: this.loadStats(),
      activities: this.loadActivities()
    }).pipe(
      tap(() => this._isLoading.next(false)),
      map(() => undefined),
      catchError(() => {
        this._isLoading.next(false);
        return of(undefined);
      })
    );
  }

  loadStats(): Observable<DashboardStats> {
    return forkJoin({
      overview: this.http.get<DashboardOverviewResponse>('/platform/backend/m/dashboard/overview').pipe(
        catchError(() => of<DashboardOverviewResponse>({
          module_count: 0,
          agent_status: 'unknown',
          connected_services: 0,
        })),
      ),
      scheduler: this.http.get<{ tasks?: Array<{ enabled?: boolean }> }>('/platform/backend/m/scheduler/tasks').pipe(
        catchError(() => of({ tasks: [] })),
      ),
      chat: this.http.get<{ conversations?: Array<unknown> }>('/platform/backend/m/chat/conversations').pipe(
        catchError(() => of({ conversations: [] })),
      ),
    }).pipe(
      map(({ overview, scheduler, chat }) => {
        const stats: DashboardStats = {
          conversationCount: Array.isArray(chat.conversations) ? chat.conversations.length : 0,
          scheduledTasks: Array.isArray(scheduler.tasks)
            ? scheduler.tasks.filter((task) => task?.enabled !== false).length
            : 0,
          connectedServices: overview.connected_services ?? 0,
          activeActivities: overview.modules?.rss?.active_alert_count ?? 0,
        };
        const priorities: DashboardPriority[] = Array.isArray(overview.priorities)
          ? overview.priorities.map((item) => ({
              module: item.module || 'core',
              level: item.level || 'info',
              title: item.title || item.module || 'Priorité',
              message: item.message || '',
              count: item.count,
              route: item.route,
              query_params: item.query_params,
            }))
          : [];
        return { stats, priorities };
      }),
      tap(({ stats, priorities }) => {
        this._stats.next(stats);
        this._priorities.next(priorities);
      }),
      map(({ stats }) => stats),
      catchError(() => {
        const stats: DashboardStats = {
          conversationCount: 0,
          scheduledTasks: 0,
          connectedServices: 0,
          activeActivities: 0,
        };
        this._stats.next(stats);
        this._priorities.next([]);
        return of(stats);
      })
    );
  }

  loadActivities(): Observable<RecentActivity[]> {
    const activities: RecentActivity[] = [
      {
        id: '1',
        type: 'task',
        title: 'Sandbox modular branché',
        description: 'Le dashboard passe maintenant par edge + REST.',
        timestamp: new Date(),
        icon: 'layer-group',
        route: '/modules'
      },
      {
        id: '2',
        type: 'conversation',
        title: 'Gateway géré côté backend',
        description: 'Le frontend n’ouvre plus de WebSocket au chargement.',
        timestamp: new Date(Date.now() - 3600000),
        icon: 'heart-pulse',
        route: '/dashboard'
      },
      {
        id: '3',
        type: 'file',
        title: 'Modules backend inventoriés',
        description: 'Les pages encore legacy sont marquées backend-only.',
        timestamp: new Date(Date.now() - 7200000),
        icon: 'file-lines',
        route: '/modules'
      }
    ];
    this._activities.next(activities);
    return of(activities);
  }

  getWidgetConfig(): DashboardConfig {
    const stored = localStorage.getItem('dashboard_config');
    if (stored) {
      try {
        return JSON.parse(stored);
      } catch {}
    }
    return {
      widgets: this.defaultWidgets,
      theme: 'light',
      layout: 'grid'
    };
  }

  saveWidgetConfig(config: DashboardConfig): void {
    localStorage.setItem('dashboard_config', JSON.stringify(config));
  }

  toggleWidget(widgetId: string, enabled: boolean): void {
    const config = this.getWidgetConfig();
    const widget = config.widgets.find(w => w.id === widgetId);
    if (widget) {
      widget.enabled = enabled;
      this.saveWidgetConfig(config);
    }
  }

  reorderWidgets(widgetIds: string[]): void {
    const config = this.getWidgetConfig();
    widgetIds.forEach((id, index) => {
      const widget = config.widgets.find(w => w.id === id);
      if (widget) {
        widget.order = index;
      }
    });
    config.widgets.sort((a, b) => a.order - b.order);
    this.saveWidgetConfig(config);
  }

  formatRelativeTime(date: Date): string {
    const now = new Date();
    const diff = now.getTime() - new Date(date).getTime();
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (minutes < 1) return 'Just now';
    if (minutes < 60) return `${minutes}m ago`;
    if (hours < 24) return `${hours}h ago`;
    if (days < 7) return `${days}d ago`;
    return new Date(date).toLocaleDateString();
  }

  setActiveActivities(count: number): void {
    const safeCount = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
    const current = this._stats.value;
    if (current.activeActivities === safeCount) {
      return;
    }
    this._stats.next({
      ...current,
      activeActivities: safeCount,
    });
  }
}
