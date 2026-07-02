import { Observable, of } from 'rxjs';

import { BrowserTransportService } from '@platform-core/services/browser-transport.service';
import { ResearchService, ResearchSession } from './research.service';

class BrowserTransportStub {
  sessionsResponse: { sessions: ResearchSession[] } = { sessions: [] };

  get<T>(url?: string): Observable<T> {
    if (url?.endsWith('/sessions')) {
      return of(this.sessionsResponse as T);
    }
    if (url?.includes('/sessions/')) {
      const sessionId = url.split('/sessions/')[1]?.split('?')[0]?.split('/')[0];
      const session = this.sessionsResponse.sessions.find((entry) => entry.id === sessionId) || null;
      return of(session as T);
    }
    return of({} as T);
  }

  post<T>(): Observable<T> {
    return of({} as T);
  }

  put<T>(): Observable<T> {
    return of({} as T);
  }

  delete<T>(): Observable<T> {
    return of({ success: true } as T);
  }

  streamSse<T>(): Observable<T> {
    return of();
  }
}

describe('ResearchService', () => {
  let service: ResearchService;
  let transport: BrowserTransportStub;

  const runningSession: ResearchSession = {
    id: 'research-running',
    query: 'Quel est l’état du marché ?',
    title: 'Quel est l’état du marché ?',
    status: 'running',
    created_at: '2026-05-01T10:00:00.000Z',
    updated_at: '2026-05-01T10:01:00.000Z',
    last_reply: 'Réponse partielle',
    parsed_result: null,
    last_error: null,
    last_run_at: '2026-05-01T10:01:00.000Z',
    source_count: 0,
    confidence: null,
  };

  const completedSession: ResearchSession = {
    ...runningSession,
    status: 'done',
    updated_at: '2026-05-01T10:05:00.000Z',
    last_reply: 'Réponse finale',
    parsed_result: null,
  };

  beforeEach(() => {
    localStorage.clear();
    transport = new BrowserTransportStub();
    service = new ResearchService(transport as unknown as BrowserTransportService);
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('restores the latest running session when reloading the session list', () => {
    transport.sessionsResponse = { sessions: [completedSession, runningSession] };

    service.loadSessions();

    expect((service as any)._currentSession.value?.id).toBe('research-running');
    expect((service as any)._currentSession.value?.status).toBe('running');
    expect((service as any)._isRunning.value).toBeTrue();
    expect(localStorage.getItem('openclaw_research_current_session_id')).toBe('research-running');
  });

  it('refreshes the current session from the latest backend snapshot', () => {
    transport.sessionsResponse = { sessions: [runningSession] };
    service.selectSession(runningSession);

    transport.sessionsResponse = { sessions: [completedSession] };
    service.loadSessions();

    expect((service as any)._currentSession.value?.status).toBe('done');
    expect((service as any)._currentReply.value).toBe('Réponse finale');
    expect((service as any)._isRunning.value).toBeFalse();
  });
});
