import { Component, OnInit, OnDestroy, HostListener } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, ParamMap, Router, RouterModule } from '@angular/router';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Subject } from 'rxjs';
import { takeUntil, finalize, timeout } from 'rxjs/operators';
import { marked } from 'marked';

import {
  CalendarService, CalendarEvent, CalendarInfo, ConnectionStatus,
  AgendaSummary, CalendarAgentContract, CalendarConnectionAction, CalendarConnectionField, CalendarConnectionSchema, CalendarCredentials, CreateEventPayload, CalendarDay,
} from '../services/calendar.service';
import { PageHelpComponent, HelpSection } from '@platform-components/shared/page-help/page-help.component';
import { ModuleRegistryService } from '@platform-core/module-registry/module-registry.service';

type ActiveTab = 'dashboard' | 'calendar' | 'events';

interface CalendarDigestAction {
  action: string;
  relatedTo?: string;
  due?: string;
  priority?: 'urgent' | 'important' | 'normal';
}

interface CalendarDigestItem {
  title: string;
  sender?: string;
  due?: string;
}

interface CalendarDigestView {
  summary: string;
  priorities: {
    urgent: CalendarDigestItem[];
    important: CalendarDigestItem[];
  };
  recommendedActions: CalendarDigestAction[];
}

@Component({
  selector: 'app-calendar-hub',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, FontAwesomeModule, PageHelpComponent],
  templateUrl: './calendar-hub.component.html',
  styleUrls: ['./calendar-hub.component.scss'],
})
export class CalendarHubComponent implements OnInit, OnDestroy {
  mouseX = 0;
  mouseY = 0;

  @HostListener('mousemove', ['$event'])
  onMouseMove(event: MouseEvent): void {
    const el = event.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    this.mouseX = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    this.mouseY = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
  }

  private readonly createTaskCapabilityId = 'scheduler.create-task';
  private destroy$ = new Subject<void>();
  private readonly missingModuleMessage = "Le module Calendar n'est pas disponible sur ce serveur pour le moment.";
  private connectionSchemaTimeout: ReturnType<typeof setTimeout> | null = null;

  // ── Help ──────────────────────────────────────────────────────────────────
  readonly helpSections: HelpSection[] = [
    {
      title: 'À quoi sert cette page ?',
      items: [
        "Connectez votre calendrier via le provider exposé par le skill calendar actif.",
        "L'IA analyse vos événements et génère un résumé quotidien de votre agenda.",
        'Créez, modifiez et supprimez des événements directement depuis l\'interface.',
      ],
    },
    {
      title: 'Premiers pas',
      items: [
        '1. Cliquez sur "Connecter mon calendrier" et choisissez votre fournisseur.',
        '2. L\'onglet Dashboard affiche votre agenda IA du jour et de la semaine.',
        '3. L\'onglet Calendrier montre la vue mensuelle interactive.',
      ],
    },
    {
      title: 'Fonctionnalités IA',
      items: [
        'Le résumé quotidien priorise vos événements importants.',
        'La fiche de préparation IA vous prépare pour chaque réunion.',
        "Posez des questions libres à l'IA sur votre agenda.",
      ],
    },
  ];

  // ── State ─────────────────────────────────────────────────────────────────
  status: ConnectionStatus = { connected: false };
  calendars: CalendarInfo[] = [];
  events: CalendarEvent[] = [];
  agenda: AgendaSummary | null = null;
  agendaContract: CalendarAgentContract | null = null;
  agendaDigestText = '';
  agendaDigestView: CalendarDigestView | null = null;
  private agendaActionState = new Map<string, 'idle' | 'saving' | 'saved' | 'error'>();
  selectedEvent: CalendarEvent | null = null;
  prepBrief: string | null = null;
  prepBriefContract: CalendarAgentContract | null = null;

  // ── UI ────────────────────────────────────────────────────────────────────
  activeTab: ActiveTab = 'dashboard';
  isLoading   = false;
  isConnecting = false;
  isLoadingConnectSchema = false;
  isLoadingAgenda = false;
  isLoadingEvents = false;
  isLoadingBrief  = false;
  showEventModal  = false;
  showCreateModal = false;
  aiChatInput = '';
  aiChatResponse = '';
  aiChatContract: CalendarAgentContract | null = null;
  isAiLoading = false;
  connectError = '';

