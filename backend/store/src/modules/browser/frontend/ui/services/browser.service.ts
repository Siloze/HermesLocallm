import { Injectable } from '@angular/core';
import { BehaviorSubject, Subscription } from 'rxjs';

import {
  BrowserSseEvent,
  BrowserTransportService,
} from '@platform-core/services/browser-transport.service';

export interface BrowserRuntimeHealth {
  ready: boolean;
  runtime?: string;
  skill_installed: boolean;
  skill_path: string | null;
  agent_browser?: string | null;
  node: string | null;
  npx: string | null;
  playwright_cli: string | null;
  browser_executable: string | null;
  browser_tool_ready?: boolean;
  browser_tool_error?: string | null;
  missing_shared_libs: string[];
}

export interface BrowserArtifact {
  name: string;
  size: number;
  url: string;
}

export interface BrowserSession {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  start_url?: string | null;
  query?: string | null;
  status: 'idle' | 'preparing' | 'running' | 'completed' | 'error';
  gateway_session_key?: string | null;
  current_url?: string | null;
  page_title?: string | null;
  last_instruction?: string | null;
  last_reply?: string | null;
  last_error?: string | null;
  last_run_at?: string | null;
  event_count?: number;
  artifact_count?: number;
  artifacts?: BrowserArtifact[];
}

export interface BrowserEventRecord {
  id: string;
  kind: string;
  created_at: string;
  delta?: string;
  reply?: string;
  detail?: string;
  name?: string;
  status?: string;
  input?: unknown;
  output?: unknown;
  instruction?: string;
  start_url?: string | null;
}

export interface BrowserPageState {
  current_url?: string | null;
  page_title?: string | null;
  artifacts: BrowserArtifact[];
}

export type BrowserPreviewState = 'idle' | 'loading' | 'ready' | 'error';

interface BrowserStatusResponse {
  runtime: BrowserRuntimeHealth;
  total_sessions: number;
  active_sessions: number;
}

interface BrowserSessionsResponse {
  sessions: BrowserSession[];
  total: number;
}

interface BrowserSessionResponse extends BrowserSession {}

interface BrowserEventsResponse {
  events: BrowserEventRecord[];
  total: number;
}

interface BrowserStreamEvent {
  event:
    | 'session'
    | 'runtime'
    | 'status'
    | 'assistant_delta'
    | 'assistant_replace'
    | 'assistant'
    | 'tool_call'
    | 'tool_call_update'
    | 'page_state'
    | 'error'
    | 'done';
  data: Record<string, unknown>;
}

@Injectable({ providedIn: 'root' })
export class BrowserService {
  private readonly basePath = '/platform/backend/m/browser';

  private readonly _runtime = new BehaviorSubject<BrowserRuntimeHealth | null>(null);
  private readonly _sessions = new BehaviorSubject<BrowserSession[]>([]);
  private readonly _currentSession = new BehaviorSubject<BrowserSession | null>(null);
  private readonly _events = new BehaviorSubject<BrowserEventRecord[]>([]);
  private readonly _pageState = new BehaviorSubject<BrowserPageState | null>(null);
  private readonly _previewUrl = new BehaviorSubject<string | null>(null);
  private readonly _previewState = new BehaviorSubject<BrowserPreviewState>('idle');
  private readonly _currentReply = new BehaviorSubject<string>('');
  private readonly _statusLabel = new BehaviorSubject<string>('Ready');
  private readonly _isLoading = new BehaviorSubject<boolean>(false);
  private readonly _isRunning = new BehaviorSubject<boolean>(false);
  private readonly _error = new BehaviorSubject<string | null>(null);

  readonly runtime$ = this._runtime.asObservable();
  readonly sessions$ = this._sessions.asObservable();
  readonly currentSession$ = this._currentSession.asObservable();
  readonly events$ = this._events.asObservable();
  readonly pageState$ = this._pageState.asObservable();
  readonly previewUrl$ = this._previewUrl.asObservable();
  readonly previewState$ = this._previewState.asObservable();
  readonly currentReply$ = this._currentReply.asObservable();
  readonly statusLabel$ = this._statusLabel.asObservable();
  readonly isLoading$ = this._isLoading.asObservable();
  readonly isRunning$ = this._isRunning.asObservable();
  readonly error$ = this._error.asObservable();

  private activeRunSubscription: Subscription | null = null;

  constructor(private readonly transport: BrowserTransportService) {}

