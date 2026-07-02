import { Injectable } from '@angular/core';
import { BehaviorSubject, Subscription } from 'rxjs';

import { BrowserTransportService, BrowserSseEvent } from '@platform-core/services/browser-transport.service';

export interface ResearchSession {
  id: string;
  query: string;
  title: string;
  status: 'idle' | 'running' | 'done' | 'partial' | 'blocked' | 'failed' | 'clarification_needed' | 'completed';
  created_at: string;
  updated_at: string;
  last_reply: string | null;
  parsed_result: ResearchResult | null;
  last_error: string | null;
  last_run_at: string | null;
  source_count: number;
  confidence: 'high' | 'medium' | 'low' | null;
}

export interface ResearchResult {
  has_contract: boolean;
  task_status: string;
  success: boolean;
  summary: string[];
  missing_info: string[];
  blockers: string[];
  outputs: string[];
  evidence: string[];
  research_scope: string;
  research_status: string;
  executive_summary: string[];
  body_markdown?: string;
  key_findings: Array<{ text: string; sources: string[]; confidence?: string; verified_primary?: boolean }>;
  sources: Array<{ id: string; title: string; domain: string; date: string; url: string }>;
  conflicts_or_gaps: string[];
  confidence: 'high' | 'medium' | 'low';
  confidence_why?: string[];
  workflow?: ResearchWorkflowMeta;
}

/** Telemetry about how the workflow reached the report. */
export interface ResearchWorkflowMeta {
  total_claims: number;
  contradictions: number;
  open_questions: number;
  verified_primary: number;
  batch_novelty: number[];
}

export type ResearchDepth = 'quick' | 'standard' | 'thorough' | 'expert';

export interface ResearchPreferences {
  preferred_urls: string[];
  language: string;
  search_depth: ResearchDepth;
  custom_instructions: string;
}

/** A workflow phase boundary emitted by the backend orchestrator. */
export interface ResearchPhaseEvent {
  phase: string;
  label: string;
  index: number;
  total: number;
}

/** Live counters surfaced during the run. */
export interface ResearchMetrics {
  urls_found: number;
  urls_selected: number;
  claims: number;
  batch: number;
  batches: number;
}

/** A timeline log line from the workflow. */
export interface ResearchNote {
  text: string;
}

export type ResearchStreamEvent =
  | { type: 'session'; session: ResearchSession }
  | { type: 'status'; status: string; label: string }
  | { type: 'phase'; phase: string; label: string; index: number; total: number }
  | { type: 'metric'; urls_found: number; urls_selected: number; claims: number; batch: number; batches: number }
  | { type: 'note'; text: string }
  | { type: 'assistant_delta'; delta: string; reply: string; created_at: string }
  | { type: 'assistant_replace'; reply: string; created_at: string }
  | { type: 'assistant'; reply: string; created_at: string }
  | { type: 'tool_call'; id: string; name: string; status: string; input: unknown; created_at: string }
  | { type: 'tool_call_update'; id: string; name: string; status: string; output: unknown; created_at: string }
  | { type: 'result'; parsed: ResearchResult }
  | { type: 'error'; detail: string }
  | { type: 'done'; ok: boolean; session_id?: string };

const BASE = '/platform/backend/m/research';
const DEFAULT_RESEARCH_PREFERENCES: ResearchPreferences = {
  preferred_urls: [],
  language: 'fr',
  search_depth: 'thorough',
  custom_instructions: '',
};

@Injectable({ providedIn: 'root' })
export class ResearchService {
  private static readonly CURRENT_SESSION_STORAGE_KEY = 'openclaw_research_current_session_id';
  private static readonly RUNNING_SESSION_POLL_MS = 2500;

  private readonly _sessions = new BehaviorSubject<ResearchSession[]>([]);
  private readonly _currentSession = new BehaviorSubject<ResearchSession | null>(null);
  private readonly _preferences = new BehaviorSubject<ResearchPreferences>({ ...DEFAULT_RESEARCH_PREFERENCES });
  private readonly _isRunning = new BehaviorSubject(false);
  private readonly _currentReply = new BehaviorSubject('');
  private readonly _statusLabel = new BehaviorSubject('');
  private readonly _error = new BehaviorSubject<string | null>(null);
  private readonly _toolCalls = new BehaviorSubject<ResearchStreamEvent[]>([]);
  private readonly _currentPhase = new BehaviorSubject<ResearchPhaseEvent | null>(null);
  private readonly _metrics = new BehaviorSubject<ResearchMetrics | null>(null);
  private readonly _notes = new BehaviorSubject<ResearchNote[]>([]);

