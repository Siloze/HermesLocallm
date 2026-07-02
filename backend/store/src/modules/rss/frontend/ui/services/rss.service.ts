import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

import { BrowserTransportService } from '@platform-core/services/browser-transport.service';

export interface RssFeed {
  id: string;
  name: string;
  url: string;
  category: string;
  description: string;
  triage_prompt: string;
  alert_prompt: string;
  schedule_type: 'interval' | 'cron';
  interval: string | null;
  cron_expression: string | null;
  timezone: string;
  include_summary: boolean;
  max_items: number;
  enabled: boolean;
  state: string;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string;
  last_summary: string | null;
  article_count: number;
  latest_article_count: number;
  latest_headline: string | null;
  active_alert_count: number;
  has_alert_rule: boolean;
  created_at: string;
  updated_at: string;
}

export interface RssArticle {
  id: string;
  feed_id: string;
  feed_name?: string | null;
  feed_category?: string | null;
  run_id: string;
  title: string;
  url: string | null;
  summary: string | null;
  content?: string | null;
  content_source?: string | null;
  keywords?: string[];
  reading_time_minutes?: number;
  editorial_score?: number | null;
  editorial_reason?: string | null;
  captured_at: string;
  source: 'manual' | 'schedule';
}

export interface RssArticleDetail extends RssArticle {
  content: string;
  keywords: string[];
  reading_time_minutes: number;
}

export interface RssRun {
  id: string;
  feed_id: string;
  source: 'manual' | 'schedule';
  status: string;
  summary: string;
  raw_output: string;
  article_count: number;
  started_at: string;
  finished_at: string;
  error: string | null;
}

export interface RssFeedDetail extends RssFeed {
  runs: RssRun[];
  articles: RssArticle[];
  preview: Array<{ title: string; url: string | null; summary: string | null }>;
  alerts: RssAlert[];
}

export interface RssFeedDraft {
  name: string;
  url: string;
  category: string;
  description: string;
  triage_prompt: string;
  alert_prompt: string;
  schedule_type: 'interval' | 'cron';
  interval: string;
  cron_expression: string;
  timezone: string;
  include_summary: boolean;
  max_items: number;
  enabled: boolean;
}

export interface RssBriefing {
  mode: string;
  text: string;
  trends: string[];
  focus: string[];
}

export interface RssArticleActionResult {
  type: 'summary' | 'quotes' | 'thread' | 'translation' | 'impact' | string;
  text?: string;
  keywords?: string[];
  quotes?: string[];
  posts?: string[];
}

export interface RssAlert {
  id: string;
  feed_id: string;
  article_id: string;
  article_key: string;
  article_title: string;
  article_url: string;
  reason: string;
  score: number;
  severity: 'low' | 'medium' | 'high';
  created_at: string;
  updated_at: string;
  state: 'new' | 'seen' | 'opened' | 'archived';
}

const BASE = '/platform/backend/m/rss';

@Injectable({ providedIn: 'root' })
export class RssService {
  private static readonly CURRENT_FEED_STORAGE_KEY = 'openclaw_rss_current_feed_id';
  private static readonly POLL_MS = 15000;

  private readonly _feeds = new BehaviorSubject<RssFeed[]>([]);
  private readonly _currentFeed = new BehaviorSubject<RssFeedDetail | null>(null);
  private readonly _articles = new BehaviorSubject<RssArticle[]>([]);
  private readonly _status = new BehaviorSubject<{ feed_count: number; active_feed_count: number; article_count: number } | null>(null);
  private readonly _alerts = new BehaviorSubject<RssAlert[]>([]);
  private readonly _loading = new BehaviorSubject(false);
  private readonly _refreshing = new BehaviorSubject(false);
  private readonly _error = new BehaviorSubject<string | null>(null);

  readonly feeds$ = this._feeds.asObservable();
  readonly currentFeed$ = this._currentFeed.asObservable();
  readonly articles$ = this._articles.asObservable();
  readonly status$ = this._status.asObservable();
  readonly alerts$ = this._alerts.asObservable();
  readonly loading$ = this._loading.asObservable();
  readonly refreshing$ = this._refreshing.asObservable();
  readonly error$ = this._error.asObservable();

  private pollHandle: number | null = null;

  constructor(private readonly transport: BrowserTransportService) {}