  loadStatus(): void {
    this.transport.get<BrowserStatusResponse>(`${this.basePath}/status`).subscribe({
      next: (response) => this._runtime.next(response.runtime),
      error: (error) => {
        console.error('Failed to load browser status', error);
      },
    });
  }

  loadSessions(selectFirst: boolean = true): void {
    this._isLoading.next(true);
    this.transport.get<BrowserSessionsResponse>(`${this.basePath}/sessions`).subscribe({
      next: (response) => {
        const sessions = response.sessions || [];
        this._sessions.next(sessions);
        this._isLoading.next(false);

        const currentId = this._currentSession.value?.id;
        const currentSession = currentId ? sessions.find((item) => item.id === currentId) || null : null;
        if (currentSession) {
          this.selectSession(currentSession.id);
          return;
        }
        if (selectFirst && sessions.length > 0) {
          this.selectSession(sessions[0].id);
        } else if (!sessions.length) {
          this._currentSession.next(null);
          this._events.next([]);
          this._pageState.next(null);
          this.setPreview(null, 'idle');
          this._currentReply.next('');
        }
      },
      error: (error) => {
        console.error('Failed to load browser sessions', error);
        this._isLoading.next(false);
      },
    });
  }

  createSession(
    title?: string,
    startUrl?: string,
    onCreated?: (session: BrowserSession) => void,
  ): void {
    this.transport.post<BrowserSessionResponse>(`${this.basePath}/sessions`, {
      title: title || null,
      start_url: startUrl || null,
    }).subscribe({
      next: (session) => {
        this._sessions.next([session, ...this._sessions.value.filter((item) => item.id !== session.id)]);
        this.selectSession(session.id);
        onCreated?.(session);
      },
      error: (error) => {
        console.error('Failed to create browser session', error);
        this._error.next('Impossible de créer une session browser.');
      },
    });
  }

  selectSession(sessionId: string): void {
    this._isLoading.next(true);
    this.transport.get<BrowserSessionResponse>(`${this.basePath}/sessions/${encodeURIComponent(sessionId)}`).subscribe({
      next: (session) => {
        this._currentSession.next(session);
        this._currentReply.next(session.last_reply || '');
        this._statusLabel.next(this.labelForStatus(session.status));
        this._error.next(session.last_error || null);
        this._pageState.next({
          current_url: session.current_url || session.start_url || null,
          page_title: session.page_title || null,
          artifacts: session.artifacts || [],
        });
        this.loadPreviewFromArtifacts(session.artifacts || []);
        this.loadSessionEvents(session.id);
      },
      error: (error) => {
        console.error('Failed to load browser session', error);
        this._isLoading.next(false);
      },
    });
  }

  deleteSession(sessionId: string): void {
    this.transport.delete<{ success: boolean }>(`${this.basePath}/sessions/${encodeURIComponent(sessionId)}`).subscribe({
      next: () => {
        const remaining = this._sessions.value.filter((item) => item.id !== sessionId);
        this._sessions.next(remaining);
        if (this._currentSession.value?.id === sessionId) {
          if (remaining.length > 0) {
            this.selectSession(remaining[0].id);
          } else {
            this._currentSession.next(null);
            this._events.next([]);
            this._pageState.next(null);
            this.setPreview(null, 'idle');
            this._currentReply.next('');
          }
        }
      },
      error: (error) => {
        console.error('Failed to delete browser session', error);
        this._error.next('Impossible de supprimer la session browser.');
      },
    });
  }

  prepareRuntime(): void {
    this._statusLabel.next('Preparing runtime...');
    this.transport.post<{ runtime: BrowserRuntimeHealth }>(`${this.basePath}/prepare`, {}).subscribe({
      next: (response) => {
        this._runtime.next(response.runtime);
        this._statusLabel.next(response.runtime.ready ? 'Runtime ready' : 'Runtime degraded');
        this._error.next(response.runtime.ready ? null : 'Le runtime browser Hermes n’est pas prêt.');
      },
      error: (error) => {
        console.error('Failed to prepare browser runtime', error);
        this._statusLabel.next('Runtime error');
        this._error.next('Préparation du runtime browser Hermes impossible.');
      },
    });
  }

