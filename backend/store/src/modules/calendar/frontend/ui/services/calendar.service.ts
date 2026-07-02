import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable, of } from 'rxjs';
import { catchError, filter, map, take, tap } from 'rxjs/operators';

import { BrowserTransportService } from '@platform-core/services/browser-transport.service';

// ============================================================================
// Interfaces
// ============================================================================

export interface CalendarAttendee {
  name?: string;
  email: string;
  status?: 'accepted' | 'declined' | 'tentative' | 'needs-action';
}

export interface CalendarEvent {
  id: string;
  calendarId?: string;
  title: string;
  description?: string;
  location?: string;
  start: string;
  end: string;
  allDay: boolean;
  recurring: boolean;
  rrule?: string;
  attendees?: CalendarAttendee[];
  organizer?: CalendarAttendee;
  status?: string;
  color?: string;
  aiSummary?: string;
  aiPrepBrief?: string;
}

export interface CalendarInfo {
  id: string;
  name: string;
  color?: string;
  description?: string;
  isDefault: boolean;
  readOnly: boolean;
}

export interface ConnectionStatus {
  connected: boolean;
  provider?: string;
  accountName?: string;
  calendarCount?: number;
}

export interface AgendaSummary {
  date: string;
  eventsToday: number;
  eventsThisWeek: number;
  nextEvent?: CalendarEvent;
  highlights: string[];
  aiDigest?: string | Record<string, any>;
  aiContract?: CalendarAgentContract | null;
}

export interface CalendarAgentContract {
  version?: string | null;
  agent_name?: string | null;
  task_status?: string | null;
  user_action_required?: boolean | null;
  orchestrator_next_step?: string | null;
  primary_reason?: string | null;
  summary?: string | null;
  missing_info?: string[];
  blockers?: string[];
  outputs?: string[];
  evidence?: string[];
  details?: string[];
  risks_or_limits?: string[];
  result?: string[];
  calendar_action?: string | null;
  account?: string | null;
  target?: string | null;
  raw_format?: string | null;
}

export interface CalendarCredentials {
  provider?: string;
  [key: string]: unknown;
}

export interface CalendarConnectionField {
  name: string;
  label: string;
  inputType: 'text' | 'password' | 'email' | 'url' | 'textarea' | 'checkbox' | 'number';
  valueType: 'string' | 'boolean' | 'number' | 'string_array' | 'json_object';
  required: boolean;
  placeholder?: string;
  helpText?: string;
  default?: unknown;
  readonly?: boolean;
}

export interface CalendarConnectionAction {
  id: string;
  label: string;
  kind: 'oauth_redirect' | string;
  description?: string;
  primary?: boolean;
}

export interface CalendarConnectionSchema {
  provider: string;
  providerLabel: string;
  description?: string;
  fields: CalendarConnectionField[];
  actions?: CalendarConnectionAction[];
}

export interface CreateEventPayload {
  calendarId?: string;
  title: string;
  description?: string;
  location?: string;
  start: string;
  end: string;
  allDay?: boolean;
  attendees?: string[];
}

// Day cell for calendar grid
export interface CalendarDay {
  date: Date;
  dateStr: string;
  isCurrentMonth: boolean;
  isToday: boolean;
  events: CalendarEvent[];
}

// ============================================================================
// Service
// ============================================================================

@Injectable({ providedIn: 'root' })
export class CalendarService {
  private readonly apiBaseUrl = '/platform/backend/m/calendar';

  private readonly _status = new BehaviorSubject<ConnectionStatus>({ connected: false });
  private readonly _events = new BehaviorSubject<CalendarEvent[]>([]);
  private readonly _cals = new BehaviorSubject<CalendarInfo[]>([]);
  private readonly _agenda = new BehaviorSubject<AgendaSummary | null>(null);
  private readonly _loading = new BehaviorSubject<boolean>(false);
  private _agendaLoading = false;
  private _agendaLoadedAt = 0;
  private readonly AGENDA_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

  readonly status$ = this._status.asObservable();
  readonly events$ = this._events.asObservable();
  readonly cals$ = this._cals.asObservable();
  readonly agenda$ = this._agenda.asObservable();
  readonly loading$ = this._loading.asObservable();

  constructor(private readonly transport: BrowserTransportService) {}