  defaultDraft(): RssFeedDraft {
    return {
      name: '',
      url: '',
      category: 'Veille',
      description: '',
      triage_prompt: '',
      alert_prompt: '',
      schedule_type: 'interval',
      interval: '30m',
      cron_expression: '*/30 * * * *',
      timezone: 'UTC',
      include_summary: true,
      max_items: 8,
      enabled: true,
    };
  }

  startPolling(): void {
    if (this.pollHandle !== null) {
      return;
    }
    this.pollHandle = window.setInterval(() => {
      const currentId = this._currentFeed.getValue()?.id || this.readCurrentFeedId();
      this.loadAll(currentId || undefined, false);
    }, RssService.POLL_MS);
  }

  stopPolling(): void {
    if (this.pollHandle !== null) {
      window.clearInterval(this.pollHandle);
      this.pollHandle = null;
    }
  }

  loadAll(selectFeedId?: string, withSpinner = true): void {
    if (withSpinner) {
      this._loading.next(true);
    }
    this.transport.get<{ feed_count: number; active_feed_count: number; article_count: number; active_alert_count?: number }>(`${BASE}/status`).subscribe({
      next: (status) => {
        this._status.next(status);
        this._error.next(null);
      },
    });
    this.transport.get<{ feeds: RssFeed[] }>(`${BASE}/feeds`).subscribe({
      next: (res) => {
        this._error.next(null);
        const feeds = res.feeds || [];
        this._feeds.next(feeds);
        const targetId = selectFeedId || this._currentFeed.getValue()?.id || this.readCurrentFeedId();
        if (targetId) {
          const existing = feeds.find(feed => feed.id === targetId);
          if (existing) {
            this.loadFeed(existing.id, false);
          } else {
            this._currentFeed.next(null);
            this.clearCurrentFeedId();
          }
        }
        if (!targetId && withSpinner) {
          this._loading.next(false);
        }
      },
      error: (err) => {
        this._error.next(err?.error?.detail || 'Impossible de charger les flux RSS.');
        this._loading.next(false);
      },
    });
    this.transport.get<{ articles: RssArticle[] }>(`${BASE}/articles`, {
      query: { limit: 120 },
      suppressGlobalError: true,
    }).subscribe({
      next: (res) => {
        this._articles.next(res.articles || []);
        this._error.next(null);
      },
    });
    this.transport.get<{ alerts: RssAlert[] }>(`${BASE}/alerts`, {
      suppressGlobalError: true,
    }).subscribe({
      next: (res) => {
        this._alerts.next(res.alerts || []);
        this._error.next(null);
      },
    });
  }

  loadFeed(feedId: string, withSpinner = true): void {
    if (withSpinner) {
      this._refreshing.next(true);
    }
    this.transport.get<RssFeedDetail>(`${BASE}/feeds/${feedId}`).subscribe({
      next: (feed) => {
        this._error.next(null);
        this._currentFeed.next(feed);
        this.persistCurrentFeedId(feed.id);
        this._loading.next(false);
        this._refreshing.next(false);
      },
      error: (err) => {
        this._error.next(err?.error?.detail || 'Impossible de charger ce flux.');
        this._loading.next(false);
        this._refreshing.next(false);
      },
    });
  }

  createFeed(draft: RssFeedDraft, onDone?: (feed: RssFeedDetail) => void): void {
    this._refreshing.next(true);
    this.transport.post<RssFeedDetail>(`${BASE}/feeds`, draft).subscribe({
      next: (feed) => {
        this._error.next(null);
        this._currentFeed.next(feed);
        this.persistCurrentFeedId(feed.id);
        this.loadAll(feed.id, false);
        this._refreshing.next(false);
        onDone?.(feed);
      },
      error: (err) => {
        this._error.next(err?.error?.detail || 'Impossible de créer le flux.');
        this._refreshing.next(false);
      },
    });
  }

  updateFeed(feedId: string, draft: Partial<RssFeedDraft>, onDone?: (feed: RssFeedDetail) => void): void {
    this._refreshing.next(true);
    this.transport.patch<RssFeedDetail>(`${BASE}/feeds/${feedId}`, draft).subscribe({
      next: (feed) => {
        this._error.next(null);
        this._currentFeed.next(feed);
        this.loadAll(feed.id, false);
        this._refreshing.next(false);
        onDone?.(feed);
      },
      error: (err) => {
        this._error.next(err?.error?.detail || 'Impossible de mettre à jour le flux.');
        this._refreshing.next(false);
      },
    });
  }

