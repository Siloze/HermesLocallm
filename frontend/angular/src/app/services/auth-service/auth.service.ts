import { Injectable, Injector } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, BehaviorSubject, of, throwError } from 'rxjs';
import { tap, catchError, finalize, map, shareReplay } from 'rxjs/operators';
import { ModuleRegistryService } from '../../core/module-registry/module-registry.service';

export interface User {
  id: number | string;
  username: string;
  is_admin?: boolean;
}

export interface AuthResponse {
  status: string;
  token?: string;
  token_type?: string;
  issued_at?: number;
  expires_at?: number;
  user?: User;
  valid?: boolean;
  refreshed?: boolean;
}

export interface RegisterResponse {
  status: string;
  username: string;
}

@Injectable({
  providedIn: 'root'
})
export class AuthService {
  private authURL = '/auth';
  private tokenKey = 'auth_token';
  private userKey = 'auth_user';
  private accountUserIdKey = 'openclaw_active_user_id';
  private sessionInitialized = false;
  private sessionInitInFlight$: Observable<boolean> | null = null;

  private currentUserSubject: BehaviorSubject<User | null>;
  public currentUser$: Observable<User | null>;

  private isAuthenticatedSubject: BehaviorSubject<boolean>;
  public isAuthenticated$: Observable<boolean>;

  constructor(private http: HttpClient, private injector: Injector) {
    const token = this.getToken();
    const storedUser = token ? this.getStoredUser() : null;
    this.currentUserSubject = new BehaviorSubject<User | null>(storedUser);
    this.currentUser$ = this.currentUserSubject.asObservable();

    this.isAuthenticatedSubject = new BehaviorSubject<boolean>(!!token && !!storedUser);
    this.isAuthenticated$ = this.isAuthenticatedSubject.asObservable();

    if (storedUser) {
      this.persistAccountUserId(storedUser.id);
    }

    this.sessionInitialized = !token;
  }

  initializeSession(): Observable<boolean> {
    if (this.sessionInitialized) {
      return of(this.isAuthenticated);
    }

    if (this.sessionInitInFlight$) {
      return this.sessionInitInFlight$;
    }

    const token = this.getToken();
    if (!token) {
      this.clearAuthData();
      this.sessionInitialized = true;
      return of(false);
    }

    const request$ = this.validateToken().pipe(
      map(() => true),
      catchError(() => of(false)),
      finalize(() => {
        this.sessionInitialized = true;
        this.sessionInitInFlight$ = null;
      }),
      shareReplay(1)
    );

    this.sessionInitInFlight$ = request$;
    return request$;
  }

  register(username: string, password: string): Observable<RegisterResponse> {
    return this.http.post<RegisterResponse>(`${this.authURL}/register`, {
      username,
      password
    }).pipe(
      catchError(err => {
        console.error('Registration error:', err);
        return throwError(() => err);
      })
    );
  }

  login(username: string, password: string): Observable<AuthResponse> {
    return this.http.post<AuthResponse>(`${this.authURL}/login`, {
      username,
      password
    }).pipe(
      tap(response => {
        if (response.token && response.user) {
          this.syncAccountScopedStorage(response.user);
          this.setToken(response.token);
          this.setUser(response.user);
          this.currentUserSubject.next(response.user);
          this.isAuthenticatedSubject.next(true);
          this.sessionInitialized = true;
          void this.refreshModuleRegistry();
        }
      }),
      catchError(err => {
        console.error('Login error:', err);
        return throwError(() => err);
      })
    );
  }

  logout(): Observable<any> {
    const token = this.getToken();
    if (!token) {
      this.clearAuthData();
      return of({ status: 'ok' });
    }

    return this.http.post(`${this.authURL}/logout`, {
      token
    }).pipe(
      tap(() => {
        this.clearAuthData();
      }),
      catchError(err => {
        console.error('Logout error:', err);
        this.clearAuthData();
        return throwError(() => err);
      })
    );
  }

