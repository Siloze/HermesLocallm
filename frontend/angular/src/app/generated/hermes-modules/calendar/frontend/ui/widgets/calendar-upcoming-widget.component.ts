import { Component, OnInit, OnDestroy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { RouterModule } from '@angular/router';
import { Subject } from 'rxjs';
import { takeUntil, finalize } from 'rxjs/operators';

import { CalendarService, CalendarEvent } from '../services/calendar.service';

@Component({
  selector: 'app-calendar-upcoming-widget',
  standalone: true,
  imports: [CommonModule, FontAwesomeModule, RouterModule],
  template: `
    <div class="cal-widget">
      <div class="cal-widget-header">
        <div class="cal-widget-title">
          <fa-icon [icon]="['fas', 'calendar-days']"></fa-icon>
          <span>Événements à venir</span>
        </div>
        <a routerLink="/calendar" class="cal-widget-link">Voir tout</a>
      </div>

      <div class="cal-widget-loading" *ngIf="isLoading">
        <fa-icon [icon]="['fas', 'circle-notch']" animation="spin"></fa-icon>
      </div>

      <div class="cal-widget-not-connected" *ngIf="!isLoading && !isConnected">
        <fa-icon [icon]="['fas', 'calendar-xmark']"></fa-icon>
        <span>Calendrier non connecté</span>
        <a routerLink="/calendar" class="cal-widget-link">Configurer</a>
      </div>

      <div class="cal-widget-empty" *ngIf="!isLoading && isConnected && events.length === 0">
        <p>Aucun événement cette semaine</p>
      </div>

      <div class="cal-widget-list" *ngIf="!isLoading && isConnected && events.length > 0">
        <div class="cal-widget-item" *ngFor="let ev of events.slice(0, 5)">
          <div class="cal-widget-item-dot"></div>
          <div class="cal-widget-item-body">
            <div class="cal-widget-item-title">{{ ev.title }}</div>
            <div class="cal-widget-item-time">
              {{ formatDateTime(ev) }}
              <span *ngIf="ev.location"> · {{ ev.location }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  `,
  styles: [`
    .cal-widget { display: flex; flex-direction: column; gap: 12px; }
    .cal-widget-header { display: flex; align-items: center; justify-content: space-between; }
    .cal-widget-title {
      display: flex; align-items: center; gap: 8px;
      font-size: 0.9rem; font-weight: 600;
      fa-icon { color: var(--color-primary); }
    }
    .cal-widget-link {
      font-size: 0.8rem; color: var(--color-primary); text-decoration: none;
      &:hover { text-decoration: underline; }
    }
    .cal-widget-loading, .cal-widget-not-connected, .cal-widget-empty {
      display: flex; align-items: center; gap: 8px; justify-content: center;
      color: var(--color-text-muted); font-size: 0.85rem; padding: 12px 0;
    }
    .cal-widget-list { display: flex; flex-direction: column; gap: 8px; }
    .cal-widget-item {
      display: flex; align-items: flex-start; gap: 10px;
      padding: 8px 10px;
      background: var(--color-background-soft);
      border-radius: 8px;
    }
    .cal-widget-item-dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: var(--color-primary);
      margin-top: 4px; flex-shrink: 0;
    }
    .cal-widget-item-title {
      font-size: 0.875rem; font-weight: 500;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .cal-widget-item-time {
      font-size: 0.77rem; color: var(--color-text-muted); margin-top: 2px;
    }
    .cal-widget-item-body { min-width: 0; flex: 1; }
  `],
})
export class CalendarUpcomingWidgetComponent implements OnInit, OnDestroy {
  private destroy$ = new Subject<void>();
  events: CalendarEvent[] = [];
  isConnected = false;
  isLoading = false;

  constructor(private calService: CalendarService) {}

  ngOnInit(): void {
    this.calService.status$.pipe(takeUntil(this.destroy$)).subscribe(s => {
      this.isConnected = s.connected;
      if (s.connected) {
        this.loadUpcomingEvents();
      } else {
        this.events = [];
        this.isLoading = false;
      }
    });
    this.isLoading = true;
    this.calService.loadStatus().pipe(
      takeUntil(this.destroy$),
      finalize(() => {
        if (!this.isConnected) {
          this.isLoading = false;
        }
      }),
    ).subscribe();
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  loadUpcomingEvents(): void {
    const today = new Date();
    const end   = new Date(today); end.setDate(end.getDate() + 7);
    this.isLoading = true;
    this.calService.loadEvents(
      today.toISOString().slice(0, 10),
      end.toISOString().slice(0, 10),
    ).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isLoading = false),
    ).subscribe(evs => this.events = evs);
  }

  formatDateTime(ev: CalendarEvent): string {
    if (ev.allDay) return 'Toute la journée · ' + new Date(ev.start).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
    try {
      const d = new Date(ev.start);
      return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) + ' ' +
             d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    } catch { return ev.start; }
  }
}