  readonly sessions$ = this._sessions.asObservable();
  readonly currentSession$ = this._currentSession.asObservable();
  readonly preferences$ = this._preferences.asObservable();
  readonly isRunning$ = this._isRunning.asObservable();
  readonly currentReply$ = this._currentReply.asObservable();
  readonly statusLabel$ = this._statusLabel.asObservable();
  readonly error$ = this._error.asObservable();
  readonly toolCalls$ = this._toolCalls.asObservable();
  readonly currentPhase$ = this._currentPhase.asObservable();
  readonly metrics$ = this._metrics.asObservable();
  readonly notes$ = this._notes.asObservable();

  private activeRunSub: Subscription | null = null;
  private runningSessionPollHandle: number | null = null;

  constructor(private readonly transport: BrowserTransportService) {}

  loadSessions(selectId?: string): void {
    this.transport.get<{ sessions: ResearchSession[] }>(`${BASE}/sessions`).subscribe({
      next: (res) => {
        const sessions = res.sessions || [];
        this._sessions.next(sessions);
        this.reconcileCurrentSession(sessions, selectId);
      },
    });
  }

  loadPreferences(): void {
    this.transport.get<Partial<ResearchPreferences>>(`${BASE}/preferences`).subscribe({
      next: (prefs) => this._preferences.next(this.normalizePreferences(prefs)),
    });
  }

  savePreferences(prefs: Partial<ResearchPreferences>): void {
    this.transport.put<Partial<ResearchPreferences>>(`${BASE}/preferences`, prefs).subscribe({
      next: (updated) => this._preferences.next(this.normalizePreferences(updated)),
    });
  }

  selectSession(session: ResearchSession): void {
    this.setCurrentSession(session, true);
    this.persistCurrentSessionId(session.id);
    if (session.status === 'running') {
      this.loadSessionEvents(session.id);
    }
  }

  /** Fetch the persisted workflow timeline and replay it into the progress observables. */
  loadSessionEvents(sessionId: string): void {
    this.transport
      .get<{ events: Array<Record<string, unknown>> }>(`${BASE}/sessions/${sessionId}/events`)
      .subscribe({
        next: (res) => this.replayTimeline(res.events || []),
        error: () => { /* timeline replay is best-effort */ },
      });
  }

  private replayTimeline(events: Array<Record<string, unknown>>): void {
    let phase: ResearchPhaseEvent | null = null;
    let metrics: ResearchMetrics | null = null;
    const notes: ResearchNote[] = [];

    for (const ev of events) {
      switch (ev['kind']) {
        case 'phase':
          phase = {
            phase: String(ev['phase'] || ''),
            label: String(ev['label'] || ''),
            index: Number(ev['index'] || 0),
            total: Number(ev['total'] || 0),
          };
          break;
        case 'metric':
          metrics = {
            urls_found: Number(ev['urls_found'] || 0),
            urls_selected: Number(ev['urls_selected'] || 0),
            claims: Number(ev['claims'] || 0),
            batch: Number(ev['batch'] || 0),
            batches: Number(ev['batches'] || 0),
          };
          break;
        case 'note':
          notes.push({ text: String(ev['text'] || '') });
          break;
      }
    }

    if (phase) this._currentPhase.next(phase);
    if (metrics) this._metrics.next(metrics);
    this._notes.next(notes);
  }

  deleteSession(sessionId: string): void {
    this.transport.delete<{ success: boolean }>(`${BASE}/sessions/${sessionId}`).subscribe({
      next: () => {
        const updated = this._sessions.getValue().filter(s => s.id !== sessionId);
        this._sessions.next(updated);
        if (this._currentSession.getValue()?.id === sessionId) {
          this.setCurrentSession(null, true);
          this.clearCurrentSessionId();
        }
      },
    });
  }

  runResearch(query: string): void {
    if (this._isRunning.getValue()) return;

    this._isRunning.next(true);
    this._currentReply.next('');
    this._error.next(null);
    this._toolCalls.next([]);
    this._currentPhase.next(null);
    this._metrics.next(null);
    this._notes.next([]);
    this._statusLabel.next('Démarrage…');

    this.transport.post<ResearchSession>(`${BASE}/sessions`, { query }).subscribe({
      next: (session) => {
        this.setCurrentSession(session, true);
        this.persistCurrentSessionId(session.id);
        this._sessions.next([session, ...this._sessions.getValue()]);
        this._startStream(session.id, query);
      },
      error: (err) => {
        this._error.next(err?.error?.detail || 'Erreur lors de la création de la session.');
        this._isRunning.next(false);
        this._statusLabel.next('');
      },
    });
  }