  validateToken(): Observable<AuthResponse> {
    const token = this.getToken();
    if (!token) {
      return throwError(() => new Error('No token found'));
    }

    return this.http.post<AuthResponse>(`${this.authURL}/validate`, {
      token
    }).pipe(
      tap(response => {
        if (response.valid && response.user) {
          this.syncAccountScopedStorage(response.user);
          // Token might have been refreshed
          if (response.refreshed && response.token) {
            this.setToken(response.token);
          }
          this.setUser(response.user);
          this.currentUserSubject.next(response.user);
          this.isAuthenticatedSubject.next(true);
          this.sessionInitialized = true;
          void this.refreshModuleRegistry();
        }
      }),
      catchError(err => {
        console.error('Token validation error:', err);
        this.clearAuthData();
        return throwError(() => err);
      })
    );
  }

  getMe(): Observable<{ status: string; user: User }> {
    const token = this.getToken();
    if (!token) {
      return throwError(() => new Error('No token found'));
    }

    return this.http.post<{ status: string; user: User }>(`${this.authURL}/me`, {
      token
    }).pipe(
      tap(response => {
        if (response.user) {
          this.syncAccountScopedStorage(response.user);
          this.setUser(response.user);
          this.currentUserSubject.next(response.user);
          void this.refreshModuleRegistry();
        }
      }),
      catchError(err => {
        console.error('Get user error:', err);
        this.clearAuthData();
        return throwError(() => err);
      })
    );
  }

  getToken(): string | null {
    return localStorage.getItem(this.tokenKey);
  }

  private setToken(token: string): void {
    localStorage.setItem(this.tokenKey, token);
  }

  private setUser(user: User): void {
    localStorage.setItem(this.userKey, JSON.stringify(user));
  }

  private persistAccountUserId(userId: string | number): void {
    try {
      localStorage.setItem(this.accountUserIdKey, String(userId));
    } catch {
      // Ignore storage failures.
    }
  }

  private readStoredAccountUserId(): string | null {
    try {
      const marker = localStorage.getItem(this.accountUserIdKey)?.trim();
      if (marker) {
        return marker;
      }
    } catch {
      // Ignore storage failures.
    }

    const storedUser = this.getStoredUser();
    return storedUser ? String(storedUser.id) : null;
  }

  private syncAccountScopedStorage(user: User): void {
    const nextId = String(user.id);
    const previousId = this.readStoredAccountUserId();

    if (previousId && previousId !== nextId) {
      this.clearUserScopedStorage();
    }

    this.persistAccountUserId(nextId);
  }

  private clearUserScopedStorage(): void {
    const preservedKeys = new Set<string>([
      this.tokenKey,
      this.userKey,
      this.accountUserIdKey,
    ]);
    const keysToRemove: string[] = [];

    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key || preservedKeys.has(key)) {
        continue;
      }
      if (
        key.startsWith('openclaw') ||
        key === 'current_project_id' ||
        key === 'dashboard_config'
      ) {
        keysToRemove.push(key);
      }
    }

    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
  }

  private getStoredUser(): User | null {
    const userJson = localStorage.getItem(this.userKey);
    if (userJson) {
      try {
        return JSON.parse(userJson);
      } catch {
        return null;
      }
    }
    return null;
  }

  clearAuthData(): void {
    localStorage.removeItem(this.tokenKey);
    localStorage.removeItem(this.userKey);
    this.currentUserSubject.next(null);
    this.isAuthenticatedSubject.next(false);
    this.sessionInitialized = true;
    this.sessionInitInFlight$ = null;
  }

  get currentUserValue(): User | null {
    return this.currentUserSubject.value;
  }

  get isAuthenticated(): boolean {
    return this.isAuthenticatedSubject.value;
  }

  private async refreshModuleRegistry(): Promise<void> {
    const registry = this.injector.get(ModuleRegistryService);
    await registry.initialize(true);
  }
}