  deleteFeed(feedId: string, onDone?: () => void): void {
    this._refreshing.next(true);
    this.transport.delete<{ ok: boolean }>(`${BASE}/feeds/${feedId}`).subscribe({
      next: () => {
        if (this._currentFeed.getValue()?.id === feedId) {
          this._currentFeed.next(null);
          this.clearCurrentFeedId();
        }
        this.loadAll(undefined, false);
        this._refreshing.next(false);
        onDone?.();
      },
      error: (err) => {
        this._error.next(err?.error?.detail || 'Impossible de supprimer le flux.');
        this._refreshing.next(false);
      },
    });
  }

  refreshFeed(feedId: string, onDone?: (run: RssRun) => void): void {
    this._refreshing.next(true);
    this.transport.post<RssRun>(`${BASE}/feeds/${feedId}/refresh`, {}).subscribe({
      next: (run) => {
        this._error.next(null);
        this.loadAll(feedId, false);
        this._refreshing.next(false);
        onDone?.(run);
      },
      error: (err) => {
        this._error.next(err?.error?.detail || 'Impossible de lancer un passage manuel.');
        this._refreshing.next(false);
      },
    });
  }

  selectFeed(feedId: string | null): void {
    if (!feedId) {
      this._currentFeed.next(null);
      this.clearCurrentFeedId();
      return;
    }
    this.loadFeed(feedId);
  }

  getBriefing(payload: { mode: string; feed_id?: string | null; category?: string | null; query?: string | null; }) {
    return this.transport.post<RssBriefing>(`${BASE}/briefing`, payload);
  }

  getArticle(articleId: string) {
    return this.transport.get<RssArticleDetail>(`${BASE}/articles/${articleId}`, {
      query: { mark_opened: 'true' },
    });
  }

  getArticleSource(articleId: string) {
    return this.transport.getBlob(`${BASE}/articles/${articleId}/source`, {
      suppressGlobalError: true,
    });
  }

  runArticleAction(articleId: string, action: string) {
    return this.transport.post<RssArticleActionResult>(`${BASE}/articles/${articleId}/action`, { action });
  }

  askArticle(articleId: string, prompt: string) {
    return this.transport.post<{ reply: string }>(`${BASE}/articles/${articleId}/chat`, { prompt });
  }

  listAlerts(feedId?: string | null, state?: string | null) {
    return this.transport.get<{ alerts: RssAlert[]; total: number; active_total: number }>(`${BASE}/alerts`, {
      query: {
        ...(feedId ? { feed_id: feedId } : {}),
        ...(state ? { state } : {}),
      },
      suppressGlobalError: true,
    });
  }

  updateAlertState(alertId: string, state: 'seen' | 'opened' | 'archived') {
    return this.transport.patch<RssAlert>(`${BASE}/alerts/${alertId}`, { state });
  }

  formatRelative(value: string | null | undefined): string {
    if (!value) {
      return 'Jamais';
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return 'Date inconnue';
    }
    const diffMs = date.getTime() - Date.now();
    const diffMinutes = Math.round(diffMs / 60000);
    const absMinutes = Math.abs(diffMinutes);
    if (absMinutes < 1) {
      return 'à l’instant';
    }
    if (absMinutes < 60) {
      return diffMinutes > 0 ? `dans ${absMinutes} min` : `il y a ${absMinutes} min`;
    }
    const absHours = Math.round(absMinutes / 60);
    if (absHours < 24) {
      return diffMinutes > 0 ? `dans ${absHours} h` : `il y a ${absHours} h`;
    }
    const absDays = Math.round(absHours / 24);
    return diffMinutes > 0 ? `dans ${absDays} j` : `il y a ${absDays} j`;
  }

  private persistCurrentFeedId(feedId: string): void {
    localStorage.setItem(RssService.CURRENT_FEED_STORAGE_KEY, feedId);
  }

  private readCurrentFeedId(): string | null {
    return localStorage.getItem(RssService.CURRENT_FEED_STORAGE_KEY);
  }

  private clearCurrentFeedId(): void {
    localStorage.removeItem(RssService.CURRENT_FEED_STORAGE_KEY);
  }
}