  refreshCurrentSession(): void {
    const current = this._currentSession.getValue();
    if (!current?.id) {
      return;
    }
    this.transport.get<ResearchSession>(`${BASE}/sessions/${current.id}`).subscribe({
      next: (session) => {
        this.mergeSession(session);
        this.setCurrentSession(session, false);
        if (session.status === 'running') {
          this.startRunningSessionPoll(session.id);
        } else {
          this.stopRunningSessionPoll();
        }
      },
    });
  }

  private _startStream(sessionId: string, query: string): void {
    if (this.activeRunSub) {
      this.activeRunSub.unsubscribe();
      this.activeRunSub = null;
    }

    this.activeRunSub = this.transport.streamSse<ResearchStreamEvent>(
      `${BASE}/sessions/${sessionId}/run`,
      {
        method: 'POST',
        body: { query },
        mapEvent: (raw: BrowserSseEvent) => {
          const eventType = raw.event || 'message';
          try {
            const data = typeof raw.data === 'string' ? JSON.parse(raw.data) : raw.data;
            return { type: eventType, ...data } as ResearchStreamEvent;
          } catch {
            return null;
          }
        },
      },
    ).subscribe({
      next: (event) => this._handleEvent(event),
      error: (err) => {
        this._error.next('Le stream de recherche a échoué.');
        this._isRunning.next(false);
        this._statusLabel.next('');
        this.stopRunningSessionPoll();
      },
      complete: () => {
        if (this._isRunning.getValue()) {
          this._isRunning.next(false);
          this._statusLabel.next('');
        }
        this.stopRunningSessionPoll();
      },
    });
  }

  private _handleEvent(event: ResearchStreamEvent): void {
    switch (event.type) {
      case 'session':
        this.mergeSession(event.session);
        this.setCurrentSession(event.session, false);
        if (event.session.status === 'running') {
          this.startRunningSessionPoll(event.session.id);
        } else {
          this.stopRunningSessionPoll();
        }
        break;
      case 'status':
        this._statusLabel.next(event.label || '');
        break;
      case 'phase':
        this._currentPhase.next({
          phase: event.phase,
          label: event.label,
          index: event.index,
          total: event.total,
        });
        this._statusLabel.next(event.label || '');
        break;
      case 'metric':
        this._metrics.next({
          urls_found: event.urls_found,
          urls_selected: event.urls_selected,
          claims: event.claims,
          batch: event.batch,
          batches: event.batches,
        });
        break;
      case 'note':
        this._notes.next([...this._notes.getValue(), { text: event.text }]);
        break;
      case 'assistant_delta':
        this._currentReply.next(event.reply || '');
        break;
      case 'assistant_replace':
        this._currentReply.next(event.reply || '');
        break;
      case 'assistant':
        this._currentReply.next(event.reply || '');
        break;
      case 'tool_call':
      case 'tool_call_update': {
        const current = this._toolCalls.getValue();
        const idx = current.findIndex(
          t => 'id' in t && 'id' in event && t.id === event.id,
        );
        if (idx >= 0) {
          const updated = [...current];
          updated[idx] = event;
          this._toolCalls.next(updated);
        } else {
          this._toolCalls.next([...current, event]);
        }
        break;
      }
      case 'result':
        break;
      case 'error':
        this._error.next(event.detail || 'Erreur inconnue.');
        break;
      case 'done':
        this._isRunning.next(false);
        this._statusLabel.next('');
        this.stopRunningSessionPoll();
        if (event.ok) {
          this.loadSessions();
        }
        break;
    }
  }

  private setCurrentSession(session: ResearchSession | null, resetTransientState: boolean): void {
    this._currentSession.next(session);
    if (!session) {
      this._currentReply.next('');
      this._error.next(null);
      this._toolCalls.next([]);
      this._currentPhase.next(null);
      this._metrics.next(null);
      this._notes.next([]);
      this._isRunning.next(false);
      this.stopRunningSessionPoll();
      return;
    }

    this._currentReply.next(session.last_reply || '');
    this._error.next(session.last_error || null);
    if (resetTransientState) {
      this._toolCalls.next([]);
      this._currentPhase.next(null);
      this._metrics.next(null);
      this._notes.next([]);
    }
    this._isRunning.next(session.status === 'running');
  }

