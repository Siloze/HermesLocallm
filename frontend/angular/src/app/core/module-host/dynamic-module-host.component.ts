import {
  ChangeDetectorRef,
  Component,
  OnDestroy,
  OnInit,
  Type,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';

import { ModuleRegistryService } from '../module-registry/module-registry.service';
import { AppHeaderComponent } from '@platform-components/shared/app-header/app-header.component';

@Component({
  selector: 'app-dynamic-module-host',
  standalone: true,
  imports: [CommonModule, RouterModule, AppHeaderComponent],
  template: `
    <ng-container *ngIf="!missing; else missingState">
      <ng-container *ngComponentOutlet="component"></ng-container>
    </ng-container>

    <ng-template #missingState>
      <div class="module-missing page-offset">
        <app-header [showSettingsToggle]="true"></app-header>
        <div class="module-missing__body">
          <span class="module-missing__kicker">Module introuvable</span>
          <h1>Le module demandé n’est plus disponible.</h1>
          <p>Le registre runtime n’a trouvé aucun module pour cette route. On vous renvoie vers le catalogue pour reprendre proprement.</p>
          <a routerLink="/modules" class="module-missing__link">Ouvrir le catalogue</a>
        </div>
      </div>
    </ng-template>
  `,
  styles: [`
    :host {
      display: flex;
      flex: 1;
      min-width: 0;
      min-height: 0;
      width: 100%;
      height: 100%;
      max-height: 100%;
      overflow: hidden;
    }
    .module-missing {
      display: flex;
      flex: 1;
      min-height: 100dvh;
      flex-direction: column;
      background: var(--color-background-light);
    }
    .module-missing__body {
      display: flex;
      flex: 1;
      flex-direction: column;
      align-items: flex-start;
      justify-content: center;
      padding: 48px;
      gap: 14px;
    }
    .module-missing__kicker {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--color-text-muted);
    }
    .module-missing__body h1 {
      margin: 0;
      font-size: 30px;
      line-height: 1.1;
      color: var(--color-text-primary);
    }
    .module-missing__body p {
      margin: 0;
      max-width: 640px;
      color: var(--color-text-secondary);
      line-height: 1.7;
    }
    .module-missing__link {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 42px;
      padding: 0 18px;
      border-radius: 999px;
      background: var(--color-primary);
      color: #fff;
      text-decoration: none;
      font-weight: 600;
    }
  `],
})
export class DynamicModuleHostComponent implements OnInit, OnDestroy {
  missing = false;
  component: Type<unknown> | null = null;
  private currentModulePath: string | null = null;

  private destroy$ = new Subject<void>();

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private changeDetectorRef: ChangeDetectorRef,
    private moduleRegistry: ModuleRegistryService,
  ) {}

  ngOnInit(): void {
    this.route.paramMap.pipe(takeUntil(this.destroy$)).subscribe((params) => {
      this.currentModulePath = params.get('modulePath');
      void this.resolveCurrentModule();
    });
    this.moduleRegistry.modules$()
      .pipe(takeUntil(this.destroy$))
      .subscribe(() => {
        if (this.missing && this.currentModulePath) {
          void this.resolveCurrentModule();
        }
      });
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  private async resolveCurrentModule(): Promise<void> {
    const modulePath = this.currentModulePath;
    if (!modulePath) {
      await this.router.navigate(['/modules']);
      return;
    }
    const component = await this.moduleRegistry.loadComponentForPath(modulePath);
    if (!component) {
      this.component = null;
      this.missing = true;
      this.changeDetectorRef.markForCheck();
      return;
    }
    this.component = component;
    this.missing = false;
    this.changeDetectorRef.markForCheck();
  }
}
