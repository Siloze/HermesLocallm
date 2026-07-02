import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import {
  faBolt,
  faClock,
  faChevronDown,
  faChevronUp,
  faEye,
  faExpand,
  faFlask,
  faGlobe,
  faImage,
  faLink,
  faMagicWandSparkles,
  faPlay,
  faPlus,
  faRobot,
  faSpinner,
  faTrash,
  faTriangleExclamation,
  faWindowMaximize,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';
import { FaIconLibrary } from '@fortawesome/angular-fontawesome';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';

import {
  HelpSection,
  PageHelpComponent,
} from '@platform-components/shared/page-help/page-help.component';
import {
  BrowserArtifact,
  BrowserPageState,
  BrowserPreviewState,
  BrowserRuntimeHealth,
  BrowserService,
  BrowserSession,
} from '../services/browser.service';
import { ActivityFeedService } from '@platform-services/activity-feed-service/activity-feed.service';

@Component({
  selector: 'app-browser-studio',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    FontAwesomeModule,
    PageHelpComponent,
  ],
  templateUrl: './browser-studio.component.html',
  styleUrls: ['./browser-studio.component.scss'],
})
export class BrowserStudioComponent implements OnInit, OnDestroy {
  readonly helpSections: HelpSection[] = [
    {
      title: 'A quoi sert cette page ?',
      items: [
        'Lancer des runs browser dédiés au module natif Hermes.',
        'Suivre la page réelle, les captures et la réponse du run sans passer par le chat généraliste.',
        'Conserver un historique par session avec artefacts et contexte de navigation.',
      ],
    },
    {
      title: 'Comment l’utiliser ?',
      items: [
        '1. Créez une session browser ou reprenez une session existante.',
        '2. Donnez un objectif et, si besoin, une URL de départ.',
        '3. Suivez la capture active, la réponse du run et les artefacts produits.',
      ],
    },
  ];

  sessions: BrowserSession[] = [];
  currentSession: BrowserSession | null = null;
  runtime: BrowserRuntimeHealth | null = null;
  pageState: BrowserPageState | null = null;
  previewUrl: string | null = null;
  previewState: BrowserPreviewState = 'idle';
  currentReply = '';
  statusLabel = 'Ready';
  isLoading = false;
  isRunning = false;
  error: string | null = null;
  resultSession: BrowserSession | null = null;
  newSearchMode = true;

  draftTitle = '';
  startUrl = '';
  instruction = '';
  autoPrepare = true;

  private readonly destroy$ = new Subject<void>();
  private readonly activityId = 'browser:active';
  private lastRunningState = false;
  private lastInstructionSnippet = '';

  constructor(
    public readonly browserService: BrowserService,
    library: FaIconLibrary,
    private readonly activityFeedService: ActivityFeedService,
  ) {
    library.addIcons(
      faGlobe,
      faPlay,
      faPlus,
      faTrash,
      faSpinner,
      faTriangleExclamation,
      faLink,
      faRobot,
      faClock,
      faImage,
      faWindowMaximize,
      faMagicWandSparkles,
      faFlask,
      faBolt,
      faChevronDown,
      faChevronUp,
      faExpand,
      faEye,
      faXmark,
    );
  }

