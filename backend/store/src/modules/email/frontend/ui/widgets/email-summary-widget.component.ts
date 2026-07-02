import { Component, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { marked } from 'marked';

import { EmailService, EmailSummary, DailyDigest, DigestAction, DigestPriority, DigestItem } from '../services/email.service';

@Component({
  selector: 'app-email-summary-widget',
  standalone: true,
  imports: [CommonModule, RouterModule, FontAwesomeModule],
  templateUrl: './email-summary-widget.component.html',
  styleUrls: ['./email-summary-widget.component.scss']
})
export class EmailSummaryWidgetComponent implements OnInit, OnDestroy {
  emailSummary: EmailSummary | null = null;
  digestView: DailyDigest | null = null;
  isLoading = false;
  isConnected = false;
  private initDone = false;

  private destroy$ = new Subject<void>();

  constructor(
    private emailService: EmailService,
    private sanitizer: DomSanitizer
  ) {}

  ngOnInit(): void {
    this.emailService.isConnected$
      .pipe(takeUntil(this.destroy$))
      .subscribe(connected => {
        this.isConnected = connected;
        // If connection check completed and not connected, stop loading
        if (!connected && this.initDone) {
          this.isLoading = false;
        }
      });

    this.emailService.dailySummary$
      .pipe(takeUntil(this.destroy$))
      .subscribe(summary => {
        this.emailSummary = summary;
        this.digestView = summary ? this.normalizeDigest(summary.aiDigest) : null;
        if (summary) {
          this.isLoading = false;
        }
      });

    // Trigger init (checks connection + loads digest with caching)
    this.isLoading = true;
    this.emailService.checkConnection().subscribe({
      next: (status) => {
        this.initDone = true;
        if (status.connected) {
          this.emailService.getDailySummary().subscribe({
            next: () => this.isLoading = false,
            error: () => this.isLoading = false
          });
        } else {
          this.isLoading = false;
        }
      },
      error: () => {
        this.initDone = true;
        this.isLoading = false;
      }
    });
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  renderMarkdown(text: string): SafeHtml {
    if (!text) return '';
    const html = marked.parse(text) as string;
    return this.sanitizer.bypassSecurityTrustHtml(html);
  }

  private normalizeDigest(raw: EmailSummary['aiDigest']): DailyDigest {
    if (!raw) {
      return {
        overview: '',
        priorities: { urgent: [], important: [], normal: [] },
        recommendedActions: [],
        keyTopics: []
      };
    }
    if (typeof raw === 'string') {
      return {
        overview: raw,
        priorities: { urgent: [], important: [], normal: [] },
        recommendedActions: [],
        keyTopics: []
      };
    }
    const priorities = raw.priorities || { urgent: [], important: [], normal: [] };
    return {
      overview: raw.overview || (raw as any).summary || '',
      priorities: {
        urgent: Array.isArray(priorities.urgent) ? priorities.urgent : [],
        important: Array.isArray(priorities.important) ? priorities.important : [],
        normal: Array.isArray(priorities.normal) ? priorities.normal : []
      },
      recommendedActions: Array.isArray(raw.recommendedActions) ? raw.recommendedActions : [],
      keyTopics: Array.isArray(raw.keyTopics) ? raw.keyTopics : []
    };
  }

  getPriorityClass(priority?: DigestPriority): string {
    if (!priority) return 'normal';
    return priority;
  }

  trackByDigestAction(_index: number, item: DigestAction): string {
    return `${item.action}-${item.priority ?? ''}-${item.due ?? ''}`;
  }

  trackByDigestItem(_index: number, item: DigestItem): string {
    return `${item.title}-${item.sender ?? ''}-${item.due ?? ''}`;
  }

  get digestLoading(): boolean {
    return this.isLoading || this.emailService.isDigestLoading;
  }

  refreshDigest(): void {
    if (this.isLoading) return;
    this.isLoading = true;
    this.emailService.getDailySummary(true).subscribe({
      next: () => this.isLoading = false,
      error: () => this.isLoading = false
    });
  }
}