  private mergeSession(session: ResearchSession): void {
    const sessions = this._sessions.getValue();
    const idx = sessions.findIndex(s => s.id === session.id);
    if (idx >= 0) {
      const updated = [...sessions];
      updated[idx] = session;
      this._sessions.next(updated);
    } else {
      this._sessions.next([session, ...sessions]);
    }
  }

  private reconcileCurrentSession(sessions: ResearchSession[], selectId?: string): void {
    const current = this._currentSession.getValue();
    const persistedId = this.readCurrentSessionId();

    const selected =
      (selectId && sessions.find((session) => session.id === selectId)) ||
      (current?.id ? sessions.find((session) => session.id === current.id) || null : null) ||
      (persistedId ? sessions.find((session) => session.id === persistedId) || null : null) ||
      sessions.find((session) => session.status === 'running') ||
      null;

    if (selected) {
      this.setCurrentSession(selected, false);
      this.persistCurrentSessionId(selected.id);
      if (selected.status === 'running') {
        this.loadSessionEvents(selected.id);
        this.startRunningSessionPoll(selected.id);
      } else {
        this.stopRunningSessionPoll();
      }
      return;
    }

    this.setCurrentSession(null, true);
    this.clearCurrentSessionId();
  }

  private startRunningSessionPoll(sessionId: string): void {
    const targetId = String(sessionId || '').trim();
    if (!targetId) {
      return;
    }
    this.stopRunningSessionPoll();
    this.runningSessionPollHandle = window.setInterval(() => {
      this.transport.get<ResearchSession>(`${BASE}/sessions/${targetId}`).subscribe({
        next: (session) => {
          this.mergeSession(session);
          const currentId = this._currentSession.getValue()?.id || '';
          if (currentId !== session.id) {
            return;
          }
          this.setCurrentSession(session, false);
          if (session.status === 'running') {
            // Keep the workflow timeline advancing when not the streaming client.
            this.loadSessionEvents(session.id);
          } else {
            this.stopRunningSessionPoll();
            this.loadSessions(session.id);
          }
        },
        error: () => {
          // Keep polling; the next refresh may succeed.
        },
      });
    }, ResearchService.RUNNING_SESSION_POLL_MS);
  }

  private stopRunningSessionPoll(): void {
    if (this.runningSessionPollHandle !== null) {
      window.clearInterval(this.runningSessionPollHandle);
      this.runningSessionPollHandle = null;
    }
  }

  private normalizePreferences(prefs: Partial<ResearchPreferences> | null | undefined): ResearchPreferences {
    const rawDepth = prefs?.search_depth;
    const searchDepth: ResearchDepth =
      rawDepth === 'quick' || rawDepth === 'standard' || rawDepth === 'thorough' || rawDepth === 'expert'
        ? rawDepth
        : DEFAULT_RESEARCH_PREFERENCES.search_depth;

    return {
      preferred_urls: Array.isArray(prefs?.preferred_urls)
        ? prefs.preferred_urls.map(url => String(url || '').trim()).filter(Boolean)
        : [],
      language: String(prefs?.language || DEFAULT_RESEARCH_PREFERENCES.language),
      search_depth: searchDepth,
      custom_instructions: String(prefs?.custom_instructions || ''),
    };
  }

  private persistCurrentSessionId(sessionId: string): void {
    try {
      localStorage.setItem(ResearchService.CURRENT_SESSION_STORAGE_KEY, sessionId);
    } catch {
      // Ignore storage errors in private mode / disabled storage.
    }
  }

  private readCurrentSessionId(): string | null {
    try {
      const value = localStorage.getItem(ResearchService.CURRENT_SESSION_STORAGE_KEY);
      return value && value.trim() ? value.trim() : null;
    } catch {
      return null;
    }
  }

  private clearCurrentSessionId(): void {
    try {
      localStorage.removeItem(ResearchService.CURRENT_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  formatRelative(value: string | null | undefined): string {
    if (!value) return '';
    const date = new Date(value);
    const diffMs = Date.now() - date.getTime();
    if (Number.isNaN(diffMs)) return value;
    const diffMinutes = Math.floor(diffMs / 60000);
    if (diffMinutes <= 0) return "à l'instant";
    if (diffMinutes < 60) return `il y a ${diffMinutes} min`;
    const diffHours = Math.floor(diffMinutes / 60);
    if (diffHours < 24) return `il y a ${diffHours} h`;
    return `il y a ${Math.floor(diffHours / 24)} j`;
  }
}