  // --------------------------------------------------------------------------
  // Connection
  // --------------------------------------------------------------------------

  loadStatus(): Observable<ConnectionStatus> {
    return this.transport.get<ConnectionStatus>(`${this.apiBaseUrl}/status`, { suppressGlobalError: true }).pipe(
      tap((status) => this._status.next(status)),
      catchError(() => of({ connected: false } as ConnectionStatus)),
    );
  }

  getConnectionSchema(): Observable<CalendarConnectionSchema> {
    return this.transport.get<CalendarConnectionSchema>(`${this.apiBaseUrl}/connect/schema`, {
      suppressGlobalError: true,
    });
  }

  startConnectionAction(
    actionId: string,
    payload: CalendarCredentials,
    options?: { redirect_uri?: string; return_url?: string }
  ): Observable<{ ok?: boolean; auth_url?: string; error?: string }> {
    return this.transport.post<{ ok?: boolean; auth_url?: string; url?: string; error?: string }>(
      `${this.apiBaseUrl}/connect/actions/${encodeURIComponent(actionId)}/start`,
      {
        provider: payload.provider,
        payload,
        ...options,
      },
    ).pipe(map((response) => ({ ...response, auth_url: response.auth_url || response.url })));
  }

  connect(creds: CalendarCredentials): Observable<any> {
    this._loading.next(true);
    return this.transport.post<any>(`${this.apiBaseUrl}/connect`, creds).pipe(
      tap((response) => {
        this._status.next({
          connected: true,
          provider: response?.provider,
          accountName: response?.accountName,
          calendarCount: response?.calendarCount,
        });
      }),
      tap({ complete: () => this._loading.next(false) }),
      catchError((error) => {
        this._loading.next(false);
        throw error;
      }),
    );
  }

  disconnect(): Observable<any> {
    return this.transport.post<any>(`${this.apiBaseUrl}/disconnect`, {}).pipe(
      tap(() => {
        this._status.next({ connected: false });
        this._events.next([]);
        this._cals.next([]);
        this._agenda.next(null);
      }),
    );
  }

  // --------------------------------------------------------------------------
  // Calendars
  // --------------------------------------------------------------------------

  loadCalendars(): Observable<CalendarInfo[]> {
    return this.transport.get<{ calendars: CalendarInfo[] }>(`${this.apiBaseUrl}/calendars`, {
      suppressGlobalError: true,
    }).pipe(
      map((response) => response.calendars || []),
      tap((calendars) => this._cals.next(calendars)),
      catchError(() => of([])),
    );
  }

  // --------------------------------------------------------------------------
  // Events
  // --------------------------------------------------------------------------

  loadEvents(start: string, end: string, calendarId?: string): Observable<CalendarEvent[]> {
    const query: Record<string, string> = {
      start,
      end,
    };
    if (calendarId) {
      query['calendar_id'] = calendarId;
    }

    return this.transport
      .get<{ events: CalendarEvent[]; total: number }>(`${this.apiBaseUrl}/events`, {
        query,
        suppressGlobalError: true,
      })
      .pipe(
        map((response) => response.events || []),
        tap((events) => this._events.next(events)),
        catchError(() => of([])),
      );
  }

  createEvent(payload: CreateEventPayload): Observable<CalendarEvent> {
    return this.transport.post<CalendarEvent | { event: CalendarEvent }>(`${this.apiBaseUrl}/events`, this.toBackendEventPayload(payload)).pipe(
      map((response) => ('event' in response ? response.event : response)),
    );
  }

  updateEvent(eventId: string, payload: Partial<CreateEventPayload>): Observable<CalendarEvent> {
    return this.transport.put<CalendarEvent | { event: CalendarEvent }>(
      `${this.apiBaseUrl}/events/${encodeURIComponent(eventId)}`,
      this.toBackendEventPayload(payload),
    ).pipe(
      map((response) => ('event' in response ? response.event : response)),
    );
  }

  deleteEvent(eventId: string): Observable<any> {
    return this.transport.delete<any>(`${this.apiBaseUrl}/events/${encodeURIComponent(eventId)}`);
  }

  // --------------------------------------------------------------------------
  // AI
  // --------------------------------------------------------------------------

