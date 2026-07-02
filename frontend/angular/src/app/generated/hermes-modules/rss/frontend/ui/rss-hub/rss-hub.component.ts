import { CommonModule } from '@angular/common';
import { Component, HostListener, OnDestroy, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { FontAwesomeModule, FaIconLibrary } from '@fortawesome/angular-fontawesome';
import {
  faArrowLeft,
  faArrowUp,
  faCircleNotch,
  faCompass,
  faGear,
  faLink,
  faPenToSquare,
  faPlus,
  faRotate,
  faRss,
  faTrash,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';
import { Subject, takeUntil } from 'rxjs';

import {
  RssArticle,
  RssArticleActionResult,
  RssArticleDetail,
  RssAlert,
  RssBriefing,
  RssFeed,
  RssFeedDetail,
  RssFeedDraft,
  RssService,
} from '../services/rss.service';

type SourceSelection = 'all' | string;
type FeedAction = 'trends' | 'digest' | 'similar' | 'brief';
type ArticleAction = 'citations' | 'thread' | 'translate' | 'impact';

interface SourceChip {
  id: SourceSelection;
  label: string;
  color: string;
  count: number;
}

interface ArticleMessage {
  role: 'user' | 'ai';
  text: string;
}

@Component({
  selector: 'app-rss-hub',
  standalone: true,
  imports: [CommonModule, FormsModule, FontAwesomeModule],
  templateUrl: './rss-hub.component.html',
  styleUrls: ['./rss-hub.component.scss'],
})
export class RssHubComponent implements OnInit, OnDestroy {
  feeds: RssFeed[] = [];
  currentFeed: RssFeedDetail | null = null;
  articles: RssArticle[] = [];
  alerts: RssAlert[] = [];
  selectedArticle: RssArticleDetail | null = null;

  loading = false;
  refreshing = false;
  error: string | null = null;
  feedCount = 0;
  activeFeedCount = 0;
  articleCount = 0;

  formMode: 'create' | 'edit' | null = null;
  draft!: RssFeedDraft;
  advancedFormOpen = false;

  search = '';
  semanticQuery = '';
  activeCategory = 'Tout';
  selectedSource: SourceSelection = 'all';
  mobile = window.innerWidth < 900;
  sourceMenuOpen = false;
  mouseX = 0;
  mouseY = 0;

  digest: RssBriefing | null = null;
  digestLoading = false;

  feedAction: FeedAction | null = null;
  feedActionLoading = false;
  feedActionResult: RssBriefing | null = null;

  articleSummary: RssArticleActionResult | null = null;
  articleSummaryLoading = false;
  articleAction: ArticleAction | null = null;
  articleActionLoading = false;
  articleActionResult: RssArticleActionResult | null = null;
  articleMessages: ArticleMessage[] = [];
  articlePrompt = '';
  articleChatLoading = false;
  articlePdfLoading = false;
  articlePdfFailed = false;
  articlePdfUrl: SafeResourceUrl | null = null;
  articlePdfError = '';
  private articlePdfObjectUrl: string | null = null;
  articleWebLoading = false;
  articleWebFailed = false;
  articleWebUrl: SafeResourceUrl | null = null;
  articleWebError = '';
  private articleWebObjectUrl: string | null = null;
  alertView: 'active' | 'seen' | 'archived' = 'active';

  readonly feedActions: Array<{ id: FeedAction; icon: string; label: string }> = [
    { id: 'trends', icon: '↗', label: 'Tendances du jour' },
    { id: 'digest', icon: '◈', label: 'Digest thématique' },
    { id: 'similar', icon: '⊞', label: 'Articles liés' },
    { id: 'brief', icon: '⊙', label: 'Brief en 1 min' },
  ];

  readonly articleActions: Array<{ id: ArticleAction; icon: string; label: string; description: string }> = [
    { id: 'citations', icon: '❝', label: 'Citations', description: 'Passages clés' },
    { id: 'thread', icon: '⤴', label: 'Thread', description: 'Fil LinkedIn/X' },
    { id: 'translate', icon: '⇄', label: 'Traduire', description: 'Version anglaise' },
    { id: 'impact', icon: '◎', label: 'Impact', description: 'Implications' },
  ];

  private readonly destroy$ = new Subject<void>();
  private deepLinkArticleId: string | null = null;
  private deepLinkFeedId: string | null = null;

  constructor(
    public readonly rssService: RssService,
    private readonly sanitizer: DomSanitizer,
    private readonly route: ActivatedRoute,
    private readonly router: Router,
    library: FaIconLibrary,
  ) {
    library.addIcons(
      faArrowLeft,
      faArrowUp,
      faCircleNotch,
      faCompass,
      faGear,
      faLink,
      faPenToSquare,
      faPlus,
      faRotate,
      faRss,
      faTrash,
      faXmark,
    );
  }

  ngOnInit(): void {
    this.draft = this.rssService.defaultDraft();
    this.rssService.feeds$.pipe(takeUntil(this.destroy$)).subscribe(feeds => {
      this.feeds = feeds;
      if (this.selectedSource !== 'all' && !feeds.some(feed => feed.id === this.selectedSource)) {
        this.selectedSource = 'all';
        this.currentFeed = null;
      }
    });
    this.rssService.currentFeed$.pipe(takeUntil(this.destroy$)).subscribe(feed => {
      this.currentFeed = feed;
      if (feed && this.selectedSource === 'all' && !this.selectedArticle) {
        this.selectedSource = feed.id;
      }
      this.tryConsumeDeepLink();
    });
    this.rssService.articles$.pipe(takeUntil(this.destroy$)).subscribe(articles => {
      this.articles = articles;
      if (!this.digest && articles.length) {
        this.loadDigest();
      }
      this.tryConsumeDeepLink();
    });
    this.rssService.alerts$.pipe(takeUntil(this.destroy$)).subscribe(alerts => {
      this.alerts = alerts;
    });
    this.rssService.loading$.pipe(takeUntil(this.destroy$)).subscribe(value => this.loading = value);
    this.rssService.refreshing$.pipe(takeUntil(this.destroy$)).subscribe(value => this.refreshing = value);
    this.rssService.error$.pipe(takeUntil(this.destroy$)).subscribe(value => this.error = value);
    this.rssService.status$.pipe(takeUntil(this.destroy$)).subscribe(status => {
      this.feedCount = status?.feed_count || 0;
      this.activeFeedCount = status?.active_feed_count || 0;
      this.articleCount = status?.article_count || 0;
    });
    this.route.queryParamMap.pipe(takeUntil(this.destroy$)).subscribe(params => {
      this.deepLinkFeedId = params.get('feedId');
      this.deepLinkArticleId = params.get('articleId');
      this.tryConsumeDeepLink();
    });
    this.rssService.loadAll();
    this.rssService.startPolling();
  }

  ngOnDestroy(): void {
    this.disposeArticlePdf();
    this.destroy$.next();
    this.destroy$.complete();
    this.rssService.stopPolling();
  }

  @HostListener('window:resize')
  onResize(): void {
    this.mobile = window.innerWidth < 900;
    if (!this.mobile) {
      this.sourceMenuOpen = false;
    }
  }

  @HostListener('mousemove', ['$event'])
  onMouseMove(event: MouseEvent): void {
    const el = event.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    this.mouseX = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    this.mouseY = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
  }

  get sourceChips(): SourceChip[] {
    return [
      {
        id: 'all',
        label: 'Toutes',
        color: '#a8521f',
        count: this.articles.length,
      },
      ...this.feeds.map(feed => ({
        id: feed.id,
        label: feed.name,
        color: this.feedColor(feed.id, feed.name),
        count: feed.latest_article_count || feed.article_count || 0,
      })),
    ];
  }

  get categories(): string[] {
    const values = new Set<string>(['Tout']);
    for (const article of this.articles) {
      if (article.feed_category) {
        values.add(article.feed_category);
      }
    }
    return Array.from(values);
  }

  get visibleArticles(): RssArticle[] {
    const text = (this.search || this.semanticQuery).trim().toLowerCase();
    return this.articles.filter(article => {
      if (this.selectedSource !== 'all' && article.feed_id !== this.selectedSource) {
        return false;
      }
      if (this.activeCategory !== 'Tout' && article.feed_category !== this.activeCategory) {
        return false;
      }
      if (!text) {
        return true;
      }
      const haystack = [
        article.title,
        article.summary,
        article.feed_name,
        article.feed_category,
      ].filter(Boolean).join(' ').toLowerCase();
      return haystack.includes(text);
    });
  }

  get previewArticles(): Array<{ title: string; url: string | null; summary: string | null }> {
    if (!this.currentFeed || this.visibleArticles.length) {
      return [];
    }
    return this.currentFeed.preview || [];
  }

  get sourceContextFeed(): RssFeedDetail | null {
    if (this.selectedSource === 'all') {
      return null;
    }
    return this.currentFeed && this.currentFeed.id === this.selectedSource ? this.currentFeed : null;
  }

  get digestTrends(): string[] {
    if (this.feedActionResult?.trends?.length) {
      return this.feedActionResult.trends;
    }
    return this.digest?.trends || [];
  }

  get scopedAlerts(): RssAlert[] {
    if (this.selectedSource === 'all') {
      return this.alerts;
    }
    return this.alerts.filter(alert => alert.feed_id === this.selectedSource);
  }

  get visibleAlerts(): RssAlert[] {
    if (this.alertView === 'active') {
      return this.scopedAlerts.filter(alert => alert.state === 'new');
    }
    if (this.alertView === 'seen') {
      return this.scopedAlerts.filter(alert => alert.state === 'seen' || alert.state === 'opened');
    }
    return this.scopedAlerts.filter(alert => alert.state === 'archived');
  }

  get selectedFeedActiveAlertCount(): number {
    return this.sourceContextFeed?.active_alert_count || 0;
  }

  alertViewCount(view: 'active' | 'seen' | 'archived'): number {
    if (view === 'active') {
      return this.scopedAlerts.filter(alert => alert.state === 'new').length;
    }
    if (view === 'seen') {
      return this.scopedAlerts.filter(alert => alert.state === 'seen' || alert.state === 'opened').length;
    }
    return this.scopedAlerts.filter(alert => alert.state === 'archived').length;
  }

  openCreate(): void {
    this.formMode = 'create';
    this.draft = this.rssService.defaultDraft();
    this.advancedFormOpen = false;
  }

  openEdit(): void {
    if (!this.sourceContextFeed) {
      return;
    }
    const feed = this.sourceContextFeed;
    this.formMode = 'edit';
    this.advancedFormOpen = false;
    this.draft = {
      name: feed.name,
      url: feed.url,
      category: feed.category,
      description: feed.description,
      triage_prompt: feed.triage_prompt,
      alert_prompt: feed.alert_prompt,
      schedule_type: feed.schedule_type,
      interval: feed.interval || '30m',
      cron_expression: feed.cron_expression || '*/30 * * * *',
      timezone: feed.timezone || 'UTC',
      include_summary: feed.include_summary,
      max_items: feed.max_items,
      enabled: feed.enabled,
    };
  }

  cancelForm(): void {
    this.formMode = null;
    this.advancedFormOpen = false;
    this.draft = this.rssService.defaultDraft();
  }

  saveForm(): void {
    if (this.formMode === 'edit' && this.sourceContextFeed) {
      this.rssService.updateFeed(this.sourceContextFeed.id, this.draft, feed => {
        this.formMode = null;
        this.selectedSource = feed.id;
        this.loadDigest();
      });
      return;
    }
    this.rssService.createFeed(this.draft, feed => {
      this.formMode = null;
      this.selectedSource = feed.id;
      this.sourceMenuOpen = false;
      this.loadDigest();
    });
  }

  deleteFeed(): void {
    if (!this.sourceContextFeed) {
      return;
    }
    const target = this.sourceContextFeed.id;
    this.rssService.deleteFeed(target, () => {
      this.selectedSource = 'all';
      this.selectedArticle = null;
      this.loadDigest();
    });
  }

  refreshFeed(): void {
    if (!this.sourceContextFeed) {
      return;
    }
    this.rssService.refreshFeed(this.sourceContextFeed.id, () => {
      this.loadDigest();
    });
  }

  selectSource(sourceId: SourceSelection): void {
    this.selectedArticle = null;
    this.articleMessages = [];
    this.articleAction = null;
    this.articleActionResult = null;
    this.articleSummary = null;
    this.feedAction = null;
    this.feedActionResult = null;
    this.selectedSource = sourceId;
    this.activeCategory = 'Tout';
    if (sourceId === 'all') {
      this.currentFeed = null;
      this.rssService.selectFeed(null);
      this.loadDigest();
    } else {
      this.rssService.selectFeed(sourceId);
      this.loadDigest(sourceId);
    }
    this.sourceMenuOpen = false;
  }

  openArticle(article: RssArticle): void {
    this.disposeArticlePdf();
    this.disposeArticleWeb();
    this.selectedArticle = {
      ...article,
      content: article.content || article.summary || 'Chargement de l’article…',
      keywords: article.keywords || [article.feed_category || 'Veille'].filter(Boolean),
      reading_time_minutes: article.reading_time_minutes || 1,
    };
    this.articleMessages = [];
    this.articlePrompt = '';
    this.articleAction = null;
    this.articleActionResult = null;
    this.articleSummary = null;
    this.articleSummaryLoading = true;
    this.articlePdfLoading = this.isPdfArticle(article);
    this.articlePdfFailed = false;
    this.articlePdfError = '';
    this.articleWebLoading = this.isWebArticle(article);
    this.articleWebFailed = false;
    this.articleWebError = '';
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        feedId: article.feed_id,
        articleId: article.id,
      },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    this.rssService.getArticle(article.id).subscribe({
      next: (detail) => {
        this.selectedArticle = detail;
        void this.loadArticlePdf(detail);
        void this.loadArticleWeb(detail);
        this.loadArticleSummary(detail.id);
      },
      error: () => {
        void this.loadArticlePdf(article);
        void this.loadArticleWeb(article);
        this.loadArticleSummary(article.id);
      },
    });
  }

  markAlertSeen(alert: RssAlert, event?: Event): void {
    event?.stopPropagation();
    this.rssService.updateAlertState(alert.id, 'seen').subscribe({
      next: () => {
        const currentFeedId = this.currentFeed?.id || (this.selectedSource === 'all' ? undefined : this.selectedSource);
        this.rssService.loadAll(currentFeedId || undefined, false);
      },
    });
  }

  archiveAlert(alert: RssAlert, event?: Event): void {
    event?.stopPropagation();
    this.rssService.updateAlertState(alert.id, 'archived').subscribe({
      next: () => {
        const currentFeedId = this.currentFeed?.id || (this.selectedSource === 'all' ? undefined : this.selectedSource);
        this.rssService.loadAll(currentFeedId || undefined, false);
      },
    });
  }

  closeArticle(): void {
    this.disposeArticlePdf();
    this.disposeArticleWeb();
    this.selectedArticle = null;
    this.articleAction = null;
    this.articleActionResult = null;
    this.articleSummary = null;
    this.articleSummaryLoading = false;
    this.articleMessages = [];
    this.articlePrompt = '';
    if (this.deepLinkArticleId || this.deepLinkFeedId || this.route.snapshot.queryParamMap.get('articleId')) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { articleId: null, alertId: null, feedId: this.selectedSource === 'all' ? null : this.selectedSource },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  loadDigest(feedId?: string): void {
    this.digestLoading = true;
    this.rssService.getBriefing({ mode: 'digest', feed_id: feedId || (this.selectedSource === 'all' ? null : this.selectedSource) }).subscribe({
      next: (briefing) => {
        this.digest = briefing;
        this.digestLoading = false;
      },
      error: () => {
        this.digestLoading = false;
      },
    });
  }

  private tryConsumeDeepLink(): void {
    if (!this.deepLinkArticleId) {
      return;
    }
    const targetFeedId = this.deepLinkFeedId;
    if (targetFeedId && this.selectedSource !== targetFeedId) {
      this.selectedSource = targetFeedId;
      this.rssService.selectFeed(targetFeedId);
    }
    const article = this.articles.find(item => item.id === this.deepLinkArticleId);
    const articleId = this.deepLinkArticleId;
    if (!article) {
      this.deepLinkArticleId = null;
      this.deepLinkFeedId = null;
      this.rssService.getArticle(articleId).subscribe({
        next: (detail) => {
          this.openArticle(detail);
        },
      });
      return;
    }
    this.deepLinkArticleId = null;
    this.deepLinkFeedId = null;
    this.openArticle(article);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { articleId, feedId: targetFeedId || article.feed_id },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  runFeedAction(action: FeedAction): void {
    if (this.feedAction === action && this.feedActionResult) {
      this.feedAction = null;
      this.feedActionResult = null;
      return;
    }
    this.feedAction = action;
    this.feedActionLoading = true;
    this.feedActionResult = null;
    this.rssService.getBriefing({
      mode: action,
      feed_id: this.selectedSource === 'all' ? null : this.selectedSource,
      category: this.activeCategory === 'Tout' ? null : this.activeCategory,
      query: this.semanticQuery || this.search || null,
    }).subscribe({
      next: (result) => {
        this.feedActionResult = result;
        this.feedActionLoading = false;
      },
      error: () => {
        this.feedActionLoading = false;
      },
    });
  }

  applyTrend(trend: string): void {
    this.semanticQuery = trend;
  }

  applySemanticSearch(): void {
    this.search = '';
    if (this.semanticQuery.trim()) {
      this.runFeedAction('digest');
    }
  }

  loadArticleSummary(articleId: string): void {
    this.articleSummaryLoading = true;
    this.rssService.runArticleAction(articleId, 'summary').subscribe({
      next: (result) => {
        this.articleSummary = result;
        this.articleSummaryLoading = false;
      },
      error: () => {
        this.articleSummaryLoading = false;
      },
    });
  }

  runArticleAction(action: ArticleAction): void {
    if (!this.selectedArticle) {
      return;
    }
    if (this.articleAction === action && this.articleActionResult) {
      this.articleAction = null;
      this.articleActionResult = null;
      return;
    }
    this.articleAction = action;
    this.articleActionLoading = true;
    this.articleActionResult = null;
    this.rssService.runArticleAction(this.selectedArticle.id, action).subscribe({
      next: (result) => {
        this.articleActionResult = result;
        this.articleActionLoading = false;
      },
      error: () => {
        this.articleActionLoading = false;
      },
    });
  }

  sendArticlePrompt(prompt?: string): void {
    if (!this.selectedArticle) {
      return;
    }
    const text = (prompt ?? this.articlePrompt).trim();
    if (!text || this.articleChatLoading) {
      return;
    }
    this.articleMessages = [...this.articleMessages, { role: 'user', text }];
    this.articlePrompt = '';
    this.articleChatLoading = true;
    this.rssService.askArticle(this.selectedArticle.id, text).subscribe({
      next: (result) => {
        this.articleMessages = [...this.articleMessages, { role: 'ai', text: result.reply }];
        this.articleChatLoading = false;
      },
      error: () => {
        this.articleMessages = [...this.articleMessages, { role: 'ai', text: 'Je n’ai pas réussi à répondre proprement sur cet article.' }];
        this.articleChatLoading = false;
      },
    });
  }

  handleArticlePromptKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey) {
      return;
    }
    event.preventDefault();
    this.sendArticlePrompt();
  }

  toggleSourceMenu(): void {
    this.sourceMenuOpen = !this.sourceMenuOpen;
  }

  statusLabel(status: string | null | undefined): string {
    const value = String(status || '').toLowerCase();
    const labels: Record<string, string> = {
      completed: 'Passage terminé',
      silent: 'Aucune nouveauté',
      failed: 'Passage en erreur',
      scheduled: 'Programmé',
      paused: 'En pause',
      idle: 'En attente',
    };
    return labels[value] || (status || 'État inconnu');
  }

  feedColor(feedId: string, seed?: string): string {
    const palette = ['#c0392b', '#1a6b96', '#d4520a', '#6d28d9', '#0f766e', '#1e50a2', '#b45309'];
    const key = `${feedId}:${seed || ''}`;
    let hash = 0;
    for (let index = 0; index < key.length; index += 1) {
      hash = ((hash << 5) - hash) + key.charCodeAt(index);
      hash |= 0;
    }
    return palette[Math.abs(hash) % palette.length];
  }

  renderHtml(text: string | null | undefined): string {
    return String(text || '')
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/\n\n/g, '<br><br>')
      .replace(/\n/g, '<br>');
  }

  renderArticleContent(text: string | null | undefined): string {
    const blocks = String(text || '')
      .split(/\n{2,}/)
      .map(block => block.trim())
      .filter(Boolean);
    return blocks.map(block => {
      if (block.startsWith('- ')) {
        const items = block
          .split('\n')
          .map(line => line.trim())
          .filter(Boolean)
          .map(line => `<li>${this.escapeHtml(line.replace(/^- /, ''))}</li>`)
          .join('');
        return `<ul>${items}</ul>`;
      }
      return `<p>${this.escapeHtml(block).replace(/\n/g, '<br>')}</p>`;
    }).join('');
  }

  articleSourceColor(article: RssArticle | RssArticleDetail): string {
    return this.feedColor(article.feed_id, article.feed_name || article.feed_category || article.title);
  }

  isPdfArticle(article: RssArticle | RssArticleDetail | null | undefined): boolean {
    const url = String(article?.url || '').trim().toLowerCase();
    return url.endsWith('.pdf') || String(article?.content_source || '').trim().toLowerCase() === 'pdf';
  }

  isWebArticle(article: RssArticle | RssArticleDetail | null | undefined): boolean {
    if (!article || this.isPdfArticle(article)) {
      return false;
    }
    return !!String(article.url || '').trim();
  }

  private async loadArticlePdf(article: RssArticle | RssArticleDetail): Promise<void> {
    this.disposeArticlePdf();
    if (!this.isPdfArticle(article)) {
      return;
    }
    this.articlePdfLoading = true;
    this.rssService.getArticleSource(article.id).subscribe({
      next: (blob) => {
        this.clearArticlePdfObjectUrl();
        const objectUrl = URL.createObjectURL(blob);
        this.articlePdfObjectUrl = objectUrl;
        this.articlePdfUrl = this.sanitizer.bypassSecurityTrustResourceUrl(objectUrl);
      },
      error: () => {
        this.articlePdfLoading = false;
        this.articlePdfFailed = true;
        this.articlePdfError = 'Le PDF n’a pas pu être chargé depuis la source.';
      },
    });
  }

  private async loadArticleWeb(article: RssArticle | RssArticleDetail): Promise<void> {
    this.disposeArticleWeb();
    if (!this.isWebArticle(article)) {
      return;
    }
    this.articleWebLoading = true;
    this.rssService.getArticleSource(article.id).subscribe({
      next: (blob) => {
        this.clearArticleWebObjectUrl();
        const objectUrl = URL.createObjectURL(blob);
        this.articleWebObjectUrl = objectUrl;
        this.articleWebUrl = this.sanitizer.bypassSecurityTrustResourceUrl(objectUrl);
      },
      error: () => {
        this.articleWebLoading = false;
        this.articleWebFailed = true;
        this.articleWebError = 'La page source n’a pas pu être chargée dans le reader.';
      },
    });
  }

  onArticlePdfFrameLoad(): void {
    this.articlePdfLoading = false;
    this.articlePdfFailed = false;
  }

  onArticlePdfFrameError(): void {
    this.articlePdfLoading = false;
    this.articlePdfFailed = true;
    this.articlePdfError = 'Le PDF a été téléchargé mais le lecteur du navigateur n’a pas réussi à l’afficher.';
  }

  onArticleWebFrameLoad(): void {
    this.articleWebLoading = false;
    this.articleWebFailed = false;
  }

  onArticleWebFrameError(): void {
    this.articleWebLoading = false;
    this.articleWebFailed = true;
    this.articleWebError = 'La page a été récupérée mais le reader embarqué n’a pas réussi à l’afficher.';
  }

  private disposeArticlePdf(): void {
    this.articlePdfLoading = false;
    this.articlePdfFailed = false;
    this.articlePdfError = '';
    this.articlePdfUrl = null;
    this.clearArticlePdfObjectUrl();
  }

  private disposeArticleWeb(): void {
    this.articleWebLoading = false;
    this.articleWebFailed = false;
    this.articleWebError = '';
    this.articleWebUrl = null;
    this.clearArticleWebObjectUrl();
  }

  private clearArticlePdfObjectUrl(): void {
    if (!this.articlePdfObjectUrl) {
      return;
    }
    URL.revokeObjectURL(this.articlePdfObjectUrl);
    this.articlePdfObjectUrl = null;
  }

  private clearArticleWebObjectUrl(): void {
    if (!this.articleWebObjectUrl) {
      return;
    }
    URL.revokeObjectURL(this.articleWebObjectUrl);
    this.articleWebObjectUrl = null;
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  trackFeed(_: number, feed: RssFeed): string {
    return feed.id;
  }

  trackSource(_: number, source: SourceChip): string {
    return String(source.id);
  }

  trackArticle(_: number, article: RssArticle): string {
    return article.id;
  }

  feedActionLabel(actionId: FeedAction | null): string {
    return this.feedActions.find(action => action.id === actionId)?.label || '';
  }

  articleActionLabel(actionId: ArticleAction | null): string {
    return this.articleActions.find(action => action.id === actionId)?.label || '';
  }
}