  ngOnInit(): void {
    this.browserService.sessions$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.sessions = value;
    });
    this.browserService.currentSession$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.currentSession = value;
      this.startUrl = value?.current_url || value?.start_url || '';
    });
    this.browserService.runtime$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.runtime = value;
    });
    this.browserService.pageState$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.pageState = value;
    });
    this.browserService.previewUrl$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.previewUrl = value;
    });
    this.browserService.previewState$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.previewState = value;
    });
    this.browserService.currentReply$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.currentReply = value;
    });
    this.browserService.statusLabel$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.statusLabel = value;
    });
    this.browserService.isLoading$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.isLoading = value;
    });
    this.browserService.isRunning$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.isRunning = value;
      this.handleRunningStateChange(value);
    });
    this.browserService.error$.pipe(takeUntil(this.destroy$)).subscribe((value) => {
      this.error = value;
    });

    this.browserService.loadStatus();
    this.browserService.loadSessions(false);
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  createSession(): void {
    this.browserService.createSession(this.draftTitle, this.startUrl);
    this.draftTitle = '';
    this.instruction = '';
    this.startUrl = '';
    this.newSearchMode = false;
  }

  selectSession(session: BrowserSession): void {
    this.draftTitle = session.title || '';
    this.startUrl = session.current_url || session.start_url || '';
    this.instruction = session.last_instruction || '';
    this.resultSession = null;
    this.newSearchMode = false;
    this.browserService.selectSession(session.id);
  }

  newSearch(): void {
    this.resultSession = null;
    this.newSearchMode = true;
    this.draftTitle = '';
    this.startUrl = '';
    this.instruction = '';
  }

  openResult(session: BrowserSession, event?: MouseEvent): void {
    event?.stopPropagation();
    this.resultSession = session;
    this.newSearchMode = false;
    if (this.currentSession?.id !== session.id) {
      this.browserService.selectSession(session.id);
    }
  }

  closeResult(): void {
    this.resultSession = null;
  }

  resultReply(): string {
    if (!this.resultSession) { return ''; }
    if (this.currentSession?.id === this.resultSession.id && this.currentReply) {
      return this.currentReply;
    }
    return this.resultSession.last_reply || '';
  }

  resultArtifact(): BrowserArtifact | null {
    if (!this.resultSession) { return null; }
    const artifacts = (
      this.currentSession?.id === this.resultSession.id
        ? this.pageState?.artifacts
        : null
    ) ?? this.resultSession.artifacts ?? [];
    const visuals = artifacts.filter((a) => /\.(png|jpg|jpeg|webp)$/i.test(a.name));
    return visuals.length ? visuals[visuals.length - 1] ?? null : null;
  }

  deleteSession(session: BrowserSession, event: MouseEvent): void {
    event.stopPropagation();
    this.browserService.deleteSession(session.id);
  }

  runInstruction(): void {
    const prompt = this.instruction.trim();
    if (!prompt) {
      return;
    }
    this.lastInstructionSnippet = this.snippet(prompt);
    this.activityFeedService.upsert({
      id: this.activityId,
      module: 'browser',
      kind: 'browser_run',
      sourceRef: this.currentSession?.id || 'new',
      icon: 'globe',
      title: this.draftTitle || this.currentSession?.title || 'Navigation browser en cours',
      detail: this.lastInstructionSnippet,
      status: 'running',
      route: '/browser',
    });
    if (this.newSearchMode || !this.currentSession) {
      this.browserService.createSession(
        this.draftTitle || this.snippet(prompt),
        this.startUrl,
        (session) => {
          this.newSearchMode = false;
          this.resultSession = null;
          this.browserService.runInstruction(
            prompt,
            this.startUrl,
            this.autoPrepare,
            session,
          );
        },
      );
      this.draftTitle = '';
      return;
    }
    this.resultSession = null;
    this.browserService.runInstruction(
      prompt,
      this.startUrl,
      this.autoPrepare,
    );
  }

  prepareRuntime(): void {
    this.browserService.prepareRuntime();
  }

  previewArtifact(): BrowserArtifact | null {
    const artifacts = this.pageState?.artifacts || this.currentSession?.artifacts || [];
    const visuals = artifacts.filter((artifact) => /\.(png|jpg|jpeg|webp)$/i.test(artifact.name));
    return visuals.length ? visuals[visuals.length - 1] ?? null : null;
  }

  composerSummary(session: BrowserSession): string {
    const source = this.instruction.trim() || session.last_instruction || '';
    const compact = source.trim();
    if (!compact) {
      return 'Configurez une URL et un objectif, puis lancez un run.';
    }
    return compact.length > 110 ? `${compact.slice(0, 107)}...` : compact;
  }

  artifactCount(session: BrowserSession): number {
    return (this.pageState?.artifacts || session.artifacts || []).length;
  }

  visualArtifactCount(session: BrowserSession): number {
    return (session.artifacts || []).filter((artifact) => /\.(png|jpg|jpeg|webp|gif)$/i.test(artifact.name)).length;
  }

  displayPageTitle(session: BrowserSession): string {
    return this.pageState?.page_title || session.page_title || session.title || 'Aperçu';
  }

  displayPageUrl(session: BrowserSession): string {
    return this.pageState?.current_url || session.current_url || session.start_url || 'Aucune URL active';
  }

  currentDisplayUrl(): string {
    if (!this.currentSession) {
      return this.startUrl || 'Aucune URL active';
    }
    return this.displayPageUrl(this.currentSession);
  }

  onPreviewLoaded(): void {
    this.previewState = 'ready';
  }

  onPreviewError(): void {
    this.previewState = 'error';
  }

  trackSession(_index: number, session: BrowserSession): string {
    return session.id;
  }

  shouldShowComposer(): boolean {
    return this.newSearchMode || (!this.currentSession && !this.resultSession && !this.isRunning);
  }

  activeVisualArtifact(): BrowserArtifact | null {
    return this.previewArtifact() || (this.currentSession ? this.resultArtifactForSession(this.currentSession) : null);
  }

  statusText(session: BrowserSession): string {
    switch (session.status) {
      case 'running':
        return 'En cours';
      case 'completed':
        return 'Terminé';
      case 'error':
        return 'Erreur';
      default:
        return 'Prêt';
    }
  }

  formatRelative(value: string | null | undefined): string {
    if (!value) {
      return 'maintenant';
    }
    const date = new Date(value);
    const diffMs = Date.now() - date.getTime();
    if (Number.isNaN(diffMs)) {
      return value;
    }
    const diffMinutes = Math.floor(diffMs / 60000);
    if (diffMinutes <= 0) {
      return 'à l’instant';
    }
    if (diffMinutes < 60) {
      return `il y a ${diffMinutes} min`;
    }
    const diffHours = Math.floor(diffMinutes / 60);
    if (diffHours < 24) {
      return `il y a ${diffHours} h`;
    }
    return `il y a ${Math.floor(diffHours / 24)} j`;
  }

  private handleRunningStateChange(isRunning: boolean): void {
    if (isRunning) {
      this.lastRunningState = true;
      this.activityFeedService.update(this.activityId, {
        status: 'running',
        detail: this.lastInstructionSnippet || this.statusLabel || 'Run navigateur en cours',
      });
      return;
    }

    if (!this.lastRunningState) {
      return;
    }

    if (this.error) {
      this.activityFeedService.fail(this.activityId, this.error);
    } else {
      this.activityFeedService.complete(
        this.activityId,
        this.currentReply?.trim() ? this.snippet(this.currentReply) : 'Run navigateur terminé',
      );
    }
    this.lastRunningState = false;
  }

  private snippet(value: string): string {
    const compact = value.replace(/\s+/g, ' ').trim();
    if (compact.length <= 90) {
      return compact;
    }
    return `${compact.slice(0, 87)}...`;
  }

  private resultArtifactForSession(session: BrowserSession): BrowserArtifact | null {
    const artifacts = (
      this.currentSession?.id === session.id
        ? this.pageState?.artifacts
        : null
    ) ?? session.artifacts ?? [];
    const visuals = artifacts.filter((a) => /\.(png|jpg|jpeg|webp)$/i.test(a.name));
    return visuals.length ? visuals[visuals.length - 1] ?? null : null;
  }
}
