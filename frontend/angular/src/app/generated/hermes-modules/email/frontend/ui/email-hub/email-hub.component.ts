import { Component, OnInit, OnDestroy, HostListener } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { Subject, Subscription } from 'rxjs';
import { finalize, takeUntil, timeout } from 'rxjs/operators';
import { marked } from 'marked';

import {
  EmailService, Email, EmailSummary, EmailAnalytics, EmailFolder, EmailDraft,
  EmailCredentials, ConnectionStatus, DailyDigest, DigestItem, DigestAction, DigestPriority,
  EmailRuntimeInfo, EmailConnectionAction, EmailConnectionField, EmailConnectionSchema,
} from '../services/email.service';
import { AuthService, User } from '@platform-services/auth-service/auth.service';
import { PageHelpComponent, HelpSection } from '@platform-components/shared/page-help/page-help.component';
import { ModuleRegistryService } from '@platform-core/module-registry/module-registry.service';

@Component({
  selector: 'app-email-hub',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, FontAwesomeModule, PageHelpComponent],
  templateUrl: './email-hub.component.html',
  styleUrls: ['./email-hub.component.scss']
})
export class EmailHubComponent implements OnInit, OnDestroy {
  mouseX = 0;
  mouseY = 0;

  @HostListener('mousemove', ['$event'])
  onMouseMove(event: MouseEvent): void {
    const el = event.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    this.mouseX = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    this.mouseY = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
  }

  private readonly createEventFromEmailCapabilityId = 'calendar.create-event-from-email';
  private readonly createTaskCapabilityId = 'scheduler.create-task';
  readonly supportsMailboxMoves = false;

  readonly helpSections: HelpSection[] = [
    {
      title: 'À quoi sert cette page ?',
      items: [
        "Connectez votre compte email via le provider exposé par le skill email actif.",
        'L\'IA analyse votre boîte de réception et génère un résumé quotidien intelligent.',
        'Répondez aux emails, gérez vos brouillons et suivez vos échanges importants.',
      ]
    },
    {
      title: 'Premiers pas',
      items: [
        '1. Cliquez sur "Configurer l\'email" et renseignez vos identifiants de messagerie.',
        '2. L\'onglet Dashboard affiche le résumé IA de votre boîte de réception.',
        '3. L\'onglet Inbox permet de lire et répondre à vos emails.',
      ]
    },
    {
      title: 'Fonctionnalités IA',
      items: [
        'Le Digest quotidien regroupe et priorise vos emails du jour.',
        'Chaque email peut être résumé, analysé ou traduit via l\'assistant IA.',
        'Les actions suggérées (répondre, archiver, transférer) sont proposées automatiquement.',
      ]
    }
  ];

  // State
  emails: Email[] = [];
  selectedEmail: Email | null = null;
  dailySummary: EmailSummary | null = null;
  digestView: DailyDigest | null = null;
  private digestActionState = new Map<string, 'idle' | 'saving' | 'saved' | 'error'>();
  analytics: EmailAnalytics | null = null;
  currentUser: User | null = null;
  isConnected = false;
  isLoading = false;
  currentFolder = 'inbox';
  currentPage = 1;
  totalEmails = 0;
  hasMoreEmails = true;
  isLoadingMore = false;
  searchQuery = '';
  connectionInfo: ConnectionStatus = { connected: false };

  // UI State
  showCompose = false;
  showEmailDetail = false;
  activeTab: 'dashboard' | 'inbox' = 'dashboard';
  isDigestCollapsed = false;
  isToolsCollapsed = false;

  // Connection form state
  connectSchema: EmailConnectionSchema | null = null;
  connectValues: Record<string, unknown> = {};
  isLoadingConnectSchema = false;
  isConnecting = false;
  isTesting = false;
  connectionError = '';
  connectionTestResult: 'success' | 'error' | null = null;
  emailRuntimeInfo: EmailRuntimeInfo | null = null;

  // Compose state
  composeDraft: EmailDraft = { to: [], subject: '', body: '' };
  composeToInput = '';

  // Per-email AI state
  isGeneratingReply = false;
  isGeneratingSummary = false;
  isGeneratingKeyPoints = false;
  isGeneratingActions = false;
  suggestedReply = '';
  emailSummary = '';
  emailSummaryKeyPoints: string[] = [];
  emailSummarySentiment = '';
  actionItems: string[] = [];

  // AI Compose (dashboard tool)
  aiComposePrompt = '';
  aiComposeDraft: EmailDraft | null = null;
  isAIComposing = false;

  // AI Assistant (dashboard tool)
  aiPromptText = '';
  aiResponse = '';
  isAIProcessing = false;
  aiContextEmail: Email | null = null;

  // Per-email AI freeform
  emailAiPrompt = '';
  emailAiResponse = '';
  isEmailAiProcessing = false;

