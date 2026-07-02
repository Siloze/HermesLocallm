import { CommonModule } from '@angular/common';
import { Component, ElementRef, HostListener, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { FontAwesomeModule, FaIconLibrary } from '@fortawesome/angular-fontawesome';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { marked } from 'marked';
import {
  faArrowRight,
  faBan,
  faBookOpen,
  faBullseye,
  faCheck,
  faChevronDown,
  faChevronLeft,
  faChevronRight,
  faCircleNotch,
  faCircleQuestion,
  faClipboardList,
  faFlask,
  faGaugeHigh,
  faGlobe,
  faLayerGroup,
  faLink,
  faMagnifyingGlass,
  faPlus,
  faQuoteLeft,
  faSliders,
  faTrash,
  faTriangleExclamation,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';

import {
  ResearchMetrics,
  ResearchNote,
  ResearchPhaseEvent,
  ResearchPreferences,
  ResearchResult,
  ResearchService,
  ResearchSession,
} from '../services/research.service';

/** Normalized result shape produced by getNormalizedResult(). */
type ResultModel = NonNullable<ReturnType<ResearchHubComponent['getNormalizedResult']>>;

/** A satellite panel descriptor orbiting the central report. */
interface SatelliteMeta {
  id: string;
  icon: string;
  label: string;
  count: number;
  tone: 'accent' | 'warn' | 'danger' | 'muted';
  always?: boolean;
}

@Component({
  selector: 'app-research-hub',
  standalone: true,
  imports: [CommonModule, FormsModule, FontAwesomeModule],
  templateUrl: './research-hub.component.html',
  styleUrls: ['./research-hub.component.scss'],
})
export class ResearchHubComponent implements OnInit, OnDestroy {
  private static readonly HISTORY_PANEL_STORAGE_KEY = 'openclaw_research_history_open';
  @ViewChild('queryInput') queryInput?: ElementRef<HTMLTextAreaElement>;

  sessions: ResearchSession[] = [];
  currentSession: ResearchSession | null = null;
  preferences: ResearchPreferences = {
    preferred_urls: [], language: 'fr', search_depth: 'thorough', custom_instructions: '',
  };
  isRunning = false;
  currentReply = '';
  statusLabel = '';
  error: string | null = null;
  toolCalls: Array<{ type: string; id?: string; name?: string; status?: string; input?: unknown; output?: unknown }> = [];
  currentPhase: ResearchPhaseEvent | null = null;
  metrics: ResearchMetrics | null = null;
  notes: ResearchNote[] = [];

  query = '';
  showPreferences = false;
  showHistory = true;
  isMobileViewport = window.innerWidth < 768;
  newUrl = '';
  mouseX = 0;
  mouseY = 0;

  /** Currently open satellite panel id (around the central report), or null. */
  activePanel: string | null = null;

  private readonly destroy$ = new Subject<void>();

  constructor(
    public readonly researchService: ResearchService,
    private readonly route: ActivatedRoute,
    private readonly sanitizer: DomSanitizer,
    library: FaIconLibrary,
  ) {
    library.addIcons(
      faArrowRight, faBan, faBookOpen, faBullseye, faCheck, faChevronDown,
      faChevronLeft, faChevronRight, faCircleNotch, faCircleQuestion,
      faClipboardList, faFlask, faGaugeHigh, faGlobe, faLayerGroup, faLink,
      faMagnifyingGlass, faPlus, faQuoteLeft, faSliders, faTrash,
      faTriangleExclamation, faXmark,
    );
  }

  ngOnInit(): void {
    this.showHistory = this.readHistoryPanelState();
    this.researchService.sessions$.pipe(takeUntil(this.destroy$)).subscribe(v => this.sessions = v);
    this.researchService.currentSession$.pipe(takeUntil(this.destroy$)).subscribe(v => {
      this.currentSession = v;
      if (v && !this.isRunning) this.query = v.query || '';
    });
    this.researchService.preferences$.pipe(takeUntil(this.destroy$)).subscribe(v => {
      this.preferences = this.normalizePreferences(v);
    });
    this.researchService.isRunning$.pipe(takeUntil(this.destroy$)).subscribe(v => this.isRunning = v);
    this.researchService.currentReply$.pipe(takeUntil(this.destroy$)).subscribe(v => this.currentReply = v);
    this.researchService.statusLabel$.pipe(takeUntil(this.destroy$)).subscribe(v => this.statusLabel = v);
    this.researchService.error$.pipe(takeUntil(this.destroy$)).subscribe(v => this.error = v);
    this.researchService.toolCalls$.pipe(takeUntil(this.destroy$)).subscribe(v => this.toolCalls = v as never[]);
    this.researchService.currentPhase$.pipe(takeUntil(this.destroy$)).subscribe(v => this.currentPhase = v);
    this.researchService.metrics$.pipe(takeUntil(this.destroy$)).subscribe(v => this.metrics = v);
    this.researchService.notes$.pipe(takeUntil(this.destroy$)).subscribe(v => this.notes = v);

    this.route.queryParamMap.pipe(takeUntil(this.destroy$)).subscribe((params) => {
      const sessionId = params.get('session');
      if (sessionId) {
        this.researchService.loadSessions(sessionId);
      }
    });

    this.researchService.loadSessions();
    this.researchService.loadPreferences();
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  @HostListener('window:resize')
  onWindowResize(): void {
    this.isMobileViewport = window.innerWidth < 768;
  }

  @HostListener('mousemove', ['$event'])
  onMouseMove(event: MouseEvent): void {
    const el = event.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    this.mouseX = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    this.mouseY = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
  }

  /** Ordered workflow steps shown in the live progress timeline. */
  readonly workflowSteps: Array<{ key: string; label: string; icon: string }> = [
    { key: 'discovery', label: 'Découverte', icon: 'magnifying-glass' },
    { key: 'diversification', label: 'Diversification', icon: 'globe' },
    { key: 'selection', label: 'Sélection', icon: 'sliders' },
    { key: 'extraction', label: 'Extraction', icon: 'book-open' },
    { key: 'synthesis', label: 'Synthèse', icon: 'link' },
    { key: 'verification', label: 'Vérification', icon: 'check' },
    { key: 'final', label: 'Rapport', icon: 'check' },
  ];

  /** State of a workflow step (0-based index) vs the current phase. */
  phaseState(stepIndex: number): 'done' | 'active' | 'pending' {
    if (!this.currentPhase) return 'pending';
    const backendIndex = stepIndex + 1;
    if (this.currentPhase.index > backendIndex) return 'done';
    if (this.currentPhase.index === backendIndex) return 'active';
    return 'pending';
  }

  /**
   * Satellite panels orbiting the central report. Each maps a section of the
   * result to an icon + count; only non-empty sections (plus always-on method)
   * are shown in the rail.
   */
  satellites(result: ResultModel): SatelliteMeta[] {
    const scopeCount = result.scope ? 1 : 0;
    const all: SatelliteMeta[] = [
      { id: 'confidence', icon: 'gauge-high', label: 'Confiance', count: result.confidenceDetails.length, tone: 'accent', always: true },
      { id: 'sources', icon: 'link', label: 'Sources', count: result.sources.length, tone: 'accent' },
      { id: 'conflicts', icon: 'triangle-exclamation', label: 'Conflits', count: result.conflictsGaps.length, tone: 'warn' },
      { id: 'missing', icon: 'circle-question', label: 'Manques', count: result.missingInfo.length, tone: 'muted' },
      { id: 'scope', icon: 'bullseye', label: 'Périmètre', count: scopeCount, tone: 'muted' },
      { id: 'evidence', icon: 'flask', label: 'Preuves', count: result.evidence.length, tone: 'muted' },
      { id: 'outputs', icon: 'clipboard-list', label: 'Livrables', count: result.outputs.length, tone: 'muted' },
      { id: 'blockers', icon: 'ban', label: 'Blocages', count: result.blockers.length, tone: 'danger' },
    ];
    return all.filter(s => s.always || s.count > 0);
  }

  currentSatellite(result: ResultModel): SatelliteMeta | null {
    if (!this.activePanel) return null;
    return this.satellites(result).find(s => s.id === this.activePanel) || null;
  }

  togglePanel(id: string): void {
    this.activePanel = this.activePanel === id ? null : id;
  }

  closePanel(): void {
    this.activePanel = null;
  }

  newSearch(): void {
    this.currentSession = null;
    this.query = '';
    this.error = null;
    setTimeout(() => this.queryInput?.nativeElement.focus(), 50);
  }

  toggleHistoryPanel(): void {
    this.showHistory = !this.showHistory;
    this.persistHistoryPanelState();
  }

  closeHistoryPanel(): void {
    this.showHistory = false;
    this.persistHistoryPanelState();
  }

  runResearch(): void {
    const q = this.query.trim();
    if (!q || this.isRunning) return;
    this.researchService.runResearch(q);
  }

  onQueryKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      this.runResearch();
    }
  }

  selectSession(session: ResearchSession): void {
    this.query = session.query || '';
    this.researchService.selectSession(session);
    if (window.innerWidth < 768) this.showHistory = false;
    this.persistHistoryPanelState();
  }

  deleteSession(session: ResearchSession, event: MouseEvent): void {
    event.stopPropagation();
    this.researchService.deleteSession(session.id);
  }

  savePreferences(): void {
    this.researchService.savePreferences({ ...this.preferences });
    this.showPreferences = false;
  }

  addUrl(): void {
    const url = this.newUrl.trim();
    if (!url) return;
    const urls = this.preferences.preferred_urls || [];
    if (!urls.includes(url)) {
      this.preferences.preferred_urls = [...urls, url];
    }
    this.newUrl = '';
  }

  removeUrl(url: string): void {
    this.preferences.preferred_urls = (this.preferences.preferred_urls || []).filter(u => u !== url);
  }

  setDepth(depth: 'quick' | 'standard' | 'thorough' | 'expert'): void {
    this.preferences.search_depth = depth;
  }

  getResult(): ResearchResult | null {
    return this.currentSession?.parsed_result ?? null;
  }

  getRawReply(): string {
    return (this.currentReply || this.currentSession?.last_reply || '').trim();
  }

  shouldShowRawReply(): boolean {
    return !this.isRunning && !this.getResult() && !!this.getRawReply();
  }

  getNormalizedResult(): {
    statusLabel: string;
    confidenceLevel: string | null;
    confidenceDetails: string[];
    executiveSummary: string[];
    bodyMarkdown: string | null;
    keyFindings: Array<{ text: string; sources: string[] }>;
    sources: Array<{ id: string; title: string; domain: string; date: string; url: string }>;
    conflictsGaps: string[];
    missingInfo: string[];
    blockers: string[];
    outputs: string[];
    evidence: string[];
    scope: string | null;
    hasAnySection: boolean;
  } | null {
    const raw = this.getResult();
    if (!raw) return null;
    const rawObj = raw as unknown as Record<string, unknown>;

    const confidenceDetails = this.asStringArray(rawObj['confidence_why'] ?? []);
    const executiveSummary = this.asStringArray(raw.executive_summary?.length ? raw.executive_summary : raw.summary);
    const bodyMarkdown = String(rawObj['body_markdown'] || rawObj['report_markdown'] || '').trim() || null;
    const keyFindings = this.normalizeKeyFindings(rawObj['key_findings']);
    const sources = this.normalizeSources(rawObj['sources']);
    const conflictsGaps = this.asStringArray(raw.conflicts_or_gaps).filter(v => v.toLowerCase() !== 'none');
    const missingInfo = this.asStringArray(raw.missing_info).filter(v => v.toLowerCase() !== 'none');
    const blockers = this.asStringArray(raw.blockers).filter(v => v.toLowerCase() !== 'none');
    const outputs = this.asStringArray(raw.outputs).filter(v => v.toLowerCase() !== 'none');
    const evidence = this.asStringArray(raw.evidence).filter(v => v.toLowerCase() !== 'none');
    const scope = (raw.research_scope || '').trim() || null;
    const confidenceLevel = this.normalizeConfidenceLevel(raw.confidence || this.currentSession?.confidence || null);
    const rawConfidenceText = typeof raw.confidence === 'string' ? raw.confidence.trim() : '';
    if (rawConfidenceText && !['high', 'medium', 'low'].includes(rawConfidenceText.toLowerCase())) {
      confidenceDetails.unshift(rawConfidenceText);
    }
    const hasAnySection = (
      executiveSummary.length > 0 ||
      !!bodyMarkdown ||
      keyFindings.length > 0 ||
      sources.length > 0 ||
      conflictsGaps.length > 0 ||
      missingInfo.length > 0 ||
      blockers.length > 0 ||
      outputs.length > 0 ||
      evidence.length > 0 ||
      !!scope
    );

    return {
      confidenceLevel,
      statusLabel: this.statusLabel_(this.currentSession?.status || raw.task_status || 'partial'),
      confidenceDetails,
      executiveSummary,
      bodyMarkdown,
      keyFindings,
      sources,
      conflictsGaps,
      missingInfo,
      blockers,
      outputs,
      evidence,
      scope,
      hasAnySection,
    };
  }

  resultSections(normalized: NonNullable<ReturnType<ResearchHubComponent['getNormalizedResult']>>): Array<{ id: string; label: string }> {
    const sections: Array<{ id: string; label: string; show: boolean }> = [
      { id: 'summary', label: 'Synthèse', show: normalized.executiveSummary.length > 0 },
      { id: 'report', label: 'Rapport', show: !!normalized.bodyMarkdown },
      { id: 'findings', label: 'Résultats clés', show: normalized.keyFindings.length > 0 },
      { id: 'sources', label: 'Sources', show: normalized.sources.length > 0 },
      { id: 'conflicts', label: 'Conflits', show: normalized.conflictsGaps.length > 0 },
      { id: 'missing', label: 'Manques', show: normalized.missingInfo.length > 0 },
      { id: 'blockers', label: 'Blocages', show: normalized.blockers.length > 0 },
      { id: 'outputs', label: 'Livrables', show: normalized.outputs.length > 0 },
      { id: 'evidence', label: 'Preuves', show: normalized.evidence.length > 0 },
      { id: 'scope', label: 'Périmètre', show: !!normalized.scope },
    ];
    return sections.filter(s => s.show).map(({ id, label }) => ({ id, label }));
  }

  scrollToSection(sectionId: string): void {
    const el = document.getElementById(`research-section-${sectionId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  renderMarkdown(content: string | null | undefined): SafeHtml {
    const raw = String(content || '').trim();
    if (!raw) return '';
    const html = marked.parse(raw, { breaks: true }) as string;
    return this.sanitizer.bypassSecurityTrustHtml(html);
  }

  statusLabel_(status: string): string {
    const map: Record<string, string> = {
      done: 'Terminé', partial: 'Partiel', blocked: 'Bloqué',
      failed: 'Échoué', running: 'En cours', idle: 'En attente',
      clarification_needed: 'Précisions requises', completed: 'Terminé',
    };
    return map[status] || status;
  }

  confidenceLabel(c: string | null): string {
    const map: Record<string, string> = { high: 'Élevée', medium: 'Moyenne', low: 'Faible' };
    return map[c || ''] || c || '';
  }

  formatRelative(v: string | null | undefined): string {
    return this.researchService.formatRelative(v);
  }

  isActiveSession(session: ResearchSession): boolean {
    return this.currentSession?.id === session.id;
  }

  getToolName(name: string | undefined): string {
    if (!name) return 'Outil';
    if (name === 'web_search') return 'Recherche web';
    if (name === 'web_extract') return 'Lecture de page';
    return name;
  }

  getToolInput(input: unknown): string {
    if (!input) return '';
    if (typeof input === 'string') return input.slice(0, 80);
    if (typeof input === 'object') {
      const q = (input as Record<string, unknown>)['query'] || (input as Record<string, unknown>)['url'];
      if (q) return String(q).slice(0, 80);
      return JSON.stringify(input).slice(0, 80);
    }
    return String(input).slice(0, 80);
  }

  trackSession(_: number, s: ResearchSession): string {
    return s.id;
  }

  private persistHistoryPanelState(): void {
    try {
      localStorage.setItem(ResearchHubComponent.HISTORY_PANEL_STORAGE_KEY, this.showHistory ? '1' : '0');
    } catch {
      // Ignore storage errors.
    }
  }

  private readHistoryPanelState(): boolean {
    try {
      return localStorage.getItem(ResearchHubComponent.HISTORY_PANEL_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  private asStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value
      .map(v => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean);
  }

  private normalizeKeyFindings(value: unknown): Array<{ text: string; sources: string[] }> {
    if (!Array.isArray(value)) return [];
    return value.map((item) => {
      if (typeof item === 'string') {
        return { text: item.trim(), sources: [] };
      }
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const text = typeof obj['text'] === 'string' ? obj['text'].trim() : '';
        const sources = Array.isArray(obj['sources'])
          ? obj['sources'].map(v => (typeof v === 'string' ? v.trim() : '')).filter(Boolean)
          : [];
        return { text, sources };
      }
      return { text: '', sources: [] };
    }).filter(v => !!v.text);
  }

  private normalizeSources(value: unknown): Array<{ id: string; title: string; domain: string; date: string; url: string }> {
    if (!Array.isArray(value)) return [];
    return value.map((item, index) => {
      const obj = (item && typeof item === 'object') ? item as Record<string, unknown> : {};
      const id = typeof obj['id'] === 'string' && obj['id'].trim() ? obj['id'].trim() : `S${index + 1}`;
      const title = typeof obj['title'] === 'string' && obj['title'].trim() ? obj['title'].trim() : 'Source';
      const domain = typeof obj['domain'] === 'string' ? obj['domain'].trim() : '';
      const date = typeof obj['date'] === 'string' ? obj['date'].trim() : '';
      const url = typeof obj['url'] === 'string' ? obj['url'].trim() : '';
      return { id, title, domain, date, url };
    }).filter(v => !!v.title);
  }

  private normalizeConfidenceLevel(value: string | null | undefined): 'high' | 'medium' | 'low' | null {
    const v = String(value || '').toLowerCase();
    if (!v) return null;
    if (v.includes('high') || v.includes('élev')) return 'high';
    if (v.includes('medium') || v.includes('moyen') || v.includes('moyenne')) return 'medium';
    if (v.includes('low') || v.includes('faible')) return 'low';
    return null;
  }

  private normalizePreferences(value: Partial<ResearchPreferences> | null | undefined): ResearchPreferences {
    const searchDepth = value?.search_depth === 'quick' || value?.search_depth === 'standard' || value?.search_depth === 'thorough'
      ? value.search_depth
      : 'thorough';
    return {
      preferred_urls: Array.isArray(value?.preferred_urls) ? value.preferred_urls : [],
      language: value?.language || 'fr',
      search_depth: searchDepth,
      custom_instructions: value?.custom_instructions || '',
    };
  }
}