  // ── Calendar grid ─────────────────────────────────────────────────────────
  gridYear  = new Date().getFullYear();
  gridMonth = new Date().getMonth();
  gridDays: CalendarDay[] = [];
  readonly WEEKDAYS = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];
  readonly MONTHS   = ['Janvier','Février','Mars','Avril','Mai','Juin',
                        'Juillet','Août','Septembre','Octobre','Novembre','Décembre'];

  // ── Connection form ───────────────────────────────────────────────────────
  connectSchema: CalendarConnectionSchema | null = null;
  connectValues: Record<string, unknown> = {};

  // ── New event form ────────────────────────────────────────────────────────
  newEvent: CreateEventPayload = {
    title: '',
    start: '',
    end: '',
    description: '',
    location: '',
    allDay: false,
  };
  isSavingEvent = false;

  // ── Events list filter ────────────────────────────────────────────────────
  eventsFilter: 'today' | 'week' | 'month' = 'week';
  private pendingCreateEventPrefill: Partial<CreateEventPayload> | null = null;

  constructor(
    private calService: CalendarService,
    private route: ActivatedRoute,
    private router: Router,
    private moduleRegistry: ModuleRegistryService,
    private sanitizer: DomSanitizer,
  ) {}

  ngOnInit(): void {
    this.loadConnectionSchema();
    this.calService.status$.pipe(takeUntil(this.destroy$)).subscribe(s => {
      this.status = s;
      if (s.connected) {
        this.loadInitialData();
        this.applyPendingCreatePrefill();
      }
    });
    this.calService.events$.pipe(takeUntil(this.destroy$)).subscribe(evs => {
      this.events = evs;
      this.rebuildGrid();
    });
    this.calService.agenda$.pipe(takeUntil(this.destroy$)).subscribe(a => {
      this.agenda = a;
      this.agendaContract = a?.aiContract || null;
      this.agendaDigestText = this.normalizeCalendarText(a?.aiDigest || '', a?.aiContract || null);
      this.agendaDigestView = this.buildAgendaDigestView(a?.aiDigest || '', a?.aiContract || null);
    });
    this.route.queryParamMap.pipe(takeUntil(this.destroy$)).subscribe(params => this.handleIntentParams(params));

    this.calService.loadStatus().pipe(takeUntil(this.destroy$)).subscribe();
  }

  ngOnDestroy(): void {
    this.clearConnectionSchemaTimeout();
    this.destroy$.next();
    this.destroy$.complete();
  }

  // ── Initialization ────────────────────────────────────────────────────────

  private loadInitialData(): void {
    this.calService.loadCalendars().pipe(takeUntil(this.destroy$)).subscribe(cals => this.calendars = cals);
    this.loadAgenda();
    this.loadCurrentMonthEvents();
  }

  private handleIntentParams(params: ParamMap): void {
    const oauthStatus = (params.get('calendar_oauth') || '').trim().toLowerCase();
    const oauthError = (params.get('calendar_oauth_error') || '').trim();
    if (oauthStatus === 'error' && oauthError) {
      this.connectError = oauthError;
    } else if (oauthStatus === 'success') {
      this.connectError = '';
    }

    if (params.get('intent') !== 'create-event-from-email') {
      return;
    }
    const prefill: Partial<CreateEventPayload> = {};
    const title = (params.get('title') || '').trim();
    const description = (params.get('description') || '').trim();

    if (title) {
      prefill.title = title;
    }
    if (description) {
      prefill.description = description;
    }
    if (!prefill.title && !prefill.description) {
      return;
    }

    this.pendingCreateEventPrefill = prefill;
    this.applyPendingCreatePrefill();
  }

  private applyPendingCreatePrefill(): void {
    if (!this.status.connected || !this.pendingCreateEventPrefill) {
      return;
    }
    this.activeTab = 'calendar';
    this.openCreateModal(this.pendingCreateEventPrefill);
    this.pendingCreateEventPrefill = null;
  }

  loadAgenda(force = false): void {
    this.isLoadingAgenda = true;
    this.calService.loadDailyAgenda(force).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isLoadingAgenda = false),
    ).subscribe();
  }

  loadCurrentMonthEvents(): void {
    const start = new Date(this.gridYear, this.gridMonth, 1).toISOString().slice(0, 10);
    const end   = new Date(this.gridYear, this.gridMonth + 1, 0).toISOString().slice(0, 10);
    this.isLoadingEvents = true;
    this.calService.loadEvents(start, end).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isLoadingEvents = false),
    ).subscribe();
  }

  // ── Connection ────────────────────────────────────────────────────────────

  private loadConnectionSchema(): void {
    this.clearConnectionSchemaTimeout();
    this.isLoadingConnectSchema = true;
    this.connectError = '';
    this.connectionSchemaTimeout = setTimeout(() => {
      if (!this.isLoadingConnectSchema) {
        return;
      }
      this.isLoadingConnectSchema = false;
      if (!this.connectSchema && !this.connectError) {
        this.connectError = 'Chargement trop long de la configuration. Rechargez la page pour réessayer.';
      }
    }, 12000);
    this.calService.getConnectionSchema().pipe(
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
          if (field.valueType === 'boolean') {
            this.connectValues[field.name] = false;
          } else {
            this.connectValues[field.name] = '';
          }
        }
      },
      error: (err) => {
        this.connectSchema = null;
        this.connectValues = {};
        this.connectError = this.describeConnectError(err, 'Impossible de charger la configuration de connexion.');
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

  private describeConnectError(err: any, fallback: string): string {
    if (err?.status === 404) {
      return this.missingModuleMessage;
    }
    return err?.error?.detail || err?.message || fallback;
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

  get hasConnectionActions(): boolean {
    return Boolean(this.connectSchema?.actions?.length);
  }

  get shouldShowManualConnectButton(): boolean {
    return !this.hasConnectionActions;
  }

  get requiredConnectFields(): CalendarConnectionField[] {
    return (this.connectSchema?.fields || []).filter((field) => field.required);
  }

  get optionalConnectFields(): CalendarConnectionField[] {
    return (this.connectSchema?.fields || []).filter((field) => !field.required);
  }

  get hasOptionalConnectFields(): boolean {
    return this.optionalConnectFields.length > 0;
  }

  getFieldTextValue(fieldName: string): string {
    const value = this.connectValues[fieldName];
    if (value === null || value === undefined) {
      return '';
    }
    return String(value);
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

  private buildConnectionPayload(): CalendarCredentials {
    const schema = this.connectSchema;
    if (!schema) {
      throw new Error('Schéma de connexion indisponible.');
    }

    const payload: CalendarCredentials = {};
    for (const field of schema.fields || []) {
      const raw = this.connectValues[field.name];
      if (field.valueType === 'boolean') {
        payload[field.name] = Boolean(raw);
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
        payload[field.name] = numeric;
        continue;
      }

      if (field.valueType === 'string_array') {
        if (Array.isArray(raw)) {
          payload[field.name] = raw;
          continue;
        }
        const text = raw === null || raw === undefined ? '' : String(raw).trim();
        if (!text) {
          continue;
        }
        payload[field.name] = text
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
        payload[field.name] = parsed;
        continue;
      }

      const text = raw === null || raw === undefined ? '' : String(raw).trim();
      if (!text) {
        continue;
      }
      payload[field.name] = text;
    }

    if (!payload.provider && schema.provider) {
      payload.provider = schema.provider;
    }
    return payload;
  }

  connectCalendar(): void {
    if (!this.connectSchema) {
      this.connectError = 'Schéma de connexion indisponible.';
      return;
    }

    let payload: CalendarCredentials;
    try {
      payload = this.buildConnectionPayload();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Configuration JSON invalide.';
      this.connectError = message;
      return;
    }

    this.isConnecting = true;
    this.connectError = '';
    this.calService.connect(payload).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isConnecting = false),
    ).subscribe({
      next: () => {},
      error: (err) => {
        this.connectError = err?.error?.detail || err?.message || 'Connexion échouée. Vérifiez vos identifiants.';
      },
    });
  }

  startConnectionAction(action: CalendarConnectionAction): void {
    if (!this.connectSchema) {
      this.connectError = 'Schéma de connexion indisponible.';
      return;
    }

    let payload: CalendarCredentials;
    try {
      payload = this.buildConnectionPayload();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Configuration de connexion invalide.';
      this.connectError = message;
      return;
    }

    this.isConnecting = true;
    this.connectError = '';
    const redirectUri = `${window.location.origin}/platform/backend/m/calendar/connect/actions/${action.id}/callback`;
    const returnUrl = window.location.href;
    this.calService.startConnectionAction(action.id, payload, {
      redirect_uri: redirectUri,
      return_url: returnUrl,
    }).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isConnecting = false),
    ).subscribe({
      next: (response) => {
        if (!response?.auth_url) {
          this.connectError = response?.error || 'Le démarrage de la connexion OAuth a échoué.';
          return;
        }
        window.location.href = response.auth_url;
      },
      error: (err) => {
        this.connectError = err?.error?.detail || err?.message || 'Impossible de démarrer la connexion OAuth.';
      },
    });
  }

  disconnectCalendar(): void {
    this.calService.disconnect().pipe(takeUntil(this.destroy$)).subscribe();
  }

  syncCalendar(): void {
    this.calService.sync().pipe(takeUntil(this.destroy$)).subscribe(() => {
      this.loadCurrentMonthEvents();
      this.loadAgenda(true);
    });
  }

  // ── Tab navigation ────────────────────────────────────────────────────────

  setTab(tab: ActiveTab): void {
    this.activeTab = tab;
    if (tab === 'events') this.loadFilteredEvents();
  }

  // ── Calendar grid ─────────────────────────────────────────────────────────

  prevMonth(): void {
    if (this.gridMonth === 0) { this.gridMonth = 11; this.gridYear--; }
    else this.gridMonth--;
    this.loadCurrentMonthEvents();
  }

  nextMonth(): void {
    if (this.gridMonth === 11) { this.gridMonth = 0; this.gridYear++; }
    else this.gridMonth++;
    this.loadCurrentMonthEvents();
  }

  goToToday(): void {
    const now = new Date();
    this.gridYear  = now.getFullYear();
    this.gridMonth = now.getMonth();
    this.loadCurrentMonthEvents();
  }

  private rebuildGrid(): void {
    this.gridDays = this.calService.buildMonthGrid(this.gridYear, this.gridMonth, this.events);
  }

  get gridMonthLabel(): string {
    return `${this.MONTHS[this.gridMonth]} ${this.gridYear}`;
  }

  // ── Events list ───────────────────────────────────────────────────────────

  loadFilteredEvents(): void {
    const today = new Date();
    let start = today.toISOString().slice(0, 10);
    let end: string;
    if (this.eventsFilter === 'today') {
      end = start;
    } else if (this.eventsFilter === 'week') {
      const e = new Date(today); e.setDate(e.getDate() + 7);
      end = e.toISOString().slice(0, 10);
    } else {
      const e = new Date(today); e.setDate(e.getDate() + 30);
      end = e.toISOString().slice(0, 10);
    }
    this.isLoadingEvents = true;
    this.calService.loadEvents(start, end).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isLoadingEvents = false),
    ).subscribe();
  }

  get filteredEvents(): CalendarEvent[] {
    const today = new Date().toISOString().slice(0, 10);
    if (this.eventsFilter === 'today') return this.events.filter(e => e.start.slice(0, 10) === today);
    return this.events;
  }

  // ── Event actions ─────────────────────────────────────────────────────────

  openEvent(event: CalendarEvent): void {
    this.selectedEvent = event;
    this.prepBrief = null;
    this.prepBriefContract = null;
    this.showEventModal = true;
  }

  closeEventModal(): void {
    this.showEventModal = false;
    this.selectedEvent = null;
    this.prepBrief = null;
    this.prepBriefContract = null;
  }

  loadPrepBrief(): void {
    if (!this.selectedEvent) return;
    this.isLoadingBrief = true;
    this.calService.getPrepBrief(this.selectedEvent.id).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isLoadingBrief = false),
    ).subscribe(r => {
      this.prepBrief = this.normalizeCalendarText(r.brief, r.contract);
      this.prepBriefContract = r.contract || null;
    });
  }

  deleteEvent(): void {
    if (!this.selectedEvent) return;
    this.calService.deleteEvent(this.selectedEvent.id).pipe(
      takeUntil(this.destroy$),
    ).subscribe(() => {
      this.closeEventModal();
      this.loadCurrentMonthEvents();
    });
  }

  // ── Create event ──────────────────────────────────────────────────────────

  openCreateModal(prefill?: Partial<CreateEventPayload>): void {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const dt = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}T${pad(now.getHours()+1)}:00`;
    this.newEvent = { title: '', start: dt, end: dt.slice(0, 14) + '00:00'.slice(dt.length - 14), description: '', location: '', allDay: false };
    // Simpler: just set start and end to +1h and +2h from now
    const s = new Date(now); s.setMinutes(0, 0, 0); s.setHours(s.getHours() + 1);
    const e = new Date(s);   e.setHours(e.getHours() + 1);
    const fmt = (d: Date) => d.toISOString().slice(0, 16);
    this.newEvent.start = fmt(s);
    this.newEvent.end   = fmt(e);

    if (prefill?.title) {
      this.newEvent.title = prefill.title;
    }
    if (prefill?.description) {
      this.newEvent.description = prefill.description;
    }
    if (prefill?.location) {
      this.newEvent.location = prefill.location;
    }

    this.showCreateModal = true;
  }

  closeCreateModal(): void {
    this.showCreateModal = false;
  }

  saveNewEvent(): void {
    if (!this.newEvent.title.trim()) return;
    this.isSavingEvent = true;
    this.calService.createEvent(this.newEvent).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isSavingEvent = false),
    ).subscribe({
      next: () => {
        this.closeCreateModal();
        this.loadCurrentMonthEvents();
      },
      error: (err) => alert(err?.error?.detail || 'Erreur lors de la création de l\'événement.'),
    });
  }

  // ── AI chat ───────────────────────────────────────────────────────────────

  sendAiChat(): void {
    if (!this.aiChatInput.trim()) return;
    const userQuestion = this.aiChatInput.trim();
    const prompt = [
      "Vous êtes dans le module Calendrier.",
      "Répondez en français, de façon opérationnelle, avec les horaires et dates utiles quand ils existent.",
      "Si la question concerne l'agenda, utilisez les outils calendrier disponibles pour lire, rechercher, comparer et raisonner sur les événements.",
      "Ne prétendez pas avoir vérifié l'agenda si vous n'avez pas utilisé les outils nécessaires.",
      "",
      `Question utilisateur: ${userQuestion}`,
    ].join("\n");
    this.aiChatInput = '';
    this.isAiLoading = true;
    this.aiChatResponse = '';
    this.aiChatContract = null;
    this.calService.freeformAI(prompt).pipe(
      takeUntil(this.destroy$),
      finalize(() => this.isAiLoading = false),
    ).subscribe(r => {
      this.aiChatResponse = this.normalizeCalendarText(r.response, r.contract);
      this.aiChatContract = r.contract || null;
    });
  }

  // ── Utility ───────────────────────────────────────────────────────────────

  formatTime(event: CalendarEvent): string {
    return this.calService.formatEventTime(event);
  }

  formatDate(isoStr: string): string {
    if (!isoStr) return '';
    try {
      return new Date(isoStr).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
    } catch { return isoStr; }
  }

  formatDateTime(isoStr: string): string {
    if (!isoStr) return '';
    try {
      return new Date(isoStr).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    } catch { return isoStr; }
  }

  renderMarkdown(text: string | null | undefined): SafeHtml {
    const source = (text || '').trim();
    if (!source) return '';
    const html = marked.parse(source, { breaks: true }) as string;
    return this.sanitizer.bypassSecurityTrustHtml(html);
  }

  getCalendarContractStatusLabel(status?: string | null): string {
    switch ((status || '').toLowerCase()) {
      case 'done':
        return 'Succès';
      case 'partial':
        return 'Partiel';
      case 'blocked':
        return 'Bloqué';
      case 'failed':
        return 'Échec';
      case 'clarification_needed':
        return 'À clarifier';
      default:
        return 'Inconnu';
    }
  }

  getCalendarContractTone(status?: string | null): string {
    switch ((status || '').toLowerCase()) {
      case 'done':
        return 'tone-success';
      case 'partial':
      case 'clarification_needed':
        return 'tone-warning';
      case 'blocked':
      case 'failed':
        return 'tone-danger';
      default:
        return 'tone-neutral';
    }
  }

  getMeaningfulContractItems(items?: string[] | null): string[] {
    return (items || [])
      .map((item) => String(item || '').trim())
      .filter((item) => !!item && !/^(none|null|n\/a|na|aucun|aucune|rien|-)$/i.test(item));
  }

  hasMeaningfulContractItems(items?: string[] | null): boolean {
    return this.getMeaningfulContractItems(items).length > 0;
  }

  canCreateTaskFromAgenda(): boolean {
    return this.moduleRegistry.hasAction(this.createTaskCapabilityId);
  }

  trackByDigestItem(_: number, item: CalendarDigestItem): string {
    return `${item.title}-${item.due ?? ''}-${item.sender ?? ''}`;
  }

  trackByDigestAction(_: number, item: CalendarDigestAction): string {
    return `${item.action}-${item.priority ?? ''}-${item.due ?? ''}`;
  }

  getAgendaActionState(action: CalendarDigestAction): 'idle' | 'saving' | 'saved' | 'error' {
    return this.agendaActionState.get(this.getAgendaActionKey(action)) || 'idle';
  }

  createTaskFromAgendaAction(action: CalendarDigestAction): void {
    if (!this.canCreateTaskFromAgenda()) return;

    const key = this.getAgendaActionKey(action);
    if (this.getAgendaActionState(action) === 'saving') return;

    this.agendaActionState.set(key, 'saving');
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const preset = {
      name: action.action.slice(0, 60),
      description: action.relatedTo || undefined,
      schedule_type: 'once',
      timezone,
      message: action.action,
      enabled: true
    };

    this.agendaActionState.set(key, 'saved');
    this.router.navigate(['/scheduler'], {
      queryParams: {
        intent: 'open-task-builder',
        configure: '1',
        preset: JSON.stringify(preset),
      },
    }).catch(() => this.agendaActionState.set(key, 'error'));
  }

  normalizeCalendarText(raw: unknown, contract?: CalendarAgentContract | null): string {
    if (raw && typeof raw === 'object') {
      const digest = raw as Partial<CalendarDigestView> & { source?: string };
      return String(digest.summary || contract?.summary || '').trim();
    }
    const source = String(raw || '').trim();
    if (contract?.summary) {
      return contract.summary.trim();
    }
    if (!source) {
      return '';
    }
    const begin = source.indexOf('AGENT_RESULT_VERSION:');
    if (begin >= 0) {
      const lines = source.split('\n');
      const summaryStart = lines.findIndex((line) => line.trim().startsWith('SUMMARY:'));
      if (summaryStart >= 0) {
        const collected: string[] = [];
        for (let i = summaryStart + 1; i < lines.length; i++) {
          const line = lines[i];
          if (/^[A-Z][A-Z0-9_]+:\s*/.test(line.trim())) {
            break;
          }
          collected.push(line);
        }
        const text = collected.join('\n').trim();
        if (text) {
          return text;
        }
      }
    }
    return source;
  }

  private buildAgendaDigestView(raw: unknown, contract?: CalendarAgentContract | null): CalendarDigestView | null {
    if (raw && typeof raw === 'object') {
      const digest = raw as Partial<CalendarDigestView>;
      const priorities = digest.priorities || { urgent: [], important: [] };
      return {
        summary: String(digest.summary || contract?.summary || '').trim(),
        priorities: {
          urgent: Array.isArray(priorities.urgent) ? priorities.urgent : [],
          important: Array.isArray(priorities.important) ? priorities.important : [],
        },
        recommendedActions: Array.isArray(digest.recommendedActions) ? digest.recommendedActions : [],
      };
    }
    const summary = this.normalizeCalendarText(raw, contract).trim();
    const lines = this.collectDigestLines(raw, contract);
    if (!summary && lines.length === 0) {
      return null;
    }

    const urgent: CalendarDigestItem[] = [];
    const important: CalendarDigestItem[] = [];
    const recommendedActions: CalendarDigestAction[] = [];

    const explodedLines: string[] = [];
    for (const sourceLine of lines) {
      const normalizedInline = sourceLine.trim();
      if (/^[-*•]\s+/.test(normalizedInline) && normalizedInline.includes(' - ')) {
        const chunks = normalizedInline.split(/\s+-\s+/).map((chunk) => chunk.trim()).filter(Boolean);
        for (const chunk of chunks) {
          explodedLines.push(chunk.replace(/^[-*•]\s*/, '').trim());
        }
      } else {
        explodedLines.push(normalizedInline.replace(/^[-*•]\s*/, '').trim());
      }
    }

    for (const line of explodedLines) {
      const normalized = line.toLowerCase();
      const cleaned = line.replace(/^[-*•]\s*/, '').trim();
      if (!cleaned) continue;

      const isAction =
        /^(action|todo|to-do|à faire|task)\s*[:\-]/i.test(cleaned) ||
        normalized.includes('à faire') ||
        normalized.includes('doit') ||
        normalized.includes('répondre') ||
        normalized.includes('préparer') ||
        normalized.includes('confirm') ||
        normalized.includes('review') ||
        normalized.includes('prévoir');

      if (isAction) {
        recommendedActions.push({
          action: cleaned.replace(/^(action|todo|to-do|à faire|task)\s*[:\-]\s*/i, ''),
          due: this.extractDigestDue(cleaned) || undefined,
          priority: normalized.includes('urgent') ? 'urgent' : (normalized.includes('important') ? 'important' : 'normal'),
        });
        continue;
      }

      if (normalized.includes('urgent') || normalized.includes('critique') || normalized.includes('aujourd')) {
        urgent.push({ title: cleaned, due: this.extractDigestDue(cleaned) || undefined });
        continue;
      }

      if (
        normalized.includes('important') ||
        normalized.includes('attention') ||
        normalized.includes('demain') ||
        normalized.includes('events this week') ||
        normalized.includes('événements cette semaine') ||
        normalized.includes('no events today') ||
        normalized.includes('aucun événement aujourd')
      ) {
        important.push({ title: cleaned, due: this.extractDigestDue(cleaned) || undefined });
        continue;
      }

      // Fallback: keep informative bullets visible in "important" instead of dropping them.
      important.push({ title: cleaned, due: this.extractDigestDue(cleaned) || undefined });
    }

    return {
      summary,
      priorities: { urgent, important },
      recommendedActions,
    };
  }

  private collectDigestLines(raw: unknown, contract?: CalendarAgentContract | null): string[] {
    const lines: string[] = [];
    const isMeaningful = (value: string): boolean => {
      const v = value.trim();
      return !!v && !/^(none|null|n\/a|na|aucun|aucune|rien|-)$/i.test(v);
    };
    const pushLines = (items?: string[] | null): void => {
      for (const item of items || []) {
        const line = String(item || '').trim();
        if (isMeaningful(line)) lines.push(line);
      }
    };

    pushLines(contract?.outputs);
    pushLines(contract?.details);
    pushLines(contract?.evidence);
    pushLines(contract?.result);
    pushLines(contract?.risks_or_limits);

    for (const line of String(raw || '').split('\n')) {
      const cleaned = line.trim();
      if (!isMeaningful(cleaned)) continue;
      if (/^(AGENT_RESULT_VERSION|TASK_STATUS|PRIMARY_REASON|SUMMARY|OUTPUTS|EVIDENCE|DETAILS|RISKS_OR_LIMITS)\s*:/i.test(cleaned)) {
        continue;
      }
      lines.push(cleaned);
    }

    return Array.from(new Set(lines));
  }

  private extractDigestDue(value: string): string | null {
    const match = value.match(/(\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?|\baujourd'hui\b|\bdemain\b)/i);
    return match ? match[0] : null;
  }

  private getAgendaActionKey(action: CalendarDigestAction): string {
    return `${action.action}|${action.priority ?? ''}|${action.due ?? ''}|${action.relatedTo ?? ''}`;
  }

  trackByConnectField(_: number, field: CalendarConnectionField): string { return field.name; }
  trackByEventId(_: number, e: CalendarEvent): string { return e.id; }
  trackByDay(_: number, d: CalendarDay): string { return d.dateStr; }
}