  // Dashboard loading
  isLoadingDigest = false;
  isLoadingAnalytics = false;
  analyticsPeriod: 'day' | 'week' | 'month' = 'week';
  isRecentCollapsed = false;
  isAnalyticsCollapsed = false;

  // Email rendering
  fidelityMode = true;
  emailBodyHtml = '';
  emailBodySrcdoc: SafeHtml | null = null;

  // Folders
  folders: EmailFolder[] = [];

  private destroy$ = new Subject<void>();
  private aiStreamSubscription: Subscription | null = null;
  private connectionSchemaTimeout: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private emailService: EmailService,
    private authService: AuthService,
    private router: Router,
    private route: ActivatedRoute,
    private sanitizer: DomSanitizer,
    private moduleRegistry: ModuleRegistryService
  ) {
    this.folders = this.emailService.folders;
  }

  ngOnInit(): void {
    this.loadConnectionSchema();
    this.emailService.emails$.pipe(takeUntil(this.destroy$))
      .subscribe(emails => this.emails = emails);

    this.emailService.selectedEmail$.pipe(takeUntil(this.destroy$))
      .subscribe(email => {
        this.selectedEmail = email;
        this.showEmailDetail = !!email;
        this.updateEmailRendering(email);
      });

    this.emailService.dailySummary$.pipe(takeUntil(this.destroy$))
      .subscribe(summary => {
        this.dailySummary = summary;
        this.digestView = summary ? this.normalizeDigest(summary.aiDigest) : null;
      });

    this.emailService.isLoading$.pipe(takeUntil(this.destroy$))
      .subscribe(loading => this.isLoading = loading);

    this.emailService.isConnected$.pipe(takeUntil(this.destroy$))
      .subscribe(connected => this.isConnected = connected);

    this.emailService.connectionInfo$.pipe(takeUntil(this.destroy$))
      .subscribe(info => this.connectionInfo = info);

    this.emailService.runtimeInfo$.pipe(takeUntil(this.destroy$))
      .subscribe(info => this.emailRuntimeInfo = info);

    this.authService.currentUser$.pipe(takeUntil(this.destroy$))
      .subscribe((user: User | null) => this.currentUser = user);

    this.route.queryParamMap.pipe(takeUntil(this.destroy$)).subscribe(params => {
      const oauthStatus = (params.get('email_oauth') || '').trim().toLowerCase();
      const oauthError = (params.get('email_oauth_error') || '').trim();
      if (oauthStatus === 'error' && oauthError) {
        this.connectionError = oauthError;
      } else if (oauthStatus === 'success') {
        this.connectionError = '';
      }
    });

    this.checkConnectionAndLoad();
  }

  ngOnDestroy(): void {
    this.aiStreamSubscription?.unsubscribe();
    this.clearConnectionSchemaTimeout();
    this.destroy$.next();
    this.destroy$.complete();
  }

  // ============================================================================
  // Initialization
  // ============================================================================

  checkConnectionAndLoad(): void {
    this.emailService.checkConnection().subscribe({
      next: (status) => {
        if (status.connected) {
          this.loadDailySummary();
          this.loadFolders();
          this.loadAnalytics();
          this.emailService.getEmailRuntimeInfo().subscribe({ error: () => {} });
          // Pre-load recent emails for the dashboard
          this.emailService.getEmailsStream('inbox', 1, 10, 10, false).subscribe();
        }
      }
    });
  }

  // ============================================================================
  // Connection
  // ============================================================================

  private loadConnectionSchema(): void {
    this.clearConnectionSchemaTimeout();
    this.isLoadingConnectSchema = true;
    this.connectionError = '';
    this.connectionSchemaTimeout = setTimeout(() => {
      if (!this.isLoadingConnectSchema) {
        return;
      }
      this.isLoadingConnectSchema = false;
      if (!this.connectSchema && !this.connectionError) {
        this.connectionError = 'Chargement trop long de la configuration de connexion. Rechargez la page pour réessayer.';
      }
    }, 12000);
    this.emailService.getConnectionSchema().pipe(
      timeout(15000),
      takeUntil(this.destroy$),
      finalize(() => {
        this.isLoadingConnectSchema = false;
        this.clearConnectionSchemaTimeout();
      }),
    ).subscribe({
      next: (schema) => {
        this.connectSchema = schema;
        this.connectValues = {};
        for (const field of schema.fields || []) {
          const defaultValue = field.default;
          if (defaultValue !== null && defaultValue !== undefined) {
            this.connectValues[field.name] = defaultValue;
            continue;
          }
          this.connectValues[field.name] = field.valueType === 'boolean' ? false : '';
        }
      },
      error: (err) => {
        this.connectSchema = null;
        this.connectValues = {};
        this.connectionError = err?.error?.detail || err?.message || 'Impossible de charger la configuration de connexion.';
      },
    });
  }

  private clearConnectionSchemaTimeout(): void {
    if (!this.connectionSchemaTimeout) {
      return;
    }
    clearTimeout(this.connectionSchemaTimeout);
    this.connectionSchemaTimeout = null;
  }

  get hasConnectionActions(): boolean {
    return Boolean(this.connectSchema?.actions?.length);
  }

  get shouldShowManualConnectButton(): boolean {
    return !this.hasConnectionActions;
  }

  get requiredConnectFields(): EmailConnectionField[] {
    return (this.connectSchema?.fields || []).filter((field) => field.required);
  }

  get optionalConnectFields(): EmailConnectionField[] {
    return (this.connectSchema?.fields || []).filter((field) => !field.required);
  }

  get hasOptionalConnectFields(): boolean {
    return this.optionalConnectFields.length > 0;
  }

  get canSubmitConnection(): boolean {
    if (!this.connectSchema) {
      return false;
    }
    for (const field of this.connectSchema.fields || []) {
      if (!field.required) {
        continue;
      }
      const value = this.connectValues[field.name];
      if (field.valueType === 'boolean') {
        continue;
      }
      if (value === null || value === undefined || String(value).trim() === '') {
        return false;
      }
    }
    return true;
  }

  getFieldTextValue(fieldName: string): string {
    const value = this.connectValues[fieldName];
    if (value === null || value === undefined) {
      return '';
    }
    return Array.isArray(value) ? value.join(', ') : String(value);
  }

  setFieldTextValue(fieldName: string, value: string): void {
    this.connectValues[fieldName] = value;
  }

  getFieldBooleanValue(fieldName: string): boolean {
    return Boolean(this.connectValues[fieldName]);
  }

  setFieldBooleanValue(fieldName: string, value: boolean): void {
    this.connectValues[fieldName] = value;
  }

  private buildConnectionPayload(): EmailCredentials {
    const schema = this.connectSchema;
    if (!schema) {
      throw new Error('Schéma de connexion indisponible.');
    }

    const payload: EmailCredentials = {};
    for (const field of schema.fields || []) {
      const raw = this.connectValues[field.name];
      if (field.valueType === 'boolean') {
        (payload as Record<string, unknown>)[field.name] = Boolean(raw);
        continue;
      }

      if (field.valueType === 'number') {
        const text = raw === null || raw === undefined ? '' : String(raw).trim();
        if (!text) {
          continue;
        }
        const numeric = Number(text);
        if (Number.isNaN(numeric)) {
          throw new Error(`"${field.label}" doit être un nombre valide.`);
        }
        (payload as Record<string, unknown>)[field.name] = numeric;
        continue;
      }

      if (field.valueType === 'string_array') {
        const text = raw === null || raw === undefined ? '' : String(raw).trim();
        if (!text) {
          continue;
        }
        (payload as Record<string, unknown>)[field.name] = text
          .split(',')
          .map((item) => item.trim())
          .filter((item) => !!item);
        continue;
      }

      if (field.valueType === 'json_object') {
        const text = raw === null || raw === undefined ? '' : String(raw).trim();
        if (!text) {
          continue;
        }
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error(`"${field.label}" doit être un objet JSON.`);
        }
        (payload as Record<string, unknown>)[field.name] = parsed;
        continue;
      }

      const text = raw === null || raw === undefined ? '' : String(raw).trim();
      if (!text) {
        continue;
      }
      (payload as Record<string, unknown>)[field.name] = text;
    }

    if (!payload.provider && schema.provider) {
      payload.provider = schema.provider;
    }
    return payload;
  }

  testConnection(): void {
    let payload: EmailCredentials;
    try {
      payload = this.buildConnectionPayload();
    } catch (err) {
      this.connectionError = err instanceof Error ? err.message : 'Configuration de connexion invalide.';
      return;
    }

    if (!payload.email || !payload.password) {
      this.connectionError = 'Email et mot de passe requis pour tester la connexion manuelle.';
      return;
    }

    this.isTesting = true;
    this.connectionError = '';
    this.connectionTestResult = null;

    this.emailService.testConnection({
      provider: payload.provider,
      email: payload.email,
      password: payload.password,
      imap_host: payload.imap_host,
      imap_port: payload.imap_port,
      smtp_host: payload.smtp_host,
      smtp_port: payload.smtp_port,
      allow_self_signed: payload.allow_self_signed,
    }).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isTesting = false),
    ).subscribe({
      next: (result) => {
        if (result.success) {
          this.connectionTestResult = 'success';
          this.connectionError = '';
        } else {
          this.connectionTestResult = 'error';
          this.connectionError = result.error || 'Test de connexion échoué.';
        }
      },
      error: (err) => {
        this.connectionTestResult = 'error';
        this.connectionError = err.error?.detail || 'Test de connexion échoué.';
      }
    });
  }

  connectWithCredentials(): void {
    let payload: EmailCredentials;
    try {
      payload = this.buildConnectionPayload();
    } catch (err) {
      this.connectionError = err instanceof Error ? err.message : 'Configuration de connexion invalide.';
      return;
    }

    this.isConnecting = true;
    this.connectionError = '';

    this.emailService.connectWithCredentials(payload).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isConnecting = false),
    ).subscribe({
      next: (result) => {
        if (result.success) {
          this.loadDailySummary();
          this.loadFolders();
          this.loadAnalytics();
          this.emailService.getEmailsStream('inbox', 1, 10, 10, false).subscribe();
        }
      },
      error: (err) => {
        this.connectionError = err.error?.detail || 'Connexion échouée. Vérifiez vos identifiants.';
      }
    });
  }

  startConnectionAction(action: EmailConnectionAction): void {
    let payload: EmailCredentials;
    try {
      payload = this.buildConnectionPayload();
    } catch (err) {
      this.connectionError = err instanceof Error ? err.message : 'Configuration de connexion invalide.';
      return;
    }

    this.isConnecting = true;
    this.connectionError = '';

    const redirectUri = `${window.location.origin}/platform/backend/m/email/connect/actions/${action.id}/callback`;
    const returnUrl = window.location.href;
    this.emailService.startConnectionAction(action.id, payload, {
      redirect_uri: redirectUri,
      return_url: returnUrl,
    }).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isConnecting = false),
    ).subscribe({
      next: (response) => {
        if (!response?.auth_url) {
          this.connectionError = response?.error || 'Le démarrage de la connexion OAuth a échoué.';
          return;
        }
        window.location.href = response.auth_url;
      },
      error: (err) => {
        this.connectionError = err?.error?.detail || err?.message || 'Impossible de démarrer la connexion OAuth.';
      },
    });
  }

  disconnectEmail(): void {
    this.emailService.disconnectEmail().subscribe({
      next: () => {
        this.loadConnectionSchema();
        this.connectionTestResult = null;
        this.analytics = null;
      }
    });
  }

  // ============================================================================
  // Dashboard Data
  // ============================================================================

  loadDailySummary(force = false): void {
    this.isLoadingDigest = true;
    this.emailService.getDailySummary(force).subscribe({
      next: () => this.isLoadingDigest = false,
      error: () => this.isLoadingDigest = false,
    });
  }

  loadAnalytics(period?: 'day' | 'week' | 'month'): void {
    if (period) this.analyticsPeriod = period;
    this.isLoadingAnalytics = true;
    this.emailService.getAnalytics(this.analyticsPeriod).subscribe({
      next: (data) => {
        this.analytics = data;
        this.isLoadingAnalytics = false;
      },
      error: () => this.isLoadingAnalytics = false,
    });
  }

  loadFolders(): void {
    this.emailService.getFolders().subscribe();
  }

  // ============================================================================
  // Email Operations
  // ============================================================================

  loadEmails(folder: string = 'inbox'): void {
    this.currentFolder = folder;
    this.currentPage = 1;
    this.totalEmails = 0;
    this.hasMoreEmails = true;
    this.emailService.getEmailsStream(folder, 1, 25, 10, false).subscribe({
      next: (result) => {
        this.totalEmails = result.total || this.emails.length;
        if (result.done) this.hasMoreEmails = this.emails.length < this.totalEmails;
      }
    });
  }

  loadMoreEmails(): void {
    if (this.isLoadingMore || !this.hasMoreEmails) return;
    const nextPage = this.currentPage + 1;
    this.isLoadingMore = true;
    this.emailService.getEmailsStream(this.currentFolder, nextPage, 25, 10, true).subscribe({
      next: (result) => {
        this.totalEmails = result.total || this.emails.length;
        if (result.done) {
          this.currentPage = nextPage;
          this.hasMoreEmails = this.emails.length < this.totalEmails;
          this.isLoadingMore = false;
        }
      },
      error: () => this.isLoadingMore = false,
    });
  }

  selectEmail(email: Email, action: 'none' | 'summary' | 'reply' | 'actions' = 'none'): void {
    this.emailService.selectEmail(email);
    this.loadEmailDetails(email, action);
  }

  loadEmailDetails(email: Email, action: 'none' | 'summary' | 'reply' | 'actions' = 'none'): void {
    this.emailSummary = '';
    this.emailSummaryKeyPoints = [];
    this.emailSummarySentiment = '';
    this.actionItems = [];
    this.suggestedReply = '';
    this.isGeneratingSummary = false;
    this.isGeneratingKeyPoints = false;
    this.isGeneratingActions = false;
    this.isGeneratingReply = false;
    this.emailAiPrompt = '';
    this.emailAiResponse = '';
    this.isEmailAiProcessing = false;

    this.emailService.getEmail(email.id).subscribe({
      next: (fullEmail) => {
        this.emailService.selectEmail(fullEmail);
        if (action === 'summary') {
          this.generateEmailSummary();
        } else if (action === 'reply') {
          this.generateReply('professional');
        } else if (action === 'actions') {
          this.generateActionItems();
        }
      }
    });
  }

  closeEmailDetail(): void {
    this.emailService.clearSelection();
    this.showEmailDetail = false;
  }

  toggleStar(email: Email, event: Event): void {
    event.stopPropagation();
    this.emailService.toggleStar(email.id).subscribe();
  }

  archiveEmail(email: Email): void {
    if (!this.supportsMailboxMoves) {
      return;
    }
    this.emailService.archiveEmail(email.id).subscribe({
      next: () => this.closeEmailDetail()
    });
  }

  deleteEmail(email: Email): void {
    if (!this.supportsMailboxMoves) {
      return;
    }
    if (confirm('Déplacer cet email vers la corbeille ?')) {
      this.emailService.deleteEmail(email.id).subscribe({
        next: () => this.closeEmailDetail()
      });
    }
  }

  // ============================================================================
  // Search
  // ============================================================================

  onSearch(): void {
    if (this.searchQuery.trim()) {
      this.emailService.searchEmails(this.searchQuery).subscribe();
    } else {
      this.loadEmails(this.currentFolder);
    }
  }

  clearSearch(): void {
    this.searchQuery = '';
    this.loadEmails(this.currentFolder);
  }

  // ============================================================================
  // AI Features (per-email)
  // ============================================================================

  generateReply(tone: 'professional' | 'friendly' | 'brief' = 'professional'): void {
    if (!this.selectedEmail) return;
    this.isGeneratingReply = true;
    this.emailService.getSuggestedReply(this.selectedEmail.id, tone).subscribe({
      next: (result) => {
        this.suggestedReply = result.draft;
        this.isGeneratingReply = false;
      },
      error: () => this.isGeneratingReply = false,
    });
  }

  generateEmailSummary(): void {
    if (!this.selectedEmail || this.isGeneratingSummary) return;
    this.isGeneratingSummary = true;
    this.emailService.getEmailSummary(this.selectedEmail.id).subscribe({
      next: (result) => {
        this.emailSummary = result.summary;
        this.emailSummaryKeyPoints = result.keyPoints || [];
        this.emailSummarySentiment = result.sentiment || 'neutral';
        this.isGeneratingSummary = false;
      },
      error: () => this.isGeneratingSummary = false,
    });
  }

  generateEmailKeyPoints(): void {
    if (!this.selectedEmail || this.isGeneratingKeyPoints) return;
    this.isGeneratingKeyPoints = true;
    this.emailService.getEmailSummary(this.selectedEmail.id).subscribe({
      next: (result) => {
        this.emailSummaryKeyPoints = result.keyPoints || [];
        this.emailSummarySentiment = result.sentiment || this.emailSummarySentiment || 'neutral';
        this.isGeneratingKeyPoints = false;
      },
      error: () => this.isGeneratingKeyPoints = false,
    });
  }

  generateActionItems(): void {
    if (!this.selectedEmail || this.isGeneratingActions) return;
    this.isGeneratingActions = true;
    this.emailService.extractActionItems(this.selectedEmail.id).subscribe({
      next: (result) => {
        this.actionItems = result.actionItems || [];
        this.isGeneratingActions = false;
      },
      error: () => this.isGeneratingActions = false,
    });
  }

  useReply(): void {
    if (this.suggestedReply && this.selectedEmail) {
      this.showCompose = true;
      this.composeDraft = {
        to: [this.selectedEmail.sender.email],
        subject: `Re: ${this.selectedEmail.subject}`,
        body: this.suggestedReply,
        replyToId: this.selectedEmail.id
      };
      this.composeToInput = this.selectedEmail.sender.email;
    }
  }

  // ============================================================================
  // AI Tools (dashboard)
  // ============================================================================

  aiCompose(): void {
    if (!this.aiComposePrompt.trim() || this.isAIComposing) return;
    this.isAIComposing = true;
    this.aiComposeDraft = null;
    this.emailService.generateDraft(this.aiComposePrompt).subscribe({
      next: (draft) => {
        this.aiComposeDraft = draft;
        this.isAIComposing = false;
      },
      error: () => this.isAIComposing = false,
    });
  }

  useAiComposeDraft(): void {
    if (!this.aiComposeDraft) return;
    this.showCompose = true;
    this.composeDraft = { ...this.aiComposeDraft };
    this.composeToInput = this.aiComposeDraft.to.join(', ');
  }

  setAIContext(email: Email): void {
    this.activeTab = 'inbox';
    this.aiContextEmail = email;
    this.selectEmail(email);
  }

  clearAIContext(): void {
    this.aiContextEmail = null;
  }

  submitAIPrompt(): void {
    if (!this.aiPromptText.trim()) return;
    this.aiStreamSubscription?.unsubscribe();
    this.isAIProcessing = true;
    this.aiResponse = '';
    const userQuestion = this.aiPromptText.trim();

    const emailContext = this.aiContextEmail
      ? `Subject: ${this.aiContextEmail.subject}\nFrom: ${this.aiContextEmail.sender.email}\n\n${(this.aiContextEmail.body || '').slice(0, 3000)}`
      : undefined;

    const prompt = [
      "Vous êtes dans le module Email.",
      "Répondez en français, clairement, avec des actions concrètes si c'est utile.",
      emailContext
        ? "Un email précis est fourni en contexte: utilisez-le en priorité, puis vérifiez plus largement si la question le demande."
        : "Si la question concerne la boîte mail, utilisez les capacités disponibles du runtime pour rechercher, lire, comparer et prioriser les messages pertinents.",
      "Ne prétendez pas avoir vérifié la boîte si vous n'avez pas réellement consulté les données nécessaires.",
      "",
      `Question utilisateur: ${userQuestion}`,
    ].join("\n");

    this.aiStreamSubscription = this.emailService.aiFreeformStream(prompt, emailContext).subscribe({
      next: (event) => {
        switch (event.type) {
          case 'chunk':
            this.aiResponse += event.data || '';
            break;
          case 'error':
            this.aiResponse += '\n\nErreur: ' + (event.data || 'Requête IA échouée.');
            this.aiResponse = this.sanitizeAssistantStreamResponse(this.aiResponse);
            this.isAIProcessing = false;
            break;
          case 'done':
            this.aiResponse = this.sanitizeAssistantStreamResponse(this.aiResponse);
            this.isAIProcessing = false;
            break;
        }
      },
      error: () => {
        this.aiResponse = this.aiResponse || 'Erreur: connexion échouée.';
        this.aiResponse = this.sanitizeAssistantStreamResponse(this.aiResponse);
        this.isAIProcessing = false;
      },
      complete: () => {
        this.aiResponse = this.sanitizeAssistantStreamResponse(this.aiResponse);
        this.isAIProcessing = false;
      },
    });
  }

  submitEmailAiPrompt(): void {
    if (!this.emailAiPrompt.trim() || !this.selectedEmail) return;
    this.aiStreamSubscription?.unsubscribe();
    this.isEmailAiProcessing = true;
    this.emailAiResponse = '';

    const context = `Subject: ${this.selectedEmail.subject}\nFrom: ${this.selectedEmail.sender.email}\n\n${(this.selectedEmail.body || '').slice(0, 3000)}`;

    this.aiStreamSubscription = this.emailService.aiFreeformStream(this.emailAiPrompt, context).subscribe({
      next: (event) => {
        switch (event.type) {
          case 'chunk':
            this.emailAiResponse += event.data || '';
            break;
          case 'error':
            this.emailAiResponse += '\n\nErreur: ' + (event.data || 'Requête IA échouée.');
            this.emailAiResponse = this.sanitizeAssistantStreamResponse(this.emailAiResponse);
            this.isEmailAiProcessing = false;
            break;
          case 'done':
            this.emailAiResponse = this.sanitizeAssistantStreamResponse(this.emailAiResponse);
            this.isEmailAiProcessing = false;
            break;
        }
      },
      error: () => {
        this.emailAiResponse = this.emailAiResponse || 'Erreur: connexion échouée.';
        this.emailAiResponse = this.sanitizeAssistantStreamResponse(this.emailAiResponse);
        this.isEmailAiProcessing = false;
      },
      complete: () => {
        this.emailAiResponse = this.sanitizeAssistantStreamResponse(this.emailAiResponse);
        this.isEmailAiProcessing = false;
      },
    });
  }

  quickSummarize(email: Email): void {
    this.activeTab = 'inbox';
    this.selectEmail(email, 'summary');
  }

  quickReply(email: Email): void {
    this.activeTab = 'inbox';
    this.selectEmail(email, 'reply');
  }

  // ============================================================================
  // Compose
  // ============================================================================

  openCompose(replyTo?: Email): void {
    this.showCompose = true;
    if (replyTo) {
      this.composeDraft = {
        to: [replyTo.sender.email],
        subject: `Re: ${replyTo.subject}`,
        body: '',
        replyToId: replyTo.id
      };
      this.composeToInput = replyTo.sender.email;
    } else {
      this.composeDraft = { to: [], subject: '', body: '' };
      this.composeToInput = '';
    }
  }

  closeCompose(): void {
    this.showCompose = false;
    this.composeDraft = { to: [], subject: '', body: '' };
    this.composeToInput = '';
  }

  updateToRecipients(): void {
    this.composeDraft.to = this.composeToInput.split(',').map(e => e.trim()).filter(e => e);
  }

  sendEmail(): void {
    this.updateToRecipients();
    if (this.composeDraft.to.length === 0 || !this.composeDraft.subject) return;
    this.emailService.sendEmail(this.composeDraft).subscribe({
      next: () => this.closeCompose(),
      error: (err: unknown) => console.error('Failed to send:', err),
    });
  }

  saveDraft(): void {
    this.updateToRecipients();
    this.emailService.saveDraft(this.composeDraft).subscribe({
      next: () => this.closeCompose()
    });
  }

  // ============================================================================
  // Navigation
  // ============================================================================

  setActiveTab(tab: 'dashboard' | 'inbox'): void {
    this.activeTab = tab;
    if (tab === 'inbox') {
      this.loadEmails(this.currentFolder);
    } else if (tab === 'dashboard') {
      this.loadDailySummary();
    }
  }

  toggleDigestCollapsed(): void {
    this.isDigestCollapsed = !this.isDigestCollapsed;
  }

  toggleToolsCollapsed(): void {
    this.isToolsCollapsed = !this.isToolsCollapsed;
  }

  toggleRecentCollapsed(): void {
    this.isRecentCollapsed = !this.isRecentCollapsed;
  }

  toggleAnalyticsCollapsed(): void {
    this.isAnalyticsCollapsed = !this.isAnalyticsCollapsed;
  }

  goToChat(): void {
    this.router.navigate(['/chat']);
  }

  canCreateCalendarEventFromEmail(): boolean {
    return !!this.selectedEmail && this.moduleRegistry.hasAction(this.createEventFromEmailCapabilityId);
  }

  canCreateTaskFromDigest(): boolean {
    return this.moduleRegistry.hasAction(this.createTaskCapabilityId);
  }

  createCalendarEventFromEmail(): void {
    if (!this.selectedEmail) return;
    void this.moduleRegistry
      .invokeAction(this.createEventFromEmailCapabilityId, this.buildCalendarPayloadFromEmail(this.selectedEmail))
      .catch(() => {});
  }

  // ============================================================================
  // Utilities
  // ============================================================================

  private buildCalendarPayloadFromEmail(email: Email): {
    subject: string;
    senderName?: string;
    senderEmail: string;
    bodySnippet?: string;
    receivedAt?: string;
  } {
    const rawDate = email.date instanceof Date ? email.date : new Date(email.date);
    const receivedAt = Number.isNaN(rawDate.getTime()) ? undefined : rawDate.toISOString();
    const bodySnippet = (email.body || email.snippet || '').trim().slice(0, 500);

    return {
      subject: email.subject || 'Email',
      senderName: email.sender.name || undefined,
      senderEmail: email.sender.email,
      bodySnippet: bodySnippet || undefined,
      receivedAt
    };
  }

  private sanitizeAssistantStreamResponse(text: string): string {
    if (!text) return text;
    const writeAckPattern = /(?:success(?:fully)?\s+)?wrote\s+\d+\s+bytes?\s+to/i;
    const hadWriteAck = writeAckPattern.test(text);
    const cleaned = text
      .split(/\r?\n/)
      .filter(line => !writeAckPattern.test(line))
      .join('\n')
      .trim();
    if (!cleaned && hadWriteAck) {
      return 'Aucune réponse textuelle exploitable (retour outil fichier uniquement).';
    }
    return cleaned || text;
  }

  formatDate(date: Date): string {
    return this.emailService.formatEmailDate(date);
  }

  getInitials(email: Email): string {
    return this.emailService.getInitials(email.sender);
  }

  getCategoryColor(category: string | undefined): string {
    return this.emailService.getCategoryColor(category || 'other');
  }

  getCategoryIcon(category: string | undefined): string {
    const icons: { [key: string]: string } = {
      urgent: 'exclamation-circle',
      important: 'star',
      newsletter: 'newspaper',
      social: 'users',
      promotional: 'tag',
      other: 'envelope'
    };
    return icons[category || 'other'] || 'envelope';
  }

  getFolderIcon(folderId: string): string {
    const folder = this.folders.find(f => f.id === folderId);
    return folder?.icon || 'folder';
  }

  trackByEmailId(index: number, email: Email): string {
    return email.id;
  }

  trackByConnectField(_index: number, field: EmailConnectionField): string {
    return field.name;
  }

  copyToClipboard(text: string): void {
    navigator.clipboard.writeText(text);
  }

  renderMarkdown(text: string): SafeHtml {
    if (!text) return '';
    const html = marked.parse(text) as string;
    return this.sanitizer.bypassSecurityTrustHtml(html);
  }

  private normalizeDigest(raw: EmailSummary['aiDigest']): DailyDigest {
    const normalizeItems = (items: unknown[] | undefined): DigestItem[] =>
      (items || []).map((item) => {
        if (typeof item === 'string') {
          return { title: item };
        }
        const candidate = item as Partial<DigestItem> & { subject?: string };
        return {
          title: candidate.title || candidate.subject || '',
          sender: candidate.sender,
          why: candidate.why,
          due: candidate.due ?? null,
        };
      }).filter((item) => !!item.title);

    const normalizeActions = (items: unknown[] | undefined): DigestAction[] =>
      (items || []).map((item) => {
        if (typeof item === 'string') {
          return { action: item };
        }
        const candidate = item as Partial<DigestAction> & { title?: string };
        return {
          action: candidate.action || candidate.title || '',
          priority: candidate.priority,
          due: candidate.due ?? null,
          relatedTo: candidate.relatedTo,
          why: candidate.why,
        };
      }).filter((item) => !!item.action);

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
        urgent: Array.isArray(priorities.urgent) ? normalizeItems(priorities.urgent) : [],
        important: Array.isArray(priorities.important) ? normalizeItems(priorities.important) : [],
        normal: Array.isArray(priorities.normal) ? normalizeItems(priorities.normal) : []
      },
      recommendedActions: Array.isArray(raw.recommendedActions) ? normalizeActions(raw.recommendedActions) : [],
      keyTopics: Array.isArray(raw.keyTopics) ? raw.keyTopics : []
    };
  }

  getPriorityClass(priority?: DigestPriority): string {
    if (!priority) return 'normal';
    return priority;
  }

  trackByDigestItem(_index: number, item: DigestItem): string {
    return `${item.title}-${item.sender ?? ''}-${item.due ?? ''}`;
  }

  trackByDigestAction(_index: number, item: DigestAction): string {
    return `${item.action}-${item.priority ?? ''}-${item.due ?? ''}`;
  }

  getActionState(action: DigestAction): 'idle' | 'saving' | 'saved' | 'error' {
    return this.digestActionState.get(this.getActionKey(action)) || 'idle';
  }

  createTaskFromAction(action: DigestAction): void {
    if (!this.canCreateTaskFromDigest()) return;

    const key = this.getActionKey(action);
    const state = this.getActionState(action);
    if (state === 'saving') return;

    this.digestActionState.set(key, 'saving');

    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const preset = {
      name: action.action.slice(0, 60),
      description: action.relatedTo || action.why || undefined,
      schedule_type: 'once',
      timezone,
      message: action.action,
      enabled: true
    };

    this.digestActionState.set(key, 'saved');
    this.router.navigate(['/scheduler'], {
      queryParams: {
        intent: 'open-task-builder',
        configure: '1',
        preset: JSON.stringify(preset),
      },
    }).catch(() => {
      this.digestActionState.set(key, 'error');
    });
  }

  private getActionKey(action: DigestAction): string {
    return `${action.action}|${action.priority ?? ''}|${action.due ?? ''}|${action.relatedTo ?? ''}`;
  }

  formatResponseTime(minutes: number): string {
    if (!minutes || minutes <= 0) return '-';
    if (minutes < 60) return `${Math.round(minutes)}min`;
    const hours = Math.floor(minutes / 60);
    const mins = Math.round(minutes % 60);
    return mins > 0 ? `${hours}h${mins}` : `${hours}h`;
  }

  translateCategory(category: string): string {
    const translations: { [key: string]: string } = {
      urgent: 'Urgent',
      important: 'Important',
      newsletter: 'Newsletter',
      social: 'Social',
      promotional: 'Promotion',
      other: 'Autre',
    };
    return translations[category] || category;
  }

  getCategoryPercent(count: number): number {
    if (!this.analytics?.categoryBreakdown?.length) return 0;
    const max = Math.max(...this.analytics.categoryBreakdown.map(c => c.count));
    return max > 0 ? (count / max) * 100 : 0;
  }

  getHourPercent(count: number): number {
    if (!this.analytics?.peakHours?.length) return 0;
    const max = Math.max(...this.analytics.peakHours.map(h => h.count));
    return max > 0 ? (count / max) * 100 : 0;
  }

  private updateEmailRendering(email: Email | null): void {
    if (!email) {
      this.emailBodyHtml = '';
      this.emailBodySrcdoc = null;
      return;
    }
    const rawHtml = (email.bodyHtml || '').trim();
    if (rawHtml) {
      this.emailBodyHtml = rawHtml;
    } else {
      this.emailBodyHtml = this.escapePlainText(email.body || '');
    }
    const srcdoc = this.buildFidelityDoc(this.emailBodyHtml);
    this.emailBodySrcdoc = this.sanitizer.bypassSecurityTrustHtml(srcdoc);
  }

  private escapePlainText(text: string): string {
    const escaped = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return escaped.replace(/\n/g, '<br>');
  }

  private buildFidelityDoc(bodyHtml: string): string {
    return [
      '<!doctype html>',
      '<html>',
      '<head>',
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      '<base target="_blank">',
      '</head>',
      '<body>',
      bodyHtml || '',
      '</body>',
      '</html>',
    ].join('');
  }
}
