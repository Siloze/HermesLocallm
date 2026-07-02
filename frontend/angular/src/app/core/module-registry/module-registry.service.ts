import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { BehaviorSubject, firstValueFrom } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { of } from 'rxjs';

import { GENERATED_FRONTEND_MANIFEST_MAP } from '../../generated/module-frontends';
import { ModuleInteropService } from './module-interop.service';
import { AuthService } from '@platform-services/auth-service/auth.service';
import {
  BackendModulePackage,
  BackendModuleRegistryResponse,
  RuntimeModuleDefinition,
} from './runtime-types';
import {
  DashboardSectionDefinition,
  DashboardWidgetDefinition,
  ModuleCapabilityAction,
  ModuleCapabilityDefinition,
  ModuleNavItem,
  QuickActionDefinition,
  SettingsSectionDefinition,
} from './types';

const CORE_NAV_ITEMS: ModuleNavItem[] = [
  { id: 'dashboard', label: 'Dashboard', icon: 'chart-line', route: '/dashboard', order: 10 },
];

const CORE_DASHBOARD_SECTIONS: DashboardSectionDefinition[] = [];

@Injectable({
  providedIn: 'root',
})
export class ModuleRegistryService {
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private modules: RuntimeModuleDefinition[] = [];
  private packages: BackendModulePackage[] = [];
  private pathMap = new Map<string, RuntimeModuleDefinition>();
  private packageMap = new Map<string, BackendModulePackage>();
  private manifestActionDisposers: Array<() => void> = [];
  private readonly modulesSubject = new BehaviorSubject<RuntimeModuleDefinition[]>([]);
  private readonly packagesSubject = new BehaviorSubject<BackendModulePackage[]>([]);

  constructor(
    private http: HttpClient,
    private router: Router,
    private moduleInterop: ModuleInteropService,
    private authService: AuthService,
  ) {}