  loadDailyAgenda(force = false): Observable<AgendaSummary> {
    const now = Date.now();
    if (!force && this._agenda.value && (now - this._agendaLoadedAt) < this.AGENDA_CACHE_TTL) {
      this._agendaLoading = false;
      return of(this._agenda.value);
    }

    if (this._agendaLoading) {
      return this.agenda$.pipe(
        filter((agenda): agenda is AgendaSummary => agenda !== null),
        take(1),
      );
    }

    this._agendaLoading = true;
    return this.transport
      .get<AgendaSummary | { date: string; events: CalendarEvent[] }>(`${this.apiBaseUrl}/agenda/daily`, {
        query: { force },
        suppressGlobalError: true,
      })
      .pipe(
        map((response) => {
          if ('eventsToday' in response) {
            return response;
          }
          const events = response.events || [];
          return {
            date: response.date || '',
            eventsToday: events.length,
            eventsThisWeek: events.length,
            nextEvent: events[0],
            highlights: events.slice(0, 3).map((event) => event.title).filter(Boolean),
          } as AgendaSummary;
        }),
        tap((agenda) => {
          this._agenda.next(agenda);
          this._agendaLoadedAt = Date.now();
          this._agendaLoading = false;
        }),
        catchError(() =>
          of({
            date: '',
            eventsToday: 0,
            eventsThisWeek: 0,
            highlights: [],
            aiDigest: undefined,
          } as AgendaSummary).pipe(
            tap(() => {
              this._agendaLoading = false;
            }),
          ),
        ),
      );
  }

  getPrepBrief(eventId: string): Observable<{ eventId: string; brief: string; contract?: CalendarAgentContract | null }> {
    return this.transport.post<{ eventId?: string; brief?: string; content?: string; contract?: CalendarAgentContract | null }>(
      `${this.apiBaseUrl}/ai/prep-brief`,
      { eventId },
    ).pipe(map((response) => ({ eventId, brief: response.brief || response.content || '', contract: response.contract })));
  }

  freeformAI(prompt: string, eventId?: string): Observable<{ response: string; contract?: CalendarAgentContract | null }> {
    return this.transport.post<{ response?: string; content?: string; contract?: CalendarAgentContract | null }>(`${this.apiBaseUrl}/ai/freeform`, {
      prompt,
      ...(eventId ? { eventId } : {}),
    }).pipe(map((response) => ({ response: response.response || response.content || '', contract: response.contract })));
  }

  sync(): Observable<any> {
    return this.transport.post<any>(`${this.apiBaseUrl}/sync`, {});
  }

  // --------------------------------------------------------------------------
  // Calendar grid helpers
  // --------------------------------------------------------------------------

  buildMonthGrid(year: number, month: number, events: CalendarEvent[]): CalendarDay[] {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const firstDay = new Date(year, month, 1);
    const lastDay = new Date(year, month + 1, 0);

    // Start from Monday of the first week
    const startDate = new Date(firstDay);
    const dayOfWeek = (firstDay.getDay() + 6) % 7; // Monday = 0
    startDate.setDate(startDate.getDate() - dayOfWeek);

    // End at Sunday of the last week
    const endDate = new Date(lastDay);
    const endDayOfWeek = (lastDay.getDay() + 6) % 7;
    if (endDayOfWeek < 6) {
      endDate.setDate(endDate.getDate() + (6 - endDayOfWeek));
    }

    const days: CalendarDay[] = [];
    const cursor = new Date(startDate);
    while (cursor <= endDate) {
      const dateStr = cursor.toISOString().slice(0, 10);
      const dayEvents = events.filter((event) => event.start.slice(0, 10) === dateStr);
      days.push({
        date: new Date(cursor),
        dateStr,
        isCurrentMonth: cursor.getMonth() === month,
        isToday: cursor.getTime() === today.getTime(),
        events: dayEvents,
      });
      cursor.setDate(cursor.getDate() + 1);
    }

    return days;
  }

  formatEventTime(event: CalendarEvent): string {
    if (event.allDay) return 'Toute la journée';
    try {
      const dt = new Date(event.start);
      return dt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return event.start.slice(11, 16);
    }
  }

  private toBackendEventPayload(payload: Partial<CreateEventPayload>): Record<string, unknown> {
    const { calendarId, ...rest } = payload;
    return {
      ...rest,
      ...(calendarId ? { calendar_id: calendarId } : {}),
    };
  }
}
