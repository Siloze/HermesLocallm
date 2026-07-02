import { Injectable } from '@angular/core';
import { Router } from '@angular/router';

import { ActivityItem } from '@platform-services/activity-feed-service/activity-feed.service';
import { ModuleRegistryService } from '../core/module-registry/module-registry.service';

@Injectable({ providedIn: 'root' })
export class ActivityNavigationService {
  constructor(
    private readonly router: Router,
    private readonly moduleRegistry: ModuleRegistryService,
  ) {}

  async open(activity: ActivityItem): Promise<void> {
    const actionId = `${activity.module}.open-activity`;
    if (this.moduleRegistry.hasAction(actionId)) {
      try {
        await this.moduleRegistry.invokeAction(actionId, {
          id: activity.id,
          route: activity.route,
          sourceRef: activity.sourceRef,
          status: activity.status,
        });
        return;
      } catch {}
    }

    const fallbackRoute = this.routeForActivity(activity);
    await this.router.navigateByUrl(fallbackRoute);
  }

  private routeForActivity(activity: ActivityItem): string {
    if (activity.route) {
      return activity.route;
    }
    switch (activity.module) {
      case 'chat':
        return '/chat';
      case 'scheduler':
        return '/scheduler';
      case 'research':
        return '/research';
      case 'documents':
        return '/documents';
      case 'browser':
        return '/browser';
      default:
        return '/dashboard';
    }
  }
}