  async initialize(force = false): Promise<void> {
    if (this.initPromise && !force) {
      return this.initPromise;
    }
    if (this.initialized && !force) {
      return Promise.resolve();
    }
    this.initPromise = (async () => {
      await firstValueFrom(
        this.authService.initializeSession().pipe(catchError(() => of(false))),
      );
      let response: BackendModuleRegistryResponse;
      try {
        response = await firstValueFrom(
          this.http.get<BackendModuleRegistryResponse>('/platform/backend/modules/registry'),
        );
      } catch {
        this.initialized = false;
        return;
      }
      this.packages = [...(response.packages || [])].sort((a, b) => a.label.localeCompare(b.label));
      this.packageMap = new Map(this.packages.map((pkg) => [pkg.id, pkg]));
      this.modules = (response.modules || [])
        .map((module) => {
          const manifest = GENERATED_FRONTEND_MANIFEST_MAP.get(module.id) || null;
          return {
            ...module,
            package: this.packageMap.get(module.frontend.package_id) || null,
            manifest,
          };
        })
        .sort((a, b) => a.frontend.sidebar.order - b.frontend.sidebar.order);

      this.pathMap = new Map();
      for (const module of this.modules) {
        this.pathMap.set(this.normalizeModulePath(module.frontend.path), module);
        this.pathMap.set(this.normalizeModulePath(module.frontend.route), module);
        this.pathMap.set(module.id, module);
        for (const alias of module.frontend.aliases || []) {
          this.pathMap.set(this.normalizeModulePath(alias), module);
        }
      }
      this.syncManifestActions();
      this.packagesSubject.next(this.packages);
      this.modulesSubject.next(this.modules);
      this.initialized = true;
    })().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  getModules(): RuntimeModuleDefinition[] {
    return this.modules;
  }

  modules$() {
    return this.modulesSubject.asObservable();
  }

  getHubPackages(): BackendModulePackage[] {
    return this.packages;
  }

  packages$() {
    return this.packagesSubject.asObservable();
  }

  getModulesForHubPackage(packageId: string): RuntimeModuleDefinition[] {
    return this.modules.filter((module) => module.frontend.package_id === packageId);
  }

  getModuleById(moduleId: string): RuntimeModuleDefinition | null {
    return this.modules.find((module) => module.id === moduleId) || null;
  }

  getModuleByPath(modulePath: string): RuntimeModuleDefinition | null {
    const normalizedPath = this.normalizeModulePath(modulePath);
    return this.pathMap.get(normalizedPath) || this.pathMap.get(modulePath) || null;
  }

  async loadComponentForPath(modulePath: string) {
    let module = this.getModuleByPath(modulePath);
    if (!module?.manifest) {
      await this.initialize(true);
      module = this.getModuleByPath(modulePath);
      if (!module?.manifest) {
        return null;
      }
    }
    return module.manifest.loadComponent();
  }

  getCapabilities(): ModuleCapabilityDefinition[] {
    const unique = new Map<string, ModuleCapabilityDefinition>();
    for (const module of this.modules) {
      for (const capability of module.manifest?.capabilities || []) {
        if (!unique.has(capability.id)) {
          unique.set(capability.id, capability);
        }
      }
    }
    return Array.from(unique.values());
  }

  findCapability(capabilityId: string): ModuleCapabilityDefinition | null {
    return this.getCapabilities().find((capability) => capability.id === capabilityId) || null;
  }

  hasCapability(capabilityId: string): boolean {
    return this.findCapability(capabilityId) !== null;
  }

  hasAction(actionId: string): boolean {
    return this.moduleInterop.hasAction(actionId);
  }

  invokeAction<TPayload = unknown, TResult = unknown>(actionId: string, payload: TPayload): Promise<TResult> {
    return this.moduleInterop.invokeAction<TPayload, TResult>(actionId, payload);
  }

  invokeCapability<TPayload>(capabilityId: string, payload: TPayload): ModuleCapabilityAction | null {
    const capability = this.findCapability(capabilityId) as ModuleCapabilityDefinition<TPayload> | null;
    if (!capability) {
      return null;
    }
    try {
      return capability.buildAction(payload);
    } catch {
      return null;
    }
  }

  async executeCapabilityAction(action: ModuleCapabilityAction): Promise<unknown> {
    if (action.type === 'navigate') {
      const ok = await this.router.navigate([action.route], { queryParams: action.queryParams });
      if (ok) {
        return null;
      }
      throw new Error(`Navigation failed for "${action.route}"`);
    }
    const method = action.method.toUpperCase();
    if (method === 'GET') {
      return firstValueFrom(this.http.get(action.url));
    }
    if (method === 'POST') {
      return firstValueFrom(this.http.post(action.url, action.body ?? {}));
    }
    if (method === 'PATCH') {
      return firstValueFrom(this.http.patch(action.url, action.body ?? {}));
    }
    if (method === 'DELETE') {
      return firstValueFrom(this.http.delete(action.url));
    }
    throw new Error('Unsupported capability action');
  }

  getNavItems(): ModuleNavItem[] {
    const moduleItems = this.modules.map((module) => ({
      id: module.id,
      label: module.frontend.sidebar.label,
      icon: module.frontend.sidebar.icon,
      route: module.frontend.route,
      order: module.frontend.sidebar.order,
    }));
    return [...CORE_NAV_ITEMS, ...moduleItems].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  getDashboardSections(): DashboardSectionDefinition[] {
    return [
      ...CORE_DASHBOARD_SECTIONS,
      ...this.modules.flatMap((module) => module.manifest?.dashboardSections || []),
    ].sort((a, b) => a.order - b.order);
  }

  getDashboardWidgets(): DashboardWidgetDefinition[] {
    return this.modules
      .flatMap((module) => module.manifest?.dashboardWidgets || [])
      .sort((a, b) => a.order - b.order);
  }

  getQuickActions(): QuickActionDefinition[] {
    return this.modules
      .flatMap((module) =>
        module.frontend.quick_actions.map((action) => ({
          ...action,
          moduleId: module.id,
        })),
      )
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  getSettingsSections(): SettingsSectionDefinition[] {
    return [];
  }

  private syncManifestActions(): void {
    for (const dispose of this.manifestActionDisposers) {
      dispose();
    }
    this.manifestActionDisposers = [];

    for (const module of this.modules) {
      for (const capability of module.manifest?.capabilities || []) {
        const dispose = this.moduleInterop.registerAction({
          id: capability.id,
          moduleId: capability.moduleId,
          label: capability.label,
          description: capability.description,
          handler: async (payload: unknown) => {
            const action = capability.buildAction(payload);
            if (!action) {
              return null;
            }
            return this.executeCapabilityAction(action);
          },
        });
        this.manifestActionDisposers.push(dispose);
      }
    }
  }

  private normalizeModulePath(modulePath: string): string {
    return String(modulePath || '').trim().replace(/^\/+/, '');
  }
}
