import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit } from '@angular/core';
import { ActivatedRoute, RouterModule } from '@angular/router';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';

import { ModuleRegistryService } from '../../core/module-registry/module-registry.service';
import { BackendModulePackage, RuntimeModuleDefinition } from '../../core/module-registry/runtime-types';

@Component({
  selector: 'app-module-hub-page',
  standalone: true,
  imports: [CommonModule, RouterModule, FontAwesomeModule],
  templateUrl: './module-hub-page.component.html',
  styleUrls: ['./module-hub-page.component.scss'],
})
export class ModuleHubPageComponent implements OnInit, OnDestroy {
  selectedPackagePath: string | null = null;
  packages: BackendModulePackage[] = [];
  modules: RuntimeModuleDefinition[] = [];
  private readonly destroy$ = new Subject<void>();

  constructor(
    private route: ActivatedRoute,
    private moduleRegistry: ModuleRegistryService,
  ) {}

  ngOnInit(): void {
    this.moduleRegistry.packages$()
      .pipe(takeUntil(this.destroy$))
      .subscribe((packages) => this.packages = packages);
    this.moduleRegistry.modules$()
      .pipe(takeUntil(this.destroy$))
      .subscribe((modules) => this.modules = modules);
    this.route.paramMap.subscribe((params) => {
      this.selectedPackagePath = params.get('packagePath');
    });
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  visiblePackages(): BackendModulePackage[] {
    if (!this.selectedPackagePath) {
      return this.packages;
    }
    return this.packages.filter((pkg) => pkg.path === this.selectedPackagePath);
  }

  modulesForPackage(pkg: BackendModulePackage): RuntimeModuleDefinition[] {
    return this.moduleRegistry.getModulesForHubPackage(pkg.id);
  }
}