  runInstruction(
    instruction: string,
    startUrl?: string,
    autoPrepare: boolean = true,
    sessionOverride?: BrowserSession | null,
  ): void {
    const session = sessionOverride || this._currentSession.value;
    const prompt = instruction.trim();
    if (!session || !prompt || this._isRunning.value) {
      return;
    }

    this.stopRunStream();
    this._isRunning.next(true);
    this._error.next(null);
    this._statusLabel.next('Running...');

    this.activeRunSubscription = this.transport.streamSse<BrowserStreamEvent>(
      `${this.basePath}/sessions/${encodeURIComponent(session.id)}/run`,
      {
        method: 'POST',
        body: {
          instruction: prompt,
          start_url: startUrl || null,
          auto_prepare: autoPrepare,
          viewport: { width: 1920, height: 1080 },
          device_scale_factor: 1,
          is_mobile: false,
        },
        mapEvent: (event) => this.mapStreamEvent(event),
      },
    ).subscribe({
      next: (event) => this.handleStreamEvent(event),
      error: (error) => {
        console.error('Browser stream failed', error);
        this._isRunning.next(false);
        this._statusLabel.next('Run failed');
        this._error.next('Le stream browser a échoué.');
      },
      complete: () => {
        this._isRunning.next(false);
        this.activeRunSubscription = null;
      },
    });
  }

  getStatusLabelSnapshot(): string {
    return this._statusLabel.value;
  }

  private loadSessionEvents(sessionId: string): void {
    this.transport.get<BrowserEventsResponse>(
      `${this.basePath}/sessions/${encodeURIComponent(sessionId)}/events`,
      { query: { limit: 200 } },
    ).subscribe({
      next: (response) => {
        this._events.next(response.events || []);
        this._isLoading.next(false);
      },
      error: (error) => {
        console.error('Failed to load browser events', error);
        this._isLoading.next(false);
      },
    });
  }

  private handleStreamEvent(event: BrowserStreamEvent): void {
    switch (event.event) {
      case 'session': {
        const session = event.data['session'];
        if (!session || typeof session !== 'object') {
          return;
        }
        const nextSession = session as BrowserSession;
        this._currentSession.next(nextSession);
        this._sessions.next(this.mergeSession(nextSession));
        this._statusLabel.next(this.labelForStatus(nextSession.status));
        this._pageState.next({
          current_url: nextSession.current_url || nextSession.start_url || null,
          page_title: nextSession.page_title || null,
          artifacts: nextSession.artifacts || this._pageState.value?.artifacts || [],
        });
        this.loadPreviewFromArtifacts(nextSession.artifacts || this._pageState.value?.artifacts || []);
        this._currentReply.next(nextSession.last_reply || this._currentReply.value);
        this._error.next(nextSession.last_error || null);
        return;
      }
      case 'runtime': {
        const runtime = event.data['runtime'];
        if (runtime && typeof runtime === 'object') {
          this._runtime.next(runtime as BrowserRuntimeHealth);
        }
        const status = this.readString(event.data['status']);
        if (status) {
          this._statusLabel.next(
            status === 'ready'
              ? 'Runtime ready'
              : status === 'degraded'
                ? 'Runtime degraded'
                : 'Preparing runtime...',
          );
        }
        return;
      }
      case 'status': {
        this._statusLabel.next(this.readString(event.data['label']) || 'Running...');
        return;
      }
      case 'assistant_delta': {
        const delta = this.readString(event.data['delta']) || '';
        const reply = this.readString(event.data['reply']);
        this._currentReply.next(reply || `${this._currentReply.value}${delta}`);
        this.appendEvent({
          id: `live-${Date.now()}`,
          kind: 'assistant_delta',
          created_at: new Date().toISOString(),
          delta,
          reply: reply || this._currentReply.value,
        });
        return;
      }
      case 'assistant_replace': {
        const reply = this.readString(event.data['reply']) || '';
        this._currentReply.next(reply);
        this.appendEvent({
          id: `replace-${Date.now()}`,
          kind: 'assistant_replace',
          created_at: new Date().toISOString(),
          reply,
        });
        return;
      }
      case 'assistant': {
        const reply = this.readString(event.data['reply']) || this._currentReply.value;
        this._currentReply.next(reply);
        this.appendEvent({
          id: `assistant-${Date.now()}`,
          kind: 'assistant_final',
          created_at: new Date().toISOString(),
          reply,
        });
        return;
      }
      case 'tool_call': {
        this.appendEvent({
          id: this.readString(event.data['id']) || `tool-${Date.now()}`,
          kind: 'tool_call',
          created_at: this.readString(event.data['created_at']) || new Date().toISOString(),
          name: this.readString(event.data['name']) || 'Tool',
          status: this.readString(event.data['status']) || 'running',
          input: event.data['input'],
        });
        return;
      }
      case 'tool_call_update': {
        this.appendEvent({
          id: `${this.readString(event.data['id']) || `tool-update-${Date.now()}`}-${Date.now()}`,
          kind: 'tool_call_update',
          created_at: this.readString(event.data['created_at']) || new Date().toISOString(),
          name: this.readString(event.data['name']) || 'Tool',
          status: this.readString(event.data['status']) || 'running',
          output: event.data['output'],
        });
        return;
      }
      case 'page_state': {
        const nextPageState = {
          current_url: this.readString(event.data['current_url']) || null,
          page_title: this.readString(event.data['page_title']) || null,
          artifacts: Array.isArray(event.data['artifacts']) ? (event.data['artifacts'] as BrowserArtifact[]) : [],
        };
        this._pageState.next(nextPageState);
        this.loadPreviewFromArtifacts(nextPageState.artifacts);
        return;
      }
      case 'error': {
        this._error.next(this.readString(event.data['detail']) || 'Browser run failed.');
        this._statusLabel.next('Run failed');
        this._isRunning.next(false);
        return;
      }
      case 'done': {
        this._isRunning.next(false);
        const currentSession = this._currentSession.value;
        if (currentSession) {
          this.selectSession(currentSession.id);
        }
        return;
      }
    }
  }

