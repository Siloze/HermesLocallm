import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable, of } from 'rxjs';
import { catchError, tap } from 'rxjs/operators';

export type GlobalGatewayPhase =
  | 'not_started'
  | 'starting'
  | 'booting'
  | 'finalizing'
  | 'running'
  | 'stopped'
  | 'degraded'
  | 'crashed'
  | 'manager-unreachable'
  | 'ready';

export interface GlobalGatewayStatus {
  user_id: string;
  phase: GlobalGatewayPhase;
  alive: boolean;
  pending: boolean;
  port: number | null;
  url: string | null;
  pid: number | null;
  detail: string;
  ready: boolean;
  strict_probe?: {
    ready: boolean;
    detail?: string;
    error_type?: string;
  } | null;
}

@Injectable({
  providedIn: 'root',
})
export class GatewayStatusService {
  private readonly endpoint = '/platform/backend/gateway/status';
  private readonly startEndpoint = '/platform/backend/gateway/start';
  private readonly restartEndpoint = '/platform/backend/gateway/restart';

  private readonly _status = new BehaviorSubject<GlobalGatewayStatus | null>(null);
  readonly status$ = this._status.asObservable();

  constructor(private readonly http: HttpClient) {}

  startGatewayForCurrentUser(): Observable<GlobalGatewayStatus> {
    return this.http.post<GlobalGatewayStatus>(this.startEndpoint, {}).pipe(
      tap((status) => this._status.next(status)),
      catchError((error) => {
        const fallback = this.createFallbackStatus(error);
        this._status.next(fallback);
        return of(fallback);
      }),
    );
  }

  restartGatewayForCurrentUser(): Observable<GlobalGatewayStatus> {
    return this.http.post<GlobalGatewayStatus>(this.restartEndpoint, {}).pipe(
      tap((status) => this._status.next(status)),
      catchError((error) => {
        const fallback = this.createFallbackStatus(error);
        this._status.next(fallback);
        return of(fallback);
      }),
    );
  }

  getGatewayStatus(): Observable<GlobalGatewayStatus> {
    return this.http.get<GlobalGatewayStatus>(this.endpoint).pipe(
      tap((status) => this._status.next(status)),
      catchError((error) => {
        const fallback = this.createFallbackStatus(error);
        this._status.next(fallback);
        return of(fallback);
      }),
    );
  }

  clearStatus(): void {
    this._status.next(null);
  }

  private createFallbackStatus(error: unknown): GlobalGatewayStatus {
    const isNetworkError = Boolean(
      error && typeof error === 'object' && 'status' in error && (error as { status?: number }).status === 0,
    );
    const detail = this.errorDetail(error);

    return {
      user_id: '',
      phase: isNetworkError ? 'starting' : 'degraded',
      alive: false,
      pending: isNetworkError,
      port: null,
      url: null,
      pid: null,
      ready: false,
      detail: isNetworkError
        ? 'Démarrage de votre instance…'
        : detail || 'Impossible de charger l’état de votre instance.',
      strict_probe: null,
    };
  }

  private errorDetail(error: unknown): string {
    if (!error || typeof error !== 'object') {
      return '';
    }
    const httpError = error as {
      error?: { detail?: string; error?: string };
      message?: string;
    };
    return String(
      httpError.error?.detail ||
      httpError.error?.error ||
      httpError.message ||
      '',
    ).trim();
  }
}
