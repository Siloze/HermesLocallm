import { Component, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterModule } from '@angular/router';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Subject, forkJoin, of } from 'rxjs';
import { catchError, takeUntil } from 'rxjs/operators';

import { KnowledgeConnection, KnowledgeService } from '../services/knowledge.service';

interface KnowledgeRow {
  id: string;
  name: string;
  providerIcon: string;
  providerLabel: string;
  count: number | null;    // null = connector (no doc count)
  isManual: boolean;
  route: string;
}

@Component({
  selector: 'app-knowledge-sources-widget',
  standalone: true,
  imports: [CommonModule, RouterModule, FontAwesomeModule],
  template: `
    <div class="ksw">

      <div class="ksw-head">
        <div class="ksw-head-title">
          <fa-icon [icon]="['fas', 'brain']"></fa-icon>
          <span>Knowledge — Sources</span>
        </div>
        <a routerLink="/knowledge" class="ksw-link">Tout voir</a>
      </div>

      <!-- Loading -->
      <div class="ksw-loading" *ngIf="isLoading">
        <fa-icon [icon]="['fas', 'circle-notch']" animation="spin"></fa-icon>
      </div>

      <!-- List -->
      <ul class="ksw-list" *ngIf="!isLoading">
        <li class="ksw-row" *ngFor="let row of rows" (click)="navigate(row)">
          <span class="ksw-ico ksw-ico--{{ row.id }}">
            <fa-icon [icon]="['fas', row.providerIcon]"></fa-icon>
          </span>
          <div class="ksw-info">
            <span class="ksw-name">{{ row.name }}</span>
            <span class="ksw-label">{{ row.providerLabel }}</span>
          </div>
          <span class="ksw-count" *ngIf="row.count !== null">
            {{ row.count }} doc{{ row.count !== 1 ? 's' : '' }}
          </span>
          <span class="ksw-badge ksw-badge--connected" *ngIf="row.count === null">
            Connecté
          </span>
          <fa-icon class="ksw-arrow" [icon]="['fas', 'chevron-right']"></fa-icon>
        </li>

        <li class="ksw-empty" *ngIf="rows.length === 1">
          <span>Aucun connecteur actif</span>
        </li>
      </ul>

      <!-- Add source CTA -->
      <a routerLink="/knowledge" class="ksw-cta">
        <fa-icon [icon]="['fas', 'plus']"></fa-icon>
        Ajouter une source
      </a>

    </div>
  `,
  styles: [`
    .ksw {
      display: flex;
      flex-direction: column;
      gap: 0;
    }

    .ksw-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 14px;
    }

    .ksw-head-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 600;
      color: var(--color-text-primary);

      fa-icon { color: var(--color-primary); font-size: 13px; }
    }

    .ksw-link {
      font-size: 12px;
      color: var(--color-primary);
      text-decoration: none;
      &:hover { text-decoration: underline; }
    }

    .ksw-loading {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 0;
      color: var(--color-text-muted);
    }

    .ksw-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .ksw-row {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 12px;
      border-radius: 10px;
      cursor: pointer;
      transition: background 0.12s;

      &:hover {
        background: var(--color-background-soft);
        .ksw-arrow { opacity: 1; transform: translateX(2px); }
      }
    }

    .ksw-ico {
      width: 34px;
      height: 34px;
      border-radius: 9px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
      flex-shrink: 0;
      background: rgba(99, 102, 241, 0.1);
      color: #6366f1;

      &--manual   { background: rgba(99, 102, 241, 0.1); color: #6366f1; }
      &--drive    { background: rgba(16, 185, 129, 0.1); color: #10b981; }
      &--dropbox  { background: rgba(59, 130, 246, 0.1); color: #3b82f6; }
      &--onedrive { background: rgba(59, 130, 246, 0.1); color: #3b82f6; }
      &--box      { background: rgba(245, 158, 11, 0.1); color: #f59e0b; }
    }

    .ksw-info {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }

    .ksw-name {
      font-size: 13px;
      font-weight: 500;
      color: var(--color-text-primary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .ksw-label {
      font-size: 11px;
      color: var(--color-text-muted);
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }

    .ksw-count {
      font-size: 12px;
      font-weight: 600;
      color: var(--color-text-secondary);
      white-space: nowrap;
    }

    .ksw-badge {
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      padding: 2px 8px;
      border-radius: 999px;

      &--connected { background: rgba(16, 185, 129, 0.1); color: #059669; }
    }

    .ksw-arrow {
      font-size: 10px;
      color: var(--color-text-muted);
      opacity: 0.3;
      transition: opacity 0.12s, transform 0.12s;
      flex-shrink: 0;
    }

    .ksw-empty {
      padding: 8px 12px;
      font-size: 12px;
      color: var(--color-text-muted);
      font-style: italic;
    }

    .ksw-cta {
      display: flex;
      align-items: center;
      gap: 7px;
      margin-top: 10px;
      padding: 9px 12px;
      border-radius: 10px;
      border: 1px dashed var(--color-border);
      background: transparent;
      font-size: 12px;
      font-weight: 500;
      color: var(--color-text-secondary);
      text-decoration: none;
      transition: border-color 0.12s, color 0.12s, background 0.12s;

      fa-icon { font-size: 11px; }

      &:hover {
        border-color: var(--color-primary);
        color: var(--color-primary);
        background: color-mix(in srgb, var(--color-primary) 5%, transparent);
      }
    }
  `]
})
export class KnowledgeSourcesWidgetComponent implements OnInit, OnDestroy {
  rows: KnowledgeRow[] = [];
  isLoading = true;

  private destroy$ = new Subject<void>();

  private readonly PROVIDER_ICONS: Record<string, string> = {
    drive: 'cloud',
    dropbox: 'box-archive',
    onedrive: 'cloud',
    box: 'box-open',
  };

  private readonly PROVIDER_LABELS: Record<string, string> = {
    drive: 'Google Drive',
    dropbox: 'Dropbox',
    onedrive: 'OneDrive',
    box: 'Box',
  };

  constructor(
    private knowledgeService: KnowledgeService,
    private router: Router,
  ) {}

  ngOnInit(): void {
    forkJoin({
      stats: this.knowledgeService.getStats().pipe(
        catchError(() => of({ knowledgeDocs: 0, connectorSources: 0 }))
      ),
      connections: this.knowledgeService.listConnections().pipe(
        catchError(() => of([] as KnowledgeConnection[]))
      ),
    })
      .pipe(takeUntil(this.destroy$))
      .subscribe(({ stats, connections }) => {
        this.rows = [
          {
            id: 'manual',
            name: 'Fichiers manuels',
            providerIcon: 'cloud-arrow-up',
            providerLabel: 'Upload manuel',
            count: stats.knowledgeDocs ?? 0,
            isManual: true,
            route: '/knowledge',
          },
          ...connections.map((c) => ({
            id: c.provider,
            name: c.name,
            providerIcon: this.PROVIDER_ICONS[c.provider] ?? 'plug',
            providerLabel: this.PROVIDER_LABELS[c.provider] ?? c.provider,
            count: null,
            isManual: false,
            route: '/knowledge',
          })),
        ];
        this.isLoading = false;
      });
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  navigate(row: KnowledgeRow): void {
    if (row.isManual) {
      this.router.navigate(['/knowledge'], { queryParams: { tab: 'upload' } });
    } else {
      this.router.navigate(['/knowledge']);
    }
  }
}