  private mapStreamEvent(event: BrowserSseEvent<string>): BrowserStreamEvent | null {
    const allowedEvents = new Set([
      'session',
      'runtime',
      'status',
      'assistant_delta',
      'assistant_replace',
      'assistant',
      'tool_call',
      'tool_call_update',
      'page_state',
      'error',
      'done',
    ]);
    if (!allowedEvents.has(event.event)) {
      return null;
    }
    try {
      return {
        event: event.event as BrowserStreamEvent['event'],
        data: JSON.parse(event.data || '{}') as Record<string, unknown>,
      };
    } catch {
      return {
        event: event.event as BrowserStreamEvent['event'],
        data: {},
      };
    }
  }

  private mergeSession(session: BrowserSession): BrowserSession[] {
    const existing = this._sessions.value.filter((item) => item.id !== session.id);
    return [session, ...existing].sort((left, right) =>
      (right.updated_at || '').localeCompare(left.updated_at || ''),
    );
  }

  private appendEvent(event: BrowserEventRecord): void {
    this._events.next([...this._events.value, event].slice(-200));
  }

  private stopRunStream(): void {
    this.activeRunSubscription?.unsubscribe();
    this.activeRunSubscription = null;
  }

  private loadPreviewFromArtifacts(artifacts: BrowserArtifact[]): void {
    const visual = [...artifacts].reverse().find((artifact) => /\.(png|jpg|jpeg|webp)$/i.test(artifact.name)) || null;
    if (!visual?.url) {
      this.setPreview(null, 'idle');
      return;
    }

    this.setPreview(null, 'loading');
    this.transport.getBlob(visual.url).subscribe({
      next: (blob) => {
        void this.blobToDataUrl(blob)
          .then((dataUrl) => {
            this.setPreview(dataUrl, 'ready');
          })
          .catch((error: unknown) => {
            console.error('Failed to decode browser preview artifact', error);
            this.setPreview(null, 'error');
          });
      },
      error: (error) => {
        console.error('Failed to load browser preview artifact', error);
        this.setPreview(null, 'error');
      },
    });
  }

  private setPreview(url: string | null, state: BrowserPreviewState): void {
    this._previewUrl.next(url);
    this._previewState.next(state);
  }

  private blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          resolve(reader.result);
          return;
        }
        reject(new Error('Unexpected FileReader result type'));
      };
      reader.onerror = () => reject(reader.error || new Error('Failed to read blob'));
      reader.readAsDataURL(blob);
    });
  }

  private labelForStatus(status: BrowserSession['status'] | string | null | undefined): string {
    switch ((status || '').toString()) {
      case 'preparing':
        return 'Préparation du runtime';
      case 'running':
        return 'Navigation en cours';
      case 'completed':
        return 'Terminé';
      case 'error':
        return 'Erreur';
      default:
        return 'Prêt';
    }
  }

  private readString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value : null;
  }
}
